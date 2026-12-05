/**
 * dstack (Phala Cloud, Intel TDX) side of the enclave app.
 *
 * Inside a dstack confidential VM the guest agent listens on
 * `/var/run/dstack.sock`. Through `@phala/dstack-sdk` the app asks it for a
 * TDX quote over 64 bytes of report data, and optionally for a key derived by
 * the dstack KMS. With `DSTACK_SIMULATOR_ENDPOINT` set, the SDK talks to the
 * dstack simulator instead: same wire protocol, a canned quote, no hardware.
 */
import { randomBytes } from "node:crypto";
import { DstackClient } from "@phala/dstack-sdk";
import {
  checkTdxEvidence,
  dstackAppEvent,
  ed25519PublicKey,
  parseTdxQuote,
  signEd25519,
  tdxMeasurement,
  tdxReportData,
  toHex,
  type IssuerKeySource,
  type TdxDstackEvidence,
} from "@umbra/protocol";
import type { AttestationProvider, AttestationRequest, IssuerSigner } from "./core.ts";

export { DstackClient };

/** Path under which the dstack KMS derives the issuer key in `dstack-kms` mode. */
export const DSTACK_ISSUER_KEY_PATH = "umbra/issuer-key/v1";

/** An ed25519 issuer key held in this process's memory. */
export function memorySigner(seed: Uint8Array): IssuerSigner {
  return {
    publicKey: toHex(ed25519PublicKey(seed)),
    sign: (message) => signEd25519(seed, message),
  };
}

/**
 * Create the issuer key for a dstack app.
 *
 * `ephemeral` draws 32 random bytes inside the VM. `dstack-kms` asks the guest
 * agent for the app's derived key at `DSTACK_ISSUER_KEY_PATH` and uses its 32
 * bytes as the ed25519 seed, so the key survives restarts.
 */
export async function dstackIssuerSigner(client: DstackClient, source: IssuerKeySource): Promise<IssuerSigner> {
  if (source === "ephemeral") return memorySigner(randomBytes(32));
  const derived = await client.getKey(DSTACK_ISSUER_KEY_PATH, "umbra-issuer");
  if (derived.key.length !== 32) throw new Error(`dstack returned a ${derived.key.length}-byte key, expected 32`);
  return memorySigner(derived.key);
}

export class DstackAttestation implements AttestationProvider {
  readonly vendor: string;
  readonly simulated: boolean;
  private readonly client: DstackClient;
  private readonly issuerKeySource: IssuerKeySource;

  constructor(options: { client: DstackClient; issuerKeySource: IssuerKeySource; simulated: boolean }) {
    this.client = options.client;
    this.issuerKeySource = options.issuerKeySource;
    this.simulated = options.simulated;
    // A simulator must never be reported under the real vendor's name.
    this.vendor = options.simulated ? "sim-phala" : "phala";
  }

  async attest(request: AttestationRequest): Promise<{ measurement: string; evidence: TdxDstackEvidence }> {
    const reportData = tdxReportData(
      this.issuerKeySource,
      request.issuerKey,
      request.encryptionKey,
      request.workloadTag,
      request.paramsCommitment,
    );
    const quote = await this.client.getQuote(reportData);
    const evidence: TdxDstackEvidence = {
      kind: "tdx-dstack",
      quote: quote.quote.replace(/^0x/, "").toLowerCase(),
      eventLog: quote.event_log,
      paramsCommitment: request.paramsCommitment,
      issuerKeySource: this.issuerKeySource,
    };
    const measurement = toHex(
      tdxMeasurement(
        parseTdxQuote(evidence.quote),
        dstackAppEvent(evidence.eventLog, "compose-hash"),
        this.issuerKeySource,
        request.issuerKey,
        request.workloadTag,
        request.paramsCommitment,
      ),
    );
    // Fail at boot, not at registration, if the platform returned something inconsistent.
    checkTdxEvidence({ ...request, measurement }, evidence);
    return { measurement, evidence };
  }
}
