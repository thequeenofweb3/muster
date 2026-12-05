/**
 * Soroban client for the AttestationVerifier and the example downstream
 * contracts. Used by the relay and by the deploy / e2e scripts.
 */
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  rpc,
  scValToNative,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { fromHex, toHex, withRetry, type Quote } from "@umbra/protocol";
import {
  accountSigners,
  invokeAs,
  prepareProposal,
  proposeCall,
  type AccountSigners,
  type DelegatedSigner,
  type Proposal,
} from "./multisig.ts";

/** Error codes of `verifier_interface::Error`. */
export const VERIFIER_ERRORS: Record<number, string> = {
  1: "NotAdmin",
  2: "NotPauser",
  3: "WorkloadNotFound",
  4: "WorkloadExists",
  5: "InvalidWindow",
  6: "WindowExtension",
  7: "MeasurementExists",
  8: "MeasurementNotFound",
  9: "MeasurementRevoked",
  10: "MeasurementPending",
  11: "IssuerRevoked",
  12: "WorkloadMismatch",
  13: "QuoteStale",
  14: "QuoteFromFuture",
  15: "NonceReplayed",
  16: "DisclosureMismatch",
  17: "CommitmentMismatch",
  18: "Superseded",
  19: "AlreadyRevoked",
  20: "OutputTooLarge",
  21: "NoAttestation",
  22: "AttestationExpired",
};

/** The contract (or host) refused the call, at simulation or on-chain. */
export class ChainRejection extends Error {
  /** "simulation" = refused at preflight, nothing was submitted. */
  readonly stage: "simulation" | "on_chain";
  /** Contract error code, if the contract returned one. */
  readonly code: number | null;
  /** Symbolic reason: a contract error name, or "HostError" (e.g. a bad signature). */
  readonly reason: string;
  /** Hash of the failed transaction, when it reached the ledger. */
  readonly txHash: string | null;

  constructor(
    stage: "simulation" | "on_chain",
    code: number | null,
    reason: string,
    txHash: string | null,
    detail: string,
  ) {
    super(`${stage} rejection: ${reason}${txHash ? ` (tx ${txHash})` : ""}: ${detail}`);
    this.stage = stage;
    this.code = code;
    this.reason = reason;
    this.txHash = txHash;
  }
}

export interface InvokeResult<T = unknown> {
  txHash: string;
  ledger: number;
  value: T;
}

export interface PreparedInvoke {
  tx: Transaction;
  errorNames: Record<number, string>;
}

export interface ChainOptions {
  rpcUrl: string;
  networkPassphrase: string;
  /** Seconds a built transaction stays valid. */
  txTimeoutS?: number;
  pollIntervalMs?: number;
}

function reasonFor(code: number | null, names: Record<number, string>): string {
  if (code === null) return "HostError";
  return names[code] ?? `ContractError#${code}`;
}

/**
 * Contract error code of a failed simulation. Only the first line names the
 * error the call ended with; the diagnostic events below it can mention other
 * contracts' codes (the built-in account contract's, when authentication fails).
 */
