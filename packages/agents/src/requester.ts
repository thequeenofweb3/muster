/**
 * The lead / requester agent.
 *
 * Given a job it runs the whole coalition lifecycle without a human:
 *   post the task, committing on-chain to its selection rule -> wait out
 *   the bid window -> close bidding -> wait out the reveal window -> sweep
 *   unrevealed bids -> award the winners the rule selects (the contract
 *   rejects any others) -> fund the escrow with a committed split -> if the
 *   split commits a member to less than it bid, wait for that member to
 *   accept; on a decline or a lapsed window, take the refund and fund again
 *   paying every member its bid -> check each delivered artifact and confirm
 *   (or dispute) its milestone -> dissolve the coalition once settled.
 *
 * `policy` exists so the misbehaviours the protocol must survive can be
 * exercised on purpose: a requester that goes silent on a milestone, and one
 * that disputes a member.
 */
import { Keypair } from '@stellar/stellar-sdk';
import { ApiError, Chain, MusterApi, Muster, sha256Hex, type Coalition, type Deployment } from '@muster/sdk';
import { fmt, logger, sleep } from './util.ts';

export interface Job {
  name: string;
  spec: Record<string, unknown>;
  /** Budget ceiling, smallest unit. */
  bounty: bigint;
  bidWindowSecs: number;
  subtasks: Array<{ label: string; weightBps: number }>;
  /**
   * Require every bidder, and every delivery, to carry an execution
   * attestation for this Umbra workload (e.g. `reason`). Simulated enclaves
   * today. The workload applies to every subtask, so use it on a task whose
   * subtasks one workload can serve.
   */
  requiredAttestation?: string;
  minReputation?: number | null;
  rule: string;
  ruleOptions?: Record<string, unknown>;
  /** For the `manual` rule: preferred bidder account per subtask label. */
  manualPicks?: Record<string, string>;
  split: 'flat' | 'proportional_to_bid' | 'shapley_precommit';
  /** For `shapley_precommit`: coalition values keyed by subtask labels joined with "+". */
  characteristicFunction?: Record<string, number | string>;
  policy?: {
    /** Subtask indices the requester never confirms. */
    silentOn?: number[];
    /** Subtask indices the requester disputes instead of confirming. */
    disputeOn?: number[];
    disputeReason?: string;
    /**
     * Before the honest award, try to award subtask 0 to a bid the task's
     * committed rule does not select, and record what the contract says.
     */
    attemptRuleViolation?: boolean;
  };
  /** Give up waiting for the coalition to settle after this long. */
  settleTimeoutSecs?: number;
}

export interface JobResult {
  name: string;
  taskId: string;
  coalitionId: string;
  txs: Record<string, string>;
  ledgers: Record<string, number>;
  bids: Array<{ bidId: string; subtaskId: number; bidder: string; status: string; price: string | null; reputation: number }>;
  selection: any;
  priceOnlySelection: any;
  members: Array<{ agent: string; subtaskId: number; shareBps: number; amount: string }>;
  swept: number;
  /** Outcome of `policy.attemptRuleViolation`. */
  ruleViolation?: { attemptedBidIds: string[]; rejected: boolean; contractError: string | null; message: string };
  /** The explicit-consent phase of each funding attempt, in order. */
  consent: Array<{
    coalitionId: string;
    split: string;
    /** Subtasks whose member was committed less than it bid. */
    belowBid: number[];
    outcome: 'not_needed' | 'accepted' | 'declined' | 'timed_out';
    declinedBy?: string | null;
  }>;
  disputes: string[];
  final: { status: string; released: string; refunded: string; members: Array<{ subtaskId: number; status: string; paid: string }> };
  dissolved: boolean;
}

export interface RequesterConfig {
  name: string;
  keypair: Keypair;
  deployment: Deployment;
  apiUrl: string;
  pollMs?: number;
}

export class Requester {
  readonly cfg: RequesterConfig;
  readonly api: MusterApi;
  readonly chain: Chain;
  readonly muster: Muster;
  readonly log: (msg: string) => void;

  constructor(cfg: RequesterConfig) {
    this.cfg = cfg;
    this.api = new MusterApi(cfg.apiUrl, cfg.keypair);
    this.chain = new Chain({ rpcUrl: cfg.deployment.rpcUrl, networkPassphrase: cfg.deployment.networkPassphrase });
    this.muster = new Muster(cfg.deployment, this.chain);
    this.log = logger(cfg.name);
  }

  get account(): string {
    return this.cfg.keypair.publicKey();
  }

