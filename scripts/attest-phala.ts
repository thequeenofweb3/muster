/**
 * What a registry signer runs before signing a `register_measurement` for a
 * workload hosted on Phala Cloud / dstack: fetch the enclave app's identity
 * and TDX evidence, verify it independently of the relay, and print the
 * `(measurement, issuer key)` pair the evidence supports.
 *
 *   pnpm umbra:attest:phala --url https://<app>.<gateway domain> --tag credit
 *   pnpm umbra:attest:phala --url http://127.0.0.1:4230 --tag credit --simulator
 *
 * Without `--simulator` the quote must verify against Intel's root with an
 * accepted TCB status (UMBRA_PHALA_PCCS_URL, UMBRA_PHALA_ACCEPTED_TCB). With
 * it, no signature is verified and the output says so.
 */
import { parseArgs } from "node:util";
import { tuneNetworking } from "@umbra/protocol";
import { PhalaAdapter } from "@umbra/relay";

const { values } = parseArgs({
  options: { url: { type: "string" }, tag: { type: "string" }, simulator: { type: "boolean", default: false } },
});
if (!values.url || !values.tag) throw new Error("usage: pnpm umbra:attest:phala --url <enclave app url> --tag <workload> [--simulator]");
tuneNetworking();

const adapter = new PhalaAdapter({
  appUrl: values.url,
  mode: values.simulator ? "simulator" : "hardware",
  pccsUrl: process.env.UMBRA_PHALA_PCCS_URL || undefined,
  acceptedTcb: process.env.UMBRA_PHALA_ACCEPTED_TCB?.split("|").map((s) => s.trim()).filter(Boolean),
});
const { identity, attestation } = await adapter.attest(values.tag);
const evidence = identity.evidence;
if (evidence?.kind !== "tdx-dstack") throw new Error("no TDX evidence");

console.log(`workload          ${identity.workloadTag}`);
console.log(`vendor            ${identity.vendor}${identity.simulated ? "  (SIMULATOR: not hardware)" : ""}`);
console.log(`MRTD              ${attestation.registers.mrtd}`);
console.log(`RTMR0             ${attestation.registers.rtmr0}`);
console.log(`RTMR1             ${attestation.registers.rtmr1}`);
console.log(`RTMR2             ${attestation.registers.rtmr2}`);
console.log(`dstack app id     ${attestation.appId}`);
console.log(`compose hash      ${attestation.composeHash}`);
console.log(`params commitment ${evidence.paramsCommitment}`);
console.log(`issuer key source ${evidence.issuerKeySource}`);
console.log(`checked           report data binds the issuer and encryption keys; event log replays to RTMR0-3`);
console.log(
  attestation.dcap
    ? `DCAP              VERIFIED under Intel's root; TCB ${attestation.dcap.tcbStatus}; advisories: ${attestation.dcap.advisoryIds.join(", ") || "none"}`
    : "DCAP              NOT VERIFIED (simulator mode): this quote proves nothing about hardware",
);
console.log(`measurement       ${identity.measurement}`);
console.log(`issuer key        ${identity.issuerKey}`);
console.log(
  "\nStill for you to check: that MRTD and RTMR0-2 are the dstack OS image you expect, and that the compose hash\n" +
    "is the hash of the app-compose file you reviewed. This tool cannot know what you intended to run.",
);
