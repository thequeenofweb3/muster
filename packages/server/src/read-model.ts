/**
 * Read model for the console: timelines, disputes, agents, the verifier
 * registry and a self-contained export of a run.
 *
 * Everything here is answered from the indexed tables and the raw
 * `chain_event` log, never from the chain, so an export can be replayed with
 * no network. Events are selected by name and by the ids in their topics,
 * not by contract address: task and bid events carry `task_id` first,
 * coalition events `coalition_id` first, reputation `Attested` carries
 * `(agent, coalition_id)`, and the verifier's events `(workload, subject)`.
 */
import { Networks } from '@stellar/stellar-sdk';
import type { Deployment } from '@muster/sdk';
import type { Queryable, Row } from './db.ts';

type Reader = Queryable;

export const TASK_EVENTS = [
  'task_posted',
  'bid_window_closed',
  'task_awarded',
  'task_cancelled',
  'task_status_changed',
  'bid_committed',
  'bid_revealed',
  'bid_voided',
  'bids_settled',
] as const;

export const COALITION_EVENTS = [
  'coalition_funded',
  'split_accepted',
  'coalition_aborted',
  'milestone_submitted',
  'milestone_confirmed',
  'milestone_disputed',
  'dispute_closed',
  'coalition_status_changed',
  'coalition_dissolved',
  'fast_formed',
  'fast_settled',
] as const;

export const VERIFIER_EVENTS = [
  'workload_registered',
  'window_shortened',
  'measurement_registered',
  'measurement_revoked',
  'issuer_revoked',
  'pauser_changed',
  'attestation_verified',
] as const;

/** Where an event sits in a job's life, for grouping on a timeline. */
const PHASE: Record<string, string> = {
  task_posted: 'post',
  bid_committed: 'bidding',
  bid_window_closed: 'bidding',
  bid_revealed: 'reveal',
  bid_voided: 'reveal',
  bids_settled: 'award',
  task_awarded: 'award',
  task_cancelled: 'award',
  coalition_funded: 'formation',
  split_accepted: 'formation',
  coalition_aborted: 'formation',
  fast_formed: 'formation',
  milestone_submitted: 'delivery',
  milestone_confirmed: 'payment',
  milestone_disputed: 'dispute',
  dispute_closed: 'dispute',
  coalition_dissolved: 'settlement',
  fast_settled: 'settlement',
  attested: 'reputation',
  identity_linked: 'reputation',
  attestation_verified: 'attestation',
  workload_registered: 'registry',
  window_shortened: 'registry',
  measurement_registered: 'registry',
  measurement_revoked: 'registry',
  issuer_revoked: 'registry',
  pauser_changed: 'registry',
};

/** What an execution attestation shows today (gate G-TEE). */
export const ATTESTATION_SCOPE = 'runs in a simulated enclave; proves which registered code signed the result; no hardware attestation yet';

const iso = (v: unknown) => (v == null ? null : new Date(v as string).toISOString());
const unixIso = (v: unknown) => (v == null ? null : new Date(Number(v) * 1000).toISOString());
const placeholders = (from: number, n: number) => Array.from({ length: n }, (_, i) => `$${from + i}`).join(', ');

export function explorerTxUrl(d: Deployment, hash: string): string | null {
  if (d.networkPassphrase === Networks.TESTNET) return `https://stellar.expert/explorer/testnet/tx/${hash}`;
  if (d.networkPassphrase === Networks.PUBLIC) return `https://stellar.expert/explorer/public/tx/${hash}`;
  return null;
}

export function contractRole(d: Deployment, address: string): string {
  const roles: Array<[string, string | undefined]> = [
    ['task_board', d.taskBoard],
    ['bid_registry', d.bidRegistry],
    ['coalition_escrow', d.coalitionEscrow],
    ['coalition_lifecycle', d.coalitionLifecycle],
    ['reputation_bridge', d.reputationBridge],
    ['attestation_verifier', d.verifier],
  ];
  return roles.find(([, a]) => a === address)?.[0] ?? 'other';
}

function parseData(v: unknown): Record<string, any> {
  return typeof v === 'string' ? JSON.parse(v) : ((v ?? {}) as Record<string, any>);
}

