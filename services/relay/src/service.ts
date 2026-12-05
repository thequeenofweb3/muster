/**
 * Relay core: executions, quote submission, the measurement registry mirror,
 * incidents and revocation monitoring.
 *
 * What the relay handles, and what it does not:
 *  - It forwards sealed inputs (opaque ciphertext addressed to an enclave key)
 *    and sealed replies (opaque ciphertext addressed to the caller's key).
 *  - It sees quotes, commitments and, for disclosed workloads, the disclosed
 *    output, all of which are public on-chain anyway.
 *  - It holds its own fee-paying key and, optionally, one pauser signer key
 *    so that revocation is one API call. With a multisig admin it holds no
 *    admin key at all: it drafts admin calls as proposals, collects the
 *    signers' signatures and pays the fee. A single-key admin (demo only) can
 *    still be configured. It never holds a key that authorizes a downstream
 *    action.
 */
import { randomUUID } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import {
  fromHex,
  parseQuote,
  verifyKeyBinding,
  verifyQuoteSignature,
  type EnclaveIdentity,
  type HardwareEvidence,
  type Quote,
  type TeeAdapter,
} from "@umbra/protocol";
import {
  ChainRejection,
  toMeasurementRecord,
  toReasonSymbol,
  type DisclosureMode,
  type MeasurementRecord,
  type VerifierClient,
} from "./chain.ts";
import {
  ProposalError,
  inspectProposal,
  signatureWeight,
  verifyProposalSignature,
  type DelegatedSigner,
  type Proposal,
} from "./multisig.ts";
import { hexOf, hexOrNull, isoOf, isoOrNull, type Db, type Row } from "./db.ts";
import type { WebhookDispatcher } from "./webhooks.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface RelayKeys {
  /** Pays for and authorizes `verify` submissions. */
  relay: Keypair;
  /**
   * Single-key registry admin (demo only). Without it, admin calls go through
   * `/v1/admin/proposals` and are signed by the admin account's signers.
   */
  admin?: Keypair;
  /**
   * The pauser account's key, or one signer of a multisig pauser account.
   * Optional: without it the revocation endpoint returns 501.
   */
  pauser?: Keypair;
}

export interface RelayDeps {
  db: Db;
  verifier: VerifierClient;
  adapters: Map<string, TeeAdapter>;
  webhooks: WebhookDispatcher;
  keys: RelayKeys;
  log?: (msg: string) => void;
}

export interface SubmissionOutcome {
  submissionId: string;
  verified: boolean;
  txHash: string | null;
  rejectionReason: string | null;
  rejectionStage: "relay" | "simulation" | "on_chain" | null;
  expiresAt: string | null;
}

export interface WorkloadInput {
  tag: string;
  description: string;
  vendor: string;
  freshnessWindowS: number;
  outputDisclosure: DisclosureMode;
}

export interface MeasurementInput {
  vendor: string;
  measurement?: string;
  issuerKey?: string;
}

export type ProposalInput = { validLedgers?: number } & (
  | { action: "register_workload"; workload: WorkloadInput }
  | { action: "register_measurement"; tag: string; measurement: MeasurementInput }
);

const TAG_RE = /^[a-zA-Z0-9_]{1,32}$/;
const toDate = (unixSeconds: number): Date => new Date(unixSeconds * 1000);

function isStellarAddress(value: string): boolean {
  return StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value);
}

export class RelayService {
  readonly startedAt = new Date();
  private readonly db: Db;
  private readonly verifier: VerifierClient;
  private readonly adapters: Map<string, TeeAdapter>;
  private readonly webhooks: WebhookDispatcher;
  private readonly keys: RelayKeys;
  private readonly log: (msg: string) => void;
  private readonly revoking = new Set<string>();
  private readonly running = new Set<Promise<void>>();
  private monitorTimer: NodeJS.Timeout | null = null;
  private monitorBusy = false;
  private lastMonitorAt: Date | null = null;
  private lastMonitorError: string | null = null;

  constructor(deps: RelayDeps) {
    this.db = deps.db;
    this.verifier = deps.verifier;
    this.adapters = deps.adapters;
    this.webhooks = deps.webhooks;
    this.keys = deps.keys;
    this.log = deps.log ?? (() => undefined);
  }

  // -------------------------------------------------------------------------
  // Workloads
  // -------------------------------------------------------------------------

  private async workloadRow(tag: string): Promise<Row> {
    if (!TAG_RE.test(tag)) throw new ApiError(400, "invalid_workload_tag", "workload tag must match [a-zA-Z0-9_]{1,32}");
    const rows = await this.db.query("SELECT * FROM workload WHERE tag = $1", [tag]);
    const row = rows[0];
    if (!row) throw new ApiError(404, "workload_not_found", `no workload with tag "${tag}"`);
    return row;
  }

  /** Validate a workload request. Returns true if the workload still has to be created on-chain. */
  private async checkWorkloadInput(input: WorkloadInput): Promise<boolean> {
    if (!TAG_RE.test(input.tag)) throw new ApiError(400, "invalid_workload_tag", "workload tag must match [a-zA-Z0-9_]{1,32}");
    if (!Number.isSafeInteger(input.freshnessWindowS) || input.freshnessWindowS <= 0) {
      throw new ApiError(400, "invalid_freshness_window", "freshness_window_s must be a positive integer");
    }
    if (input.outputDisclosure !== "disclosed" && input.outputDisclosure !== "committed_only") {
      throw new ApiError(400, "invalid_output_disclosure", "output_disclosure must be disclosed or committed_only");
    }
    const existing = await this.db.query("SELECT id, tx_hash FROM workload WHERE tag = $1", [input.tag]);
    if (existing[0]) throw new ApiError(409, "workload_exists", `workload "${input.tag}" already exists`);

    const onChain = await this.verifier.workload(input.tag);
    if (onChain === null) return true;
    if (onChain.freshnessWindowS !== input.freshnessWindowS || onChain.disclosure !== input.outputDisclosure) {
      throw new ApiError(409, "workload_conflict", "the workload exists on-chain with a different configuration");
    }
    return false;
  }

