import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  EvidenceError,
  acurastMeasurement,
  fromHex,
  parseQuote,
  toHex,
  verifyEd25519,
  verifyKeyBinding,
  type AcurastEvidence,
  type AdapterHealth,
  type EnclaveIdentity,
  type ExecuteRequest,
  type ExecuteResult,
  type TeeAdapter,
} from "@umbra/protocol";
import { AdapterError } from "./simulated.ts";

/** Must match `MAILBOX_DOMAIN` in services/enclave-app/src/acurast.ts. */
const MAILBOX_DOMAIN = "umbra.acurast.mailbox.v1\n";
const MAX_BODY = 512 * 1024;
const MAX_CLOCK_SKEW_S = 120;

/**
 * Reads the Acurast chain to check that a deployment key belongs to an
 * attested processor running a given script. An implementation must confirm,
 * for `evidence.processor` and `evidence.deployment`:
 *
 *  - `acurast.storedAttestation(processor)` exists and is within its validity:
 *    the chain accepted the processor's hardware key attestation chain;
 *  - `acurastMarketplace.storedMatches(processor, job)` exists and its
 *    `pubKeys` contain `issuerKey` as the ED25519 entry;
 *  - `acurast.storedJobRegistration(origin, id).script` equals
 *    `evidence.scriptHash`, and the job allows only attested processors.
 *
 * No implementation is shipped: it needs a Substrate client and access to an
 * Acurast node, and could not be written against the real chain here.
 */
export interface AcurastChainReader {
  /** Throws `EvidenceError` unless the chain state supports the evidence. */
  check(evidence: AcurastEvidence, issuerKey: string): Promise<void>;
}

export interface AcurastAdapterOptions {
  /** Where the mailbox listens for the processor's outbound requests. */
  listen: { host: string; port: number };
  /**
   * `hardware`: a real processor; every identity is checked against the
   * Acurast chain through `chain`. `simulator`: the local mock runtime; the
   * adapter is labelled `sim-acurast` and `simulated`.
   */
  mode: "hardware" | "simulator";
  chain?: AcurastChainReader;
  /** How long `execute` waits for the processor's result. */
  executeTimeoutMs?: number;
  /** A processor not heard from for this long is treated as gone. */
  livenessMs?: number;
  /** Upper bound of one long poll. */
  pollWaitMs?: number;
}

interface Envelope {
  payload: string;
  publicKey: string;
  signature: string;
}

interface Pending {
  id: string;
  request: ExecuteRequest;
  delivered: boolean;
  resolve(result: ExecuteResult): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

class MailboxError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Adapter for a workload deployed to an Acurast processor.
 *
 * Processors cannot be called; they call out. The adapter therefore runs a
 * small HTTP mailbox. The deployment script (services/enclave-app) announces
 * its identities there, long-polls for sealed requests and posts results.
 * Every message is signed with the deployment's ed25519 key, which is also
 * the Umbra issuer key. The mailbox handles only ciphertext and signed quotes.
 *
 * Exercised against a local mock of the processor runtime (simulator mode)
 * only. No message has ever come from a real processor.
 */
export class AcurastAdapter implements TeeAdapter {
  readonly vendor: string;
  readonly simulated: boolean;
  private readonly options: AcurastAdapterOptions;
  private readonly server: Server;
  private readonly listening: Promise<void>;
  private processor: { issuerKey: string; identities: Map<string, EnclaveIdentity>; lastSeen: number } | null = null;
  private readonly pending = new Map<string, Pending>();
  private waiters: (() => void)[] = [];

