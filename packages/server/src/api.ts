/**
 * The Muster reference API (PRD §9).
 *
 * Reads are served from the indexed data model. Every state-changing
 * endpoint returns prepared, unsigned transaction XDR for the authenticated
 * account to sign and submit itself: the API holds no user keys and cannot
 * move funds. `auto_release` and `expire_dispute` are permissionless on
 * chain; their endpoints simply build the call for whoever asks.
 */
import { StrKey } from '@stellar/stellar-sdk';
import {
  canonicalDeclaration,
  committedRule,
  engineRule,
  isVerifiedOnChain,
  selectWinners,
  SelectionError,
  shapley,
  ShapleyError,
  type BidCandidate,
  type CommittedRule,
} from '@muster/engine';
import {
  canonicalJson,
  decodeAttestationStatus,
  flatBps,
  hashJson,
  memberAmounts,
  Muster,
  MusterError,
  proportionalBps,
  sha256Hex,
  verifierCalls,
  type Call,
  type Deployment,
  type DisputeOutcome,
  type SplitMethod,
} from '@muster/sdk';
import { Auth, AuthError, ChallengeError } from './auth.ts';
import type { Db, Row } from './db.ts';
import { HttpError, optHash, RawResponse, reqAmount, reqInt, reqString, Router, type Ctx } from './http.ts';
import type { Indexer } from './indexer.ts';
import { WEBHOOK_EVENT_TYPES } from './projections.ts';
import {
  agentProfile,
  allEvents,
  ATTESTATION_SCOPE,
  coalitionTimeline,
  getDispute,
  listAgents,
  listDisputes,
  taskEvents,
  verifierRegistry,
} from './read-model.ts';
import type { Webhooks } from './webhooks.ts';