  private async mirrorWorkload(
    input: WorkloadInput,
    txHash: string | null,
  ): Promise<{ id: string; tag: string; tx_hash: string | null }> {
    const id = randomUUID();
    await this.db.query(
      `INSERT INTO workload (id, tag, description, vendor, freshness_window_s, output_disclosure, tx_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, input.tag, input.description, input.vendor, input.freshnessWindowS, input.outputDisclosure, txHash],
    );
    return { id, tag: input.tag, tx_hash: txHash };
  }

  /** Create a workload on-chain and mirror it. Idempotent if it already exists on-chain. */
  async registerWorkload(input: WorkloadInput): Promise<{ id: string; tag: string; tx_hash: string | null }> {
    let txHash: string | null = null;
    if (await this.checkWorkloadInput(input)) {
      const admin = this.requireKey("admin");
      txHash = (await this.chainCall(() =>
        this.verifier.registerWorkload(admin, input.tag, input.freshnessWindowS, input.outputDisclosure),
      )).txHash;
    }
    return this.mirrorWorkload(input, txHash);
  }

  // -------------------------------------------------------------------------
  // Measurements
  // -------------------------------------------------------------------------

  private requireKey(role: "admin" | "pauser"): Keypair {
    const key = this.keys[role];
    if (!key) {
      throw new ApiError(
        501,
        `${role}_key_not_configured`,
        role === "admin"
          ? "this relay holds no admin key: draft the call with POST /v1/admin/proposals and have the admin signers sign it"
          : "this relay holds no pauser key; revoke on-chain with a pauser signer directly",
      );
    }
    return key;
  }

  /**
   * How this relay acts as pauser: with the pauser account's own key, or as
   * one signer of a multisig pauser account with the relay paying the fee.
   */
  private async pauserAuthority(): Promise<Keypair | DelegatedSigner> {
    const key = this.requireKey("pauser");
    const { pauser } = await this.verifier.config();
    if (pauser === key.publicKey()) return key;
    return { account: pauser, signers: [key], feePayer: this.keys.relay };
  }

  /** Translate contract refusals of admin/pauser calls into 409 responses. */
  private async chainCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ChainRejection) {
        throw new ApiError(409, "chain_rejected", `the verifier refused the call: ${err.reason}`);
      }
      throw err;
    }
  }

  private adapterFor(vendor: string): TeeAdapter {
    const adapter = this.adapters.get(vendor);
    if (!adapter) throw new ApiError(400, "unknown_vendor", `no TEE adapter configured for vendor "${vendor}"`);
    return adapter;
  }

  /**
   * Register a measurement on-chain (admin key) and mirror it. The on-chain
   * effect is timelocked: the response carries `trusted_from`.
   */
  async registerMeasurement(tag: string, input: MeasurementInput): Promise<Record<string, unknown>> {
    const resolved = await this.resolveMeasurement(tag, input);
    const admin = this.requireKey("admin");
    const res = await this.chainCall(() =>
      this.verifier.registerMeasurement(admin, resolved.measurement, resolved.issuerKey, tag),
    );
    return this.mirrorMeasurement(tag, resolved, res.value, res.txHash);
  }

  /** The `(measurement, issuer key)` pair to register: given explicitly, or read from the vendor's enclave. */
  private async resolveMeasurement(
    tag: string,
    input: MeasurementInput,
  ): Promise<{ vendor: string; measurement: string; issuerKey: string; evidence?: HardwareEvidence }> {
    await this.workloadRow(tag);
    const adapter = this.adapterFor(input.vendor);
    let measurement = input.measurement?.toLowerCase();
    let issuerKey = input.issuerKey?.toLowerCase();
    let evidence: HardwareEvidence | undefined;
    if (!measurement || !issuerKey) {
      let identity: EnclaveIdentity;
      try {
        identity = await adapter.identity(tag);
      } catch (err) {
        throw new ApiError(502, "enclave_identity_unavailable", (err as Error).message);
      }
      if (!verifyKeyBinding(identity)) {
        throw new ApiError(502, "enclave_identity_invalid", "the enclave's key binding signature does not verify");
      }
      measurement = identity.measurement;
      issuerKey = identity.issuerKey;
      // Kept with the proposal so that each signer can verify it independently.
      evidence = identity.evidence;
    }
    try {
      fromHex(measurement, 32);
      fromHex(issuerKey, 32);
    } catch {
      throw new ApiError(400, "invalid_request", "measurement and issuer_key must be 32-byte hex strings");
    }
    return { vendor: adapter.vendor, measurement, issuerKey, ...(evidence ? { evidence } : {}) };
  }

  private async mirrorMeasurement(
    tag: string,
    resolved: { vendor: string; measurement: string; issuerKey: string },
    record: MeasurementRecord,
    txHash: string,
  ): Promise<Record<string, unknown>> {
    const workload = await this.workloadRow(tag);
    const adapter = this.adapterFor(resolved.vendor);
    const { measurement, issuerKey } = resolved;
    const id = randomUUID();
    await this.db.query(
      `INSERT INTO enclave_measurement
         (id, workload_id, measurement, issuer_key, vendor, simulated, registered_at, trusted_from, tx_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        id,
        workload.id,
        fromHex(measurement),
        fromHex(issuerKey),
        adapter.vendor,
        adapter.simulated,
        toDate(record.registeredAt),
        toDate(record.trustedFrom),
        txHash,
      ],
    );
    this.log(`measurement ${measurement.slice(0, 16)} registered for ${tag} (${adapter.vendor}), tx ${txHash}`);
    return {
      id,
      workload_tag: tag,
      vendor: adapter.vendor,
      simulated: adapter.simulated,
      measurement,
      issuer_key: issuerKey,
      registered_at: toDate(record.registeredAt).toISOString(),
      trusted_from: toDate(record.trustedFrom).toISOString(),
      tx_hash: txHash,
    };
  }