export interface EventView {
  id: string;
  ledger: number;
  closed_at: string | null;
  tx_hash: string;
  explorer_url: string | null;
  contract: string;
  contract_role: string;
  event: string;
  phase: string;
  keys: unknown[];
  data: Record<string, unknown>;
}

export function eventView(d: Deployment, row: Row): EventView {
  const { topics, ...data } = parseData(row.data);
  return {
    id: String(row.id),
    ledger: Number(row.ledger),
    closed_at: iso(row.ledger_closed_at),
    tx_hash: String(row.tx_hash),
    explorer_url: explorerTxUrl(d, String(row.tx_hash)),
    contract: String(row.contract),
    contract_role: contractRole(d, String(row.contract)),
    event: String(row.topic),
    phase: PHASE[String(row.topic)] ?? 'admin',
    keys: Array.isArray(topics) ? topics : [],
    data,
  };
}

const EVENT_COLUMNS = 'id, ledger, tx_hash, contract, topic, data, ledger_closed_at';

async function eventsWhere(db: Reader, d: Deployment, where: string, params: unknown[]): Promise<EventView[]> {
  const rows = await db.query(`SELECT ${EVENT_COLUMNS} FROM chain_event WHERE ${where} ORDER BY ledger, id`, params);
  return rows.map((r) => eventView(d, r));
}

/** Every event of one task: posting, sealed bids, reveals, award or cancellation. */
export function taskEvents(db: Reader, d: Deployment, contractTaskId: string): Promise<EventView[]> {
  return eventsWhere(db, d, `topic IN (${placeholders(2, TASK_EVENTS.length)}) AND data->'topics'->>0 = $1`, [
    contractTaskId,
    ...TASK_EVENTS,
  ]);
}

/**
 * A coalition's timeline from the first sealed bid to the last payout: its
 * task's events, its own events, the reputation records written for it, and
 * the execution attestations its members' submissions relied on (attested
 * coalitions only).
 */
export async function coalitionTimeline(db: Reader, d: Deployment, contractEscrowId: string): Promise<EventView[] | null> {
  const rows = await db.query(
    `SELECT c.id, t.contract_task_id, t.attestation_workload FROM coalition c JOIN task t ON t.id = c.task_id
     WHERE c.contract_escrow_id = $1`,
    [contractEscrowId],
  );
  const co = rows[0];
  if (!co) return null;
  const task = await taskEvents(db, d, String(co.contract_task_id));
  const own = await eventsWhere(
    db,
    d,
    `(topic IN (${placeholders(2, COALITION_EVENTS.length)}) AND data->'topics'->>0 = $1)
     OR (topic = 'attested' AND data->'topics'->>1 = $1)`,
    [contractEscrowId, ...COALITION_EVENTS],
  );
  let attestations: EventView[] = [];
  if (co.attestation_workload) {
    const members = (await db.query('SELECT DISTINCT agent_account FROM coalition_member WHERE coalition_id = $1', [co.id])).map((m) =>
      String(m.agent_account),
    );
    const first = task[0]?.ledger ?? 0;
    const last = own.at(-1)?.ledger ?? Number.MAX_SAFE_INTEGER;
    if (members.length) {
      attestations = await eventsWhere(
        db,
        d,
        `topic = 'attestation_verified' AND data->'topics'->>0 = $1 AND ledger BETWEEN $2 AND $3
         AND data->'topics'->>1 IN (${placeholders(4, members.length)})`,
        [co.attestation_workload, first, last, ...members],
      );
    }
  }
  return [...task, ...own, ...attestations].sort((a, b) => a.ledger - b.ledger || a.id.localeCompare(b.id));
}

// ------------------------------------------------------------------ disputes

const DISPUTE_SELECT = `SELECT d.*, c.contract_escrow_id, t.contract_task_id, t.requester_account
  FROM dispute d JOIN coalition c ON c.id = d.coalition_id JOIN task t ON t.id = c.task_id`;

