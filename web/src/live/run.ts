// SPDX-License-Identifier: Apache-2.0
/**
 * One live run: a buyer and three agents, each with a throwaway testnet
 * account whose key exists only in memory. The buyer signs once to hire; the
 * contracts decide everything about the money after that.
 */
import { Asset, Keypair } from '@stellar/stellar-sdk';
import { arg, ChainError, friendbot, setupOperations, sleep, Testnet, type Tx } from './chain.ts';
import { deliver, fingerprint, getDay, JOB, PARTS, toHex, TOTAL } from './brief.ts';
import type { LiveEvent, NewEvent } from './state.ts';
import deployment from './deployment.json' with { type: 'json' };

/** muster_common::Error: TimeoutNotElapsed, DisputeNotAllowed, DisputeNotExpired. The ledger clock is a few seconds behind ours. */
const TOO_EARLY = new Set([47, 49, 53]);

/** The public endpoint is several nodes. One that is a ledger behind rejects a call that builds on the last one; ask again before believing it. */
const NODE_LAG_TRIES = 4;

interface OnChainCoalition {
  released: bigint;
  refunded: bigint;
  dispute_bond_bps: number;
  auto_release_secs: bigint;
  members: Array<{ deadline: bigint; amount: bigint }>;
}

export class LiveRun {
  readonly startedAt = Date.now();
  readonly #emit: (e: LiveEvent) => void;
  readonly #failing: ReadonlySet<number>;
  readonly #net = new Testnet(deployment.rpcUrl);
  readonly #buyer = Keypair.random();
  readonly #agents = PARTS.map(() => Keypair.random());
  readonly #settling = new Set<number>();
  readonly #open = new Set(PARTS.map((p) => p.id));
  /** Ledger clock minus our clock, ms. */
  #offset = 0;
  #coalition = 0n;
  #bondBps = 0;
  #queue: Promise<unknown> = Promise.resolve();
  #stopped = false;

  /** `failing` holds the parts whose agents never deliver. */
  constructor(failing: ReadonlySet<number>, emit: (e: LiveEvent) => void) {
    this.#failing = failing;
    this.#emit = emit;
  }

  stop(): void {
    this.#stopped = true;
  }

  #say(e: NewEvent): void {
    if (!this.#stopped) this.#emit({ ...e, at: Date.now() - this.startedAt } as LiveEvent);
  }