  // -------------------------------------------------------------------------
  // Admin proposals (multisig admin)
  // -------------------------------------------------------------------------

  private presentProposal(row: Row): Record<string, unknown> {
    const proposal = row.proposal as Proposal;
    return {
      id: row.id,
      action: row.action,
      status: row.status,
      params: row.params,
      proposal,
      signed_by: proposal.signatures.map((s) => s.publicKey),
      tx_hash: row.tx_hash ?? null,
      failure_reason: row.failure_reason ?? null,
      result: row.result ?? null,
      created_at: isoOf(row.created_at),
      submitted_at: isoOrNull(row.submitted_at),
    };
  }

  private async proposalRow(id: string): Promise<Row> {
    const rows = await this.db.query("SELECT * FROM admin_proposal WHERE id::text = $1", [id]);
    const row = rows[0];
    if (!row) throw new ApiError(404, "proposal_not_found", "no admin proposal with that id");
    return row;
  }

  /**
   * Draft an admin call for the admin account's signers to sign. The relay
   * holds no admin key; it only simulates the call to fix the nonce and
   * expiration that the signers commit to.
   */
  async createProposal(input: ProposalInput): Promise<Record<string, unknown>> {
    const { admin } = await this.verifier.config();
    const feeSource = this.keys.relay.publicKey();
    let params: Record<string, unknown>;
    let proposal: Proposal;
    if (input.action === "register_workload") {
      const w = input.workload;
      if (!(await this.checkWorkloadInput(w))) {
        throw new ApiError(409, "workload_exists", "the workload already exists on-chain; POST /v1/workloads mirrors it");
      }
      params = { ...w };
      proposal = await this.chainCall(() =>
        this.verifier.proposeRegisterWorkload(feeSource, admin, w.tag, w.freshnessWindowS, w.outputDisclosure, input.validLedgers),
      );
    } else {
      const resolved = await this.resolveMeasurement(input.tag, input.measurement);
      params = { tag: input.tag, ...resolved };
      proposal = await this.chainCall(() =>
        this.verifier.proposeRegisterMeasurement(feeSource, admin, resolved.measurement, resolved.issuerKey, input.tag, input.validLedgers),
      );
    }
    const id = randomUUID();
    const rows = await this.db.query(
      "INSERT INTO admin_proposal (id, action, params, proposal) VALUES ($1, $2, $3::jsonb, $4::jsonb) RETURNING *",
      [id, input.action, JSON.stringify(params), JSON.stringify(proposal)],
    );
    this.log(`admin proposal ${id} drafted: ${input.action} (payload ${proposal.payloadHash.slice(0, 16)})`);
    return this.presentProposal(rows[0] as Row);
  }

  async getProposal(id: string): Promise<Record<string, unknown>> {
    return this.presentProposal(await this.proposalRow(id));
  }

  /** Record one signer's signature. It must verify and come from a current signer of the admin account. */
  async addProposalSignature(
    id: string,
    input: { publicKey: string; signature: string },
  ): Promise<Record<string, unknown>> {
    const row = await this.proposalRow(id);
    if (row.status !== "open") throw new ApiError(409, "proposal_closed", `this proposal is ${String(row.status)}`);
    const proposal = row.proposal as Proposal;
    const signature = { publicKey: input.publicKey, signature: input.signature.toLowerCase() };
    if (!verifyProposalSignature(proposal, signature)) {
      throw new ApiError(400, "invalid_signature", "the signature does not verify against this proposal's payload");
    }
    const account = await this.verifier.adminSigners();
    if (signatureWeight(account, [signature.publicKey]) === 0) {
      throw new ApiError(403, "not_an_admin_signer", "that key is not a signer of the admin account");
    }
    if (!proposal.signatures.some((s) => s.publicKey === signature.publicKey)) proposal.signatures.push(signature);
    const rows = await this.db.query("UPDATE admin_proposal SET proposal = $2::jsonb WHERE id = $1 RETURNING *", [
      row.id,
      JSON.stringify(proposal),
    ]);
    return {
      ...this.presentProposal(rows[0] as Row),
      weight: signatureWeight(account, proposal.signatures.map((s) => s.publicKey)),
      threshold: account.thresholds.medium,
    };
  }

