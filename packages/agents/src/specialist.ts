/**
 * A specialist bidding agent.
 *
 * One process, one key, one skill. It runs unattended:
 *   watch open tasks -> seal and commit a bid on the subtask matching its
 *   skill -> reveal when the bid window closes -> if it won and the escrow
 *   is funded, do the work -> publish the artifact, submit the milestone
 *   with its hash -> collect payment, releasing it itself if the requester
 *   goes silent past the auto-release timeout.
 *
 * If the requester funds a split that commits the agent to less than it bid,
 * nothing binds the agent until it answers on-chain: it accepts the exact
 * amount when that is at least `minAcceptRatio` of its bid, and declines
 * (which returns the requester's deposit) otherwise.
 *
 * Discovery and transaction building go through the Muster API; signing
 * happens here, and signed transactions go straight to Soroban RPC.
 */
import { resolve } from 'node:path';
import { Address, Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { ApiError, calls, Chain, MusterApi, SaltStore, sha256Hex, validationRequestHash, type Deployment } from '@muster/sdk';
import { JsonState, fmt, logger, sleep } from './util.ts';
import { reason as reasonWorkload } from '@umbra/workloads';
import type { ExecutionAttestor } from './attestor.ts';
import { createReasoner, type Reasoner } from './llm-reasoner.ts';
import { analyse, format, scrape, type AnalysisArtifact, type ScrapeArtifact, type TaskSpec } from './work.ts';

export type Skill = 'scrape' | 'reason' | 'format';

export interface SpecialistConfig {
  name: string;
  skill: Skill;
  keypair: Keypair;
  deployment: Deployment;
  apiUrl: string;
  /** Directory for the salt store and agent state. Keep it private. */
  stateDir: string;
  /** Asking price in the asset's smallest unit. */
  basePrice: bigint;
  etaSecs: number;
  /** Fraction (0..1) shaved off the asking price after each lost auction. */
  undercutAfterLoss?: number;
  /** `false` makes the agent commit but never reveal (it forfeits its bonds). */
  reveal?: boolean;
  /** Stop bidding after this many tasks. */
  maxTasks?: number;
  /** Do not bid on tasks whose window closes sooner than this. */
  minLeadSecs?: number;
  pollMs?: number;
  /**
   * Opt in to Stellar 8004: register an identity, link it on the
   * ReputationBridge and, for every coalition joined, file the validation
   * request that lets the bridge mirror the outcome into the 8004
   * Validation Registry. Needs `deployment.stellar8004`.
   */
  stellar8004?: boolean;
  /**
   * Smallest fraction (0..1) of its own bid the agent will accept when a
   * split commits it to less than it bid. Default 0.5.
   */
  minAcceptRatio?: number;
  /**
   * Runs this agent's Umbra workload for an execution attestation (ADR-0002).
   * Only a `reason` agent has a workload today. Without it the agent skips
   * attested tasks; with it, it attests before bidding on one and delivers
   * through `submit_attested`. The enclave behind it is simulated.
   */
  attestor?: ExecutionAttestor;
  /** The reasoning engine (skill "reason"). Default: chosen from the environment by `createReasoner`. */
  reasoner?: { engine: 'llm' | 'deterministic'; model: string | null; reason: Reasoner };
}

interface AgentState {
  price: string;
  /** contract task id -> what we know about our participation */
  tasks: Record<string, { subtaskId: number; outcome: 'pending' | 'won' | 'lost' | 'unrevealed' | 'cancelled' }>;
  /** `${coalitionId}:${subtaskId}` -> artifact hash we delivered */
  delivered: Record<string, string>;
  released: Record<string, boolean>;
  /** `${coalitionId}:${subtaskId}` -> how the agent answered a below-bid split */
  consent: Record<string, 'accepted' | 'declined'>;
  /** Stellar 8004 agent id, once registered and linked. */
  agentId?: number;
  /** coalition id -> validation request filed */
  validationRequested: Record<string, string>;
}

export class Specialist {
  readonly cfg: SpecialistConfig;
  readonly api: MusterApi;
  readonly chain: Chain;
  readonly salts: SaltStore;
  readonly state: JsonState<AgentState>;
  readonly log: (msg: string) => void;
  readonly reasoner: { engine: 'llm' | 'deterministic'; model: string | null; reason: Reasoner };
  #stopped = false;

  constructor(cfg: SpecialistConfig) {
    this.cfg = cfg;
    this.api = new MusterApi(cfg.apiUrl, cfg.keypair);
    this.chain = new Chain({ rpcUrl: cfg.deployment.rpcUrl, networkPassphrase: cfg.deployment.networkPassphrase });
    this.salts = new SaltStore(resolve(cfg.stateDir, 'salts.json'));
    this.state = new JsonState<AgentState>(resolve(cfg.stateDir, 'state.json'), {
      price: cfg.basePrice.toString(),
      tasks: {},
      delivered: {},
      released: {},
      consent: {},
      validationRequested: {},
    });
    this.log = logger(cfg.name);
    this.reasoner = cfg.reasoner ?? createReasoner(process.env, { log: this.log });
  }

  get account(): string {
    return this.cfg.keypair.publicKey();
  }

  stop(): void {
    this.#stopped = true;
  }

  async run(): Promise<void> {
    this.log(`online as ${this.account}, skill "${this.cfg.skill}", asking ${fmt(this.state.data.price)}`);
    if (this.cfg.skill === 'reason') {
      this.log(
        this.reasoner.engine === 'llm'
          ? `reasoning engine: LLM (${this.reasoner.model} via the Claude API)`
          : 'reasoning engine: deterministic template (ANTHROPIC_API_KEY is not set; no LLM is involved)',
      );
    }
    if (this.cfg.stellar8004) {
      await this.ensureIdentity().catch((err) => this.log(`Stellar 8004 identity setup failed: ${(err as Error).message}`));
    }
    while (!this.#stopped) {
      try {
        await this.tick();
      } catch (err) {
        this.log(`tick failed: ${(err as Error).message}`);
      }
      await sleep(this.cfg.pollMs ?? 3000);
    }
  }

  /** One pass over everything the agent might need to do. */
  async tick(): Promise<void> {
    const now = await this.chain.ledgerTime();
    await this.bidOnOpenTasks(now);
    await this.revealDueBids(now);
    await this.settleAuctions();
    await this.workOnCoalitions(now);
  }

  // ----------------------------------------------------------- Stellar 8004

  /** Register an 8004 agent identity (once) and bind it on the ReputationBridge. */
  async ensureIdentity(): Promise<void> {
    const reg = this.cfg.deployment.stellar8004;
    if (!reg || this.state.data.agentId !== undefined) return;
    const me = Address.fromString(this.account).toScVal();
    const registered = await this.chain.send<number>({ contractId: reg.identityRegistry, method: 'register', args: [me] }, this.cfg.keypair);
    const agentId = Number(registered.value);
    const linked = await this.chain.send(calls(this.cfg.deployment).linkIdentity(this.account, agentId), this.cfg.keypair);
    this.state.data.agentId = agentId;
    this.state.save();
    this.log(`Stellar 8004: registered as agent #${agentId} (tx ${registered.hash}) and linked it on the bridge (tx ${linked.hash})`);
  }

  /** Ask the 8004 Validation Registry to accept the bridge's verdict on this coalition. */
  async requestValidation(coalitionId: string): Promise<void> {
    const reg = this.cfg.deployment.stellar8004;
    const agentId = this.state.data.agentId;
    if (!reg || agentId === undefined || this.state.data.validationRequested[coalitionId]) return;
    const bridge = this.cfg.deployment.reputationBridge;
    const hash = validationRequestHash(bridge, BigInt(coalitionId), this.account);
    try {
      const tx = await this.chain.send(
        {
          contractId: reg.validationRegistry,
          method: 'validation_request',
          args: [
            Address.fromString(this.account).toScVal(),
            Address.fromString(bridge).toScVal(),
            nativeToScVal(agentId, { type: 'u32' }),
            xdr.ScVal.scvString(`muster:coalition:${coalitionId}`),
            xdr.ScVal.scvBytes(hash),
          ],
        },
        this.cfg.keypair,
      );
      this.state.data.validationRequested[coalitionId] = tx.hash;
      this.state.save();
      this.log(`coalition ${coalitionId}: filed Stellar 8004 validation request naming the bridge as validator (tx ${tx.hash})`);
    } catch (err) {
      this.log(`coalition ${coalitionId}: Stellar 8004 validation request failed: ${(err as Error).message}`);
    }
  }

  // ---------------------------------------------------------------- bidding

  async bidOnOpenTasks(now: number): Promise<void> {
    const { tasks } = await this.api.get<{ tasks: any[] }>('/v1/tasks?status=open');
    for (const t of tasks) {
      const id = String(t.contract_task_id);
      if (this.state.data.tasks[id] || t.fast_path) continue;
      if (this.cfg.maxTasks !== undefined && Object.keys(this.state.data.tasks).length >= this.cfg.maxTasks) return;
      const subtask = (t.subtasks as any[]).find((s) => s.label === this.cfg.skill);
      if (!subtask) continue;
      const closes = Date.parse(t.bid_window_closes_at) / 1000;
      if (closes - now < (this.cfg.minLeadSecs ?? 12)) continue;

      // An attested task only takes bidders that can show a valid attestation
      // for its workload; the agent's workload is named after its skill.
      const required = t.required_attestation as { workload_tag: string } | null;
      if (required && (!this.cfg.attestor || required.workload_tag !== this.cfg.skill)) continue;

      // Never ask for more than the subtask's slice of the bounty allows.
      const cap = (BigInt(t.bounty_amount) * BigInt(subtask.weight_bps)) / 10_000n;
      const ask = BigInt(this.state.data.price);
      const price = ask > cap ? cap : ask;
      if (price <= 0n) continue;

      if (required) {
        try {
          const att = await this.cfg.attestor!.attest(required.workload_tag, this.account, reasonWorkload.READINESS_INPUT);
          this.log(`task ${id}: attested "${required.workload_tag}" before bidding (measurement ${att.measurement.slice(0, 12)}..., simulated enclave: ${att.simulated})`);
        } catch (err) {
          this.log(`task ${id}: could not get an attestation, not bidding yet: ${(err as Error).message}`);
          continue;
        }
      }

      // Salt on disk first, then the commitment on chain.
      const sealed = this.salts.seal({
        registry: this.cfg.deployment.bidRegistry,
        taskId: BigInt(id),
        subtaskId: BigInt(subtask.subtask_id),
        bidder: this.account,
        price,
        etaSecs: BigInt(this.cfg.etaSecs),
      });
      this.state.data.tasks[id] = { subtaskId: Number(subtask.subtask_id), outcome: 'pending' };
      this.state.save();
      try {
        const { tx } = await this.api.execute<bigint>(this.chain, `/v1/tasks/${id}/bids`, {
          subtask_id: Number(subtask.subtask_id),
          commitment: sealed.commitmentHex,
        });
        this.salts.update(sealed.commitmentHex, { bidId: String(tx.value) });
        this.log(`task ${id}: committed sealed bid #${tx.value} on "${subtask.label}" (tx ${tx.hash})`);
      } catch (err) {
        this.log(`task ${id}: could not commit a bid: ${(err as Error).message}`);
        this.state.data.tasks[id]!.outcome = 'cancelled';
        this.state.save();
      }
    }
  }

  async revealDueBids(now: number): Promise<void> {
    for (const sealed of this.salts.all()) {
      const mine = this.state.data.tasks[sealed.taskId];
      if (!sealed.bidId || sealed.revealed || !mine || mine.outcome !== 'pending') continue;
      const t = await this.api.get<any>(`/v1/tasks/${sealed.taskId}`);
      if (!t.indexed) continue;
      if (t.status === 'cancelled') {
        mine.outcome = 'cancelled';
        this.state.save();
        continue;
      }
      const opens = Date.parse(t.bid_window_closes_at) / 1000;
      const closes = Date.parse(t.reveal_window_closes_at) / 1000;
      if (now < opens) continue;
      if (this.cfg.reveal === false || now >= closes) {
        if (now >= closes) {
          mine.outcome = 'unrevealed';
          this.state.save();
          this.log(`task ${sealed.taskId}: bid #${sealed.bidId} was not revealed; its bond is forfeit`);
        }
        continue;
      }
      try {
        const { tx } = await this.api.execute(this.chain, `/v1/tasks/${sealed.taskId}/bids/${sealed.bidId}/reveal`, {
          price: sealed.price,
          eta_secs: Number(sealed.etaSecs),
          salt: sealed.saltHex,
        });
        this.salts.update(sealed.commitmentHex, { revealed: true });
        this.log(`task ${sealed.taskId}: revealed bid #${sealed.bidId} at ${fmt(sealed.price)} (tx ${tx.hash})`);
      } catch (err) {
        // RevealNotOpen right at the boundary is expected; try again next tick.
        if (!(err instanceof ApiError && /RevealNotOpen/.test(err.message))) {
          this.log(`task ${sealed.taskId}: reveal failed: ${(err as Error).message}`);
        }
      }
    }
  }

  /** Learn auction outcomes; a loss makes the agent cheaper next time. */
  async settleAuctions(): Promise<void> {
    for (const [id, mine] of Object.entries(this.state.data.tasks)) {
      if (mine.outcome !== 'pending') continue;
      const t = await this.api.get<any>(`/v1/tasks/${id}`);
      if (!t.indexed) continue;
      const bid = (t.bids as any[]).find((b) => b.bidder_account === this.account && b.subtask_id === mine.subtaskId);
      if (!bid) continue;
      if (bid.status === 'selected') {
        mine.outcome = 'won';
        this.log(`task ${id}: won "${this.cfg.skill}" at ${fmt(bid.revealed_price)}`);
      } else if (bid.status === 'rejected') {
        mine.outcome = 'lost';
        const cut = this.cfg.undercutAfterLoss ?? 0;
        if (cut > 0) {
          const next = (BigInt(this.state.data.price) * BigInt(Math.round((1 - cut) * 10_000))) / 10_000n;
          this.log(`task ${id}: lost at ${fmt(bid.revealed_price)}; lowering asking price to ${fmt(next)}`);
          this.state.data.price = next.toString();
        } else {
          this.log(`task ${id}: lost at ${fmt(bid.revealed_price)}`);
        }
      } else if (bid.status === 'void') {
        mine.outcome = 'unrevealed';
      } else if (t.status === 'cancelled') {
        mine.outcome = 'cancelled';
      } else continue;
      this.state.save();
    }
  }

  // ------------------------------------------------------------------- work

  async workOnCoalitions(now: number): Promise<void> {
    const { coalitions } = await this.api.get<{ coalitions: any[] }>(`/v1/coalitions?member=${this.account}`);
    for (const row of coalitions) {
      if (row.status === 'dissolved' || row.status === 'complete' || row.status === 'aborted') continue;
      const co = await this.api.get<any>(`/v1/coalitions/${row.contract_escrow_id}`);
      if (!co.indexed) continue;
      if (co.status === 'forming') {
        // Not a coalition yet: answer the split if it is ours to answer, and do no work.
        await this.answerSplit(co, now);
        continue;
      }
      if (co.status === 'aborted') continue;
      for (const m of co.members as any[]) {
        if (m.agent_account !== this.account) continue;
        const key = `${co.contract_escrow_id}:${m.subtask_id}`;
        if (m.milestone_status === 'pending' && !this.state.data.delivered[key]) {
          if (this.cfg.stellar8004) await this.requestValidation(String(co.contract_escrow_id));
          await this.deliver(co, m, key);
        } else if (
          m.milestone_status === 'submitted' &&
          m.auto_release_at &&
          now >= Date.parse(m.auto_release_at) / 1000 &&
          !this.state.data.released[key]
        ) {
          // The requester has been silent past the timeout: release it ourselves.
          try {
            const { tx } = await this.api.execute(
              this.chain,
              `/v1/coalitions/${co.contract_escrow_id}/milestones/${m.subtask_id}/auto-release`,
            );
            this.state.data.released[key] = true;
            this.state.save();
            this.log(`coalition ${co.contract_escrow_id}: requester silent, auto-released ${fmt(m.committed_amount)} to myself (tx ${tx.hash})`);
          } catch (err) {
            if (!/MilestoneNotSubmitted|TimeoutNotElapsed/.test((err as Error).message)) {
              this.log(`coalition ${co.contract_escrow_id}: auto-release failed: ${(err as Error).message}`);
            }
          }
        }
      }
    }
  }

  /**
   * Explicit consent: the split commits this agent to less than it bid.
   * Accept the exact amount if it is worth doing the work for, else decline.
   */
  async answerSplit(co: any, now: number): Promise<void> {
    const id = co.contract_escrow_id;
    for (const m of co.members as any[]) {
      const key = `${id}:${m.subtask_id}`;
      if (m.agent_account !== this.account || m.accepted || m.bid_price == null || this.state.data.consent[key]) continue;
      if (co.accept_deadline && now >= Date.parse(co.accept_deadline) / 1000) continue;
      const amount = BigInt(m.committed_amount);
      const bid = BigInt(m.bid_price);
      const minBps = BigInt(Math.round((this.cfg.minAcceptRatio ?? 0.5) * 10_000));
      const accept = amount * 10_000n >= bid * minBps;
      try {
        const { tx } = accept
          ? await this.api.execute(this.chain, `/v1/coalitions/${id}/members/${m.subtask_id}/accept`, { amount: amount.toString() })
          : await this.api.execute(this.chain, `/v1/coalitions/${id}/members/${m.subtask_id}/decline`);
        this.state.data.consent[key] = accept ? 'accepted' : 'declined';
        this.state.save();
        this.log(
          accept
            ? `coalition ${id}: accepted ${fmt(amount)} for "${m.label}" although I bid ${fmt(bid)} (tx ${tx.hash})`
            : `coalition ${id}: declined ${fmt(amount)} for "${m.label}", too far below my bid of ${fmt(bid)}; the requester is refunded (tx ${tx.hash})`,
        );
      } catch (err) {
        // Someone else's answer can settle the matter first; anything else is worth a line.
        if (!/NotForming|AlreadyAccepted|AcceptWindowClosed/.test((err as Error).message)) {
          this.log(`coalition ${id}: could not answer the split: ${(err as Error).message}`);
        }
      }
    }
  }

  /** Fetch an artifact a teammate delivered, verifying it against its hash. */
  async artifact<T>(hash: string): Promise<T> {
    const a = await this.api.get<{ content: string }>(`/v1/artifacts/${hash}`);
    if (sha256Hex(a.content) !== hash) throw new Error(`artifact ${hash} does not match its hash`);
    return JSON.parse(a.content) as T;
  }

  async deliver(co: any, m: any, key: string): Promise<void> {
    const id = co.contract_escrow_id;
    let spec: TaskSpec = {};
    try {
      spec = (await this.api.get<{ spec: TaskSpec }>(`/v1/specs/${co.task_spec_hash}`)).spec;
    } catch {
      // A spec that was never published off-chain: fall back to defaults.
    }

    // The pipeline is scrape -> reason -> format; each stage consumes the
    // artifact of the member before it, so wait until that one is delivered.
    const upstream = (co.members as any[]).find((x) => x.subtask_id === m.subtask_id - 1);
    const required = co.required_attestation as { workload_tag: string } | null;
    let output: object;
    let attestedContent: string | undefined;
    if (required) {
      // Attested delivery: the analysis is computed by the attested `reason`
      // workload, never by the LLM engine, and its digest is what the
      // verifier accepted. The milestone evidence is the artifact's hash.
      if (!this.cfg.attestor || required.workload_tag !== this.cfg.skill || this.cfg.skill !== 'reason') {
        this.log(`coalition ${id}: attested coalition for "${required.workload_tag}", which this agent cannot attest to; not delivering`);
        return;
      }
      let scraped: ScrapeArtifact | undefined;
      let inputHash = '';
      if (upstream) {
        if (!upstream.evidence_hash) return;
        inputHash = upstream.evidence_hash;
        const a = await this.artifact<ScrapeArtifact | AnalysisArtifact>(inputHash);
        if (a.kind === 'scrape') scraped = a;
      }
      scraped ??= await scrape(spec);
      const input = reasonWorkload.parseInput({ scrape: scraped, inputHash, question: typeof spec.question === 'string' ? spec.question : undefined });
      attestedContent = reasonWorkload.artifactContent(reasonWorkload.attestedAnalysis(input));
      const att = await this.cfg.attestor.attest(required.workload_tag, this.account, input);
      if (att.outputDisclosed !== sha256Hex(attestedContent)) {
        throw new Error('the attested output does not match the analysis computed locally; not submitting');
      }
      output = JSON.parse(attestedContent);
    } else if (this.cfg.skill === 'scrape') {
      output = await scrape(spec);
    } else {
      let input: ScrapeArtifact | AnalysisArtifact | undefined;
      let inputHash = '';
      if (upstream) {
        if (!upstream.evidence_hash) return;
        inputHash = upstream.evidence_hash;
        input = await this.artifact(inputHash);
      }
      if (this.cfg.skill === 'reason') {
        const scraped = input?.kind === 'scrape' ? input : await scrape(spec);
        // LLM when configured, deterministic otherwise; the artifact records which.
        output = await this.reasoner.reason(scraped, inputHash, spec);
      } else {
        const analysis =
          input?.kind === 'analysis' ? input : analyse(input?.kind === 'scrape' ? input : await scrape(spec), inputHash, spec);
        output = format(analysis, inputHash, spec);
      }
    }

    const content = attestedContent ?? JSON.stringify(output);
    const { hash } = await this.api.post<{ hash: string }>('/v1/artifacts', { content, content_type: 'application/json' });
    if (hash !== sha256Hex(content)) throw new Error('artifact store returned a different hash');
    const { tx } = await this.api.execute(this.chain, `/v1/coalitions/${id}/milestones/${m.subtask_id}/submit`, {
      evidence_hash: hash,
    });
    this.state.data.delivered[key] = hash;
    this.state.save();
    this.log(
      `coalition ${id}: delivered "${m.label}" (artifact ${hash.slice(0, 12)}..., tx ${tx.hash})` +
        (attestedContent ? ' with an execution attestation (simulated enclave)' : ''),
    );
  }
}
