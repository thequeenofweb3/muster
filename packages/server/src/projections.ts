/**
 * Projections: fold contract events into the PRD §7 tables.
 *
 * Each event is applied exactly once, inside the same database transaction
 * that records it in `chain_event`, so the read model can always be rebuilt
 * by replaying the event log and never drifts from it.
 */
import { randomUUID } from 'node:crypto';
import { decodeAttestationRule, decodeRule, decodeSplitMethod, enumName } from '@muster/sdk';
import type { Queryable } from './db.ts';

export interface ChainEvent {
  /** RPC event id: unique and ordered. */
  id: string;
  ledger: number;
  txHash: string;
  contract: string;
  /** Event name (first topic), e.g. `task_posted`. */
  topic: string;
  /** Remaining topics, decoded. */
  topics: unknown[];
  /** Event body, decoded (bigint / Buffer / string values). */
  data: Record<string, any>;
  closedAt: Date;
}

export type WebhookEventType =
  | 'task.bid_window_closed'
  | 'task.awarded'
  | 'coalition.funded'
  | 'coalition.milestone_confirmed'
  | 'coalition.milestone_disputed'
  | 'coalition.dissolved';

export const WEBHOOK_EVENT_TYPES: WebhookEventType[] = [
  'task.bid_window_closed',
  'task.awarded',
  'coalition.funded',
  'coalition.milestone_confirmed',
  'coalition.milestone_disputed',
  'coalition.dissolved',
];

export interface WebhookEvent {
  type: WebhookEventType;
  payload: Record<string, unknown>;
}

const ts = (secs: unknown) => new Date(Number(secs) * 1000).toISOString();
const str = (v: unknown) => (v == null ? null : String(v));
const buf = (v: unknown) => Buffer.from(v as Uint8Array);

/** JSON-safe copy of a decoded event value: bigint -> string, bytes -> hex. */
export function jsonSafe(v: unknown): unknown {
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Uint8Array) return Buffer.from(v).toString('hex');
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonSafe(x)]));
  return v;
}

async function taskUuid(q: Queryable, contractTaskId: unknown): Promise<string | undefined> {
  const rows = await q.query<{ id: string }>('SELECT id FROM task WHERE contract_task_id = $1', [String(contractTaskId)]);
  return rows[0]?.id;
}

async function coalitionUuid(q: Queryable, contractEscrowId: unknown): Promise<string | undefined> {
  const rows = await q.query<{ id: string }>('SELECT id FROM coalition WHERE contract_escrow_id = $1', [String(contractEscrowId)]);
  return rows[0]?.id;
}

type Handler = (q: Queryable, e: ChainEvent) => Promise<WebhookEvent[] | void>;