  /** Submit a proposal once its signatures reach the admin account's threshold. The relay pays the fee. */
  async submitProposal(id: string): Promise<Record<string, unknown>> {
    const row = await this.proposalRow(id);
    if (row.status === "submitted") throw new ApiError(409, "proposal_closed", "this proposal was already submitted");
    const proposal = row.proposal as Proposal;
    try {
      inspectProposal(proposal);
    } catch (err) {
      if (err instanceof ProposalError) throw new ApiError(400, "invalid_proposal", err.message);
      throw err;
    }
    const account = await this.verifier.adminSigners();
    const weight = signatureWeight(account, proposal.signatures.map((s) => s.publicKey));
    if (weight < account.thresholds.medium) {
      throw new ApiError(
        409,
        "insufficient_signatures",
        `signatures carry weight ${weight}; the admin account requires ${account.thresholds.medium}`,
      );
    }
    let res: Awaited<ReturnType<VerifierClient["submitProposal"]>>;
    try {
      res = await this.verifier.submitProposal(this.keys.relay, proposal);
    } catch (err) {
      if (!(err instanceof ChainRejection)) throw err;
      await this.db.query("UPDATE admin_proposal SET status = 'failed', failure_reason = $2, tx_hash = $3 WHERE id = $1", [
        row.id,
        err.reason,
        err.txHash,
      ]);
      throw new ApiError(409, "chain_rejected", `the verifier refused the call: ${err.reason}`);
    }
    const params = row.params as Record<string, unknown>;
    const result =
      row.action === "register_workload"
        ? await this.mirrorWorkload(params as unknown as WorkloadInput, res.txHash)
        : await this.mirrorMeasurement(
            String(params.tag),
            params as { vendor: string; measurement: string; issuerKey: string },
            toMeasurementRecord(res.value),
            res.txHash,
          );
    const rows = await this.db.query(
      `UPDATE admin_proposal SET status = 'submitted', tx_hash = $2, result = $3::jsonb, submitted_at = now()
        WHERE id = $1 RETURNING *`,
      [row.id, res.txHash, JSON.stringify(result)],
    );
    this.log(`admin proposal ${String(row.id)} submitted with weight ${weight}/${account.thresholds.medium}, tx ${res.txHash}`);
    return this.presentProposal(rows[0] as Row);
  }

  private async measurementRows(workloadId: unknown): Promise<Row[]> {
    return this.db.query(
      "SELECT * FROM enclave_measurement WHERE workload_id = $1 ORDER BY registered_at, vendor",
      [workloadId],
    );
  }

  private presentMeasurement(row: Row): Record<string, unknown> {
    const trustedFrom = isoOf(row.trusted_from);
    const revokedAt = isoOrNull(row.revoked_at);
    return {
      id: row.id,
      vendor: row.vendor,
      simulated: row.simulated,
      measurement: hexOf(row.measurement),
      issuer_key: hexOf(row.issuer_key),
      registered_at: isoOf(row.registered_at),
      trusted_from: trustedFrom,
      state: revokedAt ? "revoked" : new Date(trustedFrom) > new Date() ? "pending_timelock" : "trusted",
      tx_hash: row.tx_hash,
      revoked_at: revokedAt,
      revoke_reason: row.revoke_reason ?? null,
      revoke_tx_hash: row.revoke_tx_hash ?? null,
    };
  }