  constructor(options: AcurastAdapterOptions) {
    if (options.mode === "hardware" && !options.chain) {
      throw new Error(
        "the acurast vendor needs an AcurastChainReader to check processor attestations on the Acurast chain; " +
          "none is implemented in this repository. Only sim-acurast (the local mock runtime) can be used. See docs/tee-adapters.md.",
      );
    }
    this.options = options;
    this.simulated = options.mode === "simulator";
    this.vendor = this.simulated ? "sim-acurast" : "acurast";
    this.server = createServer((req, res) => void this.handle(req, res));
    this.listening = new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(options.listen.port, options.listen.host, () => resolve());
    });
    this.listening.catch(() => undefined);
  }

  /** URL the deployment script must be given as `UMBRA_MAILBOX_URL` (as seen from this host). */
  async mailboxUrl(): Promise<string> {
    await this.listening;
    const { address, port } = this.server.address() as AddressInfo;
    return `http://${address}:${port}`;
  }

  async close(): Promise<void> {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new AdapterError("enclave_unreachable", `${this.vendor}: adapter closed`));
    }
    this.pending.clear();
    this.wake();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  // ---- Mailbox (processor -> relay) ----------------------------------------

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method !== "POST") throw new MailboxError(404, "not found");
      const { publicKey, payload } = await this.openEnvelope(req);
      switch (req.url) {
        case "/v1/mailbox/hello":
          await this.onHello(publicKey, payload);
          return send(200, { ok: true });
        case "/v1/mailbox/poll":
          return send(200, { requests: await this.onPoll(publicKey) });
        case "/v1/mailbox/result":
          this.onResult(publicKey, payload);
          return send(200, { ok: true });
        default:
          throw new MailboxError(404, "not found");
      }
    } catch (err) {
      if (err instanceof MailboxError) return send(err.status, { error: err.message });
      return send(500, { error: "internal error" });
    }
  }

  /** Read a signed envelope: valid signature and a recent timestamp, or 400/401. */
  private async openEnvelope(req: IncomingMessage): Promise<{ publicKey: string; payload: Record<string, unknown> }> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) throw new MailboxError(413, "body too large");
      chunks.push(chunk as Buffer);
    }
    let envelope: Envelope;
    let payload: Record<string, unknown>;
    let ok: boolean;
    try {
      envelope = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Envelope;
      payload = JSON.parse(envelope.payload) as Record<string, unknown>;
      ok = verifyEd25519(
        fromHex(envelope.publicKey, 32),
        Buffer.from(MAILBOX_DOMAIN + envelope.payload, "utf8"),
        fromHex(envelope.signature, 64),
      );
    } catch {
      throw new MailboxError(400, "malformed envelope");
    }
    if (!ok) throw new MailboxError(401, "bad signature");
    if (typeof payload.ts !== "number" || Math.abs(Date.now() / 1000 - payload.ts) > MAX_CLOCK_SKEW_S) {
      throw new MailboxError(401, "stale or missing timestamp");
    }
    return { publicKey: envelope.publicKey.toLowerCase(), payload };
  }

  private async onHello(publicKey: string, payload: Record<string, unknown>): Promise<void> {
    if (!Array.isArray(payload.identities) || payload.identities.length === 0) throw new MailboxError(400, "no identities");
    const identities = new Map<string, EnclaveIdentity>();
    for (const identity of payload.identities as EnclaveIdentity[]) {
      try {
        await this.checkIdentity(publicKey, identity);
      } catch (err) {
        if (err instanceof EvidenceError) throw new MailboxError(403, err.message);
        throw new MailboxError(400, "malformed identity");
      }
      identities.set(identity.workloadTag, { ...identity, simulated: this.simulated });
    }
    this.processor = { issuerKey: publicKey, identities, lastSeen: Date.now() };
  }

  /** Everything the adapter can establish about an announced identity. Throws `EvidenceError`. */
  private async checkIdentity(publicKey: string, identity: EnclaveIdentity): Promise<void> {
    if (identity.vendor !== this.vendor || identity.simulated !== this.simulated) {
      throw new EvidenceError(`the deployment identifies as ${String(identity.vendor)}, which this adapter does not accept`);
    }
    if (identity.issuerKey !== publicKey) throw new EvidenceError("the issuer key is not the key that signed the message");
    const evidence = identity.evidence;
    if (evidence?.kind !== "acurast") throw new EvidenceError("the identity carries no Acurast evidence");
    if (!verifyKeyBinding(identity)) throw new EvidenceError("the key binding signature does not verify");
    const measurement = acurastMeasurement(evidence, identity.issuerKey, identity.workloadTag, evidence.paramsCommitment);
    if (toHex(measurement) !== identity.measurement) throw new EvidenceError("the evidence does not support the claimed measurement");
    if (!this.simulated) await (this.options.chain as AcurastChainReader).check(evidence, identity.issuerKey);
  }

  private current(publicKey: string): NonNullable<AcurastAdapter["processor"]> {
    if (this.processor === null || this.processor.issuerKey !== publicKey) throw new MailboxError(403, "unknown processor; say hello first");
    this.processor.lastSeen = Date.now();
    return this.processor;
  }

  private async onPoll(publicKey: string): Promise<{ id: string; request: ExecuteRequest }[]> {
    this.current(publicKey);
    const undelivered = (): Pending[] => [...this.pending.values()].filter((p) => !p.delivered);
    if (undelivered().length === 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.options.pollWaitMs ?? 20_000);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (this.processor) this.processor.lastSeen = Date.now();
    }
    return undelivered().map((p) => {
      p.delivered = true;
      return { id: p.id, request: p.request };
    });
  }

  private onResult(publicKey: string, payload: Record<string, unknown>): void {
    this.current(publicKey);
    const pending = typeof payload.id === "string" ? this.pending.get(payload.id) : undefined;
    if (!pending) throw new MailboxError(404, "no such request");
    this.pending.delete(pending.id);
    clearTimeout(pending.timer);
    const error = payload.error as { code?: unknown; message?: unknown } | undefined;
    if (error) {
      pending.reject(new AdapterError(String(error.code ?? "enclave_error"), `${this.vendor}: ${String(error.message ?? "execution failed")}`));
      return;
    }
    try {
      const result = payload.result as { quote?: unknown; sealedReply?: unknown };
      pending.resolve({
        vendor: this.vendor,
        simulated: this.simulated,
        quote: parseQuote(result.quote),
        sealedReply: typeof result.sealedReply === "string" ? result.sealedReply : null,
      });
    } catch (err) {
      pending.reject(new AdapterError("invalid_result", `${this.vendor}: ${(err as Error).message}`));
    }
  }

  // ---- TeeAdapter (relay -> processor) --------------------------------------

  private live(): NonNullable<AcurastAdapter["processor"]> {
    const p = this.processor;
    if (p === null || Date.now() - p.lastSeen > (this.options.livenessMs ?? 60_000)) {
      throw new AdapterError("enclave_unreachable", `${this.vendor}: no processor is polling the mailbox`);
    }
    return p;
  }

  async identity(workloadTag: string): Promise<EnclaveIdentity> {
    const identity = this.live().identities.get(workloadTag);
    if (!identity) throw new AdapterError("unknown_workload", `${this.vendor}: the deployment does not run ${workloadTag}`);
    return identity;
  }

  execute(request: ExecuteRequest): Promise<ExecuteResult> {
    try {
      this.live();
    } catch (err) {
      return Promise.reject(err as Error);
    }
    return new Promise<ExecuteResult>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AdapterError("enclave_timeout", `${this.vendor}: the processor did not answer in time`));
      }, this.options.executeTimeoutMs ?? 60_000);
      this.pending.set(id, { id, request, delivered: false, resolve, reject, timer });
      this.wake();
    });
  }

  async health(): Promise<AdapterHealth> {
    try {
      const p = this.live();
      return {
        ok: true,
        detail: this.simulated
          ? "MOCK Acurast runtime is polling the mailbox"
          : `processor polling the mailbox, last seen ${Math.round((Date.now() - p.lastSeen) / 1000)}s ago`,
      };
    } catch (err) {
      return { ok: false, detail: (err as Error).message };
    }
  }
}
