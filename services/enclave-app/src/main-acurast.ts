/**
 * Entry point of the Umbra enclave app as an Acurast deployment script.
 *
 * On a processor the runtime provides the `_STD_` global. Deployment
 * environment variables (set encrypted through the Acurast CLI):
 *   UMBRA_MAILBOX_URL      base URL of the relay's Acurast mailbox
 *   UMBRA_PARAMS_<TAG>     JSON private parameters for a workload (optional)
 *
 * Acurast deploys a single bundled script; producing that bundle from this
 * file (with the Acurast CLI's project setup) has not been done or tested
 * here. This file has only been run under `mock-acurast.ts`.
 */
import { WORKLOADS } from "@umbra/workloads";
import { AcurastAttestation, acurastSigner, runMailboxLoop, type AcurastStd } from "./acurast.ts";
import { EnclaveApp } from "./core.ts";

declare const _STD_: AcurastStd;

const std = _STD_;
const mailboxUrl = std.env.UMBRA_MAILBOX_URL;
if (!mailboxUrl) throw new Error("UMBRA_MAILBOX_URL is not set for this deployment");
// Set only by the local mock runtime. A real deployment claiming to be a mock
// merely labels itself as simulated; the reverse is caught by the relay,
// which accepts the "acurast" vendor only with evidence from the Acurast chain.
const simulated = std.env.UMBRA_ACURAST_MOCK === "1";
const log = (msg: string): void => {
  console.log(simulated ? `[MOCK ACURAST RUNTIME sim-acurast | no confidentiality] ${msg}` : `[enclave-app acurast] ${msg}`);
};

const params: Record<string, unknown> = {};
for (const tag of Object.keys(WORKLOADS)) {
  const raw = std.env[`UMBRA_PARAMS_${tag.toUpperCase()}`];
  if (raw) params[tag] = JSON.parse(raw);
}

const signer = acurastSigner(std);
const app = await EnclaveApp.boot({ provider: new AcurastAttestation(std, simulated), signer, params });
for (const tag of app.workloadTags()) log(`workload ${tag}: measurement ${app.identity(tag).measurement} issuer ${signer.publicKey}`);

const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stop.abort());
await runMailboxLoop(app, signer, { mailboxUrl, signal: stop.signal, log });