export async function disputeView(db: Reader, d: Deployment, row: Row, withEvents = false) {
  const view = {
    id: row.id,
    contract_dispute_id: row.contract_dispute_id,
    contract_escrow_id: row.contract_escrow_id,
    contract_task_id: row.contract_task_id,
    subtask_id: row.contract_subtask_id,
    requester_account: row.requester_account,
    member_account: row.member_account,
    raised_by: row.raised_by,
    raised_by_requester: row.raised_by === row.requester_account,
    reason: row.reason,
    bond_amount: String(row.bond_amount),
    status: row.status,
    expires_at: iso(row.expires_at),
    opened_at: iso(row.opened_at),
    resolved_at: iso(row.resolved_at),
  };
  if (!withEvents) return view;
  const events = await eventsWhere(
    db,
    d,
    `topic IN ('milestone_disputed', 'dispute_closed') AND data->'topics'->>0 = $1 AND data->'topics'->>1 = $2`,
    [String(row.contract_escrow_id), String(row.contract_subtask_id)],
  );
  const mine = events.filter((e) => String(e.data.dispute_id ?? '') === String(row.contract_dispute_id));
  const closed = mine.find((e) => e.event === 'dispute_closed');
  return {
    ...view,
    outcome: closed ? { to_member: closed.data.to_member ?? null, to_requester: closed.data.to_requester ?? null } : null,
    timeline: mine,
  };
}

export async function listDisputes(db: Reader, d: Deployment, filter: { status?: string; coalition?: string }) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.status) {
    params.push(filter.status);
    where.push(`d.status = $${params.length}`);
  }
  if (filter.coalition) {
    params.push(filter.coalition);
    where.push(`c.contract_escrow_id = $${params.length}`);
  }
  const rows = await db.query(
    `${DISPUTE_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY (d.contract_dispute_id)::bigint DESC LIMIT 200`,
    params,
  );
  return Promise.all(rows.map((r) => disputeView(db, d, r)));
}

export async function getDispute(db: Reader, d: Deployment, contractDisputeId: string) {
  const rows = await db.query(`${DISPUTE_SELECT} WHERE d.contract_dispute_id = $1`, [contractDisputeId]);
  return rows[0] ? disputeView(db, d, rows[0], true) : null;
}

// -------------------------------------------------------------------- agents

const AGENT_STATS = `
  WITH a AS (
    SELECT bidder_account AS account FROM bid
    UNION SELECT agent_account FROM coalition_member
    UNION SELECT agent_account FROM reputation_attestation
  )
  SELECT a.account,
    (SELECT count(*) FROM bid b WHERE b.bidder_account = a.account) AS bids,
    (SELECT count(*) FROM bid b WHERE b.bidder_account = a.account AND b.attested) AS attested_bids,
    (SELECT count(*) FROM bid b WHERE b.bidder_account = a.account AND b.status = 'selected') AS bids_won,
    (SELECT count(*) FROM coalition_member m WHERE m.agent_account = a.account) AS memberships,
    (SELECT coalesce(sum(m.paid_amount), 0) FROM coalition_member m WHERE m.agent_account = a.account) AS paid_total,
    (SELECT count(*) FROM reputation_attestation r WHERE r.agent_account = a.account AND r.outcome = 'delivered') AS delivered,
    (SELECT count(*) FROM reputation_attestation r WHERE r.agent_account = a.account AND r.outcome = 'disputed') AS disputed,
    (SELECT count(*) FROM reputation_attestation r WHERE r.agent_account = a.account AND r.outcome = 'failed') AS failed,
    (SELECT count(*) FROM reputation_attestation r WHERE r.agent_account = a.account AND r.verified) AS verified_delivered,
    (SELECT r.score_after FROM reputation_attestation r WHERE r.agent_account = a.account
       ORDER BY (r.contract_attestation_id)::bigint DESC LIMIT 1) AS score,
    (SELECT l.agent_id FROM identity_link l WHERE l.agent_account = a.account) AS stellar_8004_agent_id
  FROM a`;

