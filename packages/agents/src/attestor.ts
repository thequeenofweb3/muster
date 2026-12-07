/**
 * Getting an execution attestation for an agent's own work (ADR-0002).
 *
 * An `ExecutionAttestor` runs an Umbra workload on the agent's behalf and
 * returns the output the on-chain verifier accepted. `RelayAttestor` does it
 * through an Umbra relay: it picks the enclave, checks the enclave's key
 * binding and that its measurement is registered and unrevoked on the
 * verifier (so it does not have to trust the relay), seals the input to the
 * enclave, asks the relay to execute, and waits for the relay to submit the
 * quote to the verifier.
 *
 * SIMULATED: the enclaves behind this are ordinary processes (gate G-TEE).
 * An attestation proves which registered code signed the result. It does not
 * prove hardware isolation, and the sealed input is not confidential from
 * the host. Every result carries `simulated` so callers cannot drop that.
 */
import { fromHex, seal, sealContext, toHex, verifyKeyBinding, type EnclaveIdentity } from '@umbra/protocol';
import { verifierCalls, type Chain } from '@muster/sdk';

export interface AttestationResult {
  workloadTag: string;
  /** The output the verifier accepted, hex. Disclosed workloads only. */
  outputDisclosed: string;
  outputCommitment: string;
  measurement: string;
  /** Transaction in which the verifier accepted the quote, when the relay reports it. */
  verifyTxHash?: string;
  /** True for every enclave that exists today. */
  simulated: boolean;
}

export interface ExecutionAttestor {
  /** Run `workloadTag` on `input` as `subject` and return what the verifier accepted. */
  attest(workloadTag: string, subject: string, input: unknown): Promise<AttestationResult>;
}

interface EnclaveListing {
  vendor: string;
  simulated: boolean;
  measurement: string;
  issuer_key: string;
  encryption_key: string;
  key_binding_sig: string;
}

interface ExecutionView {
  status: 'pending' | 'attested' | 'failed';
  simulated: boolean;
  attestation_quote?: { outputCommitment: string; outputDisclosed: string | null; measurement: string };
  verify_tx_hash?: string;
  failure_reason?: string;
}

export interface RelayAttestorConfig {
  relayUrl: string;
  /** Bearer token for the relay. A role token; never logged. */
  token: string;
  /** Enclave vendor to use, e.g. `sim-dstack`. */
  vendor: string;
  /** The Umbra verifier the enclave's measurement must be registered on. */
  verifierId: string;
  chain: Chain;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class RelayAttestor implements ExecutionAttestor {
  readonly cfg: RelayAttestorConfig;

  constructor(cfg: RelayAttestorConfig) {
    this.cfg = cfg;
  }

  async #call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const f = this.cfg.fetchImpl ?? fetch;
    const res = await f(`${this.cfg.relayUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.cfg.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(`relay ${method} ${path}: ${res.status} ${String(json.error ?? 'error')}: ${String(json.message ?? '')}`);
    return json as T;
  }

  /** The enclave for this vendor, verified independently of the relay. */
  async enclave(tag: string): Promise<EnclaveListing> {
    const { enclaves } = await this.#call<{ enclaves: EnclaveListing[] }>('GET', `/v1/workloads/${tag}/enclaves`);
    const e = enclaves.find((x) => x.vendor === this.cfg.vendor);
    if (!e) throw new Error(`the relay lists no live ${this.cfg.vendor} enclave for ${tag}`);
    const identity: EnclaveIdentity = {
      vendor: e.vendor,
      simulated: e.simulated,
      workloadTag: tag,
      measurement: e.measurement,
      issuerKey: e.issuer_key,
      encryptionKey: e.encryption_key,
      keyBindingSig: e.key_binding_sig,
    };
    if (!verifyKeyBinding(identity)) throw new Error('the enclave key binding signature is invalid');
    const record = await this.cfg.chain.read<Record<string, any> | null>(verifierCalls(this.cfg.verifierId).measurement(e.measurement));
    if (!record || toHex(record.issuer_key) !== e.issuer_key || String(record.workload_tag) !== tag) {
      throw new Error('the enclave identity does not match the on-chain registry');
    }
    if (record.revoked_at != null) throw new Error('the enclave measurement is revoked on-chain');
    return e;
  }

  async attest(workloadTag: string, subject: string, input: unknown): Promise<AttestationResult> {
    const enclave = await this.enclave(workloadTag);
    const sealed = seal(
      fromHex(enclave.encryption_key, 32),
      Buffer.from(JSON.stringify(input), 'utf8'),
      sealContext('input', workloadTag, subject),
    );
    const { execution_id } = await this.#call<{ execution_id: string }>('POST', `/v1/workloads/${workloadTag}/execute`, {
      agent_id: subject,
      input_payload: sealed,
      enclave_measurement: enclave.measurement,
    });
    const deadline = Date.now() + (this.cfg.timeoutMs ?? 240_000);
    for (;;) {
      const view = await this.#call<ExecutionView>('GET', `/v1/executions/${execution_id}`);
      if (view.status === 'failed') throw new Error(`the attestation was rejected: ${view.failure_reason ?? 'unknown reason'}`);
      if (view.status === 'attested') {
        const q = view.attestation_quote;
        if (!q || q.outputDisclosed == null) throw new Error('the relay returned no disclosed output');
        return {
          workloadTag,
          outputDisclosed: q.outputDisclosed,
          outputCommitment: q.outputCommitment,
          measurement: q.measurement,
          verifyTxHash: view.verify_tx_hash,
          simulated: Boolean(view.simulated),
        };
      }
      if (Date.now() > deadline) throw new Error(`execution ${execution_id} still pending`);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}
