import {
  parseQuote,
  type AdapterHealth,
  type EnclaveIdentity,
  type ExecuteRequest,
  type ExecuteResult,
  type TeeAdapter,
} from "@umbra/protocol";

export class AdapterError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Adapter for the SIMULATED enclave in services/enclave-sim.
 *
 * Not a TEE. It exists so the relay, verifier and downstream contracts can be
 * exercised end to end without hardware. `simulated` is always true and the
 * vendor label always starts with "sim-".
 */
export class SimulatedEnclaveAdapter implements TeeAdapter {
  readonly vendor: string;
  readonly simulated = true;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(vendor: string, baseUrl: string, timeoutMs = 15_000) {
    if (!vendor.startsWith("sim-")) {
      throw new Error(`simulated adapters must use a "sim-" vendor label, got "${vendor}"`);
    }
    this.vendor = vendor;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
  }

  private async call(path: string, init?: RequestInit): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) {
      throw new AdapterError("enclave_unreachable", `${this.vendor}: ${(err as Error).message}`);
    }
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const code = typeof body?.error === "string" ? body.error : `http_${res.status}`;
      const message = typeof body?.message === "string" ? body.message : `enclave returned ${res.status}`;
      throw new AdapterError(code, `${this.vendor}: ${message}`);
    }
    return body;
  }

  async identity(workloadTag: string): Promise<EnclaveIdentity> {
    const body = (await this.call(`/v1/identity/${encodeURIComponent(workloadTag)}`)) as EnclaveIdentity;
    if (body.vendor !== this.vendor || body.simulated !== true) {
      throw new AdapterError("identity_mismatch", `${this.vendor}: enclave reported an unexpected identity`);
    }
    return body;
  }

  async execute(request: ExecuteRequest): Promise<ExecuteResult> {
    const body = (await this.call("/v1/execute", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    })) as Record<string, unknown>;
    return {
      vendor: this.vendor,
      simulated: true,
      quote: parseQuote(body.quote),
      sealedReply: typeof body.sealedReply === "string" ? body.sealedReply : null,
    };
  }

  async health(): Promise<AdapterHealth> {
    try {
      await this.call("/health");
      return { ok: true, detail: "simulated enclave reachable" };
    } catch (err) {
      return { ok: false, detail: (err as Error).message };
    }
  }
}
