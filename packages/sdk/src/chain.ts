/**
 * Thin transport over Soroban RPC: build, simulate, sign, submit, wait.
 *
 * Everything that changes state goes through one of two paths:
 *   - `buildUnsigned` returns prepared transaction XDR for someone else to
 *     sign (this is what the Muster API hands out; it never sees a key);
 *   - `send` does the same and signs with a local keypair (agents, CLI).
 */
import {
  Account,
  Address,
  BASE_FEE,
  Keypair,
  Operation,
  rpc,
  scValToNative,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  xdr,
  type FeeBumpTransaction,
} from '@stellar/stellar-sdk';
import { getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { MusterError } from './errors.ts';
import { signersOf, type AccountSigners } from './multisig.ts';

export interface Call {
  contractId: string;
  method: string;
  args: xdr.ScVal[];
  /** Error-code names of the target contract, used to explain failures. */
  errors?: Record<number, string>;
  /**
   * Extra write bytes to declare on top of what simulation measured. Needed
   * for calls that append to an entry other transactions in the same ledger
   * may also append to: the entry is then larger at execution than it was at
   * simulation, and Soroban enforces the declared byte budget exactly.
   */
  writeHeadroomBytes?: number;
}

export interface TxResult<T = unknown> {
  hash: string;
  ledger: number;
  /** Ledger close time (unix seconds). */
  closedAt: number;
  /** Decoded contract return value. */
  value: T;
}

export interface ChainOptions {
  rpcUrl: string;
  networkPassphrase: string;
  /** Seconds a built transaction stays valid. */
  timeoutSecs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Node gives each address it tries 250 ms to accept a TCP connection before
// failing the request with ETIMEDOUT. On a link with a round trip near a
// second (seen on testnet days with packet loss) every RPC call then fails
// although the endpoint is up. Give connection attempts a few seconds.
if (getDefaultAutoSelectFamilyAttemptTimeout() < 5_000) setDefaultAutoSelectFamilyAttemptTimeout(5_000);

/** Added to the resource fee of calls that declare write headroom (0.05 XLM, mostly refunded). */
const HEADROOM_FEE_STROOPS = 500_000n;

/** True for submit failures that left no state behind and may succeed on a fresh build. */
export function isRetryableSubmitError(err: unknown): boolean {
  return err instanceof MusterError && /txBadSeq|failed on-chain/.test(err.message);
}

export class Chain {
  readonly server: rpc.Server;
  readonly networkPassphrase: string;
  readonly timeoutSecs: number;

  constructor(opts: ChainOptions) {
    this.server = new rpc.Server(opts.rpcUrl, { allowHttp: opts.rpcUrl.startsWith('http://') });
    this.networkPassphrase = opts.networkPassphrase;
    this.timeoutSecs = opts.timeoutSecs ?? 180;
  }

  /**
   * Retry transient RPC failures (timeouts, 5xx, rate limits, dropped
   * connections) with exponential backoff, for up to about two minutes: long
   * enough to ride out a short network outage. Every call retried here is
   * idempotent (reads, simulation, and submitting a transaction by hash).
   */
  async #retry<T>(what: string, fn: () => Promise<T>, attempts = 12): Promise<T> {
    let last: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        return await fn();
      } catch (err) {
        last = err;
        const msg = String((err as Error)?.message ?? err);
        const transient = /timeout|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|socket hang up|fetch failed|50[0-9]|429|network/i.test(msg);
        if (!transient) throw err;
        await sleep(Math.min(1000 * 2 ** i, 15_000));
      }
    }
    throw new Error(`${what}: RPC unreachable after ${attempts} attempts: ${String((last as Error)?.message ?? last)}`);
  }

  /**
   * Load the source account. The public RPC endpoint is a pool of nodes that
   * do not all see a new ledger at the same instant, so an account created
   * moments ago can be reported missing by one node after another node has
   * already served it. Give it a few ledgers before believing "not found".
   */
  async #account(address: string): Promise<Account> {
    for (let i = 0; ; i++) {
      try {
        return await this.#retry('getAccount', () => this.server.getAccount(address));
      } catch (err) {
        if (i >= 8 || !/not found/i.test(String((err as Error).message))) throw err;
        await sleep(1500);
      }
    }
  }

  async #build(
    source: string,
    op: xdr.Operation,
    label: string,
    names?: Record<number, string>,
    writeHeadroomBytes = 0,
  ): Promise<Transaction> {
    const account = await this.#account(source);
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.networkPassphrase })
      .addOperation(op)
      .setTimeout(this.timeoutSecs)
      .build();
    const sim = await this.#retry('simulate', () => this.server.simulateTransaction(tx));
    if (rpc.Api.isSimulationError(sim)) throw new MusterError(label, sim.error, names);
    if (rpc.Api.isSimulationRestore(sim)) {
      throw new MusterError(label, 'an archived ledger entry must be restored before this call can run');
    }
    const builder = rpc.assembleTransaction(tx, sim);
    if (writeHeadroomBytes > 0) {
      const data = sim.transactionData.build();
      const r = data.resources;
      builder.setSorobanData(
        new SorobanDataBuilder(data)
          .setResources(Math.ceil(r.instructions * 1.2), r.diskReadBytes, r.writeBytes + writeHeadroomBytes)
          // Pays for the larger declaration; whatever the execution does not
          // use of the resource fee is refunded by the network.
          .setResourceFee((data.resourceFee + HEADROOM_FEE_STROOPS).toString())
          .build(),
      );
    }
    return builder.build();
  }

  /** Prepared, unsigned transaction XDR (base64) invoking `call` as `source`. */
  async buildUnsigned(source: string, call: Call): Promise<string> {
    const op = Operation.invokeContractFunction({
      contract: call.contractId,
      function: call.method,
      args: call.args,
    });
    return (await this.#build(source, op, call.method, call.errors, call.writeHeadroomBytes)).toXDR();
  }

  /** Sign prepared XDR with `signer` and return the signed XDR. */
  sign(unsignedXdr: string, signer: Keypair): string {
    const tx = TransactionBuilder.fromXDR(unsignedXdr, this.networkPassphrase);
    tx.sign(signer);
    return tx.toXDR();
  }

  /** Submit signed XDR and wait for the ledger that includes it. */
  async submit<T = unknown>(signedXdr: string, label = 'transaction', names?: Record<number, string>): Promise<TxResult<T>> {
    const tx = TransactionBuilder.fromXDR(signedXdr, this.networkPassphrase) as Transaction | FeeBumpTransaction;
    const hash = Buffer.from(tx.hash()).toString('hex');
    let sent = await this.#retry('sendTransaction', () => this.server.sendTransaction(tx));
    for (let i = 0; sent.status === 'TRY_AGAIN_LATER' && i < 10; i++) {
      await sleep(1500);
      sent = await this.#retry('sendTransaction', () => this.server.sendTransaction(tx));
    }
    if (sent.status === 'ERROR') {
      const detail = sent.errorResult?.result.type ?? 'unknown';
      throw new MusterError(label, `rejected by the network: ${detail}`);
    }
    if (sent.status === 'TRY_AGAIN_LATER') throw new MusterError(label, 'network busy (TRY_AGAIN_LATER)');

    const deadline = Date.now() + (this.timeoutSecs + 30) * 1000;
    while (Date.now() < deadline) {
      const res = await this.#retry('getTransaction', () => this.server.getTransaction(hash));
      if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return {
          hash,
          ledger: res.ledger,
          closedAt: Number(res.createdAt),
          value: (res.returnValue ? scValToNative(res.returnValue) : undefined) as T,
        };
      }
      if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
        // Diagnostic events tagged "error" carry the host's own explanation
        // (e.g. a resource limit that was exceeded); put those first.
        const json = (v: unknown) =>
          JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x instanceof Uint8Array ? Buffer.from(x).toString('hex') : x));
        const errors: string[] = [];
        for (const d of res.diagnosticEventsXdr ?? []) {
          try {
            const body = d.event.body.value;
            const topics = body.topics.map((t) => scValToNative(t));
            if (topics[0] === 'error') errors.push(`${json(topics[1])} ${json(scValToNative(body.data))}`);
          } catch {
            // an event we cannot decode adds nothing to the explanation
          }
        }
        const diag = errors.join('; ');
        throw new MusterError(label, `transaction ${hash} failed on-chain: ${res.resultXdr.result.type} ${diag}`, names);
      }
      await sleep(1000);
    }
    throw new MusterError(label, `transaction ${hash} was not included before its timeout`);
  }

  /**
   * Build, sign with `signer` (who is also the source account) and submit.
   *
   * A transaction is simulated against the ledger state at build time. If a
   * competing transaction lands first and changes what this one would touch
   * (two tasks posted in the same ledger both expect the same next id), it
   * fails on-chain without changing any state. That, like a stale sequence
   * number, is safe to retry with a fresh simulation; if the call is now
   * genuinely invalid the new simulation says so.
   */
  async send<T = unknown>(call: Call, signer: Keypair): Promise<TxResult<T>> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const unsigned = await this.buildUnsigned(signer.publicKey(), call);
        return await this.submit<T>(this.sign(unsigned, signer), call.method, call.errors);
      } catch (err) {
        lastErr = err;
        if (!isRetryableSubmitError(err)) throw err;
        await sleep(1000 + Math.floor(Math.random() * 2500));
      }
    }
    throw lastErr;
  }

  /** Run a read-only call by simulation. No account needs to exist or pay. */
  async read<T = unknown>(call: Call): Promise<T> {
    const dummy = new Account('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', '0');
    const tx = new TransactionBuilder(dummy, { fee: BASE_FEE, networkPassphrase: this.networkPassphrase })
      .addOperation(Operation.invokeContractFunction({ contract: call.contractId, function: call.method, args: call.args }))
      .setTimeout(30)
      .build();
    const sim = await this.#retry('simulate', () => this.server.simulateTransaction(tx));
    if (rpc.Api.isSimulationError(sim)) throw new MusterError(call.method, sim.error, call.errors);
    const retval = sim.result?.retval;
    return (retval ? scValToNative(retval) : undefined) as T;
  }

  /** Submit a classic (non-Soroban) operation, e.g. a trustline. */
  async sendClassic(ops: xdr.Operation[], signer: Keypair, label = 'classic transaction'): Promise<TxResult> {
    const account = await this.#account(signer.publicKey());
    const b = new TransactionBuilder(account, {
      fee: String(Number(BASE_FEE) * 100),
      networkPassphrase: this.networkPassphrase,
    });
    for (const op of ops) b.addOperation(op);
    const tx = b.setTimeout(this.timeoutSecs).build();
    tx.sign(signer);
    return this.submit(tx.toXDR(), label);
  }

  /** Build + simulate + sign + submit an arbitrary Soroban host-function operation. */
  async sendOperation<T = unknown>(op: xdr.Operation, signer: Keypair, label: string): Promise<TxResult<T>> {
    const tx = await this.#build(signer.publicKey(), op, label);
    tx.sign(signer);
    return this.submit<T>(tx.toXDR(), label);
  }

  /**
   * Signers and thresholds of a classic account, read from the ledger, or
   * `null` if the account does not exist.
   */
  async accountSigners(account: string): Promise<AccountSigners | null> {
    // Not `server.getAccountEntry`: it reports every failure, a dropped
    // connection included, as "Account not found", and for authentication
    // "the ledger could not be read" must never look like "no such account".
    const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(account).xdrPublicKey() }));
    const res = await this.#retry('getLedgerEntries', () => this.server.getLedgerEntries(key));
    const entry = res.entries[0];
    if (!entry) return null;
    if (entry.val.type !== 'account') throw new Error(`unexpected ledger entry type ${entry.val.type} for account ${account}`);
    return signersOf(account, entry.val.value);
  }

  async accountExists(account: string): Promise<boolean> {
    try {
      await this.#retry('getAccount', () => this.server.getAccount(account));
      return true;
    } catch (err) {
      if (/not found/i.test(String((err as Error).message))) return false;
      throw err;
    }
  }

  async latestLedger(): Promise<{ sequence: number }> {
    const l = await this.#retry('getLatestLedger', () => this.server.getLatestLedger());
    return { sequence: l.sequence };
  }

  /** Close time of the latest ledger (unix seconds): the clock the contracts see. */
  async ledgerTime(): Promise<number> {
    const latest = await this.#retry('getLatestLedger', () => this.server.getLatestLedger());
    const t = Number(latest.closeTime);
    if (!Number.isFinite(t) || t <= 0) throw new Error('RPC did not report the latest ledger close time');
    return t;
  }

  /** Token balance of an account or contract, read from the asset's contract. */
  async balance(assetContract: string, holder: string): Promise<bigint> {
    try {
      return await this.read<bigint>({
        contractId: assetContract,
        method: 'balance',
        args: [Address.fromString(holder).toScVal()],
      });
    } catch (err) {
      // Stellar Asset Contract error #13 is TrustlineMissingError: a classic
      // account that never opened a trustline holds, by definition, nothing.
      if (err instanceof MusterError && err.code === 13) return 0n;
      throw err;
    }
  }
}