  /**
   * Enclaves a client can seal an input to: every non-revoked measurement of
   * the workload whose enclave is reachable and reports the registered
   * identity. Clients should verify `key_binding_sig` and the on-chain
   * `(measurement, issuer_key)` pair themselves rather than trust this list.
   */
  async listEnclaves(tag: string): Promise<Record<string, unknown>[]> {
    const workload = await this.workloadRow(tag);
    const out: Record<string, unknown>[] = [];
    for (const row of await this.measurementRows(workload.id)) {
      if (row.revoked_at) continue;
      const adapter = this.adapters.get(String(row.vendor));
      if (!adapter) continue;
      let identity: EnclaveIdentity;
      try {
        identity = await adapter.identity(tag);
      } catch {
        continue;
      }
      if (identity.measurement !== hexOf(row.measurement) || identity.issuerKey !== hexOf(row.issuer_key)) continue;
      out.push({
        ...this.presentMeasurement(row),
        encryption_key: identity.encryptionKey,
        key_binding_sig: identity.keyBindingSig,
        // Hardware evidence, when the enclave has any, for clients that verify it themselves.
        evidence: identity.evidence ?? null,
      });
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Executions
  // -------------------------------------------------------------------------

  /** Store a sealed input for later use as `input_ref`. */
  async storeSealedInput(tag: string, input: { measurement: string; sealed: string }): Promise<{ input_ref: string }> {
    const workload = await this.workloadRow(tag);
    this.validateSealed(input.sealed);
    const id = randomUUID();
    await this.db.query(
      "INSERT INTO sealed_input (id, workload_id, measurement, sealed) VALUES ($1, $2, $3, $4)",
      [id, workload.id, fromHex(input.measurement, 32), input.sealed],
    );
    return { input_ref: id };
  }

  private validateSealed(sealed: unknown): asserts sealed is string {
    if (typeof sealed !== "string" || sealed.length < 80 || sealed.length > 350_000 || !/^[A-Za-z0-9+/]+=*$/.test(sealed)) {
      throw new ApiError(
        400,
        "invalid_input_payload",
        "input_payload must be a base64 sealed box addressed to the enclave's encryption key; plaintext inputs are refused",
      );
    }
  }

  async createExecution(
    tag: string,
    body: {
      agentId: unknown;
      inputPayload?: unknown;
      inputRef?: unknown;
      enclaveMeasurement?: unknown;
      replyKey?: unknown;
    },
  ): Promise<{ execution_id: string; status: "pending" }> {
    const workload = await this.workloadRow(tag);
    if (workload.status !== "active") throw new ApiError(409, "workload_deprecated", "this workload is deprecated");
    if (typeof body.agentId !== "string" || !isStellarAddress(body.agentId)) {
      throw new ApiError(400, "invalid_agent_id", "agent_id must be a Stellar account (G...) or contract (C...) address");
    }

    let sealed: string;
    let measurement: string;
    if (body.inputRef !== undefined && body.inputPayload !== undefined) {
      throw new ApiError(400, "ambiguous_input", "provide exactly one of input_ref and input_payload");
    }
    if (typeof body.inputRef === "string") {
      const rows = await this.db.query(
        "SELECT sealed, measurement FROM sealed_input WHERE id::text = $1 AND workload_id = $2",
        [body.inputRef, workload.id],
      );
      const row = rows[0];
      if (!row) throw new ApiError(404, "input_ref_not_found", "no sealed input with that reference for this workload");
      sealed = String(row.sealed);
      measurement = hexOf(row.measurement);
    } else {
      this.validateSealed(body.inputPayload);
      sealed = body.inputPayload;
      if (typeof body.enclaveMeasurement !== "string") {
        throw new ApiError(400, "enclave_measurement_required", "enclave_measurement must name the enclave the input was sealed to");
      }
      try {
        measurement = fromHex(body.enclaveMeasurement, 32).toString("hex");
      } catch {
        throw new ApiError(400, "invalid_enclave_measurement", "enclave_measurement must be 32 bytes of hex");
      }
    }

    let replyKey: Buffer | null = null;
    if (body.replyKey !== undefined && body.replyKey !== null) {
      try {
        replyKey = fromHex(String(body.replyKey), 32);
      } catch {
        throw new ApiError(400, "invalid_reply_key", "reply_key must be a 32-byte X25519 public key in hex");
      }
    }
    if (workload.output_disclosure === "committed_only" && replyKey === null) {
      throw new ApiError(400, "reply_key_required", "committed-only workloads return their output sealed to reply_key");
    }

    const rows = await this.db.query(
      "SELECT * FROM enclave_measurement WHERE measurement = $1 AND workload_id = $2",
      [fromHex(measurement), workload.id],
    );
    const m = rows[0];
    if (!m) throw new ApiError(404, "measurement_not_registered", "that measurement is not registered for this workload");
    if (m.revoked_at) {
      throw new ApiError(409, "measurement_revoked", "that measurement has been revoked; seal the input to another enclave");
    }
    this.adapterFor(String(m.vendor));

    const id = randomUUID();
    await this.db.query(
      `INSERT INTO execution (id, workload_id, agent_id, measurement, vendor, simulated, sealed_input, reply_key, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')`,
      [id, workload.id, body.agentId, fromHex(measurement), m.vendor, m.simulated, sealed, replyKey],
    );
    this.schedule(id);
    return { execution_id: id, status: "pending" };
  }

  private schedule(executionId: string): void {
    const task = this.processExecution(executionId)
      .catch((err: unknown) => this.log(`execution ${executionId} crashed: ${(err as Error).message}`))
      .finally(() => this.running.delete(task));
    this.running.add(task);
  }

  /** Re-queue executions left pending by a previous process. */
  async resumePending(): Promise<number> {
    const rows = await this.db.query("SELECT id FROM execution WHERE status = 'pending'");
    for (const row of rows) this.schedule(String(row.id));
    return rows.length;
  }

  /** Wait for in-flight executions (used on shutdown and in tests). */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
  }

  private async failExecution(id: string, reason: string, submissionId: string | null = null): Promise<void> {
    await this.db.query(
      `UPDATE execution SET status = 'failed', failure_reason = $2, submission_id = $3, completed_at = now()
        WHERE id = $1`,
      [id, reason, submissionId],
    );
  }

  private async processExecution(id: string): Promise<void> {
    const rows = await this.db.query(
      `SELECT e.*, w.tag FROM execution e JOIN workload w ON w.id = e.workload_id WHERE e.id = $1`,
      [id],
    );
    const exec = rows[0];
    if (!exec || exec.status !== "pending") return;
    const tag = String(exec.tag);
    const subject = String(exec.agent_id);
    const expectedMeasurement = hexOf(exec.measurement);

    const adapter = this.adapters.get(String(exec.vendor));
    if (!adapter) return this.failExecution(id, "enclave_unavailable");

    let quote: Quote;
    let sealedReply: string | null;
    try {
      const result = await adapter.execute({
        workloadTag: tag,
        subject,
        verifierId: this.verifier.contractId,
        networkPassphrase: this.verifier.chain.networkPassphrase,
        sealedInput: String(exec.sealed_input),
        replyKey: hexOrNull(exec.reply_key),
      });
      quote = result.quote;
      sealedReply = result.sealedReply;
    } catch (err) {
      const code = (err as { code?: string }).code ?? "enclave_error";
      this.log(`execution ${id}: enclave ${adapter.vendor} failed: ${code}`);
      return this.failExecution(id, `enclave:${code}`);
    }

    await this.db.query("UPDATE execution SET attestation_quote = $2, sealed_reply = $3 WHERE id = $1", [
      id,
      JSON.stringify(quote),
      sealedReply,
    ]);

    if (quote.measurement !== expectedMeasurement || quote.subject !== subject) {
      const outcome = await this.recordRejection(exec.workload_id, tag, quote, "quote_mismatch", "relay", null, id);
      return this.failExecution(id, "quote_mismatch", outcome.submissionId);
    }

    const outcome = await this.submitQuoteForWorkload(exec.workload_id, tag, quote, id);
    if (outcome.verified) {
      await this.db.query(
        `UPDATE execution SET status = 'attested', submission_id = $2, expires_at = $3, completed_at = now()
          WHERE id = $1`,
        [id, outcome.submissionId, outcome.expiresAt],
      );
    } else {
      await this.failExecution(id, outcome.rejectionReason ?? "rejected", outcome.submissionId);
    }
  }

  async getExecution(id: string): Promise<Record<string, unknown>> {
    const rows = await this.db.query(
      `SELECT e.*, w.tag, s.relay_tx_hash, s.rejection_reason
         FROM execution e
         JOIN workload w ON w.id = e.workload_id
         LEFT JOIN attestation_submission s ON s.id = e.submission_id
        WHERE e.id::text = $1`,
      [id],
    );
    const e = rows[0];
    if (!e) throw new ApiError(404, "execution_not_found", "no execution with that id");
    const quote = (typeof e.attestation_quote === "string" ? JSON.parse(e.attestation_quote) : e.attestation_quote) as
      | Quote
      | null;
    return {
      execution_id: e.id,
      workload_tag: e.tag,
      agent_id: e.agent_id,
      status: e.status,
      vendor: e.vendor,
      simulated: e.simulated,
      attestation_quote: quote ?? undefined,
      output_disclosed: quote?.outputDisclosed ?? undefined,
      sealed_reply: e.sealed_reply ?? undefined,
      verify_tx_hash: e.relay_tx_hash ?? undefined,
      expires_at: isoOrNull(e.expires_at) ?? undefined,
      failure_reason: e.failure_reason ?? undefined,
      created_at: isoOf(e.created_at),
      completed_at: isoOrNull(e.completed_at) ?? undefined,
    };
  }

  // -------------------------------------------------------------------------
  // Quote submission
  // -------------------------------------------------------------------------

  /** Relay a quote produced elsewhere. The chain, not the relay, decides. */
  async submitQuote(tag: string, rawQuote: unknown): Promise<SubmissionOutcome> {
    const workload = await this.workloadRow(tag);
    let quote: Quote;
    try {
      quote = parseQuote(rawQuote);
    } catch (err) {
      throw new ApiError(400, "invalid_quote", (err as Error).message);
    }
    return this.submitQuoteForWorkload(workload.id, tag, quote, null);
  }

  private async insertSubmission(
    workloadId: unknown,
    quote: Quote,
    verified: boolean,
    txHash: string | null,
    rejectionReason: string | null,
  ): Promise<string> {
    const id = randomUUID();
    await this.db.query(
      `INSERT INTO attestation_submission
         (id, workload_id, subject_address, measurement, nonce, ts, output_commitment, output_disclosed,
          relay_tx_hash, verified, rejection_reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        id,
        workloadId,
        quote.subject,
        fromHex(quote.measurement),
        fromHex(quote.nonce),
        toDate(quote.ts),
        fromHex(quote.outputCommitment),
        quote.outputDisclosed === null ? null : fromHex(quote.outputDisclosed),
        txHash,
        verified,
        rejectionReason,
      ],
    );
    return id;
  }

  private async recordRejection(
    workloadId: unknown,
    tag: string,
    quote: Quote,
    reason: string,
    stage: "relay" | "simulation" | "on_chain",
    txHash: string | null,
    executionId: string | null,
  ): Promise<SubmissionOutcome> {
    const submissionId = await this.insertSubmission(workloadId, quote, false, txHash, reason);
    this.log(`attestation rejected (${stage}): ${reason} workload=${tag} measurement=${quote.measurement.slice(0, 16)}`);
    await this.webhooks.emit("attestation.rejected", {
      submission_id: submissionId,
      execution_id: executionId,
      workload_tag: tag,
      subject: quote.subject,
      measurement: quote.measurement,
      nonce: quote.nonce,
      rejection_reason: reason,
      rejection_stage: stage,
      tx_hash: txHash,
    });
    return { submissionId, verified: false, txHash, rejectionReason: reason, rejectionStage: stage, expiresAt: null };
  }

  private async submitQuoteForWorkload(
    workloadId: unknown,
    tag: string,
    quote: Quote,
    executionId: string | null,
  ): Promise<SubmissionOutcome> {
    // Cheap local pre-check against the mirrored issuer key. The on-chain
    // check is authoritative; this only avoids paying for an obviously bad quote.
    const known = await this.db.query("SELECT issuer_key FROM enclave_measurement WHERE measurement = $1", [
      fromHex(quote.measurement),
    ]);
    const issuerKey = known[0] ? hexOf(known[0].issuer_key) : null;
    const ctx = {
      networkPassphrase: this.verifier.chain.networkPassphrase,
      verifierId: this.verifier.contractId,
      workloadTag: tag,
    };
    if (issuerKey !== null && !verifyQuoteSignature(issuerKey, ctx, quote)) {
      return this.recordRejection(workloadId, tag, quote, "InvalidIssuerSignature", "relay", null, executionId);
    }

    try {
      const res = await this.verifier.verify(this.keys.relay, tag, quote);
      const expiresAt = toDate(res.value.expiresAt).toISOString();
      const submissionId = await this.insertSubmission(workloadId, quote, true, res.txHash, null);
      this.log(`attestation verified workload=${tag} subject=${quote.subject} tx=${res.txHash}`);
      await this.webhooks.emit("attestation.verified", {
        submission_id: submissionId,
        execution_id: executionId,
        workload_tag: tag,
        subject: quote.subject,
        measurement: quote.measurement,
        nonce: quote.nonce,
        output_commitment: quote.outputCommitment,
        output_disclosed: quote.outputDisclosed,
        tx_hash: res.txHash,
        expires_at: expiresAt,
      });
      return { submissionId, verified: true, txHash: res.txHash, rejectionReason: null, rejectionStage: null, expiresAt };
    } catch (err) {
      if (err instanceof ChainRejection) {
        return this.recordRejection(workloadId, tag, quote, err.reason, err.stage, err.txHash, executionId);
      }
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Revocation and incidents
  // -------------------------------------------------------------------------

  private presentIncident(row: Row): Record<string, unknown> {
    return {
      id: row.id,
      measurement_id: row.measurement_id,
      detected_at: isoOf(row.detected_at),
      source: row.source,
      description: row.description,
      revoked: row.revoked,
      revoked_at: isoOrNull(row.revoked_at),
      customer_comms_sent_at: isoOrNull(row.customer_comms_sent_at),
      closed_at: isoOrNull(row.closed_at),
      resolution: row.resolution ?? null,
    };
  }

  /**
   * Revoke a measurement: open an incident, revoke on-chain with the pauser
   * key (immediate effect), mirror the result, notify.
   */
  async revokeMeasurement(
    tag: string,
    measurementId: string,
    input: { reason: string; description?: string; source?: string },
  ): Promise<Record<string, unknown>> {
    const workload = await this.workloadRow(tag);
    const rows = await this.db.query(
      "SELECT * FROM enclave_measurement WHERE id::text = $1 AND workload_id = $2",
      [measurementId, workload.id],
    );
    const row = rows[0];
    if (!row) throw new ApiError(404, "measurement_not_found", "no such measurement for this workload");
    if (row.revoked_at) throw new ApiError(409, "already_revoked", "this measurement is already revoked");
    const pauser = await this.pauserAuthority();
    const measurement = hexOf(row.measurement);
    const id = String(row.id);
    if (this.revoking.has(id)) throw new ApiError(409, "revocation_in_progress", "a revocation is already in progress");
    this.revoking.add(id);
    try {
      const incidentId = randomUUID();
      const detectedAt = new Date();
      const description = input.description ?? `measurement revoked: ${input.reason}`;
      await this.db.query(
        `INSERT INTO incident_log (id, measurement_id, detected_at, source, description, revoked)
         VALUES ($1, $2, $3, $4, $5, false)`,
        [incidentId, id, detectedAt, input.source ?? "operator", description],
      );
      await this.webhooks.emit("incident.opened", {
        incident_id: incidentId,
        workload_tag: tag,
        measurement_id: id,
        measurement,
        vendor: row.vendor,
        source: input.source ?? "operator",
        description,
        detected_at: detectedAt.toISOString(),
      });

      const reason = toReasonSymbol(input.reason);
      const res = await this.chainCall(() => this.verifier.revokeMeasurement(pauser, measurement, reason));
      const record = await this.verifier.measurement(measurement);
      const revokedAt = toDate(record?.revokedAt ?? Math.floor(Date.now() / 1000));
      await this.db.query(
        "UPDATE enclave_measurement SET revoked_at = $2, revoke_reason = $3, revoke_tx_hash = $4 WHERE id = $1",
        [id, revokedAt, reason, res.txHash],
      );
      await this.db.query("UPDATE incident_log SET revoked = true, revoked_at = $2 WHERE id = $1", [incidentId, revokedAt]);
      this.log(`measurement ${measurement.slice(0, 16)} REVOKED (${reason}), tx ${res.txHash}`);
      await this.webhooks.emit("measurement.revoked", {
        incident_id: incidentId,
        workload_tag: tag,
        measurement_id: id,
        measurement,
        vendor: row.vendor,
        reason,
        revoked_at: revokedAt.toISOString(),
        tx_hash: res.txHash,
      });
      return {
        incident_id: incidentId,
        measurement_id: id,
        measurement,
        reason,
        revoked_at: revokedAt.toISOString(),
        revoke_tx_hash: res.txHash,
        time_to_contain_ms: revokedAt.getTime() - detectedAt.getTime(),
      };
    } finally {
      this.revoking.delete(id);
    }
  }

  async closeIncident(
    incidentId: string,
    input: { customerCommsSent: boolean; resolution: string },
  ): Promise<Record<string, unknown>> {
    const rows = await this.db.query("SELECT * FROM incident_log WHERE id::text = $1", [incidentId]);
    const row = rows[0];
    if (!row) throw new ApiError(404, "incident_not_found", "no incident with that id");
    if (row.closed_at) throw new ApiError(409, "incident_closed", "this incident is already closed");
    const updated = await this.db.query(
      `UPDATE incident_log
          SET closed_at = now(), resolution = $2,
              customer_comms_sent_at = CASE WHEN $3 AND customer_comms_sent_at IS NULL THEN now()
                                            ELSE customer_comms_sent_at END
        WHERE id = $1 RETURNING *`,
      [row.id, input.resolution, input.customerCommsSent],
    );
    const incident = this.presentIncident(updated[0] as Row);
    await this.webhooks.emit("incident.closed", { incident_id: incident.id, ...incident });
    return incident;
  }

  async listIncidents(): Promise<Record<string, unknown>[]> {
    const rows = await this.db.query("SELECT * FROM incident_log ORDER BY detected_at DESC");
    return rows.map((r) => this.presentIncident(r));
  }

  /**
   * One pass of revocation monitoring: compare every measurement the relay
   * believes is live with the on-chain registry. A revocation the relay did
   * not perform itself (e.g. the pauser acted directly) opens an incident.
   */
  async monitorOnce(): Promise<number> {
    const rows = await this.db.query(
      `SELECT m.*, w.tag FROM enclave_measurement m JOIN workload w ON w.id = m.workload_id
        WHERE m.revoked_at IS NULL`,
    );
    // Registry reads are independent, so they run concurrently; the slow part
    // of a pass is the RPC round trips.
    const checked = await Promise.all(
      rows.map(async (row) => {
        const record = await this.verifier.measurement(hexOf(row.measurement));
        if (record && record.revokedAt !== null) {
          return { row, revokedAt: record.revokedAt, reason: record.revokeReason };
        }
        if (await this.verifier.issuerRevoked(hexOf(row.issuer_key))) {
          return { row, revokedAt: Math.floor(Date.now() / 1000), reason: "issuer_key_revoked" };
        }
        return null;
      }),
    );
    let found = 0;
    for (const hit of checked) {
      if (hit === null) continue;
      const { row, revokedAt, reason } = hit;
      const id = String(row.id);
      // Skip revocations the relay is performing itself right now.
      if (this.revoking.has(id)) continue;
      const measurement = hexOf(row.measurement);
      const when = toDate(revokedAt);
      const updated = await this.db.query(
        "UPDATE enclave_measurement SET revoked_at = $2, revoke_reason = $3 WHERE id = $1 AND revoked_at IS NULL RETURNING id",
        [id, when, reason],
      );
      if (updated.length === 0) continue;
      found++;
      const incidentId = randomUUID();
      const detectedAt = new Date();
      const description = `on-chain revocation detected by the relay monitor (reason: ${reason ?? "unknown"})`;
      await this.db.query(
        `INSERT INTO incident_log (id, measurement_id, detected_at, source, description, revoked, revoked_at)
         VALUES ($1, $2, $3, 'chain_monitor', $4, true, $5)`,
        [incidentId, id, detectedAt, description, when],
      );
      this.log(`monitor: measurement ${measurement.slice(0, 16)} was revoked on-chain (${reason})`);
      const common = { incident_id: incidentId, workload_tag: row.tag, measurement_id: id, measurement, vendor: row.vendor };
      await this.webhooks.emit("incident.opened", {
        ...common,
        source: "chain_monitor",
        description,
        detected_at: detectedAt.toISOString(),
      });
      await this.webhooks.emit("measurement.revoked", {
        ...common,
        reason,
        revoked_at: when.toISOString(),
        tx_hash: null,
      });
    }
    this.lastMonitorAt = new Date();
    return found;
  }

  startMonitor(intervalMs: number): void {
    if (this.monitorTimer) return;
    this.monitorTimer = setInterval(() => {
      if (this.monitorBusy) return;
      this.monitorBusy = true;
      this.monitorOnce()
        .then(() => {
          this.lastMonitorError = null;
        })
        .catch((err: unknown) => {
          this.lastMonitorError = (err as Error).message;
          this.log(`monitor pass failed: ${this.lastMonitorError}`);
        })
        .finally(() => {
          this.monitorBusy = false;
        });
    }, intervalMs);
    this.monitorTimer.unref();
  }

  stopMonitor(): void {
    if (this.monitorTimer) clearInterval(this.monitorTimer);
    this.monitorTimer = null;
  }

  // -------------------------------------------------------------------------
  // Status
  // -------------------------------------------------------------------------

  async workloadStatus(tag: string): Promise<Record<string, unknown>> {
    const workload = await this.workloadRow(tag);
    const measurements = (await this.measurementRows(workload.id)).map((r) => this.presentMeasurement(r));

    const vendors = [...new Set(measurements.filter((m) => m.state !== "revoked").map((m) => String(m.vendor)))];
    const enclaves = await Promise.all(
      vendors.map(async (vendor) => {
        const adapter = this.adapters.get(vendor);
        const health = adapter ? await adapter.health() : { ok: false, detail: "no adapter configured" };
        return { vendor, simulated: adapter?.simulated ?? null, ok: health.ok, detail: health.detail };
      }),
    );

    const counts = await this.db.query(
      `SELECT count(*) FILTER (WHERE verified) AS verified,
              count(*) FILTER (WHERE NOT verified) AS rejected,
              max(submitted_at) FILTER (WHERE verified) AS last_verified_at
         FROM attestation_submission
        WHERE workload_id = $1 AND submitted_at > now() - interval '24 hours'`,
      [workload.id],
    );
    const c = counts[0] ?? {};
    const verified = Number(c.verified ?? 0);
    const rejected = Number(c.rejected ?? 0);

    return {
      workload: {
        tag: workload.tag,
        description: workload.description,
        vendor: workload.vendor,
        freshness_window_s: workload.freshness_window_s,
        output_disclosure: workload.output_disclosure,
        status: workload.status,
        tx_hash: workload.tx_hash ?? null,
      },
      verifier_contract: this.verifier.contractId,
      measurements,
      revocation_history: measurements
        .filter((m) => m.state === "revoked")
        .map((m) => ({
          measurement_id: m.id,
          measurement: m.measurement,
          vendor: m.vendor,
          revoked_at: m.revoked_at,
          reason: m.revoke_reason,
          revoke_tx_hash: m.revoke_tx_hash,
        })),
      uptime: {
        relay_started_at: this.startedAt.toISOString(),
        relay_uptime_s: Math.floor((Date.now() - this.startedAt.getTime()) / 1000),
        enclaves,
        trusted_measurements: measurements.filter((m) => m.state === "trusted").length,
        attestations_24h: {
          verified,
          rejected,
          verified_ratio: verified + rejected === 0 ? null : verified / (verified + rejected),
          last_verified_at: isoOrNull(c.last_verified_at),
        },
        revocation_monitor: {
          last_pass_at: this.lastMonitorAt?.toISOString() ?? null,
          last_error: this.lastMonitorError,
        },
      },
    };
  }
}
