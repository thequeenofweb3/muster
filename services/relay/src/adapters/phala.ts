import {
  EvidenceError,
  checkTdxEvidence,
  parseQuote,
  sha256,
  toHex,
  verifyKeyBinding,
  type AdapterHealth,
  type EnclaveIdentity,
  type ExecuteRequest,
  type ExecuteResult,
  type TdxEvidenceCheck,
  type TeeAdapter,
} from "@umbra/protocol";
import { AdapterError } from "./simulated.ts";
import { verifyTdxQuote, type TdxQuoteVerdict, type TdxVerifyOptions } from "./tdx-verify.ts";

export interface PhalaAdapterOptions {
  /** Base URL of the Umbra enclave app (services/enclave-app) inside the dstack CVM. */
  appUrl: string;
  /**
   * `hardware`: the app runs in a real TDX confidential VM; its quote must
   * verify against Intel's root with an accepted TCB status.
   * `simulator`: the app runs against the dstack simulator, whose canned quote
   * cannot verify; the adapter is then labelled `sim-phala` and `simulated`.
   */
  mode: "hardware" | "simulator";
  pccsUrl?: string;
  acceptedTcb?: string[];
  timeoutMs?: number;
  /** Replaces the DCAP verifier. For tests. */
  verifyQuote?: (quoteHex: string, options: TdxVerifyOptions) => Promise<TdxQuoteVerdict>;
}

/** What the adapter established about an identity, for operators and governance tooling. */
export interface PhalaAttestation extends TdxEvidenceCheck {
  /** Null in simulator mode: no signature was verified. */
  dcap: TdxQuoteVerdict | null;
}

/**
 * Adapter for a workload hosted on Phala Cloud / dstack (Intel TDX).
 *
 * The enclave app serves the same HTTP routes as the simulator, and its
 * identity additionally carries a TDX quote. `identity()` refuses to return an
 * identity unless the quote binds the issuer and encryption keys, its event
 * log replays to the quoted registers, the registers give the claimed
 * measurement and, in hardware mode, the quote verifies under Intel's root.
 *
 * Exercised against the dstack simulator (simulator mode) only. Hardware mode
 * has never seen a quote from this app on real TDX hardware.
 */
export class PhalaAdapter implements TeeAdapter {
  readonly vendor: string;
  readonly simulated: boolean;
  private readonly options: PhalaAdapterOptions;
  private readonly baseUrl: string;
  private readonly verified = new Map<string, TdxQuoteVerdict>();

  constructor(options: PhalaAdapterOptions) {
    this.options = options;
    this.simulated = options.mode === "simulator";
    this.vendor = this.simulated ? "sim-phala" : "phala";
    this.baseUrl = options.appUrl.replace(/\/+$/, "");
  }

  private async call(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, { ...init, signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000) });
    } catch (err) {
      throw new AdapterError("enclave_unreachable", `${this.vendor}: ${(err as Error).message}`);
    }
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || body === null) {
      const code = typeof body?.error === "string" ? body.error : `http_${res.status}`;
      const message = typeof body?.message === "string" ? body.message : `enclave app returned ${res.status}`;
      throw new AdapterError(code, `${this.vendor}: ${message}`);
    }
    return body;
  }

  /** Fetch the identity for `workloadTag` and everything that was checked about it. */
  async attest(workloadTag: string): Promise<{ identity: EnclaveIdentity; attestation: PhalaAttestation }> {
    const identity = (await this.call(`/v1/identity/${encodeURIComponent(workloadTag)}`)) as unknown as EnclaveIdentity;
    const refuse = (message: string): never => {
      throw new AdapterError("evidence_rejected", `${this.vendor}: ${message}`);
    };
    if (identity.vendor !== this.vendor || identity.simulated !== this.simulated) {
      refuse(`the app identifies as ${String(identity.vendor)} (simulated=${String(identity.simulated)}), which this adapter does not accept`);
    }
    if (identity.workloadTag !== workloadTag) refuse("the app answered for a different workload");
    const evidence = identity.evidence;
    if (evidence?.kind !== "tdx-dstack") return refuse("the identity carries no TDX evidence");
    try {
      if (!verifyKeyBinding(identity)) refuse("the key binding signature does not verify");
      const check = checkTdxEvidence(identity, evidence);
      let dcap: TdxQuoteVerdict | null = null;
      if (!this.simulated) {
        const key = toHex(sha256(Buffer.from(evidence.quote, "hex")));
        dcap = this.verified.get(key) ?? null;
        if (dcap === null) {
          dcap = await (this.options.verifyQuote ?? verifyTdxQuote)(evidence.quote, {
            pccsUrl: this.options.pccsUrl,
            acceptedTcb: this.options.acceptedTcb,
          });
          this.verified.set(key, dcap);
        }
      }
      return { identity: { ...identity, simulated: this.simulated }, attestation: { ...check, dcap } };
    } catch (err) {
      if (err instanceof EvidenceError || err instanceof Error && err.message === "invalid hex string") refuse(err.message);
      throw err;
    }
  }

  async identity(workloadTag: string): Promise<EnclaveIdentity> {
    return (await this.attest(workloadTag)).identity;
  }

  async execute(request: ExecuteRequest): Promise<ExecuteResult> {
    const body = await this.call("/v1/execute", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    return {
      vendor: this.vendor,
      simulated: this.simulated,
      quote: parseQuote(body.quote),
      sealedReply: typeof body.sealedReply === "string" ? body.sealedReply : null,
    };
  }

  async health(): Promise<AdapterHealth> {
    try {
      const body = await this.call("/health");
      if (body.vendor !== this.vendor) return { ok: false, detail: `app identifies as ${String(body.vendor)}, expected ${this.vendor}` };
      return {
        ok: true,
        detail: this.simulated ? "enclave app on the dstack SIMULATOR reachable" : "enclave app reachable; quotes are verified per identity",
      };
    } catch (err) {
      return { ok: false, detail: (err as Error).message };
    }
  }
}