function agentStats(r: Row) {
  const n = (v: unknown) => Number(v ?? 0);
  return {
    account: String(r.account),
    // The native score after the latest reputation record (0 when none was written yet).
    score: r.score == null ? 0 : Number(r.score),
    bids_committed: n(r.bids),
    attested_bids: n(r.attested_bids),
    bids_won: n(r.bids_won),
    coalitions_joined: n(r.memberships),
    paid_total: String(r.paid_total ?? 0),
    outcomes: { delivered: n(r.delivered), disputed: n(r.disputed), failed: n(r.failed), verified_delivered: n(r.verified_delivered) },
    stellar_8004_agent_id: r.stellar_8004_agent_id == null ? null : Number(r.stellar_8004_agent_id),
  };
}

export async function listAgents(db: Reader) {
  const rows = await db.query(`${AGENT_STATS} ORDER BY account`);
  return rows.map(agentStats).sort((a, b) => b.score - a.score || b.outcomes.delivered - a.outcomes.delivered || a.account.localeCompare(b.account));
}

/** An agent's indexed profile: its record, bids, memberships and execution attestations. */
export async function agentProfile(db: Reader, d: Deployment, account: string) {
  const stats = await db.query(`${AGENT_STATS} WHERE a.account = $1`, [account]);
  if (!stats[0]) return null;
  const bids = await db.query(
    `SELECT b.contract_bid_id, b.status, b.attested, b.revealed_price, b.created_at, t.contract_task_id, s.contract_subtask_id, s.label
     FROM bid b JOIN task t ON t.id = b.task_id LEFT JOIN subtask s ON s.id = b.subtask_id
     WHERE b.bidder_account = $1 ORDER BY b.created_at DESC LIMIT 50`,
    [account],
  );
  const members = await db.query(
    `SELECT c.contract_escrow_id, c.status AS coalition_status, m.contract_subtask_id, m.committed_amount, m.paid_amount,
            m.milestone_status, m.attested, m.evidence_hash, m.paid_tx_hash
     FROM coalition_member m JOIN coalition c ON c.id = m.coalition_id
     WHERE m.agent_account = $1 ORDER BY (c.contract_escrow_id)::bigint DESC LIMIT 50`,
    [account],
  );
  const history = await db.query(
    `SELECT a.contract_attestation_id, a.outcome, a.score_after, a.external_8004, a.verified, a.attestation_tx_hash, a.written_at,
            c.contract_escrow_id
     FROM reputation_attestation a LEFT JOIN coalition c ON c.id = a.coalition_id
     WHERE a.agent_account = $1 ORDER BY (a.contract_attestation_id)::bigint DESC LIMIT 100`,
    [account],
  );
  const attestations = await eventsWhere(db, d, `topic = 'attestation_verified' AND data->'topics'->>1 = $1`, [account]);
  const hex = (v: unknown) => (v == null ? null : Buffer.from(v as Uint8Array).toString('hex'));
  return {
    ...agentStats(stats[0]),
    bids: bids.map((b) => ({
      contract_bid_id: b.contract_bid_id,
      contract_task_id: b.contract_task_id,
      subtask_id: b.contract_subtask_id,
      label: b.label,
      status: b.status,
      attested: b.attested,
      revealed_price: b.revealed_price == null ? null : String(b.revealed_price),
      created_at: iso(b.created_at),
    })),
    memberships: members.map((m) => ({
      contract_escrow_id: m.contract_escrow_id,
      coalition_status: m.coalition_status,
      subtask_id: m.contract_subtask_id,
      committed_amount: String(m.committed_amount),
      paid_amount: String(m.paid_amount),
      milestone_status: m.milestone_status,
      attested: m.attested,
      evidence_hash: hex(m.evidence_hash),
      paid_tx_hash: m.paid_tx_hash,
    })),
    reputation_history: history.map((h) => ({
      attestation_id: h.contract_attestation_id,
      contract_escrow_id: h.contract_escrow_id,
      outcome: h.outcome,
      score_after: h.score_after,
      mirrored_to_8004: h.external_8004,
      verified: h.verified,
      tx_hash: h.attestation_tx_hash,
      explorer_url: explorerTxUrl(d, String(h.attestation_tx_hash)),
      written_at: iso(h.written_at),
    })),
    execution_attestations: {
      simulated: true,
      scope: ATTESTATION_SCOPE,
      verified: attestations.map((e) => ({
        workload_tag: e.keys[0],
        measurement: e.data.measurement,
        output_commitment: e.data.output_commitment,
        expires_at: unixIso(e.data.expires_at),
        verified_at: e.closed_at,
        tx_hash: e.tx_hash,
        explorer_url: e.explorer_url,
      })),
    },
  };
}