export interface ApiDeps {
  db: Db;
  deployment: Deployment;
  muster: Muster;
  auth: Auth;
  webhooks: Webhooks;
  indexer?: Indexer;
  /** Read the chain for the live parts of agent profiles (default true). */
  liveReads?: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hexOf = (v: unknown) => (v == null ? null : Buffer.from(v as Uint8Array).toString('hex'));
const iso = (v: unknown) => (v == null ? null : new Date(v as string).toISOString());

/** How a task's committed selection rule is reported: `manual` is never verified, and says so. */
function ruleView(rule: CommittedRule) {
  return {
    rule: rule.kind,
    weight_hundredths: rule.kind === 'price_reputation_weighted' ? rule.weightHundredths : null,
    verified_on_chain: isVerifiedOnChain(rule),
  };
}

function rowRule(t: Row): CommittedRule {
  if (t.selection_rule === 'price_reputation_weighted') return { kind: 'price_reputation_weighted', weightHundredths: Number(t.selection_weight_hundredths) };
  return { kind: t.selection_rule === 'price_only' ? 'price_only' : 'manual' };
}

export { ATTESTATION_SCOPE };

/** A task's (and its coalition's) execution-attestation requirement, or null. */
function requiredAttestationView(t: Row) {
  if (!t.attestation_workload) return null;
  return { workload_tag: t.attestation_workload, verifier: t.attestation_verifier, simulated: true, scope: ATTESTATION_SCOPE };
}

const WORKLOAD_TAG = /^[A-Za-z0-9_]{1,32}$/;
/** How long an agent profile waits for its live chain reads. */
const LIVE_READ_MS = Number(process.env.MUSTER_LIVE_READ_MS ?? 4000);

function taskView(t: Row) {
  return {
    id: t.id,
    contract_task_id: t.contract_task_id,
    requester_account: t.requester_account,
    spec_hash: hexOf(t.spec_hash),
    spec_uri: t.spec_uri,
    bounty_amount: String(t.bounty_amount),
    bounty_asset: t.bounty_asset,
    bid_window_closes_at: iso(t.bid_window_closes_at),
    reveal_window_closes_at: iso(t.reveal_window_closes_at),
    bid_bond: String(t.bid_bond),
    min_reputation_score: t.min_reputation_score,
    status: t.status,
    awarded_amount: t.awarded_amount == null ? null : String(t.awarded_amount),
    fast_path: t.fast_path,
    selection: ruleView(rowRule(t)),
    required_attestation: requiredAttestationView(t),
    created_at: iso(t.created_at),
    updated_at: iso(t.updated_at),
  };
}

export function buildRouter(deps: ApiDeps): Router {
  const { db, deployment, muster, auth, webhooks } = deps;
  const c = muster.calls;
  const r = new Router();

  r.onError = (err) => {
    if (err instanceof AuthError) return new HttpError(401, err.message);
    if (err instanceof ChallengeError) return new HttpError(400, err.message);
    if (err instanceof MusterError) {
      // The simulation rejected the call: report the contract's own reason.
      return new HttpError(422, err.message, { contract_error: err.contractError ?? null, code: err.code ?? null });
    }
    if (err instanceof SelectionError || err instanceof ShapleyError) return new HttpError(422, err.message);
    return undefined;
  };

  const authed = (ctx: Ctx) => auth.verify(ctx.req.headers.authorization);
  const unsigned = async (source: string, call: Call, extra: Record<string, unknown> = {}) => ({
    xdr: await muster.chain.buildUnsigned(source, call),
    network_passphrase: deployment.networkPassphrase,
    contract: call.contractId,
    method: call.method,
    ...extra,
  });

  // -------------------------------------------------------- id resolution

  async function taskId(id: string): Promise<bigint> {
    if (/^\d+$/.test(id)) return BigInt(id);
    if (!UUID.test(id)) throw new HttpError(400, 'task id must be a uuid or an on-chain task id');
    const rows = await db.query('SELECT contract_task_id FROM task WHERE id = $1', [id]);
    if (!rows[0]) throw new HttpError(404, 'task not found');
    return BigInt(rows[0].contract_task_id);
  }
  async function coalitionId(id: string): Promise<bigint> {
    if (/^\d+$/.test(id)) return BigInt(id);
    if (!UUID.test(id)) throw new HttpError(400, 'coalition id must be a uuid or an on-chain coalition id');
    const rows = await db.query('SELECT contract_escrow_id FROM coalition WHERE id = $1', [id]);
    if (!rows[0]) throw new HttpError(404, 'coalition not found');
    return BigInt(rows[0].contract_escrow_id);
  }
  async function bidId(id: string): Promise<bigint> {
    if (/^\d+$/.test(id)) return BigInt(id);
    if (!UUID.test(id)) throw new HttpError(400, 'bid id must be a uuid or an on-chain bid id');
    const rows = await db.query('SELECT contract_bid_id FROM bid WHERE id = $1', [id]);
    if (!rows[0]) throw new HttpError(404, 'bid not found');
    return BigInt(rows[0].contract_bid_id);
  }
  async function disputeId(id: string): Promise<bigint> {
    if (/^\d+$/.test(id)) return BigInt(id);
    if (!UUID.test(id)) throw new HttpError(400, 'dispute id must be a uuid or an on-chain dispute id');
    const rows = await db.query('SELECT contract_dispute_id FROM dispute WHERE id = $1', [id]);
    if (!rows[0]) throw new HttpError(404, 'dispute not found');
    return BigInt(rows[0].contract_dispute_id);
  }
  const subtaskParam = (ctx: Ctx) => {
    if (!/^\d{1,4}$/.test(ctx.params.subtask_id ?? '')) throw new HttpError(400, 'subtask id must be the on-chain subtask index');
    return BigInt(ctx.params.subtask_id!);
  };

  /** A task as indexed: subtasks, bids (sealed until revealed), award and live coalition. */
  async function taskDetail(t: Row) {
    const subs = await db.query('SELECT * FROM subtask WHERE task_id = $1 ORDER BY contract_subtask_id', [t.id]);
    const bids = await db.query(
      `SELECT b.*, s.contract_subtask_id FROM bid b LEFT JOIN subtask s ON s.id = b.subtask_id
       WHERE b.task_id = $1 ORDER BY b.created_at, (b.contract_bid_id)::numeric`,
      [t.id],
    );
    // A task can have had coalitions that never formed; report the live one.
    const coalition = await db.query(
      `SELECT id, contract_escrow_id, status FROM coalition WHERE task_id = $1
       ORDER BY (status = 'aborted'), (contract_escrow_id)::bigint DESC`,
      [t.id],
    );
    return {
      indexed: true,
      ...taskView(t),
      subtasks: subs.map((s) => ({
        id: s.id,
        subtask_id: s.contract_subtask_id,
        label: s.label,
        spec_hash: hexOf(s.spec_hash),
        weight_bps: s.weight_bps,
      })),
      bids: bids.map((b) => ({
        id: b.id,
        contract_bid_id: b.contract_bid_id,
        subtask_id: b.contract_subtask_id,
        bidder_account: b.bidder_account,
        commitment_hash: hexOf(b.commitment_hash),
        revealed_price: b.revealed_price == null ? null : String(b.revealed_price),
        revealed_eta_s: b.revealed_eta_s,
        reputation_score_at_bid: b.reputation_score_at_bid,
        attested: b.attested,
        status: b.status,
        created_at: iso(b.created_at),
      })),
      award: {
        awarded: !['open', 'bidding_closed', 'cancelled'].includes(t.status),
        awarded_amount: t.awarded_amount == null ? null : String(t.awarded_amount),
        winning_bid_ids: bids.filter((b) => b.status === 'selected').map((b) => b.contract_bid_id),
      },
      coalition: coalition[0]
        ? { id: coalition[0].id, contract_escrow_id: coalition[0].contract_escrow_id, status: coalition[0].status }
        : null,
    };
  }

  /** A coalition as indexed: split, members, milestones and disputes. */
  async function coalitionDetail(co: Row) {
    const members = await db.query(
      `SELECT m.*, s.label FROM coalition_member m JOIN subtask s ON s.id = m.subtask_id
       WHERE m.coalition_id = $1 ORDER BY m.contract_subtask_id`,
      [co.id],
    );
    const disputes = await db.query('SELECT * FROM dispute WHERE coalition_id = $1 ORDER BY opened_at', [co.id]);
    return {
      indexed: true,
      id: co.id,
      contract_escrow_id: co.contract_escrow_id,
      task_id: co.task_id,
      contract_task_id: co.contract_task_id,
      requester_account: co.requester_account,
      bounty_asset: co.bounty_asset,
      task_spec_hash: hexOf(co.task_spec_hash),
      split_method: co.split_method,
      split_commitment: hexOf(co.split_commitment),
      funded_amount: String(co.funded_amount),
      funded_at: iso(co.funded_at),
      funded_tx_hash: co.funded_tx_hash,
      arbiter_account: co.arbiter_account,
      auto_release_secs: co.auto_release_secs,
      dispute_expiry_secs: co.dispute_expiry_secs,
      fast_path: co.fast_path,
      status: co.status,
      accept_deadline: iso(co.accept_deadline),
      formed_at: iso(co.formed_at),
      required_attestation: requiredAttestationView(co),
      members: members.map((m) => ({
        agent_account: m.agent_account,
        subtask_id: m.contract_subtask_id,
        label: m.label,
        committed_share_bps: m.committed_share_bps,
        committed_amount: String(m.committed_amount),
        bid_price: m.bid_price == null ? null : String(m.bid_price),
        accepted: m.accepted,
        paid_amount: String(m.paid_amount),
        milestone_status: m.milestone_status,
        evidence_hash: hexOf(m.evidence_hash),
        attested: m.attested,
        auto_release_at: iso(m.auto_release_at),
        paid_tx_hash: m.paid_tx_hash,
      })),
      disputes: disputes.map((d) => ({
        id: d.id,
        contract_dispute_id: d.contract_dispute_id,
        subtask_id: d.contract_subtask_id,
        member_account: d.member_account,
        raised_by: d.raised_by,
        reason: d.reason,
        bond_amount: String(d.bond_amount),
        status: d.status,
        expires_at: iso(d.expires_at),
        opened_at: iso(d.opened_at),
        resolved_at: iso(d.resolved_at),
      })),
    };
  }

  // ------------------------------------------------------------- service

  r.get('/health', async () => {
    const state = await db.query('SELECT last_ledger, updated_at FROM indexer_state WHERE id = 1');
    return {
      ok: true,
      network: deployment.network,
      database: db.kind,
      indexer: {
        last_ledger: state[0]?.last_ledger ?? 0,
        updated_at: iso(state[0]?.updated_at),
        last_error: deps.indexer?.lastError ?? null,
      },
      contracts: {
        task_board: deployment.taskBoard,
        bid_registry: deployment.bidRegistry,
        coalition_escrow: deployment.coalitionEscrow,
        coalition_lifecycle: deployment.coalitionLifecycle,
        reputation_bridge: deployment.reputationBridge,
        bounty_asset: deployment.asset.contractId,
      },
    };
  });

  // SEP-10. `GET /auth` and `POST /auth` are the WEB_AUTH_ENDPOINT the
  // stellar.toml advertises; the /v1/auth/* paths are older aliases.
  const challenge = (ctx: Ctx) =>
    auth.challenge({
      account: ctx.query.get('account') ?? '',
      memo: ctx.query.get('memo'),
      home_domain: ctx.query.get('home_domain'),
      client_domain: ctx.query.get('client_domain'),
    });
  const token = async (ctx: Ctx) => {
    const { token, expires_at, account } = await auth.token(reqString(ctx.body, 'transaction'));
    return { token, expires_at, account };
  };
  r.get('/auth', challenge);
  r.post('/auth', token);
  r.get('/v1/auth/challenge', challenge);
  r.post('/v1/auth/token', token);
  r.get('/.well-known/stellar.toml', () => new RawResponse(auth.stellarToml(), 'text/plain; charset=utf-8'));

  /** Relay an already-signed transaction to the network. Convenience only. */
  r.post('/v1/transactions', async (ctx) => {
    authed(ctx);
    const res = await muster.chain.submit(reqString(ctx.body, 'xdr'), 'submit');
    return { hash: res.hash, ledger: res.ledger, closed_at: new Date(res.closedAt * 1000).toISOString(), return_value: res.value };
  });

  // --------------------------------------------------------------- tasks

  r.post('/v1/tasks', async (ctx) => {
    const requester = authed(ctx);
    const body = ctx.body;
    const bounty = reqAmount(body, 'bounty');
    const bidWindowSecs = reqInt(body, 'bid_window_secs', 1, 365 * 86_400);
    const minReputation = body.min_reputation == null ? null : reqInt(body, 'min_reputation', 0, 100);
    let specHash = optHash(body, 'spec_hash');
    if (body.spec !== undefined) {
      if (typeof body.spec !== 'object' || body.spec === null) throw new HttpError(400, '"spec" must be a JSON object');
      const h = hashJson(body.spec);
      if (specHash && specHash !== h) throw new HttpError(400, '"spec_hash" does not match the hash of "spec"');
      specHash = h;
      await db.query(
        'INSERT INTO spec (hash, content, created_by) VALUES ($1,$2,$3) ON CONFLICT (hash) DO NOTHING',
        [Buffer.from(h, 'hex'), canonicalJson(body.spec), requester],
      );
    }
    if (!specHash) throw new HttpError(400, 'either "spec" or "spec_hash" is required');

    let subtasks: Array<{ label: string; specHash: string; weightBps: number }> | undefined;
    if (body.subtasks !== undefined) {
      if (!Array.isArray(body.subtasks) || body.subtasks.length === 0) throw new HttpError(400, '"subtasks" must be a non-empty array');
      subtasks = body.subtasks.map((s: any, i: number) => {
        if (!s || typeof s.label !== 'string' || !s.label) throw new HttpError(400, `subtasks[${i}].label is required`);
        const weightBps = reqInt(s, 'weight_bps', 1, 10_000);
        const spec = s.spec ?? { task: specHash, label: s.label };
        return { label: s.label, specHash: optHash(s, 'spec_hash') ?? hashJson(spec), weightBps };
      });
      const sum = subtasks!.reduce((a, s) => a + s.weightBps, 0);
      if (sum !== 10_000) throw new HttpError(400, `subtask weights must sum to 10000 bps, got ${sum}`);
    }
    // The rule is committed on-chain with the task. `manual` (the default)
    // leaves the choice to the requester and is not verified by anything.
    const rule = committedRule(
      typeof body.selection_rule === 'string' ? body.selection_rule : 'manual',
      typeof body.selection_options === 'object' && body.selection_options !== null ? body.selection_options : {},
    );
    // An Umbra workload every bidder and every delivery must be attested for (ADR-0002).
    let workloadTag: string | undefined;
    if (body.required_attestation != null) {
      const tag = typeof body.required_attestation === 'string' ? body.required_attestation : body.required_attestation?.workload_tag;
      if (typeof tag !== 'string' || !WORKLOAD_TAG.test(tag)) {
        throw new HttpError(400, '"required_attestation" must be a workload tag (1-32 characters of [A-Za-z0-9_])');
      }
      workloadTag = tag;
    }
    return unsigned(requester, c.postTask({ requester, specHash, bounty, bidWindowSecs, minReputation, subtasks, rule, workloadTag }), {
      required_attestation: workloadTag
        ? { workload_tag: workloadTag, verifier: deployment.verifier ?? null, simulated: true, scope: ATTESTATION_SCOPE }
        : null,
      selection: ruleView(rule),
      spec_hash: specHash,
      spec_uri: body.spec !== undefined ? `/v1/specs/${specHash}` : null,
    });
  });

  r.get('/v1/tasks', async (ctx) => {
    const where: string[] = [];
    const params: unknown[] = [];
    for (const [param, column] of [
      ['status', 'status'],
      ['requester', 'requester_account'],
    ] as const) {
      const v = ctx.query.get(param);
      if (v) {
        params.push(v);
        where.push(`${column} = $${params.length}`);
      }
    }
    const limit = Math.min(Number(ctx.query.get('limit') ?? 50) || 50, 200);
    const rows = await db.query(
      `SELECT * FROM task ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY (contract_task_id)::bigint DESC LIMIT ${limit}`,
      params,
    );
    const out = [];
    for (const t of rows) {
      const subs = await db.query('SELECT contract_subtask_id, label, spec_hash, weight_bps FROM subtask WHERE task_id = $1 ORDER BY contract_subtask_id', [t.id]);
      out.push({
        ...taskView(t),
        subtasks: subs.map((s) => ({ subtask_id: s.contract_subtask_id, label: s.label, spec_hash: hexOf(s.spec_hash), weight_bps: s.weight_bps })),
      });
    }
    return { tasks: out };
  });

  r.get('/v1/tasks/{id}', async (ctx) => {
    const id = await taskId(ctx.params.id!);
    const rows = await db.query('SELECT * FROM task WHERE contract_task_id = $1', [id.toString()]);
    const t = rows[0];
    if (!t) {
      // Not indexed (yet): answer from the chain so callers are never blocked on indexer lag.
      let onChain;
      try {
        onChain = await muster.getTask(id);
      } catch (err) {
        if (err instanceof MusterError && err.contractError === 'TaskNotFound') throw new HttpError(404, 'task not found');
        throw err;
      }
      return { indexed: false, contract_task_id: id.toString(), on_chain: onChain };
    }
    return taskDetail(t);
  });

  r.post('/v1/tasks/{id}/close', async (ctx) => unsigned(authed(ctx), c.closeBidding(await taskId(ctx.params.id!))));

  r.post('/v1/tasks/{id}/sweep', async (ctx) => unsigned(authed(ctx), c.sweepUnrevealed(await taskId(ctx.params.id!))));

  r.post('/v1/tasks/{id}/cancel', async (ctx) => {
    const requester = authed(ctx);
    return unsigned(requester, c.cancel(requester, await taskId(ctx.params.id!)));
  });

  /** Commit a sealed bid. The API only ever sees the commitment, never the price or salt. */
  r.post('/v1/tasks/{id}/bids', async (ctx) => {
    const bidder = authed(ctx);
    const commitment = optHash(ctx.body, 'commitment');
    if (!commitment) throw new HttpError(400, '"commitment" is required: 32 bytes of hex (see the SDK\'s bidCommitment)');
    const subtask = ctx.body.subtask_id == null ? null : BigInt(reqInt(ctx.body, 'subtask_id', 0, 65_535));
    return unsigned(bidder, c.commitBid(bidder, await taskId(ctx.params.id!), subtask, commitment));
  });

  r.post('/v1/tasks/{id}/bids/{bid_id}/reveal', async (ctx) => {
    const bidder = authed(ctx);
    const salt = optHash(ctx.body, 'salt');
    if (!salt) throw new HttpError(400, '"salt" is required: 32 bytes of hex');
    return unsigned(
      bidder,
      c.revealBid(bidder, await bidId(ctx.params.bid_id!), reqAmount(ctx.body, 'price'), BigInt(reqInt(ctx.body, 'eta_secs', 1)), salt),
    );
  });

  /**
   * Read the revealed bids from the chain and run a selection rule over
   * them. With no rule given, the task's committed rule is used.
   */
  async function runSelection(id: bigint, rule: string | undefined, options: Record<string, unknown> | undefined) {
    const [task, bids] = await Promise.all([muster.getTask(id), muster.bidsForTask(id)]);
    if (rule === undefined) {
      // A manual task has no rule to recompute; price-only is the dry-run default.
      const committed = task.selection.kind === 'manual' ? { name: 'price_only', options } : engineRule(task.selection);
      rule = committed.name;
      options = committed.options;
    }
    const candidates: BidCandidate[] = bids
      .filter((b) => (b.status === 'revealed' || b.status === 'selected') && b.price !== null && b.etaSecs !== null)
      .map((b) => ({
        bidId: b.bidId,
        subtaskId: Number(b.subtaskId),
        bidder: b.bidder,
        price: b.price!,
        etaSecs: Number(b.etaSecs),
        reputation: b.reputationAtBid,
      }));
    const result = selectWinners(rule, candidates, task.subtasks.length, options);
    return {
      rule: result.rule,
      committed: ruleView(task.selection),
      // On an attested task the contract refuses a bid without a valid execution
      // attestation, so every candidate ranked here held one when it committed.
      attestation: task.attestation
        ? {
            workload_tag: task.attestation.workloadTag,
            verifier: task.attestation.verifier,
            every_bid_attested_at_commit: true,
            simulated: true,
            scope: ATTESTATION_SCOPE,
          }
        : null,
      winning_bid_ids: result.winningBidIds.map(String),
      total: result.total.toString(),
      selections: result.selections.map((s) => ({
        subtask_id: s.subtaskId,
        label: task.subtasks[s.subtaskId]?.label,
        winner: { bid_id: s.winner.bidId.toString(), bidder: s.winner.bidder, price: s.winner.price.toString(), reputation: s.winner.reputation },
        ranking: s.ranking.map((x) => ({
          bid_id: x.bid.bidId.toString(),
          bidder: x.bid.bidder,
          price: x.bid.price.toString(),
          eta_secs: x.bid.etaSecs,
          reputation: x.bid.reputation,
          score: x.score,
        })),
      })),
    };
  }

  /** Dry-run a selection rule. Changes nothing. */
  r.post('/v1/tasks/{id}/select', async (ctx) =>
    runSelection(await taskId(ctx.params.id!), typeof ctx.body.rule === 'string' ? ctx.body.rule : undefined, ctx.body.options),
  );

  r.post('/v1/tasks/{id}/award', async (ctx) => {
    const requester = authed(ctx);
    const id = await taskId(ctx.params.id!);
    let winning: bigint[];
    let selection: unknown = null;
    if (Array.isArray(ctx.body.winning_bid_ids)) {
      winning = [];
      for (const b of ctx.body.winning_bid_ids as unknown[]) winning.push(await bidId(String(b)));
    } else {
      const task = await muster.getTask(id);
      const verified = isVerifiedOnChain(task.selection);
      if (typeof ctx.body.rule !== 'string' && !verified) {
        throw new HttpError(400, 'give either "winning_bid_ids" or a selection "rule" (this task committed to the manual rule)');
      }
      if (typeof ctx.body.rule === 'string' && verified) {
        // The contract will enforce the committed rule; refuse a different one up front.
        const asked = committedRule(ctx.body.rule, ctx.body.options ?? {});
        if (JSON.stringify(asked) !== JSON.stringify(task.selection)) {
          throw new HttpError(409, `this task committed on-chain to ${JSON.stringify(ruleView(task.selection))}; it cannot be awarded under another rule`);
        }
      }
      const sel = await runSelection(id, verified ? undefined : ctx.body.rule, ctx.body.options);
      winning = sel.winning_bid_ids.map(BigInt);
      if (verified) {
        // The engine and the contract must name the same winners. If they ever
        // disagree, say so here rather than hand out a transaction that fails.
        const onChain = await muster.ruleWinners(id);
        if (onChain.join(',') !== winning.join(',')) {
          throw new HttpError(500, `selection engine (${winning.join(',')}) and BidRegistry.rule_winners (${onChain.join(',')}) disagree`);
        }
        selection = { ...sel, contract_winning_bid_ids: onChain.map(String) };
      } else selection = sel;
    }
    // Simulation runs the contract's own check: an award that breaks a committed rule fails here with RuleViolation.
    return unsigned(requester, c.award(requester, id, winning), { winning_bid_ids: winning.map(String), selection });
  });

  // ---------------------------------------------------------- coalitions

  r.post('/v1/coalitions', async (ctx) => {
    const requester = authed(ctx);
    const id = await taskId(String(ctx.body.task_id ?? ''));
    const task = await muster.getTask(id);
    if (task.awards.length === 0) throw new HttpError(409, 'task has no awards yet');
    const prices = task.awards.map((a) => a.price);
    const kind = String(ctx.body.split_method ?? 'proportional_to_bid');
    let split: SplitMethod;
    let bps: number[];
    let declaration: string | null = null;
    if (kind === 'flat') {
      split = { kind: 'flat' };
      bps = flatBps(prices.length);
    } else if (kind === 'proportional_to_bid') {
      split = { kind: 'proportional_to_bid' };
      bps = proportionalBps(prices);
    } else if (kind === 'shapley_precommit') {
      if (ctx.body.characteristic_function) {
        const cf = ctx.body.characteristic_function;
        const players: string[] = Array.isArray(cf.players) ? cf.players : task.subtasks.map((s) => s.label);
        if (players.length !== prices.length) throw new HttpError(400, 'the characteristic function must have one player per subtask, in subtask order');
        const result = shapley({ players, values: cf.values ?? {} });
        bps = result.bps;
        split = { kind: 'shapley_precommit', commitment: result.commitment };
        declaration = canonicalDeclaration({ players, values: cf.values ?? {} });
        // Keep the declaration retrievable by its hash so the split is auditable.
        await db.query(
          'INSERT INTO spec (hash, content, created_by) VALUES ($1,$2,$3) ON CONFLICT (hash) DO NOTHING',
          [result.commitment, declaration, requester],
        );
      } else {
        const commitment = optHash(ctx.body, 'commitment');
        if (!commitment || !Array.isArray(ctx.body.shares_bps)) {
          throw new HttpError(400, 'shapley_precommit needs "characteristic_function", or "shares_bps" with a "commitment"');
        }
        bps = (ctx.body.shares_bps as unknown[]).map(Number);
        split = { kind: 'shapley_precommit', commitment: Buffer.from(commitment, 'hex') };
      }
    } else {
      throw new HttpError(400, 'split_method must be flat, proportional_to_bid or shapley_precommit');
    }
    if (bps.length !== prices.length || bps.some((b) => !Number.isInteger(b) || b < 1) || bps.reduce((a, b) => a + b, 0) !== 10_000) {
      throw new HttpError(422, 'shares must be one positive integer per member and sum to exactly 10000 bps');
    }
    const amounts = memberAmounts(split, prices, bps);
    const members = task.awards.map((a, i) => ({ agent: a.bidder, shareBps: bps[i]! }));
    return unsigned(requester, c.fund(requester, id, members, split), {
      contract_task_id: id.toString(),
      split_method: kind,
      split_commitment: split.kind === 'shapley_precommit' ? Buffer.from(split.commitment).toString('hex') : null,
      shapley_declaration_uri: declaration ? `/v1/specs/${sha256Hex(declaration)}` : null,
      funded_amount: task.awardedAmount.toString(),
      members: task.awards.map((a, i) => ({
        agent: a.bidder,
        subtask_id: Number(a.subtaskId),
        bid_price: a.price.toString(),
        share_bps: bps[i],
        amount: amounts[i]!.toString(),
        // Committed less than it bid: this member must accept on-chain before the coalition forms.
        needs_acceptance: amounts[i]! < a.price,
      })),
      forms_immediately: amounts.every((amount, i) => amount >= prices[i]!),
    });
  });

  r.get('/v1/coalitions', async (ctx) => {
    const where: string[] = [];
    const params: unknown[] = [];
    const status = ctx.query.get('status');
    if (status) {
      params.push(status);
      where.push(`c.status = $${params.length}`);
    }
    const member = ctx.query.get('member');
    if (member) {
      params.push(member);
      where.push(`EXISTS (SELECT 1 FROM coalition_member m WHERE m.coalition_id = c.id AND m.agent_account = $${params.length})`);
    }
    const rows = await db.query(
      `SELECT c.id, c.contract_escrow_id, c.status, c.split_method, c.funded_amount, t.contract_task_id,
              t.attestation_verifier, t.attestation_workload
       FROM coalition c JOIN task t ON t.id = c.task_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY (c.contract_escrow_id)::bigint DESC LIMIT 200`,
      params,
    );
    return {
      coalitions: rows.map(({ attestation_verifier: _v, attestation_workload: _w, ...x }) => ({
        ...x,
        funded_amount: String(x.funded_amount),
        required_attestation: requiredAttestationView({ attestation_verifier: _v, attestation_workload: _w }),
      })),
    };
  });

  r.get('/v1/coalitions/{id}', async (ctx) => {
    const id = await coalitionId(ctx.params.id!);
    const rows = await db.query(
      `SELECT c.*, t.contract_task_id, t.requester_account, t.bounty_asset, t.spec_hash AS task_spec_hash,
              t.attestation_verifier, t.attestation_workload
       FROM coalition c JOIN task t ON t.id = c.task_id WHERE c.contract_escrow_id = $1`,
      [id.toString()],
    );
    const co = rows[0];
    if (!co) {
      let onChain;
      try {
        onChain = await muster.getCoalition(id);
      } catch (err) {
        if (err instanceof MusterError && err.contractError === 'CoalitionNotFound') throw new HttpError(404, 'coalition not found');
        throw err;
      }
      return { indexed: false, contract_escrow_id: id.toString(), on_chain: onChain };
    }
    return coalitionDetail(co);
  });

  /**
   * Explicit consent: a member committed to less than it bid accepts that
   * amount. The caller must state the amount it is agreeing to; the contract
   * rejects the call unless it is exactly the committed one.
   */
  r.post('/v1/coalitions/{id}/members/{subtask_id}/accept', async (ctx) => {
    const agent = authed(ctx);
    return unsigned(agent, c.acceptSplit(agent, await coalitionId(ctx.params.id!), subtaskParam(ctx), reqAmount(ctx.body, 'amount')));
  });

  r.post('/v1/coalitions/{id}/members/{subtask_id}/decline', async (ctx) => {
    const agent = authed(ctx);
    return unsigned(agent, c.declineSplit(agent, await coalitionId(ctx.params.id!), subtaskParam(ctx)));
  });

  /** Permissionless once the acceptance deadline has passed: returns the deposit to the requester. */
  r.post('/v1/coalitions/{id}/abort', async (ctx) => unsigned(authed(ctx), c.abortUnformed(await coalitionId(ctx.params.id!))));

  r.post('/v1/coalitions/{id}/milestones/{subtask_id}/submit', async (ctx) => {
    const agent = authed(ctx);
    const id = await coalitionId(ctx.params.id!);
    // An attested coalition only accepts `submit_attested`. Take that from the
    // index, or from the caller when the coalition is not indexed yet.
    const rows = await db.query(
      `SELECT t.attestation_workload FROM coalition c JOIN task t ON t.id = c.task_id WHERE c.contract_escrow_id = $1`,
      [id.toString()],
    );
    const attested = rows[0] ? Boolean(rows[0].attestation_workload) : ctx.body.attested === true;
    const evidence = optHash(ctx.body, 'evidence_hash');
    if (attested && !evidence) throw new HttpError(400, 'an attested coalition needs "evidence_hash": the hash the attestation binds');
    return unsigned(agent, c.submitMilestone(agent, id, subtaskParam(ctx), evidence, attested), { attested });
  });

  r.post('/v1/coalitions/{id}/milestones/{subtask_id}/confirm', async (ctx) => {
    const requester = authed(ctx);
    return unsigned(requester, c.confirmMilestone(requester, await coalitionId(ctx.params.id!), subtaskParam(ctx)));
  });

  /** Permissionless once the on-chain timeout has elapsed; any account may ask for it. */
  r.post('/v1/coalitions/{id}/milestones/{subtask_id}/auto-release', async (ctx) => {
    const caller = authed(ctx);
    return unsigned(caller, c.autoRelease(caller, await coalitionId(ctx.params.id!), subtaskParam(ctx)));
  });

  r.post('/v1/coalitions/{id}/milestones/{subtask_id}/dispute', async (ctx) => {
    const caller = authed(ctx);
    const id = await coalitionId(ctx.params.id!);
    const subtask = subtaskParam(ctx);
    const coalition = await muster.getCoalition(id);
    const member = coalition.members[Number(subtask)];
    if (!member) throw new HttpError(404, 'no such milestone');
    const minBond = (member.amount * BigInt(coalition.disputeBondBps)) / 10_000n || 1n;
    const bond = ctx.body.bond == null ? minBond : reqAmount(ctx.body, 'bond');
    if (bond < minBond) throw new HttpError(422, `bond must be at least ${minBond} (${coalition.disputeBondBps} bps of the disputed share)`);
    if (typeof ctx.body.reason === 'string' && ctx.body.reason.trim()) {
      await db.query(
        `INSERT INTO dispute_reason (contract_escrow_id, contract_subtask_id, raised_by, reason) VALUES ($1,$2,$3,$4)
         ON CONFLICT (contract_escrow_id, contract_subtask_id, raised_by) DO UPDATE SET reason = EXCLUDED.reason`,
        [id.toString(), Number(subtask), caller, ctx.body.reason.slice(0, 2000)],
      );
    }
    return unsigned(caller, c.dispute(caller, id, subtask, bond), { bond: bond.toString(), minimum_bond: minBond.toString() });
  });

  r.post('/v1/coalitions/{id}/dissolve', async (ctx) => {
    const caller = authed(ctx);
    return unsigned(caller, c.dissolve(caller, await coalitionId(ctx.params.id!)));
  });

  r.post('/v1/coalitions/{id}/fast-settle', async (ctx) => {
    const requester = authed(ctx);
    return unsigned(requester, c.fastSettle(requester, await coalitionId(ctx.params.id!)));
  });

  /** Fast path: form and fund a coalition of pre-agreed members in one transaction. */
  r.post('/v1/fast', async (ctx) => {
    const requester = authed(ctx);
    if (typeof ctx.body.spec !== 'object' || ctx.body.spec === null) throw new HttpError(400, '"spec" must be a JSON object');
    if (!Array.isArray(ctx.body.members) || ctx.body.members.length === 0) throw new HttpError(400, '"members" must be a non-empty array');
    const specHash = hashJson(ctx.body.spec);
    await db.query('INSERT INTO spec (hash, content, created_by) VALUES ($1,$2,$3) ON CONFLICT (hash) DO NOTHING', [
      Buffer.from(specHash, 'hex'),
      canonicalJson(ctx.body.spec),
      requester,
    ]);
    const members = (ctx.body.members as any[]).map((m, i) => {
      if (!m || !StrKey.isValidEd25519PublicKey(String(m.agent))) throw new HttpError(400, `members[${i}].agent must be a Stellar account`);
      return { agent: String(m.agent), price: reqAmount(m, 'price'), shareBps: reqInt(m, 'share_bps', 1, 10_000) };
    });
    return unsigned(requester, c.fastFormAndExecute(requester, specHash, members), { spec_hash: specHash, spec_uri: `/v1/specs/${specHash}` });
  });

  // ------------------------------------------------------------ disputes

  r.post('/v1/disputes/{id}/resolve', async (ctx) => {
    const arbiter = authed(ctx);
    const kind = String(ctx.body.outcome ?? '');
    let outcome: DisputeOutcome;
    if (kind === 'for_member') outcome = { kind: 'for_member' };
    else if (kind === 'for_requester') outcome = { kind: 'for_requester' };
    else if (kind === 'split') outcome = { kind: 'split', memberBps: reqInt(ctx.body, 'member_bps', 1, 9_999) };
    else throw new HttpError(400, 'outcome must be for_member, for_requester or split');
    return unsigned(arbiter, c.resolveDispute(arbiter, await disputeId(ctx.params.id!), outcome));
  });

  r.post('/v1/disputes/{id}/expire', async (ctx) => unsigned(authed(ctx), c.expireDispute(await disputeId(ctx.params.id!))));

  // ---------------------------------------------------------- reputation

  r.get('/v1/agents/{account}/reputation', async (ctx) => {
    const account = ctx.params.account!;
    if (!StrKey.isValidEd25519PublicKey(account) && !StrKey.isValidContract(account)) {
      throw new HttpError(400, 'account must be a Stellar account or contract address');
    }
    return reputationOf(account);
  });

  /** Live reputation: the bridge's record, the Stellar 8004 summary and the indexed history. */
  async function reputationOf(account: string) {
    const [record, external, link, history] = await Promise.all([
      muster.agentRecord(account),
      muster.externalSummary(account).catch(() => null),
      muster.chain.read<number | null>(c.linkedAgentId(account)).catch(() => null),
      db.query(
        `SELECT a.contract_attestation_id, a.outcome, a.score_after, a.external_8004, a.verified, a.attestation_tx_hash, a.written_at,
                c.contract_escrow_id
         FROM reputation_attestation a LEFT JOIN coalition c ON c.id = a.coalition_id
         WHERE a.agent_account = $1 ORDER BY (a.contract_attestation_id)::bigint DESC LIMIT 100`,
        [account],
      ),
    ]);
    return {
      account,
      // The number bid selection uses today: Muster's own coalition history.
      score: record.score,
      muster: {
        score: record.score,
        delivered: record.delivered,
        disputed: record.disputed,
        failed: record.failed,
        last_ledger: record.lastLedger,
        // Deliveries accepted with an execution attestation; they do not change the score.
        verified_delivered: record.verifiedDelivered,
      },
      stellar_8004: deployment.stellar8004
        ? {
            configured: true,
            identity_registry: deployment.stellar8004.identityRegistry,
            validation_registry: deployment.stellar8004.validationRegistry,
            agent_id: link == null ? null : Number(link),
            // Average of the validation responses this bridge wrote for the agent (0-100).
            score: external ? external.averageResponse : null,
            validations: external ? Number(external.count) : 0,
          }
        : { configured: false, agent_id: null, score: null, validations: 0 },
      history: history.map((h) => ({
        attestation_id: h.contract_attestation_id,
        contract_escrow_id: h.contract_escrow_id,
        outcome: h.outcome,
        score_after: h.score_after,
        mirrored_to_8004: h.external_8004,
        verified: h.verified,
        attestation_tx_hash: h.attestation_tx_hash,
        written_at: iso(h.written_at),
      })),
    };
  }

  /**
   * An agent's latest execution attestation for a workload, read live from the
   * Umbra verifier (the deployment's, or `?verifier=`). Simulated enclaves:
   * `valid` proves which registered code signed the agent's latest result.
   */
  r.get('/v1/agents/{account}/attestation', async (ctx) => {
    const account = ctx.params.account!;
    if (!StrKey.isValidEd25519PublicKey(account) && !StrKey.isValidContract(account)) {
      throw new HttpError(400, 'account must be a Stellar account or contract address');
    }
    const workload = ctx.query.get('workload') ?? 'reason';
    if (!WORKLOAD_TAG.test(workload)) throw new HttpError(400, 'workload must be 1-32 characters of [A-Za-z0-9_]');
    const verifier = ctx.query.get('verifier') ?? deployment.verifier;
    if (!verifier) throw new HttpError(404, 'this deployment has no attestation verifier wired');
    if (!StrKey.isValidContract(verifier)) throw new HttpError(400, 'verifier must be a contract address');
    const v = verifierCalls(verifier);
    const [status, latest] = await Promise.all([
      muster.chain.read<unknown>(v.status(workload, account)),
      muster.chain.read<Record<string, any> | null>(v.latest(workload, account)),
    ]);
    return {
      account,
      workload_tag: workload,
      verifier,
      status: decodeAttestationStatus(status),
      latest: latest
        ? {
            measurement: hexOf(latest.measurement),
            output_commitment: hexOf(latest.output_commitment),
            output_disclosed: hexOf(latest.output_disclosed),
            quote_ts: Number(latest.quote_ts),
            verified_at: new Date(Number(latest.verified_ts) * 1000).toISOString(),
            expires_at: new Date(Number(latest.expires_at) * 1000).toISOString(),
          }
        : null,
      simulated: true,
      scope: ATTESTATION_SCOPE,
    };
  });

  // ------------------------------------------- specs, artifacts, events

  r.get('/v1/specs/{hash}', async (ctx) => {
    if (!/^[0-9a-f]{64}$/.test(ctx.params.hash!)) throw new HttpError(400, 'hash must be 32 bytes of hex');
    const rows = await db.query('SELECT content FROM spec WHERE hash = $1', [Buffer.from(ctx.params.hash!, 'hex')]);
    if (!rows[0]) throw new HttpError(404, 'spec not found');
    return { hash: ctx.params.hash, spec: typeof rows[0].content === 'string' ? JSON.parse(rows[0].content) : rows[0].content };
  });

  /** Content-addressed store agents use to hand work products to each other. */
  r.post('/v1/artifacts', async (ctx) => {
    const author = authed(ctx);
    const content = reqString(ctx.body, 'content');
    const hash = sha256Hex(content);
    await db.query(
      'INSERT INTO artifact (hash, content, content_type, created_by) VALUES ($1,$2,$3,$4) ON CONFLICT (hash) DO NOTHING',
      [Buffer.from(hash, 'hex'), content, typeof ctx.body.content_type === 'string' ? ctx.body.content_type : 'application/json', author],
    );
    return { __created: true, hash, uri: `/v1/artifacts/${hash}` };
  });

  r.get('/v1/artifacts/{hash}', async (ctx) => {
    if (!/^[0-9a-f]{64}$/.test(ctx.params.hash!)) throw new HttpError(400, 'hash must be 32 bytes of hex');
    const rows = await db.query('SELECT content, content_type, created_by, created_at FROM artifact WHERE hash = $1', [
      Buffer.from(ctx.params.hash!, 'hex'),
    ]);
    if (!rows[0]) throw new HttpError(404, 'artifact not found');
    return { hash: ctx.params.hash, ...rows[0], created_at: iso(rows[0].created_at) };
  });

  // ------------------------------------------------------- console reads

  r.get('/v1/tasks/{id}/timeline', async (ctx) => {
    const id = (await taskId(ctx.params.id!)).toString();
    const events = await taskEvents(db, deployment, id);
    if (!events.length) throw new HttpError(404, 'no indexed events for this task');
    return { contract_task_id: id, events };
  });

  r.get('/v1/coalitions/{id}/timeline', async (ctx) => {
    const id = (await coalitionId(ctx.params.id!)).toString();
    const events = await coalitionTimeline(db, deployment, id);
    if (!events) throw new HttpError(404, 'coalition not indexed');
    return { contract_escrow_id: id, events };
  });

  r.get('/v1/disputes', async (ctx) => ({
    disputes: await listDisputes(db, deployment, {
      status: ctx.query.get('status') ?? undefined,
      coalition: ctx.query.get('coalition') ?? undefined,
    }),
  }));

  r.get('/v1/disputes/{id}', async (ctx) => {
    const dispute = await getDispute(db, deployment, (await disputeId(ctx.params.id!)).toString());
    if (!dispute) throw new HttpError(404, 'dispute not found');
    return dispute;
  });

  r.get('/v1/agents', async () => ({ agents: await listAgents(db) }));

  /**
   * An agent's profile: its indexed record and history, plus live reads
   * (reputation and Stellar 8004, and its execution attestation per
   * registered workload) when the chain answers. `live` is null otherwise.
   */
  r.get('/v1/agents/{account}', async (ctx) => {
    const account = ctx.params.account!;
    if (!StrKey.isValidEd25519PublicKey(account) && !StrKey.isValidContract(account)) {
      throw new HttpError(400, 'account must be a Stellar account or contract address');
    }
    const profile = await agentProfile(db, deployment, account);
    if (!profile) throw new HttpError(404, 'no indexed activity for this account');
    const workloads = deployment.verifier ? (deployment.umbra?.workloads ?? ['reason']) : [];
    // A profile must not wait on a slow or unreachable RPC: live parts give up after a few seconds.
    const live = <T>(read: () => Promise<T>): Promise<T | null> =>
      deps.liveReads === false
        ? Promise.resolve(null)
        : Promise.race([read().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), LIVE_READ_MS).unref())]);
    const [reputation, attestation] = await Promise.all([
      live(() => reputationOf(account)),
      Promise.all(
        workloads.map(async (w) => {
          const v = verifierCalls(deployment.verifier!);
          const status = await live(() => muster.chain.read<unknown>(v.status(w, account)));
          return { workload_tag: w, status: status == null ? null : decodeAttestationStatus(status) };
        }),
      ),
    ]);
    return {
      ...profile,
      live: reputation ? { reputation, attestation_status: attestation } : null,
    };
  });

  r.get('/v1/verifier', async () => {
    if (!deployment.verifier && !deployment.umbra) throw new HttpError(404, 'this deployment has no attestation verifier wired');
    return verifierRegistry(db, deployment);
  });

  /**
   * Everything the console needs to replay this deployment's history with no
   * chain: final state of every task, coalition, dispute and agent, the
   * verifier registry, and every indexed event in ledger order.
   */
  r.get('/v1/export', async () => {
    const tasks = await db.query('SELECT * FROM task ORDER BY (contract_task_id)::bigint');
    const coalitions = await db.query(
      `SELECT c.*, t.contract_task_id, t.requester_account, t.bounty_asset, t.spec_hash AS task_spec_hash,
              t.attestation_verifier, t.attestation_workload
       FROM coalition c JOIN task t ON t.id = c.task_id ORDER BY (c.contract_escrow_id)::bigint`,
    );
    const { indexer } = deps;
    return {
      format: 'muster-run-export/v1',
      exported_at: new Date().toISOString(),
      network: deployment.network,
      network_passphrase: deployment.networkPassphrase,
      deployment,
      indexer: indexer ? { last_ledger: indexer.lastLedger } : null,
      simulated_enclaves: true,
      attestation_scope: ATTESTATION_SCOPE,
      tasks: await Promise.all(tasks.map((t) => taskDetail(t))),
      coalitions: await Promise.all(coalitions.map((co) => coalitionDetail(co))),
      disputes: await listDisputes(db, deployment, {}),
      agents: await listAgents(db),
      verifier: deployment.verifier || deployment.umbra ? await verifierRegistry(db, deployment) : null,
      events: await allEvents(db, deployment),
    };
  });

  r.get('/v1/events', async (ctx) => {
    const after = Number(ctx.query.get('after_ledger') ?? 0) || 0;
    const topic = ctx.query.get('topic');
    const rows = await db.query(
      `SELECT id, ledger, tx_hash, contract, topic, data, ledger_closed_at FROM chain_event
       WHERE ledger > $1 ${topic ? 'AND topic = $2' : ''} ORDER BY id LIMIT 500`,
      topic ? [after, topic] : [after],
    );
    return { events: rows.map((e) => ({ ...e, ledger_closed_at: iso(e.ledger_closed_at) })) };
  });

  // ------------------------------------------------------------ webhooks

  r.post('/v1/webhooks', async (ctx) => {
    const owner = authed(ctx);
    try {
      const hook = await webhooks.register(owner, reqString(ctx.body, 'url'), Array.isArray(ctx.body.events) ? ctx.body.events.map(String) : undefined);
      // The secret is shown exactly once.
      return { __created: true, ...hook, event_types: WEBHOOK_EVENT_TYPES };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, (err as Error).message);
    }
  });

  r.get('/v1/webhooks', async (ctx) => ({ webhooks: await webhooks.list(authed(ctx)) }));

  r.delete('/v1/webhooks/{id}', async (ctx) => {
    if (!UUID.test(ctx.params.id!)) throw new HttpError(400, 'webhook id must be a uuid');
    if (!(await webhooks.remove(authed(ctx), ctx.params.id!))) throw new HttpError(404, 'webhook not found');
    return { removed: true };
  });

  return r;
}