  /** Block until the ledger clock (the one the contracts read) passes `unixSecs`. */
  async waitUntil(unixSecs: number, what: string): Promise<void> {
    for (;;) {
      const now = await this.chain.ledgerTime();
      if (now >= unixSecs) return;
      this.log(`waiting ${unixSecs - now}s for ${what}`);
      await sleep(Math.min((unixSecs - now) * 1000 + 1500, 15_000));
    }
  }

  /** Retry a call that can race the ledger clock by a ledger or two. */
  async #eventually<T>(fn: () => Promise<T>, retryOn: RegExp, attempts = 8): Promise<T> {
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (err) {
        if (i >= attempts || !retryOn.test((err as Error).message)) throw err;
        await sleep(4000);
      }
    }
  }

  /** Accept a delivery only if its artifact exists and matches the hash committed on-chain. */
  async acceptable(evidence: string | null): Promise<boolean> {
    if (!evidence) return false;
    try {
      const a = await this.api.get<{ content: string }>(`/v1/artifacts/${evidence}`);
      return sha256Hex(a.content) === evidence;
    } catch {
      return false;
    }
  }

  /**
   * Wait for a forming coalition to form or be aborted. If the acceptance
   * deadline passes with a member still silent, trigger the refund (anyone may).
   */
  async #awaitFormation(
    coalitionId: bigint,
    note: (step: string, tx: { hash: string; ledger: number }) => void,
    step: string,
  ): Promise<{ outcome: 'accepted' | 'declined' | 'timed_out'; declinedBy?: string | null }> {
    let c = await this.#eventually(() => this.muster.getCoalition(coalitionId), /CoalitionNotFound/);
    while (c.status === 'forming') {
      if ((await this.chain.ledgerTime()) >= Number(c.acceptDeadline)) {
        try {
          const aborted = await this.#eventually(() => this.api.execute(this.chain, `/v1/coalitions/${coalitionId}/abort`), /AcceptWindowOpen/);
          note(`${step}_abort`, aborted.tx);
          return { outcome: 'timed_out', declinedBy: null };
        } catch (err) {
          // A member answered in the same ledgers; read what happened.
          if (!/NotForming/.test((err as Error).message)) throw err;
        }
      }
      await sleep(this.cfg.pollMs ?? 4000);
      c = await this.muster.getCoalition(coalitionId);
    }
    if (c.status !== 'aborted') return { outcome: 'accepted' };
    // The escrow says who declined in the event it emitted; the indexer has it.
    for (let i = 0; i < 15; i++) {
      const { events } = await this.api.get<{ events: any[] }>('/v1/events?topic=coalition_aborted');
      const hit = events.find((e) => String(e.data.topics[0]) === coalitionId.toString());
      if (hit) {
        note(`${step}_declined`, { hash: hit.tx_hash, ledger: hit.ledger });
        return { outcome: hit.data.declined_by ? 'declined' : 'timed_out', declinedBy: hit.data.declined_by ?? null };
      }
      await sleep(2000);
    }
    return { outcome: 'declined', declinedBy: null };
  }

  async run(job: Job): Promise<JobResult> {
    const txs: Record<string, string> = {};
    const ledgers: Record<string, number> = {};
    const note = (step: string, tx: { hash: string; ledger: number }) => {
      txs[step] = tx.hash;
      ledgers[step] = tx.ledger;
    };

    // 1. Post.
    const posted = await this.api.execute<bigint>(this.chain, '/v1/tasks', {
      spec: job.spec,
      bounty: job.bounty.toString(),
      bid_window_secs: job.bidWindowSecs,
      min_reputation: job.minReputation ?? null,
      subtasks: job.subtasks.map((s) => ({ label: s.label, weight_bps: s.weightBps })),
      // Committed on-chain: bidders can hold the requester to it.
      selection_rule: job.rule,
      selection_options: job.rule === 'manual' ? {} : (job.ruleOptions ?? {}),
      required_attestation: job.requiredAttestation ?? null,
    });
    const taskId = BigInt(posted.tx.value);
    note('post_task', posted.tx);
    const committed = posted.response.selection as { rule: string; verified_on_chain: boolean };
    this.log(
      `posted task ${taskId} "${job.name}" with bounty ${fmt(job.bounty)}, selection rule ${committed.rule} ` +
        `(${committed.verified_on_chain ? 'enforced on-chain at award' : 'NOT verified on-chain'}) (tx ${posted.tx.hash})`,
    );
    // A just-created entry can be missing on an RPC node that is a ledger behind.
    const task = await this.#eventually(() => this.muster.getTask(taskId), /TaskNotFound/);

    // 2. Close bidding once the window has elapsed.
    await this.waitUntil(Number(task.bidClosesAt), 'the bid window to close');
    const closed = await this.#eventually(() => this.api.execute(this.chain, `/v1/tasks/${taskId}/close`), /BidWindowOpen/);
    note('close_bidding', closed.tx);
    this.log(`closed bidding (tx ${closed.tx.hash})`);

    // 3. After the reveal window: forfeit unrevealed bonds, select, award.
    await this.waitUntil(Number(task.revealClosesAt), 'the reveal window to close');
    let swept = 0;
    if ((await this.muster.bidsForTask(taskId)).some((b) => b.status === 'committed')) {
      const sweep = await this.#eventually(() => this.api.execute<number>(this.chain, `/v1/tasks/${taskId}/sweep`), /RevealWindowOpen/);
      swept = Number(sweep.tx.value);
      note('sweep_unrevealed', sweep.tx);
      this.log(`swept ${swept} unrevealed bid(s); their bonds are forfeit to the requester (tx ${sweep.tx.hash})`);
    }
    const bids = await this.muster.bidsForTask(taskId);

    const options: Record<string, unknown> = { ...(job.ruleOptions ?? {}) };
    if (job.rule === 'manual') {
      options.picks = Object.fromEntries(
        job.subtasks.map((s, i) => {
          const pick = job.manualPicks?.[s.label];
          if (!pick) throw new Error(`manual rule: no pick configured for "${s.label}"`);
          return [String(i), pick];
        }),
      );
    }
    // What price-only would have done, for comparison in the result.
    const priceOnlySelection = await this.api.post(`/v1/tasks/${taskId}/select`, { rule: 'price_only' });

    let ruleViolation: JobResult['ruleViolation'];
    if (job.policy?.attemptRuleViolation) {
      // A requester that would rather pick its own winner: swap in another
      // revealed bid on subtask 0 and ask for that award instead.
      const honest = (await this.api.post<any>(`/v1/tasks/${taskId}/select`, {})).winning_bid_ids as string[];
      const other = bids.find((b) => b.subtaskId === 0n && b.status === 'revealed' && b.bidId.toString() !== honest[0]);
      if (other) {
        const attemptedBidIds = [other.bidId.toString(), ...honest.slice(1)];
        try {
          await this.api.post(`/v1/tasks/${taskId}/award`, { winning_bid_ids: attemptedBidIds });
          ruleViolation = { attemptedBidIds, rejected: false, contractError: null, message: 'the award was accepted' };
        } catch (err) {
          if (!(err instanceof ApiError)) throw err;
          const contractError = (err.body as { contract_error?: string | null })?.contract_error ?? null;
          ruleViolation = { attemptedBidIds, rejected: true, contractError, message: err.message };
        }
        this.log(`tried to award "${job.subtasks[0]!.label}" to bid ${other.bidId} against the committed rule: ${ruleViolation.message}`);
      }
    }
    const award = await this.#eventually(
      () => this.api.execute(this.chain, `/v1/tasks/${taskId}/award`, { rule: job.rule, options }),
      /RevealWindowOpen/,
    );
    note('award', award.tx);
    const selection = award.response.selection as any;
    for (const s of selection.selections) {
      this.log(`rule ${selection.rule}: "${s.label}" -> ${s.winner.bidder.slice(0, 8)}... at ${fmt(s.winner.price)} (reputation ${s.winner.reputation})`);
    }
    this.log(`awarded task ${taskId} for ${fmt(selection.total)} (tx ${award.tx.hash})`);

    // 4. Fund the escrow; the split is fixed here, before any work starts.
    //    A split that commits a member to less than it bid only forms once
    //    that member has accepted on-chain. If it will not, the deposit comes
    //    back and the requester falls back to paying every member its bid.
    const consent: JobResult['consent'] = [];
    let coalitionId = 0n;
    let members: JobResult['members'] = [];
    for (const split of job.split === 'proportional_to_bid' ? [job.split] : [job.split, 'proportional_to_bid' as const]) {
      const step = consent.length === 0 ? 'fund' : 'fund_retry';
      const fundBody: Record<string, unknown> = { task_id: taskId.toString(), split_method: split };
      if (split === 'shapley_precommit') {
        fundBody.characteristic_function = { players: job.subtasks.map((s) => s.label), values: job.characteristicFunction ?? {} };
      }
      // Right after an abort an RPC node a ledger behind still sees the old coalition forming.
      const funded = await this.#eventually(() => this.api.execute<bigint>(this.chain, '/v1/coalitions', fundBody), /FormationPending/);
      coalitionId = BigInt(funded.tx.value);
      note(step, funded.tx);
      const quoted = funded.response.members as any[];
      members = quoted.map((m) => ({ agent: String(m.agent), subtaskId: Number(m.subtask_id), shareBps: Number(m.share_bps), amount: String(m.amount) }));
      const belowBid = quoted.filter((m) => m.needs_acceptance).map((m) => Number(m.subtask_id));
      this.log(
        `funded coalition ${coalitionId} with ${fmt(String(funded.response.funded_amount))}, split ${split}: ` +
          members.map((m) => `${m.shareBps}bps=${fmt(m.amount)}`).join(', ') +
          ` (tx ${funded.tx.hash})`,
      );
      if (belowBid.length === 0) {
        consent.push({ coalitionId: coalitionId.toString(), split, belowBid, outcome: 'not_needed' });
        break;
      }
      this.log(`coalition ${coalitionId} is forming: member(s) of subtask ${belowBid.join(', ')} were committed less than they bid and must accept`);
      const outcome = await this.#awaitFormation(coalitionId, note, step);
      consent.push({ coalitionId: coalitionId.toString(), split, belowBid, ...outcome });
      if (outcome.outcome === 'accepted') break;
      this.log(`coalition ${coalitionId} did not form (${outcome.outcome}); the deposit was returned. Funding again, paying every member its bid`);
    }

    // 5. Supervise milestones.
    const silent = new Set(job.policy?.silentOn ?? []);
    const toDispute = new Set(job.policy?.disputeOn ?? []);
    const disputes: string[] = [];
    const confirmed = new Set<number>();
    const deadline = Date.now() + (job.settleTimeoutSecs ?? 900) * 1000;
    let coalition: Coalition = await this.#eventually(() => this.muster.getCoalition(coalitionId), /CoalitionNotFound/);
    while (Date.now() < deadline) {
      coalition = await this.muster.getCoalition(coalitionId);
      for (const m of coalition.members) {
        const i = Number(m.subtaskId);
        if (m.status !== 'submitted' || silent.has(i)) continue;
        if (toDispute.has(i)) {
          const d = await this.api.execute<bigint>(this.chain, `/v1/coalitions/${coalitionId}/milestones/${i}/dispute`, {
            reason: job.policy?.disputeReason ?? 'delivery disputed by requester',
          });
          toDispute.delete(i);
          disputes.push(String(d.tx.value));
          note(`dispute_${i}`, d.tx);
          this.log(`disputed milestone ${i} with bond ${fmt(String(d.response.bond))}: dispute ${d.tx.value} (tx ${d.tx.hash})`);
        } else if (!confirmed.has(i) && (await this.acceptable(m.evidence))) {
          try {
            const conf = await this.api.execute(this.chain, `/v1/coalitions/${coalitionId}/milestones/${i}/confirm`);
            confirmed.add(i);
            note(`confirm_${i}`, conf.tx);
            this.log(`confirmed milestone ${i}: ${fmt(m.amount)} paid to ${m.agent.slice(0, 8)}... (tx ${conf.tx.hash})`);
          } catch (err) {
            // The RPC node that served the read can be a ledger behind the one
            // that simulated this call: the milestone was paid in between
            // (auto-release, or our own earlier confirmation). Re-read next round.
            if (!/MilestoneNotSubmitted/.test((err as Error).message)) throw err;
          }
        }
      }
      coalition = await this.muster.getCoalition(coalitionId);
      if (coalition.status === 'complete' || coalition.status === 'dissolved') break;
      await sleep(this.cfg.pollMs ?? 4000);
    }

    // 6. Dissolve.
    let dissolved = coalition.status === 'dissolved';
    if (coalition.status === 'complete') {
      const dis = await this.api.execute(this.chain, `/v1/coalitions/${coalitionId}/dissolve`);
      note('dissolve', dis.tx);
      dissolved = true;
      this.log(`dissolved coalition ${coalitionId} (tx ${dis.tx.hash})`);
      coalition = await this.muster.getCoalition(coalitionId);
    } else if (!dissolved) {
      this.log(`coalition ${coalitionId} did not settle in time (status ${coalition.status})`);
    }

    return {
      name: job.name,
      taskId: taskId.toString(),
      coalitionId: coalitionId.toString(),
      txs,
      ledgers,
      bids: bids.map((b) => ({
        bidId: b.bidId.toString(),
        subtaskId: Number(b.subtaskId),
        bidder: b.bidder,
        status: b.status,
        price: b.price?.toString() ?? null,
        reputation: b.reputationAtBid,
      })),
      selection,
      priceOnlySelection,
      members,
      swept,
      ruleViolation,
      consent,
      disputes,
      final: {
        status: coalition.status,
        released: coalition.released.toString(),
        refunded: coalition.refunded.toString(),
        members: coalition.members.map((m) => ({ subtaskId: Number(m.subtaskId), status: m.status, paid: m.paidAmount.toString() })),
      },
      dissolved,
    };
  }
}
