/**
 * What an agent operator's client does: pick an enclave, check that its
 * encryption key is vouched for by an issuer key that is registered on-chain,
 * seal the input to it, and ask the relay to run the workload.
 */
import {
  fromHex,
  generateX25519,
  hiddenCommitment,
  open,
  seal,
  sealContext,
  toHex,
  verifyKeyBinding,
  type EnclaveIdentity,
  type Quote,
  type X25519KeyPair,
} from "@umbra/protocol";
import type { VerifierClient } from "@umbra/relay";

export interface EnclaveListing {
  id: string;
  vendor: string;
  simulated: boolean;
  measurement: string;
  issuer_key: string;
  encryption_key: string;
  key_binding_sig: string;
  state: string;
  trusted_from: string;
}

export interface ExecutionView {
  execution_id: string;
  status: "pending" | "attested" | "failed";
  vendor: string;
  simulated: boolean;
  attestation_quote?: Quote;
  output_disclosed?: string;
  sealed_reply?: string;
  verify_tx_hash?: string;
  expires_at?: string;
  failure_reason?: string;
}

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(`${status} ${code}: ${message}`);
    this.status = status;
    this.code = code;
  }
}

export class RelayHttp {
  readonly baseUrl: string;
  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  async call<T>(method: string, path: string, token: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(300_000),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new HttpError(res.status, String(json.error ?? "error"), String(json.message ?? ""));
    return json as T;
  }
}

export class UmbraClient {
  private readonly http: RelayHttp;
  private readonly token: string;
  private readonly verifier: VerifierClient;

  constructor(http: RelayHttp, token: string, verifier: VerifierClient) {
    this.http = http;
    this.token = token;
    this.verifier = verifier;
  }

  /**
   * Fetch the enclave for `vendor` and verify it independently of the relay:
   * the key binding signature must verify, and the (measurement, issuer key)
   * pair must be the one registered in the on-chain registry and not revoked.
   */
  async enclave(tag: string, vendor: string): Promise<EnclaveListing> {
    const { enclaves } = await this.http.call<{ enclaves: EnclaveListing[] }>(
      "GET",
      `/v1/workloads/${tag}/enclaves`,
      this.token,
    );
    const e = enclaves.find((x) => x.vendor === vendor);
    if (!e) throw new Error(`relay lists no live enclave for ${tag} from ${vendor}`);
    const identity: EnclaveIdentity = {
      vendor: e.vendor,
      simulated: e.simulated,
      workloadTag: tag,
      measurement: e.measurement,
      issuerKey: e.issuer_key,
      encryptionKey: e.encryption_key,
      keyBindingSig: e.key_binding_sig,
    };
    if (!verifyKeyBinding(identity)) throw new Error("enclave key binding signature is invalid");
    const record = await this.verifier.measurement(e.measurement);
    if (!record || record.issuerKey !== e.issuer_key || record.workloadTag !== tag) {
      throw new Error("enclave identity does not match the on-chain registry");
    }
    if (record.revokedAt !== null) throw new Error("enclave measurement is revoked on-chain");
    return e;
  }

  sealInput(tag: string, subject: string, enclave: EnclaveListing, input: unknown): string {
    return seal(
      fromHex(enclave.encryption_key, 32),
      Buffer.from(JSON.stringify(input), "utf8"),
      sealContext("input", tag, subject),
    );
  }

  async execute(
    tag: string,
    subject: string,
    enclave: EnclaveListing,
    input: unknown,
    replyKey?: X25519KeyPair,
  ): Promise<string> {
    const res = await this.http.call<{ execution_id: string }>("POST", `/v1/workloads/${tag}/execute`, this.token, {
      agent_id: subject,
      input_payload: this.sealInput(tag, subject, enclave, input),
      enclave_measurement: enclave.measurement,
      reply_key: replyKey ? toHex(replyKey.publicKey) : undefined,
    });
    return res.execution_id;
  }

  async wait(executionId: string, timeoutMs = 240_000): Promise<ExecutionView> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const view = await this.http.call<ExecutionView>("GET", `/v1/executions/${executionId}`, this.token);
      if (view.status !== "pending") return view;
      if (Date.now() > deadline) throw new Error(`execution ${executionId} still pending`);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  async run(
    tag: string,
    subject: string,
    vendor: string,
    input: unknown,
    replyKey?: X25519KeyPair,
  ): Promise<ExecutionView> {
    const enclave = await this.enclave(tag, vendor);
    return this.wait(await this.execute(tag, subject, enclave, input, replyKey));
  }
}

/** Open a committed-only workload's sealed reply and check it against the quote. */
export function openReply(
  replyKey: X25519KeyPair,
  tag: string,
  subject: string,
  view: ExecutionView,
): { salt: string; output: string; commitmentMatches: boolean } {
  if (!view.sealed_reply || !view.attestation_quote) throw new Error("execution has no sealed reply");
  const plain = open(replyKey, view.sealed_reply, sealContext("reply", tag, subject));
  const { salt, output } = JSON.parse(plain.toString("utf8")) as { salt: string; output: string };
  const commitment = toHex(hiddenCommitment(fromHex(salt, 32), fromHex(output)));
  return { salt, output, commitmentMatches: commitment === view.attestation_quote.outputCommitment };
}

export { generateX25519 };