function contractErrorCode(text: string): number | null {
  const m = /Error\(Contract, #(\d+)\)/.exec(firstLine(text));
  return m ? Number(m[1]) : null;
}

/** The host's explanation when a classic account's signatures did not reach its threshold. */
function authFailureDetail(text: string): string {
  const m = /"signature weight is lower than threshold", (\d+), (\d+)/.exec(text);
  return m ? ` (account signature weight ${m[1]} is below its threshold ${m[2]})` : "";
}

/** Low-level transaction plumbing with per-account submission ordering. */
export class Chain {
  readonly server: rpc.Server;
  readonly networkPassphrase: string;
  private readonly txTimeoutS: number;
  private readonly pollIntervalMs: number;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(options: ChainOptions) {
    this.server = new rpc.Server(options.rpcUrl, { allowHttp: options.rpcUrl.startsWith("http://") });
    this.networkPassphrase = options.networkPassphrase;
    this.txTimeoutS = options.txTimeoutS ?? 180;
    this.pollIntervalMs = options.pollIntervalMs ?? 1500;
  }

  /** Run `fn` after every earlier job for the same source account has settled. */
  serialize<T>(account: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(account) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.queues.set(
      account,
      next.catch(() => undefined),
    );
    return next;
  }

  private async build(source: string, operations: xdr.Operation[], sequenceOffset = 0n): Promise<Transaction> {
    const account = await this.sourceAccount(source);
    for (let i = 0n; i < sequenceOffset; i++) account.incrementSequenceNumber();
    const builder = new TransactionBuilder(account, {
      fee: String(Number(BASE_FEE) * 100),
      networkPassphrase: this.networkPassphrase,
    });
    for (const operation of operations) builder.addOperation(operation);
    return builder.setTimeout(this.txTimeoutS).build();
  }

  /**
   * Load a transaction source account. Public RPC endpoints sit behind a load
   * balancer, and a node that is a few ledgers behind or restarting can
   * answer "Account not found" for an account that exists, so that answer is
   * retried a few times before it is believed.
   */
  private async sourceAccount(source: string): Promise<Account> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await withRetry(() => this.server.getAccount(source));
      } catch (err) {
        if (attempt >= 4 || !/not found/i.test((err as Error).message)) throw err;
        await new Promise((r) => setTimeout(r, 2_000));
      }
    }
  }

  /** The `ChainRejection` for a failed simulation. */
  simulationRejection(error: string, errorNames: Record<number, string> = VERIFIER_ERRORS): ChainRejection {
    const code = contractErrorCode(error);
    return new ChainRejection("simulation", code, reasonFor(code, errorNames), null, firstLine(error) + authFailureDetail(error));
  }

  /**
   * Submit classic (non-Soroban) operations, e.g. the `setOptions` that turn
   * an account into a multisig. `signers` must satisfy the source account's
   * threshold for the operations.
   */
  submitClassic(source: string, signers: Keypair[], operations: xdr.Operation[]): Promise<InvokeResult<void>> {
    return this.serialize(source, async () => {
      const tx = await this.build(source, operations);
      for (const signer of signers) tx.sign(signer);
      return this.submit<void>({ tx, errorNames: {} });
    });
  }

  /** Read-only call via simulation. Nothing is submitted. */
  async read<T = unknown>(
    source: string,
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    errorNames: Record<number, string> = VERIFIER_ERRORS,
  ): Promise<T> {
    // A simulation never consumes a sequence number, so reads skip the
    // account lookup and use a placeholder sequence.
    const tx = new TransactionBuilder(new Account(source, "0"), {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(this.txTimeoutS)
      .build();
    const sim = await withRetry(() => this.server.simulateTransaction(tx));
    if (rpc.Api.isSimulationError(sim)) throw this.simulationRejection(sim.error, errorNames);
    if (!sim.result) throw new Error(`simulation of ${method} returned no result`);
    return scValToNative(sim.result.retval) as T;
  }

  /**
   * Simulate, assemble and sign a contract call without submitting it.
   * Throws `ChainRejection(stage="simulation")` if preflight fails.
   */
  prepare(
    signer: Keypair,
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    errorNames: Record<number, string> = VERIFIER_ERRORS,
    sequenceOffset = 0n,
  ): Promise<PreparedInvoke> {
    return this.prepareOperation(signer, new Contract(contractId).call(method, ...args), errorNames, sequenceOffset);
  }

  /**
   * As `prepare`, for an arbitrary Soroban operation (e.g. a WASM upload).
   *
   * `simulateAs`, if given, is simulated in place of `operation` and its
   * footprint and fees are applied to `operation`. The end-to-end run uses
   * this to put a transaction in a ledger that preflight would have refused
   * (an under-signed admin call), so that the rejection is on-chain.
   */
  async prepareOperation(
    signer: Keypair,
    operation: xdr.Operation,
    errorNames: Record<number, string> = {},
    sequenceOffset = 0n,
    simulateAs?: xdr.Operation,
  ): Promise<PreparedInvoke> {
    const tx = await this.build(signer.publicKey(), [operation], sequenceOffset);
    const simulated = simulateAs ? await this.build(signer.publicKey(), [simulateAs], sequenceOffset) : tx;
    const sim = await withRetry(() => this.server.simulateTransaction(simulated));
    if (rpc.Api.isSimulationError(sim)) throw this.simulationRejection(sim.error, errorNames);
    const prepared = rpc.assembleTransaction(tx, sim).build();
    prepared.sign(signer);
    return { tx: prepared, errorNames };
  }

  /** Submit a prepared transaction and wait for it to be included. */
  async submit<T = unknown>(prepared: PreparedInvoke): Promise<InvokeResult<T>> {
    const { tx, errorNames } = prepared;
    const hash = Buffer.from(tx.hash()).toString("hex");
    // Re-sending the same signed transaction is harmless: the network answers
    // DUPLICATE while it is pending, and an already-applied one is found below.
    const sent = await withRetry(() => this.server.sendTransaction(tx));
    if (sent.status === "ERROR") {
      const known = await withRetry(() => this.server.getTransaction(hash));
      if (known.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
        const detail = sent.errorResult ? sent.errorResult.result.type : "unknown";
        throw new Error(`transaction ${hash} was not accepted by the network: ${detail}`);
      }
    }
    const deadline = Date.now() + (this.txTimeoutS + 30) * 1000;
    for (;;) {
      const got = await withRetry(() => this.server.getTransaction(hash));
      if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        const value = got.returnValue ? (scValToNative(got.returnValue) as T) : (undefined as T);
        return { txHash: hash, ledger: got.ledger, value };
      }
      if (got.status === rpc.Api.GetTransactionStatus.FAILED) {
        const code = failedContractErrorCode(got);
        throw new ChainRejection(
          "on_chain",
          code,
          reasonFor(code, errorNames),
          hash,
          `transaction failed in ledger ${got.ledger}`,
        );
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for transaction ${hash}`);
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
    }
  }

  /** Prepare and submit in one step, serialized per source account. */
  invoke<T = unknown>(
    signer: Keypair,
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    errorNames: Record<number, string> = VERIFIER_ERRORS,
  ): Promise<InvokeResult<T>> {
    return this.serialize(signer.publicKey(), async () =>
      this.submit<T>(await this.prepare(signer, contractId, method, args, errorNames)),
    );
  }

  /** Close time of the latest ledger, in unix seconds. */
  async ledgerTime(): Promise<number> {
    // The raw response, not `getLatestLedger()`: the parsed form decodes the
    // ledger header XDR, which an SDK cannot read once the network moves to a
    // protocol newer than it knows (SDK 17.2 broke on testnet protocol 30 in
    // Oct 2026; 17.4 reads it, checked 2026-12-05). Only `closeTime` is
    // needed, so this stays: the next protocol upgrade cannot break it.
    return Number((await withRetry(() => this.server._getLatestLedger())).closeTime);
  }

  /** Prepare and submit an arbitrary Soroban operation, serialized per source account. */
  invokeOperation<T = unknown>(signer: Keypair, operation: xdr.Operation): Promise<InvokeResult<T>> {
    return this.serialize(signer.publicKey(), async () =>
      this.submit<T>(await this.prepareOperation(signer, operation)),
    );
  }
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim().length > 0) ?? text;
  return line.length > 300 ? `${line.slice(0, 300)}...` : line;
}

/** Find a contract error code in the diagnostic events of a failed transaction. */
function failedContractErrorCode(got: rpc.Api.GetFailedTransactionResponse): number | null {
  const events = got.diagnosticEventsXdr ?? [];
  let found: number | null = null;
  const visit = (val: xdr.ScVal): void => {
    if (val.type === "scvError") {
      if (val.error.type === "sceContract") found = val.error.contractCode;
    } else if (val.type === "scvVec") {
      for (const item of val.vec ?? []) visit(item);
    }
  };
  for (const event of events) {
    const body = event.event.body.v0;
    for (const topic of body.topics) visit(topic);
    visit(body.data);
  }
  return found;
}

// ---------------------------------------------------------------------------
// ScVal encoding of the verifier's types
// ---------------------------------------------------------------------------

export const sym = (s: string): xdr.ScVal => xdr.ScVal.scvSymbol(s);
export const addr = (a: string): xdr.ScVal => Address.fromString(a).toScVal();
export const bytes = (hex: string, len?: number): xdr.ScVal => xdr.ScVal.scvBytes(fromHex(hex, len));
export const u32 = (n: number): xdr.ScVal => xdr.ScVal.scvU32(n);
export const u64 = (n: number | bigint): xdr.ScVal => xdr.ScVal.scvU64(BigInt(n));
export const i128 = (n: bigint): xdr.ScVal =>
  xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: BigInt.asIntN(64, n >> 64n), lo: BigInt.asUintN(64, n) }));

/** `AttestationQuote` as a Soroban struct (map with symbol keys in sorted order). */
export function quoteToScVal(q: Quote): xdr.ScVal {
  const entry = (key: string, val: xdr.ScVal): xdr.ScMapEntry => new xdr.ScMapEntry({ key: sym(key), val });
  return xdr.ScVal.scvMap([
    entry("issuer_sig", bytes(q.issuerSig, 64)),
    entry("measurement", bytes(q.measurement, 32)),
    entry("nonce", bytes(q.nonce, 32)),
    entry("output_commitment", bytes(q.outputCommitment, 32)),
    entry("output_disclosed", q.outputDisclosed === null ? xdr.ScVal.scvVoid() : bytes(q.outputDisclosed)),
    entry("subject", addr(q.subject)),
    entry("ts", u64(q.ts)),
  ]);
}

export type DisclosureMode = "disclosed" | "committed_only";
const DISCLOSURE_CODE: Record<DisclosureMode, number> = { disclosed: 0, committed_only: 1 };
const STATUS_NAMES = ["missing", "valid", "expired", "revoked"] as const;
export type AttestationStatus = (typeof STATUS_NAMES)[number];

export interface VerifiedAttestation {
  workloadTag: string;
  subject: string;
  measurement: string;
  nonce: string;
  quoteTs: number;
  verifiedTs: number;
  expiresAt: number;
  outputCommitment: string;
  outputDisclosed: string | null;
}

export interface MeasurementRecord {
  measurement: string;
  issuerKey: string;
  workloadTag: string;
  registeredAt: number;
  trustedFrom: number;
  revokedAt: number | null;
  revokeReason: string | null;
}

export interface VerifierConfig {
  admin: string;
  pauser: string;
  timelockS: number;
}

type Native = Record<string, unknown>;
const hex = (v: unknown): string => toHex(v as Uint8Array);
const optNum = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

function toVerified(n: Native): VerifiedAttestation {
  return {
    workloadTag: String(n.workload_tag),
    subject: String(n.subject),
    measurement: hex(n.measurement),
    nonce: hex(n.nonce),
    quoteTs: Number(n.quote_ts),
    verifiedTs: Number(n.verified_ts),
    expiresAt: Number(n.expires_at),
    outputCommitment: hex(n.output_commitment),
    outputDisclosed: n.output_disclosed === null || n.output_disclosed === undefined ? null : hex(n.output_disclosed),
  };
}

/** Decode the `MeasurementRecord` returned by `register_measurement`. */
export const toMeasurementRecord = (value: unknown): MeasurementRecord => toRecord(value as Native);

function toRecord(n: Native): MeasurementRecord {
  return {
    measurement: hex(n.measurement),
    issuerKey: hex(n.issuer_key),
    workloadTag: String(n.workload_tag),
    registeredAt: Number(n.registered_at),
    trustedFrom: Number(n.trusted_from),
    revokedAt: optNum(n.revoked_at),
    revokeReason: n.revoke_reason === null || n.revoke_reason === undefined ? null : String(n.revoke_reason),
  };
}

/** Typed client for one AttestationVerifier deployment. */
export class VerifierClient {
  readonly chain: Chain;
  readonly contractId: string;
  /** Any funded account; used as the source of read-only simulations. */
  private readonly reader: string;

  constructor(chain: Chain, contractId: string, reader: string) {
    this.chain = chain;
    this.contractId = contractId;
    this.reader = reader;
  }

  async config(): Promise<VerifierConfig> {
    const n = await this.chain.read<Native>(this.reader, this.contractId, "config", []);
    return { admin: String(n.admin), pauser: String(n.pauser), timelockS: Number(n.timelock_s) };
  }

  async workload(tag: string): Promise<{ freshnessWindowS: number; disclosure: DisclosureMode } | null> {
    const n = await this.chain.read<Native | null>(this.reader, this.contractId, "workload", [sym(tag)]);
    if (n === null || n === undefined) return null;
    return {
      freshnessWindowS: Number(n.freshness_window_s),
      disclosure: Number(n.disclosure) === 0 ? "disclosed" : "committed_only",
    };
  }

  async measurement(measurementHex: string): Promise<MeasurementRecord | null> {
    const n = await this.chain.read<Native | null>(this.reader, this.contractId, "measurement", [
      bytes(measurementHex, 32),
    ]);
    return n === null || n === undefined ? null : toRecord(n);
  }

  async measurements(tag: string): Promise<string[]> {
    const list = await this.chain.read<Uint8Array[]>(this.reader, this.contractId, "measurements", [sym(tag)]);
    return list.map((m) => toHex(m));
  }

  issuerRevoked(issuerKeyHex: string): Promise<boolean> {
    return this.chain.read<boolean>(this.reader, this.contractId, "issuer_revoked", [bytes(issuerKeyHex, 32)]);
  }

  async latest(tag: string, subject: string): Promise<VerifiedAttestation | null> {
    const n = await this.chain.read<Native | null>(this.reader, this.contractId, "latest", [sym(tag), addr(subject)]);
    return n === null || n === undefined ? null : toVerified(n);
  }

  async status(tag: string, subject: string): Promise<AttestationStatus> {
    const n = await this.chain.read<number>(this.reader, this.contractId, "status", [sym(tag), addr(subject)]);
    const name = STATUS_NAMES[Number(n)];
    if (!name) throw new Error(`unknown attestation status ${n}`);
    return name;
  }

  checkReveal(tag: string, subject: string, saltHex: string, outputHex: string): Promise<boolean> {
    return this.chain.read<boolean>(this.reader, this.contractId, "check_reveal", [
      sym(tag),
      addr(subject),
      bytes(saltHex, 32),
      bytes(outputHex),
    ]);
  }

  registerWorkload(
    admin: Keypair,
    tag: string,
    freshnessWindowS: number,
    disclosure: DisclosureMode,
  ): Promise<InvokeResult<void>> {
    return this.chain.invoke(admin, this.contractId, "register_workload", [
      addr(admin.publicKey()),
      sym(tag),
      u64(freshnessWindowS),
      u32(DISCLOSURE_CODE[disclosure]),
    ]);
  }

  async registerMeasurement(
    admin: Keypair,
    measurementHex: string,
    issuerKeyHex: string,
    tag: string,
  ): Promise<InvokeResult<MeasurementRecord>> {
    const res = await this.chain.invoke<Native>(admin, this.contractId, "register_measurement", [
      addr(admin.publicKey()),
      bytes(measurementHex, 32),
      bytes(issuerKeyHex, 32),
      sym(tag),
    ]);
    return { ...res, value: toRecord(res.value) };
  }

  /**
   * Revoke with the pauser role. `pauser` is either the pauser account's own
   * key, or one signer of a pauser account together with a fee payer.
   */
  revokeMeasurement(
    pauser: Keypair | DelegatedSigner,
    measurementHex: string,
    reason: string,
  ): Promise<InvokeResult<void>> {
    const account = pauser instanceof Keypair ? pauser.publicKey() : pauser.account;
    const args = [addr(account), bytes(measurementHex, 32), sym(reason)];
    return pauser instanceof Keypair
      ? this.chain.invoke(pauser, this.contractId, "revoke_measurement", args)
      : invokeAs<void>(this.chain, pauser, this.contractId, "revoke_measurement", args, VERIFIER_ERRORS);
  }

  // ---- Admin calls for a multisig admin account (see multisig.ts) ----------

  /** Signers and thresholds of the account that holds the admin role. */
  async adminSigners(): Promise<AccountSigners> {
    return accountSigners(this.chain, (await this.config()).admin);
  }

  proposeRegisterWorkload(
    feeSource: string,
    admin: string,
    tag: string,
    freshnessWindowS: number,
    disclosure: DisclosureMode,
    validLedgers?: number,
  ): Promise<Proposal> {
    const args = [addr(admin), sym(tag), u64(freshnessWindowS), u32(DISCLOSURE_CODE[disclosure])];
    return proposeCall(this.chain, feeSource, admin, this.contractId, "register_workload", args, validLedgers);
  }

  proposeRegisterMeasurement(
    feeSource: string,
    admin: string,
    measurementHex: string,
    issuerKeyHex: string,
    tag: string,
    validLedgers?: number,
  ): Promise<Proposal> {
    const args = [addr(admin), bytes(measurementHex, 32), bytes(issuerKeyHex, 32), sym(tag)];
    return proposeCall(this.chain, feeSource, admin, this.contractId, "register_measurement", args, validLedgers);
  }

  /** Any other admin call (`shorten_window`, `set_pauser`). The admin address is passed as the first argument. */
  proposeAdminCall(
    feeSource: string,
    admin: string,
    method: string,
    rest: xdr.ScVal[],
    validLedgers?: number,
  ): Promise<Proposal> {
    return proposeCall(this.chain, feeSource, admin, this.contractId, method, [addr(admin), ...rest], validLedgers);
  }

  /** Submit a signed proposal; `feePayer` only pays. Returns the call's raw return value. */
  submitProposal(feePayer: Keypair, proposal: Proposal): Promise<InvokeResult<unknown>> {
    if (proposal.contractId !== this.contractId) throw new Error("proposal targets a different contract");
    return this.chain.serialize(feePayer.publicKey(), async () =>
      this.chain.submit(await prepareProposal(this.chain, feePayer, proposal, VERIFIER_ERRORS)),
    );
  }

  verifyArgs(relay: string, tag: string, quote: Quote): xdr.ScVal[] {
    return [addr(relay), sym(tag), quoteToScVal(quote)];
  }

  async verify(relay: Keypair, tag: string, quote: Quote): Promise<InvokeResult<VerifiedAttestation>> {
    const res = await this.chain.invoke<Native>(
      relay,
      this.contractId,
      "verify",
      this.verifyArgs(relay.publicKey(), tag, quote),
    );
    return { ...res, value: toVerified(res.value) };
  }
}

/** A Soroban symbol usable as a revocation reason: [a-zA-Z0-9_], at most 32 chars. */
export function toReasonSymbol(reason: string): string {
  const cleaned = reason.replace(/[^a-zA-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);
  return cleaned.length > 0 ? cleaned : "unspecified";
}