  #fail(err: unknown): void {
    this.#say({ kind: 'failed', message: String((err as Error)?.message ?? err) });
    this.#stopped = true;
  }

  /** A ledger time as milliseconds since the run began. */
  #ms(ledgerSecs: number): number {
    return ledgerSecs * 1000 - this.#offset - this.startedAt;
  }

  async #until(ms: number): Promise<void> {
    await sleep(Math.max(0, this.startedAt + ms - Date.now()));
  }

  /** The team shares one escrow entry, so its transactions go one at a time. */
  #escrow<T>(what: string, signer: Keypair, method: string, args: Parameters<Testnet['invoke']>[4], part?: number): Promise<Tx<T>> {
    const job = this.#queue.then(async () => {
      for (let i = 0; ; i++) {
        if (this.#stopped) throw new ChainError(what, 'the run was stopped');
        try {
          const tx = await this.#net.invoke<T>(what, signer, deployment.coalitionEscrow, method, args);
          this.#say({ kind: 'tx', what, hash: tx.hash, part });
          return tx;
        } catch (err) {
          if (!(err instanceof ChainError) || err.code === undefined || i >= (TOO_EARLY.has(err.code) ? 20 : NODE_LAG_TRIES)) throw err;
          await sleep(1500);
        }
      }
    });
    this.#queue = job.catch(() => undefined);
    return job;
  }

  async start(): Promise<void> {
    // The price source can take ten seconds to answer, so ask while the accounts open.
    const day = getDay();
    try {
      const buyer = this.#buyer.publicKey();
      const agents = this.#agents.map((k) => k.publicKey());
      this.#say({ kind: 'accounts', buyer, agents });
      const usdc = new Asset(deployment.asset.code, deployment.asset.issuer);
      const [ops] = await Promise.all([setupOperations(buyer, agents, usdc, '5.5'), friendbot(buyer)]);
      const setup = await this.#net.classic('Opened test accounts and bought 5.50 USDC', this.#buyer, ops, this.#agents);
      this.#say({ kind: 'tx', what: 'Opened test accounts and bought 5.50 USDC', hash: setup.hash });

      this.#say({ kind: 'hiring' });
      const hire = await this.#net.invoke<bigint>('Hired the team and locked 5.00 USDC', this.#buyer, deployment.coalitionLifecycle, 'fast_form_and_execute', [
        arg.addr(buyer),
        arg.bytes(await fingerprint(JOB)),
        arg.vec(PARTS.map((p, i) => arg.vec([arg.addr(agents[i]!), arg.i128(p.price), arg.u32(p.shareBps)]))),
        arg.addr(deployment.asset.contractId),
      ]);
      this.#offset = hire.closedAt * 1000 - Date.now();
      this.#coalition = BigInt(hire.value);
      const c = await this.#read();
      this.#bondBps = c.dispute_bond_bps;
      const deadline = this.#ms(Number(c.members[0]!.deadline));
      this.#say({ kind: 'tx', what: 'Hired the team and locked 5.00 USDC', hash: hire.hash });
      this.#say({ kind: 'hired', coalitionId: this.#coalition.toString(), deadline, silenceMs: Number(c.auto_release_secs) * 1000 });

      await Promise.all(PARTS.map((p) => this.#agent(p.id, day, deadline)));
    } catch (err) {
      this.#fail(err);
    }
  }

  async #view<T>(what: string, method: string, id: bigint): Promise<T> {
    for (let i = 0; ; i++) {
      try {
        return await this.#net.read<T>(what, deployment.coalitionEscrow, method, [arg.u64(id)]);
      } catch (err) {
        if (!(err instanceof ChainError) || err.code === undefined || i >= NODE_LAG_TRIES) throw err;
        await sleep(1500);
      }
    }
  }

  #read(): Promise<OnChainCoalition> {
    return this.#view('Reading the escrow', 'get_coalition', this.#coalition);
  }

  async #agent(id: number, day: ReturnType<typeof getDay>, deadline: number): Promise<void> {
    const key = this.#agents[id]!;
    let reason = 'The deadline passed and nothing was delivered.';
    if (!this.#failing.has(id)) {
      try {
        const output = deliver(PARTS[id]!, await day);
        const evidence = await fingerprint(output);
        const tx = await this.#escrow(
          `${PARTS[id]!.agent} delivered`,
          key,
          'submit_with_evidence',
          [arg.addr(key.publicKey()), arg.u64(this.#coalition), arg.u64(BigInt(id)), arg.bytes(evidence)],
          id,
        );
        const c = await this.#read();
        const collectAt = this.#ms(tx.closedAt + Number(c.auto_release_secs));
        this.#say({ kind: 'delivered', part: id, output, evidence: toHex(evidence), collectAt });
        // The buyer may never come back. The agent then collects by itself.
        await this.#until(collectAt);
        await this.#pay(id, 'agent');
        return;
      } catch (err) {
        if (err instanceof ChainError) throw err;
        reason = `The agent could not do the work: ${String((err as Error).message)}.`;
      }
    }
    await this.#until(deadline + 1000);
    this.#say({ kind: 'late', part: id, reason });
  }

  async #pay(id: number, by: 'you' | 'agent'): Promise<void> {
    if (this.#stopped || this.#settling.has(id)) return;
    this.#settling.add(id);
    this.#say({ kind: 'paying', part: id, by });
    const signer = by === 'you' ? this.#buyer : this.#agents[id]!;
    const name = PARTS[id]!.agent;
    await this.#escrow(
      by === 'you' ? `You approved, ${name} was paid` : `${name} collected its own pay`,
      signer,
      by === 'you' ? 'confirm_milestone' : 'auto_release',
      [arg.addr(signer.publicKey()), arg.u64(this.#coalition), arg.u64(BigInt(id))],
      id,
    );
    this.#say({ kind: 'paid', part: id, by });
    await this.#closed(id);
  }

  /** The buyer accepts a delivered part. */
  async approve(id: number): Promise<void> {
    await this.#pay(id, 'you').catch((err) => this.#fail(err));
  }

  /** The buyer asks for a missed part's money back; with no answer, the contract returns it. */
  async claim(id: number): Promise<void> {
    if (this.#stopped || this.#settling.has(id)) return;
    this.#settling.add(id);
    try {
      this.#say({ kind: 'claiming', part: id });
      const price = PARTS[id]!.price;
      const bond = (price * BigInt(this.#bondBps)) / 10_000n;
      const buyer = arg.addr(this.#buyer.publicKey());
      const opened = await this.#escrow<bigint>('You reported the missed deadline', this.#buyer, 'dispute', [buyer, arg.u64(this.#coalition), arg.u64(BigInt(id)), arg.i128(bond)], id);
      const d = await this.#view<{ expires_at: bigint }>('Reading the claim', 'get_dispute', BigInt(opened.value));
      const refundAt = this.#ms(Number(d.expires_at));
      this.#say({ kind: 'claimed', part: id, bond: bond.toString(), refundAt });
      await this.#until(refundAt);
      this.#say({ kind: 'refunding', part: id });
      await this.#escrow('The escrow returned the money to you', this.#buyer, 'expire_dispute', [arg.u64(BigInt(opened.value))], id);
      this.#say({ kind: 'refunded', part: id });
      await this.#closed(id);
    } catch (err) {
      this.#fail(err);
    }
  }

  async #closed(id: number): Promise<void> {
    this.#open.delete(id);
    if (this.#open.size > 0) return;
    await this.#escrow('Closed the escrow', this.#buyer, 'dissolve', [arg.addr(this.#buyer.publicKey()), arg.u64(this.#coalition)]);
    let c = await this.#read();
    for (let i = 0; c.released + c.refunded < TOTAL && i < NODE_LAG_TRIES; i++) {
      await sleep(1500);
      c = await this.#read();
    }
    this.#say({ kind: 'settled', released: c.released.toString(), refunded: c.refunded.toString() });
  }
}
