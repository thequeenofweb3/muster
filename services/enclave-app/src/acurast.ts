/**
 * Acurast side of the enclave app: the deployment script that runs on a
 * processor (a phone), written against the processor's Node.js runtime API
 * (the `_STD_` global) as documented in Acurast's docs.
 *
 * A processor has no inbound network address, so the script reaches out: it
 * announces its identity to the relay's mailbox, long-polls it for sealed
 * requests, and posts results back. The mailbox is untrusted: it sees only
 * sealed inputs and issuer-signed quotes.
 *
 * Only the members of `_STD_` used here are declared, with the shapes given
 * in docs/developers/build/nodejs-runtime-environment.mdx of Acurast's docs.
 */
import {
  acurastMeasurement,
  parseExecuteRequest,
  toHex,
  type AcurastDeploymentId,
  type AcurastEvidence,
  type EnclaveIdentity,
  type ExecuteResult,
} from "@umbra/protocol";
import { EnclaveAppError, type AttestationProvider, type AttestationRequest, type EnclaveApp, type IssuerSigner } from "./core.ts";

export interface AcurastStd {
  job: {
    getId(): AcurastDeploymentId;
    /** Per-deployment public keys of this processor, hex. */
    getPublicKeys(): { p256: string; secp256k1: string; ed25519: string };
  };
  signers: {
    /** Signs the hex-encoded message with the deployment's ed25519 key; returns the 64-byte signature as hex. */
    ed25519: { sign(payloadHex: string): string };
  };
  device: { getAddress(): string };
  /** IPFS hash of the deployment script, as registered on-chain. */
  scriptHash: string;
  env: Record<string, string | undefined>;
}

export const MAILBOX_DOMAIN = "umbra.acurast.mailbox.v1\n";

/** A message from the processor to the mailbox, signed with the deployment's ed25519 key. */
export interface MailboxEnvelope {
  /** JSON text. Always contains `ts` (unix seconds). */
  payload: string;
  /** Hex ed25519 public key. */
  publicKey: string;
  /** Hex signature over `MAILBOX_DOMAIN || payload`. */
  signature: string;
}

/** The issuer key is the deployment's ed25519 key; the processor signs, the script never sees the private key. */
export function acurastSigner(std: AcurastStd): IssuerSigner {
  return {
    publicKey: std.job.getPublicKeys().ed25519.toLowerCase(),
    sign: (message) => Buffer.from(std.signers.ed25519.sign(toHex(message)), "hex"),
  };
}

export class AcurastAttestation implements AttestationProvider {
  readonly vendor: string;
  readonly simulated: boolean;
  private readonly std: AcurastStd;

  constructor(std: AcurastStd, simulated: boolean) {
    this.std = std;
    this.simulated = simulated;
    this.vendor = simulated ? "sim-acurast" : "acurast";
  }

  /**
   * The script cannot produce a hardware attestation itself. Its evidence is
   * a set of pointers into the Acurast chain, where the processor's key
   * attestation and this deployment's keys are recorded; the verifier follows
   * them.
   */
  async attest(request: AttestationRequest): Promise<{ measurement: string; evidence: AcurastEvidence }> {
    const evidence: AcurastEvidence = {
      kind: "acurast",
      deployment: this.std.job.getId(),
      processor: this.std.device.getAddress(),
      scriptHash: this.std.scriptHash,
      paramsCommitment: request.paramsCommitment,
    };
    const measurement = toHex(
      acurastMeasurement(evidence, request.issuerKey, request.workloadTag, request.paramsCommitment),
    );
    return { measurement, evidence };
  }
}

export interface MailboxLoopOptions {
  mailboxUrl: string;
  signal?: AbortSignal;
  log?: (msg: string) => void;
  /** Pause after a failed round trip. */
  retryDelayMs?: number;
}

/**
 * Serve requests from the relay's mailbox until `signal` aborts: announce the
 * identities, then poll, execute, and post each result.
 */
export async function runMailboxLoop(app: EnclaveApp, signer: IssuerSigner, options: MailboxLoopOptions): Promise<void> {
  const base = options.mailboxUrl.replace(/\/+$/, "");
  const log = options.log ?? (() => undefined);
  const stopped = (): boolean => options.signal?.aborted === true;

  const post = async (path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const payload = JSON.stringify({ ...body, ts: Math.floor(Date.now() / 1000) });
    const signature = toHex(await signer.sign(Buffer.from(MAILBOX_DOMAIN + payload, "utf8")));
    const envelope: MailboxEnvelope = { payload, publicKey: signer.publicKey, signature };
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(envelope),
      signal: options.signal,
    });
    if (!res.ok) throw new Error(`mailbox ${path} returned ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  };

  const identities: EnclaveIdentity[] = app.workloadTags().map((tag) => app.identity(tag));
  let announced = false;
  while (!stopped()) {
    try {
      if (!announced) {
        await post("/v1/mailbox/hello", { identities });
        announced = true;
        log("identity announced to the mailbox");
      }
      const { requests } = await post("/v1/mailbox/poll", {});
      for (const item of (requests as { id: string; request: unknown }[] | undefined) ?? []) {
        let outcome: { result: ExecuteResult } | { error: { code: string; message: string } };
        try {
          outcome = { result: await app.execute(parseExecuteRequest(item.request)) };
        } catch (err) {
          const code = err instanceof EnclaveAppError ? err.code : "invalid_request";
          outcome = { error: { code, message: (err as Error).message } };
        }
        await post("/v1/mailbox/result", { id: item.id, ...outcome });
      }
    } catch (err) {
      if (stopped()) return;
      // The mailbox may have restarted and forgotten this processor.
      announced = false;
      log(`mailbox round trip failed: ${(err as Error).message}`);
      await new Promise((r) => setTimeout(r, options.retryDelayMs ?? 5_000));
    }
  }
}