// ------------------------------------------------------------------ verifier

const DISCLOSURE = ['disclosed', 'committed_only'];
const disclosure = (v: unknown) => (Array.isArray(v) ? String(v[0]).toLowerCase().replace('committedonly', 'committed_only') : (DISCLOSURE[Number(v)] ?? String(v)));

/**
 * The verifier's registry as its events record it: workloads, measurements
 * (pending, trusted or revoked as of `now`), and the latest attestations.
 */
export async function verifierRegistry(db: Reader, d: Deployment, now = new Date()) {
  const events = await eventsWhere(db, d, `topic IN (${placeholders(1, VERIFIER_EVENTS.length)})`, [...VERIFIER_EVENTS]);
  const workloads = new Map<string, Record<string, unknown>>();
  const measurements = new Map<string, Record<string, any>>();
  const revokedIssuers = new Map<string, EventView>();
  const attestations: Record<string, unknown>[] = [];
  for (const e of events) {
    const tag = String(e.keys[0] ?? '');
    if (e.event === 'workload_registered') {
      workloads.set(tag, {
        workload_tag: tag,
        freshness_window_s: Number(e.data.freshness_window_s),
        output_disclosure: disclosure(e.data.disclosure),
        registered_at: e.closed_at,
        tx_hash: e.tx_hash,
        explorer_url: e.explorer_url,
      });
    } else if (e.event === 'window_shortened') {
      const w = workloads.get(tag);
      if (w) w.freshness_window_s = Number(e.data.freshness_window_s);
    } else if (e.event === 'measurement_registered') {
      measurements.set(String(e.data.measurement), {
        workload_tag: tag,
        measurement: e.data.measurement,
        issuer_key: e.data.issuer_key,
        registered_at: e.closed_at,
        trusted_from: unixIso(e.data.trusted_from),
        tx_hash: e.tx_hash,
        explorer_url: e.explorer_url,
        revoked: null,
      });
    } else if (e.event === 'measurement_revoked') {
      const m = measurements.get(String(e.data.measurement));
      if (m) m.revoked = { reason: e.data.reason, revoked_at: unixIso(e.data.revoked_at), tx_hash: e.tx_hash, explorer_url: e.explorer_url };
    } else if (e.event === 'issuer_revoked') {
      revokedIssuers.set(String(e.data.issuer_key), e);
    } else if (e.event === 'attestation_verified') {
      attestations.push({
        workload_tag: tag,
        subject: e.keys[1],
        measurement: e.data.measurement,
        output_commitment: e.data.output_commitment,
        expires_at: unixIso(e.data.expires_at),
        verified_at: e.closed_at,
        tx_hash: e.tx_hash,
        explorer_url: e.explorer_url,
      });
    }
  }
  const status = (m: Record<string, any>) => {
    if (m.revoked || revokedIssuers.has(String(m.issuer_key))) return 'revoked';
    return m.trusted_from && new Date(m.trusted_from) > now ? 'pending_timelock' : 'trusted';
  };
  return {
    verifier: d.verifier ?? d.umbra?.verifier ?? null,
    governance: { admin: d.admin, pauser: d.pauser, multisig: d.multisig ?? null },
    registration_timelock_s: d.umbra?.timelockS ?? null,
    simulated: true,
    scope: ATTESTATION_SCOPE,
    as_of: now.toISOString(),
    workloads: [...workloads.values()],
    measurements: [...measurements.values()].map((m) => ({
      ...m,
      status: status(m),
      issuer_revoked: revokedIssuers.has(String(m.issuer_key)),
    })),
    attestations: attestations.reverse().slice(0, 200),
  };
}

// -------------------------------------------------------------------- export

export async function allEvents(db: Reader, d: Deployment): Promise<EventView[]> {
  return eventsWhere(db, d, 'TRUE', []);
}