const handlers: Record<string, Handler> = {
  // -------------------------------------------------------------- TaskBoard
  async task_posted(q, e) {
    const [taskId] = e.topics;
    const d = e.data;
    const id = randomUUID();
    const spec = await q.query('SELECT 1 FROM spec WHERE hash = $1', [buf(d.spec_hash)]);
    // Tasks posted before rules existed carry none: they were manual.
    const rule = d.selection == null ? { kind: 'manual' as const } : decodeRule(d.selection);
    const inserted = await q.query(
      `INSERT INTO task (id, requester_account, spec_hash, spec_uri, bounty_amount, bounty_asset,
         bid_window_closes_at, reveal_window_closes_at, bid_bond, min_reputation_score, status,
         contract_task_id, fast_path, created_at, updated_at, selection_rule, selection_weight_hundredths)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'open',$11,$12,$13,$13,$14,$15)
       ON CONFLICT (contract_task_id) DO NOTHING RETURNING id`,
      [
        id,
        d.requester,
        buf(d.spec_hash),
        spec.length ? `/v1/specs/${buf(d.spec_hash).toString('hex')}` : null,
        str(d.bounty),
        d.bounty_asset,
        ts(d.bid_closes_at),
        ts(d.reveal_closes_at),
        str(d.bid_bond),
        d.min_reputation == null ? null : Number(d.min_reputation),
        String(taskId),
        Boolean(d.fast_path),
        e.closedAt.toISOString(),
        rule.kind,
        rule.kind === 'price_reputation_weighted' ? rule.weightHundredths : null,
      ],
    );
    if (!inserted.length) return;
    const required = decodeAttestationRule(d.attestation);
    if (required) {
      await q.query('UPDATE task SET attestation_verifier = $2, attestation_workload = $3 WHERE id = $1', [
        inserted[0]!.id,
        required.verifier,
        required.workloadTag,
      ]);
    }
    for (const [i, s] of (d.subtasks as any[]).entries()) {
      await q.query(
        `INSERT INTO subtask (id, task_id, contract_subtask_id, label, spec_hash, weight_bps)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), id, i, String(s.label), buf(s.spec_hash), Number(s.weight_bps)],
      );
    }
  },

  async bid_window_closed(q, e) {
    const [taskId] = e.topics;
    await q.query(`UPDATE task SET status = 'bidding_closed', updated_at = $2 WHERE contract_task_id = $1`, [
      String(taskId),
      e.closedAt.toISOString(),
    ]);
    return [
      {
        type: 'task.bid_window_closed',
        payload: { contract_task_id: String(taskId), reveal_window_closes_at: ts(e.data.reveal_closes_at) },
      },
    ];
  },

  async task_awarded(q, e) {
    const [taskId] = e.topics;
    await q.query(
      `UPDATE task SET status = 'awarded', awarded_amount = $2, updated_at = $3 WHERE contract_task_id = $1`,
      [String(taskId), str(e.data.awarded_amount), e.closedAt.toISOString()],
    );
    return [
      {
        type: 'task.awarded',
        payload: {
          contract_task_id: String(taskId),
          awarded_amount: String(e.data.awarded_amount),
          awards: (e.data.awards as any[]).map((a) => ({
            subtask_id: Number(a.subtask_id),
            bid_id: String(a.bid_id),
            bidder: a.bidder,
            price: String(a.price),
            eta_secs: Number(a.eta_secs),
          })),
        },
      },
    ];
  },

  async task_cancelled(q, e) {
    await q.query(`UPDATE task SET status = 'cancelled', updated_at = $2 WHERE contract_task_id = $1`, [
      String(e.topics[0]),
      e.closedAt.toISOString(),
    ]);
  },

  async task_status_changed(q, e) {
    await q.query(`UPDATE task SET status = $2, updated_at = $3 WHERE contract_task_id = $1`, [
      String(e.topics[0]),
      enumName(e.data.status),
      e.closedAt.toISOString(),
    ]);
  },

  // ------------------------------------------------------------ BidRegistry
  async bid_committed(q, e) {
    const [taskId, bidId] = e.topics;
    const task = await taskUuid(q, taskId);
    if (!task) return;
    const sub = await q.query<{ id: string }>('SELECT id FROM subtask WHERE task_id = $1 AND contract_subtask_id = $2', [
      task,
      Number(e.data.subtask_id),
    ]);
    await q.query(
      `INSERT INTO bid (id, task_id, subtask_id, bidder_account, commitment_hash, reputation_score_at_bid,
         bond, status, contract_bid_id, created_at, attested)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'committed',$8,$9,$10) ON CONFLICT (contract_bid_id) DO NOTHING`,
      [
        randomUUID(),
        task,
        sub[0]?.id ?? null,
        e.data.bidder,
        buf(e.data.commitment),
        Number(e.data.reputation_at_bid),
        str(e.data.bond),
        String(bidId),
        e.closedAt.toISOString(),
        Boolean(e.data.attested),
      ],
    );
  },

  async bid_revealed(q, e) {
    await q.query(
      `UPDATE bid SET status = 'revealed', revealed_price = $2, revealed_eta_s = $3 WHERE contract_bid_id = $1`,
      [String(e.topics[1]), str(e.data.price), Number(e.data.eta_secs)],
    );
  },

  async bid_voided(q, e) {
    await q.query(`UPDATE bid SET status = 'void' WHERE contract_bid_id = $1`, [String(e.topics[1])]);
  },

  async bids_settled(q, e) {
    for (const id of e.data.selected as unknown[]) {
      await q.query(`UPDATE bid SET status = 'selected' WHERE contract_bid_id = $1`, [String(id)]);
    }
    for (const id of e.data.rejected as unknown[]) {
      await q.query(`UPDATE bid SET status = 'rejected' WHERE contract_bid_id = $1`, [String(id)]);
    }
  },

  // -------------------------------------------------------- CoalitionEscrow
  async coalition_funded(q, e) {
    const [coalitionId, taskId] = e.topics;
    const d = e.data;
    const task = await taskUuid(q, taskId);
    if (!task) return;
    const split = decodeSplitMethod(d.split_method);
    const id = randomUUID();
    // `forming` when a member committed to less than its bid still has to accept.
    const status = d.status == null ? 'funded' : enumName(d.status);
    const acceptDeadline = d.accept_deadline == null || BigInt(d.accept_deadline) === 0n ? null : ts(d.accept_deadline);
    const inserted = await q.query(
      `INSERT INTO coalition (id, task_id, contract_escrow_id, split_method, split_commitment, funded_amount,
         funded_at, funded_tx_hash, arbiter_account, auto_release_secs, dispute_expiry_secs, status,
         accept_deadline, formed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (contract_escrow_id) DO NOTHING RETURNING id`,
      [
        id,
        task,
        String(coalitionId),
        split.method,
        split.commitment ? Buffer.from(split.commitment, 'hex') : null,
        str(d.funded_amount),
        e.closedAt.toISOString(),
        e.txHash,
        d.arbiter,
        Number(d.auto_release_secs),
        Number(d.dispute_expiry_secs),
        status,
        acceptDeadline,
        status === 'forming' ? null : e.closedAt.toISOString(),
      ],
    );
    if (!inserted.length) return;
    const members = [];
    for (const m of d.members as any[]) {
      const sub = await q.query<{ id: string }>(
        'SELECT id FROM subtask WHERE task_id = $1 AND contract_subtask_id = $2',
        [task, Number(m.subtask_id)],
      );
      await q.query(
        `INSERT INTO coalition_member (coalition_id, agent_account, subtask_id, contract_subtask_id,
           committed_share_bps, committed_amount, milestone_status, bid_price, accepted)
         VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8)`,
        [id, m.agent, sub[0]!.id, Number(m.subtask_id), Number(m.share_bps), str(m.amount), str(m.bid_price), m.accepted !== false],
      );
      members.push({
        agent: m.agent,
        subtask_id: Number(m.subtask_id),
        share_bps: Number(m.share_bps),
        amount: String(m.amount),
        bid_price: m.bid_price == null ? null : String(m.bid_price),
        accepted: m.accepted !== false,
      });
    }
    return [
      {
        type: 'coalition.funded',
        payload: {
          contract_escrow_id: String(coalitionId),
          contract_task_id: String(taskId),
          split_method: split.method,
          funded_amount: String(d.funded_amount),
          // `forming`: funded, but waiting for below-bid members to accept.
          status,
          accept_deadline: acceptDeadline,
          members,
        },
      },
    ];
  },

  async split_accepted(q, e) {
    const [coalitionId, subtaskId] = e.topics;
    const c = await coalitionUuid(q, coalitionId);
    if (!c) return;
    await q.query(`UPDATE coalition_member SET accepted = true WHERE coalition_id = $1 AND contract_subtask_id = $2`, [
      c,
      Number(subtaskId),
    ]);
    if (e.data.formed) await q.query(`UPDATE coalition SET formed_at = $2 WHERE id = $1`, [c, e.closedAt.toISOString()]);
  },

  async coalition_aborted(q, e) {
    await q.query(`UPDATE coalition SET status = 'aborted' WHERE contract_escrow_id = $1`, [String(e.topics[0])]);
  },

  async milestone_submitted(q, e) {
    const [coalitionId, subtaskId] = e.topics;
    const c = await coalitionUuid(q, coalitionId);
    if (!c) return;
    await q.query(
      `UPDATE coalition_member SET milestone_status = 'submitted', evidence_hash = $3, auto_release_at = $4, attested = $5
       WHERE coalition_id = $1 AND contract_subtask_id = $2`,
      [c, Number(subtaskId), e.data.evidence == null ? null : buf(e.data.evidence), ts(e.data.auto_release_at), Boolean(e.data.attested)],
    );
  },

  async milestone_confirmed(q, e) {
    const [coalitionId, subtaskId] = e.topics;
    const c = await coalitionUuid(q, coalitionId);
    if (!c) return;
    await q.query(
      `UPDATE coalition_member SET milestone_status = 'paid', paid_amount = $3, paid_tx_hash = $4
       WHERE coalition_id = $1 AND contract_subtask_id = $2`,
      [c, Number(subtaskId), str(e.data.amount), e.txHash],
    );
    return [
      {
        type: 'coalition.milestone_confirmed',
        payload: {
          contract_escrow_id: String(coalitionId),
          subtask_id: Number(subtaskId),
          agent: e.data.agent,
          amount: String(e.data.amount),
          auto_released: Boolean(e.data.auto_released),
          paid_tx_hash: e.txHash,
        },
      },
    ];
  },

  async milestone_disputed(q, e) {
    const [coalitionId, subtaskId] = e.topics;
    const d = e.data;
    const c = await coalitionUuid(q, coalitionId);
    if (!c) return;
    await q.query(
      `UPDATE coalition_member SET milestone_status = 'disputed' WHERE coalition_id = $1 AND contract_subtask_id = $2`,
      [c, Number(subtaskId)],
    );
    const reason = await q.query<{ reason: string }>(
      `SELECT reason FROM dispute_reason WHERE contract_escrow_id = $1 AND contract_subtask_id = $2 AND raised_by = $3`,
      [String(coalitionId), Number(subtaskId), d.raised_by],
    );
    await q.query(
      `INSERT INTO dispute (id, coalition_id, contract_dispute_id, contract_subtask_id, member_account, raised_by,
         reason, bond_amount, status, expires_at, opened_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'open',$9,$10) ON CONFLICT (contract_dispute_id) DO NOTHING`,
      [
        randomUUID(),
        c,
        String(d.dispute_id),
        Number(subtaskId),
        d.member,
        d.raised_by,
        reason[0]?.reason ?? null,
        str(d.bond),
        ts(d.expires_at),
        e.closedAt.toISOString(),
      ],
    );
    return [
      {
        type: 'coalition.milestone_disputed',
        payload: {
          contract_escrow_id: String(coalitionId),
          subtask_id: Number(subtaskId),
          contract_dispute_id: String(d.dispute_id),
          member: d.member,
          raised_by: d.raised_by,
          bond: String(d.bond),
          expires_at: ts(d.expires_at),
          reason: reason[0]?.reason ?? null,
        },
      },
    ];
  },

  async dispute_closed(q, e) {
    const [coalitionId, subtaskId] = e.topics;
    const d = e.data;
    const c = await coalitionUuid(q, coalitionId);
    if (!c) return;
    await q.query(`UPDATE dispute SET status = $2, resolved_at = $3 WHERE contract_dispute_id = $1`, [
      String(d.dispute_id),
      enumName(d.status),
      e.closedAt.toISOString(),
    ]);
    const toMember = BigInt(d.to_member);
    await q.query(
      `UPDATE coalition_member SET milestone_status = $3, paid_amount = $4,
         paid_tx_hash = CASE WHEN $5 THEN $6 ELSE paid_tx_hash END
       WHERE coalition_id = $1 AND contract_subtask_id = $2`,
      [c, Number(subtaskId), enumName(d.milestone_status), toMember.toString(), toMember > 0n, e.txHash],
    );
  },

  async coalition_status_changed(q, e) {
    await q.query(`UPDATE coalition SET status = $2 WHERE contract_escrow_id = $1`, [
      String(e.topics[0]),
      enumName(e.data.status),
    ]);
  },

  async coalition_dissolved(q, e) {
    const [coalitionId, taskId] = e.topics;
    await q.query(`UPDATE coalition SET status = 'dissolved' WHERE contract_escrow_id = $1`, [String(coalitionId)]);
    return [
      {
        type: 'coalition.dissolved',
        payload: {
          contract_escrow_id: String(coalitionId),
          contract_task_id: String(taskId),
          released: String(e.data.released),
          refunded: String(e.data.refunded),
        },
      },
    ];
  },

  // ------------------------------------------------------- ReputationBridge
  async attested(q, e) {
    const [agent, coalitionId] = e.topics;
    const c = await coalitionUuid(q, coalitionId);
    await q.query(
      `INSERT INTO reputation_attestation (id, coalition_id, contract_attestation_id, agent_account, outcome,
         score_after, external_8004, attestation_tx_hash, written_at, verified)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (contract_attestation_id) DO NOTHING`,
      [
        randomUUID(),
        c ?? null,
        String(e.data.attestation_id),
        String(agent),
        enumName(e.data.outcome),
        Number(e.data.score),
        Boolean(e.data.external),
        e.txHash,
        e.closedAt.toISOString(),
        Boolean(e.data.verified),
      ],
    );
  },

  async identity_linked(q, e) {
    await q.query(
      `INSERT INTO identity_link (agent_account, agent_id) VALUES ($1,$2)
       ON CONFLICT (agent_account) DO UPDATE SET agent_id = EXCLUDED.agent_id`,
      [String(e.topics[0]), Number(e.data.agent_id)],
    );
  },

  // ----------------------------------------------------- CoalitionLifecycle
  async fast_formed(q, e) {
    await q.query(`UPDATE coalition SET fast_path = true WHERE contract_escrow_id = $1`, [String(e.topics[0])]);
  },
};

/**
 * Record `e` and apply its projection. Returns the webhook events it gives
 * rise to, or `null` if the event had already been ingested.
 */
export async function applyEvent(q: Queryable, e: ChainEvent): Promise<WebhookEvent[] | null> {
  const inserted = await q.query(
    `INSERT INTO chain_event (id, ledger, tx_hash, contract, topic, data, ledger_closed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING RETURNING id`,
    [
      e.id,
      e.ledger,
      e.txHash,
      e.contract,
      e.topic,
      JSON.stringify({ topics: jsonSafe(e.topics), ...(jsonSafe(e.data) as object) }),
      e.closedAt.toISOString(),
    ],
  );
  if (!inserted.length) return null;
  const handler = handlers[e.topic];
  const out = handler ? await handler(q, e) : undefined;
  return (out ?? []).map((w) => ({
    type: w.type,
    payload: { ...w.payload, ledger: e.ledger, tx_hash: e.txHash, occurred_at: e.closedAt.toISOString() },
  }));
}
