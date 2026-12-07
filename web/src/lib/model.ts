// SPDX-License-Identifier: Apache-2.0
/**
 * Views over one `muster-run-export/v1` document. Pure functions, no DOM, so
 * `node --test` checks them against the recorded runs (web/test/).
 *
 * Event selection mirrors the server's read model
 * (packages/server/src/read-model.ts): events are picked by name and by the
 * ids in their topics (`keys`), never by contract address. Task and bid
 * events carry the task id first, coalition events the coalition id first,
 * reputation `attested` carries `(agent, coalition id)`, the verifier's
 * events `(workload, subject)`.
 */
import type {
  AgentSummary,
  Attestation,
  BidStatus,
  ChainEvent,
  Coalition,
  CoalitionStatus,
  DisputeStatus,
  MeasurementStatus,
  MilestoneStatus,
  RunExport,
  Task,
  TaskStatus,
} from './export.ts';
import { formatAmount, humanize, shortAccount, sumAmounts } from './format.ts';

export const TASK_EVENTS = new Set([
  'task_posted',
  'bid_window_closed',
  'task_awarded',
  'task_cancelled',
  'task_status_changed',
  'bid_committed',
  'bid_revealed',
  'bid_voided',
  'bids_settled',
]);

export const COALITION_EVENTS = new Set([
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
]);

const key = (e: ChainEvent, i: number) => (e.keys[i] === undefined || e.keys[i] === null ? '' : String(e.keys[i]));
const byLedger = (a: ChainEvent, b: ChainEvent) => a.ledger - b.ledger || a.id.localeCompare(b.id);

/** Soroban enum values arrive as `["Executing"]`. */
export function variant(v: unknown): string {
  return Array.isArray(v) ? String(v[0] ?? '') : String(v ?? '');
}

/** `["PriceReputationWeighted", 100]` → `price_reputation_weighted`, the API's spelling. */
export function variantId(v: unknown): string {
  return variant(v)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
}

// ------------------------------------------------------------------ statuses

/** The kit's status vocabulary (StatusLabel): icon + word, never colour alone. */
export type Tone = 'pass' | 'warn' | 'fail' | 'unknown' | 'skipped' | 'running';
export interface StatusView {
  tone: Tone;
  label: string;
}

const TASK_STATUS: Record<TaskStatus, StatusView> = {
  open: { tone: 'running', label: 'Bidding open' },
  bidding_closed: { tone: 'running', label: 'Revealing bids' },
  awarded: { tone: 'running', label: 'Awarded' },
  executing: { tone: 'running', label: 'Executing' },
  disputed: { tone: 'warn', label: 'Disputed' },
  complete: { tone: 'pass', label: 'Complete' },
  cancelled: { tone: 'skipped', label: 'Cancelled' },
};
const COALITION_STATUS: Record<CoalitionStatus, StatusView> = {
  forming: { tone: 'running', label: 'Waiting for consent' },
  funded: { tone: 'running', label: 'Funded' },
  executing: { tone: 'running', label: 'Executing' },
  disputed: { tone: 'warn', label: 'Disputed' },
  complete: { tone: 'pass', label: 'Complete' },
  dissolved: { tone: 'pass', label: 'Settled' },
  aborted: { tone: 'skipped', label: 'Aborted, refunded' },
};
const MILESTONE_STATUS: Record<MilestoneStatus, StatusView> = {
  pending: { tone: 'running', label: 'Working' },
  submitted: { tone: 'running', label: 'Delivered' },
  confirmed: { tone: 'pass', label: 'Confirmed' },
  paid: { tone: 'pass', label: 'Paid' },
  disputed: { tone: 'warn', label: 'Disputed' },
  refunded: { tone: 'fail', label: 'Refunded' },
};
const DISPUTE_STATUS: Record<DisputeStatus, StatusView> = {
  open: { tone: 'warn', label: 'Open' },
  resolved_for_member: { tone: 'pass', label: 'Ruled for the agent' },
  resolved_for_requester: { tone: 'fail', label: 'Ruled for the requester' },
  resolved_split: { tone: 'warn', label: 'Split' },
  expired: { tone: 'skipped', label: 'Expired' },
};
const BID_STATUS: Record<BidStatus, StatusView> = {
  committed: { tone: 'running', label: 'Sealed' },
  revealed: { tone: 'running', label: 'Revealed' },
  selected: { tone: 'pass', label: 'Won' },
  rejected: { tone: 'skipped', label: 'Not selected' },
  void: { tone: 'fail', label: 'Void' },
};
const MEASUREMENT_STATUS: Record<MeasurementStatus, StatusView> = {
  trusted: { tone: 'pass', label: 'Trusted' },
  pending_timelock: { tone: 'running', label: 'Waiting for timelock' },
  revoked: { tone: 'fail', label: 'Revoked' },
};
const unknownStatus = (s: string): StatusView => ({ tone: 'unknown', label: humanize(s) });

export const taskStatus = (s: string) => TASK_STATUS[s as TaskStatus] ?? unknownStatus(s);
export const coalitionStatus = (s: string) => COALITION_STATUS[s as CoalitionStatus] ?? unknownStatus(s);
export const milestoneStatus = (s: string) => MILESTONE_STATUS[s as MilestoneStatus] ?? unknownStatus(s);
export const disputeStatus = (s: string) => DISPUTE_STATUS[s as DisputeStatus] ?? unknownStatus(s);
export const bidStatus = (s: string) => BID_STATUS[s as BidStatus] ?? unknownStatus(s);
export const measurementStatus = (s: string) => MEASUREMENT_STATUS[s as MeasurementStatus] ?? unknownStatus(s);

export const SELECTION_RULE: Record<string, string> = {
  manual: 'Winners chosen by the requester',
  price_only: 'Lowest price, enforced on-chain',
  price_reputation_weighted: 'Price weighted by reputation, enforced on-chain',
};
export const SPLIT_METHOD: Record<string, string> = {
  proportional_to_bid: 'In proportion to each bid',
  flat: 'Equal shares',
  shapley_precommit: 'Contribution-weighted (committed in advance)',
};

// --------------------------------------------------------------------- board

export type LaneId = 'bidding' | 'awarded' | 'executing' | 'closed';
export const LANES: Array<{ id: LaneId; title: string; statuses: TaskStatus[]; hint: string }> = [
  { id: 'bidding', title: 'Bidding', statuses: ['open', 'bidding_closed'], hint: 'Sealed bids are being committed or revealed.' },
  { id: 'awarded', title: 'Awarded', statuses: ['awarded'], hint: 'Winners chosen; the team is being funded.' },
  { id: 'executing', title: 'In progress', statuses: ['executing', 'disputed'], hint: 'Funded; agents are delivering their parts.' },
  { id: 'closed', title: 'Closed', statuses: ['complete', 'cancelled'], hint: 'Paid out, refunded or cancelled.' },
];

/**
 * Where a job stands. The task row keeps its last task status, so a job
 * whose team was aborted (a member declined the split, or a fast-path team
 * never confirmed) still reads `awarded` there; its escrow is final and
 * refunded, so the job is closed.
 */
export function jobStage(run: RunExport, task: Task): { lane: LaneId; status: StatusView } {
  const co = coalitionOfTask(run, task);
  if (co?.status === 'aborted' && !['complete', 'cancelled'].includes(task.status)) {
    return { lane: 'closed', status: { tone: 'skipped', label: 'Team aborted, refunded' } };
  }
  return { lane: LANES.find((l) => l.statuses.includes(task.status))?.id ?? 'closed', status: taskStatus(task.status) };
}

/** Tasks grouped by lane, newest first in each. */
export function lanes(run: RunExport): Record<LaneId, Task[]> {
  const out: Record<LaneId, Task[]> = { bidding: [], awarded: [], executing: [], closed: [] };
  for (const t of run.tasks) out[jobStage(run, t).lane].push(t);
  for (const l of Object.values(out)) l.sort((a, b) => Number(b.contract_task_id) - Number(a.contract_task_id));
  return out;
}

// ------------------------------------------------------------------- summary

export interface RunSummary {
  tasks: number;
  tasksByStatus: Partial<Record<TaskStatus, number>>;
  coalitions: number;
  settledCoalitions: number;
  attestedTasks: number;
  funded: bigint;
  /** Paid to agents: the sum of every member's paid amount. */
  paidToAgents: bigint;
  payments: number;
  disputes: number;
  agents: number;
  events: number;
  firstLedger: number | null;
  lastLedger: number | null;
}

export function summary(run: RunExport): RunSummary {
  const tasksByStatus: Partial<Record<TaskStatus, number>> = {};
  for (const t of run.tasks) tasksByStatus[t.status] = (tasksByStatus[t.status] ?? 0) + 1;
  const members = run.coalitions.flatMap((c) => c.members);
  const ledgers = run.events.map((e) => e.ledger);
  return {
    tasks: run.tasks.length,
    tasksByStatus,
    coalitions: run.coalitions.length,
    settledCoalitions: run.coalitions.filter((c) => c.status === 'dissolved' || c.status === 'complete').length,
    attestedTasks: run.tasks.filter((t) => t.required_attestation).length,
    funded: sumAmounts(run.coalitions.map((c) => c.funded_amount)),
    paidToAgents: sumAmounts(members.map((m) => m.paid_amount)),
    payments: members.filter((m) => BigInt(m.paid_amount || '0') > 0n).length,
    disputes: run.disputes.length,
    agents: run.agents.length,
    events: run.events.length,
    firstLedger: ledgers.length ? Math.min(...ledgers) : null,
    lastLedger: run.indexer?.last_ledger ?? (ledgers.length ? Math.max(...ledgers) : null),
  };
}

// ----------------------------------------------------------------- timelines

export function findTask(run: RunExport, contractTaskId: string): Task | undefined {
  return run.tasks.find((t) => t.contract_task_id === contractTaskId);
}

export function findCoalition(run: RunExport, escrowId: string): Coalition | undefined {
  return run.coalitions.find((c) => c.contract_escrow_id === escrowId);
}

export function coalitionOfTask(run: RunExport, task: Task): Coalition | undefined {
  return task.coalition ? findCoalition(run, task.coalition.contract_escrow_id) : run.coalitions.find((c) => c.task_id === task.id);
}

/** Every event of one task: posting, sealed bids, reveals, award or cancellation. */
export function taskEvents(run: RunExport, contractTaskId: string): ChainEvent[] {
  return run.events.filter((e) => TASK_EVENTS.has(e.event) && key(e, 0) === contractTaskId).sort(byLedger);
}

/**
 * A coalition's whole life, from the task's first sealed bid to dissolution:
 * the task's events, the coalition's own, the reputation records it wrote,
 * and (for an attested task) the members' execution attestations within the
 * job's ledger range.
 */
export function coalitionTimeline(run: RunExport, escrowId: string): ChainEvent[] {
  const co = findCoalition(run, escrowId);
  if (!co) return [];
  const task = taskEvents(run, co.contract_task_id);
  const own = run.events
    .filter((e) => (COALITION_EVENTS.has(e.event) && key(e, 0) === escrowId) || (e.event === 'attested' && key(e, 1) === escrowId))
    .sort(byLedger);
  let attestations: ChainEvent[] = [];
  const workload = co.required_attestation?.workload_tag;
  if (workload) {
    const members = new Set(co.members.map((m) => m.agent_account));
    const first = task[0]?.ledger ?? 0;
    const last = own.at(-1)?.ledger ?? Number.MAX_SAFE_INTEGER;
    attestations = run.events.filter(
      (e) => e.event === 'attestation_verified' && key(e, 0) === workload && members.has(key(e, 1)) && e.ledger >= first && e.ledger <= last,
    );
  }
  return [...task, ...own, ...attestations].sort(byLedger);
}

/** The timeline for a task page: the coalition's when there is one, else the task's own. */
export function taskTimeline(run: RunExport, task: Task): ChainEvent[] {
  const co = coalitionOfTask(run, task);
  return co ? coalitionTimeline(run, co.contract_escrow_id) : taskEvents(run, task.contract_task_id);
}

/** Phases in the order a job goes through them; used to group a timeline. */
export const PHASES: Array<{ id: string; title: string }> = [
  { id: 'post', title: 'Posted' },
  { id: 'bidding', title: 'Sealed bidding' },
  { id: 'reveal', title: 'Reveal' },
  { id: 'award', title: 'Award' },
  { id: 'formation', title: 'Team formed and funded' },
  { id: 'attestation', title: 'Execution attestation' },
  { id: 'delivery', title: 'Delivery' },
  { id: 'payment', title: 'Payment' },
  { id: 'dispute', title: 'Dispute' },
  { id: 'reputation', title: 'Reputation' },
  { id: 'settlement', title: 'Settlement' },
  { id: 'registry', title: 'Verifier registry' },
  { id: 'admin', title: 'Status change' },
];

// -------------------------------------------------------------------- agents

export interface AgentProfile {
  account: string;
  summary: AgentSummary | null;
  bids: Array<{ task: Task; bid: Task['bids'][number]; label: string }>;
  memberships: Array<{ coalition: Coalition; member: Coalition['members'][number] }>;
  reputation: ChainEvent[];
  identity: ChainEvent | null;
  attestations: Attestation[];
  attestationStatus: AttestationStatus;
}

export type AttestationStatus =
  | { kind: 'none' }
  | { kind: 'verified'; latest: Attestation; measurement: MeasurementStatus | 'unknown'; expired: boolean };

export function agentProfile(run: RunExport, account: string): AgentProfile {
  const bids = run.tasks.flatMap((task) =>
    task.bids
      .filter((b) => b.bidder_account === account)
      .map((bid) => ({ task, bid, label: task.subtasks.find((s) => s.subtask_id === bid.subtask_id)?.label ?? `part ${bid.subtask_id}` })),
  );
  const memberships = run.coalitions.flatMap((coalition) =>
    coalition.members.filter((m) => m.agent_account === account).map((member) => ({ coalition, member })),
  );
  const reputation = run.events.filter((e) => e.event === 'attested' && key(e, 0) === account).sort(byLedger);
  const identity = run.events.find((e) => e.event === 'identity_linked' && key(e, 0) === account) ?? null;
  const attestations = (run.verifier?.attestations ?? [])
    .filter((a) => a.subject === account)
    .sort((a, b) => String(b.verified_at).localeCompare(String(a.verified_at)));
  return {
    account,
    summary: run.agents.find((a) => a.account === account) ?? null,
    bids,
    memberships,
    reputation,
    identity,
    attestations,
    attestationStatus: attestationStatus(run, attestations[0]),
  };
}

/** The agent's latest execution attestation, judged at the export's own time. */
export function attestationStatus(run: RunExport, latest: Attestation | undefined): AttestationStatus {
  if (!latest) return { kind: 'none' };
  const m = run.verifier?.measurements.find((x) => x.measurement === latest.measurement);
  const asOf = new Date(run.verifier?.as_of ?? run.exported_at).getTime();
  const expired = latest.expires_at ? new Date(latest.expires_at).getTime() <= asOf : false;
  return { kind: 'verified', latest, measurement: m?.status ?? 'unknown', expired };
}

/** Agents ranked by reputation score, then by what they were paid. */
export function rankedAgents(run: RunExport): AgentSummary[] {
  return [...run.agents].sort((a, b) => b.score - a.score || (BigInt(b.paid_total) > BigInt(a.paid_total) ? 1 : BigInt(b.paid_total) < BigInt(a.paid_total) ? -1 : 0));
}

// -------------------------------------------------------------------- people

/** A plain role for an address the deployment or the run names, else null. */
export function roleOf(run: RunExport, address: string): string | null {
  const d = run.deployment;
  const contracts: Array<[string | undefined, string]> = [
    [d.taskBoard, 'Task board contract'],
    [d.bidRegistry, 'Bid registry contract'],
    [d.coalitionEscrow, 'Coalition escrow contract'],
    [d.coalitionLifecycle, 'Fast-path contract'],
    [d.reputationBridge, 'Reputation contract'],
    [d.verifier, 'Attestation verifier contract'],
  ];
  for (const [a, label] of contracts) if (a && a === address) return label;
  if (address === d.arbiter) return 'Arbiter';
  if (address === d.admin) return 'Admin';
  if (address === d.pauser) return 'Pauser';
  if (run.tasks.some((t) => t.requester_account === address)) return 'Requester';
  if (run.agents.some((a) => a.account === address)) return 'Agent';
  return null;
}

// ------------------------------------------------------------ event wording

export interface EventText {
  title: string;
  detail?: string;
  /** The account that acted or was affected, when the event names one. */
  account?: string;
  /** True when the step relied on a simulated-enclave attestation. */
  attested?: boolean;
}

/** One event in plain words, with amounts in the run's asset. */
export function describe(run: RunExport, e: ChainEvent): EventText {
  const code = run.deployment.asset?.code ?? 'units';
  const dec = run.deployment.asset?.decimals ?? 7;
  const amt = (v: unknown) => `${formatAmount(String(v ?? '0'), dec)} ${code}`;
  const d = e.data as Record<string, any>;
  const part = (taskId: string, subtask: unknown) => {
    const t = findTask(run, taskId);
    return t?.subtasks.find((s) => String(s.subtask_id) === String(subtask))?.label ?? `part ${String(subtask)}`;
  };
  const coalitionPart = (subtask: unknown) => {
    const co = findCoalition(run, key(e, 0));
    return co?.members.find((m) => String(m.subtask_id) === String(subtask))?.label ?? `part ${String(subtask)}`;
  };
  switch (e.event) {
    case 'task_posted': {
      const parts = Array.isArray(d.subtasks) ? d.subtasks.length : 0;
      const ruleId = variantId(d.selection);
      const rule = d.fast_path ? 'Members agreed in advance (fast path)' : (SELECTION_RULE[ruleId] ?? humanize(ruleId || 'manual'));
      const attested = variant(d.attestation) === 'Required';
      const workload = attested && Array.isArray(d.attestation) ? (d.attestation[1] as { workload_tag?: string } | undefined)?.workload_tag : undefined;
      return {
        title: `Posted with a ${amt(d.bounty)} bounty`,
        detail: `${parts} part${parts === 1 ? '' : 's'}. ${rule}.${attested ? ` Only agents with a fresh execution attestation for "${workload ?? 'the workload'}" may bid (simulated enclave).` : ''}`,
        account: d.requester,
      };
    }
    case 'bid_committed':
      return {
        title: `Sealed bid on "${part(key(e, 0), d.subtask_id)}"`,
        detail: `Price hidden until reveal. Bond ${amt(d.bond)}. Reputation at bid ${d.reputation_at_bid ?? 0}.`,
        account: d.bidder,
        attested: Boolean(d.attested),
      };
    case 'bid_revealed':
      return { title: `Bid revealed at ${amt(d.price)}`, detail: d.eta_secs ? `Delivers in ${d.eta_secs} s.` : undefined, account: d.bidder };
    case 'bid_voided':
      return BigInt(d.bond_forfeited ?? 0) > 0n
        ? { title: 'Bid void: price never revealed', detail: `Bond of ${amt(d.bond_forfeited)} forfeited.`, account: d.bidder }
        : { title: 'Bid released', detail: `Bond of ${amt(d.bond_returned)} returned.`, account: d.bidder };
    case 'bid_window_closed':
      return { title: 'Bidding closed', detail: 'Bidders now reveal their prices.' };
    case 'bids_settled': {
      const sel = Array.isArray(d.selected) ? d.selected.length : 0;
      const rej = Array.isArray(d.rejected) ? d.rejected.length : 0;
      return { title: `Bids settled: ${sel} selected, ${rej} not selected`, detail: 'Bonds of losing bids are returned.' };
    }
    case 'task_awarded': {
      const awards = Array.isArray(d.awards) ? d.awards : [];
      return {
        title: `Awarded for ${amt(d.awarded_amount)}`,
        detail: awards.map((a: any) => `"${part(key(e, 0), a.subtask_id)}" to ${shortAccount(a.bidder)} at ${amt(a.price)}`).join('; '),
      };
    }
    case 'task_cancelled':
      return { title: 'Cancelled by the requester', detail: 'No team was formed; bonds are returned.' };
    case 'task_status_changed':
      return { title: `Task status: ${humanize(variant(d.status).toLowerCase())}` };
    case 'coalition_funded': {
      const n = Array.isArray(d.members) ? d.members.length : 0;
      const method = SPLIT_METHOD[variantId(d.split_method)] ?? humanize(variantId(d.split_method));
      return {
        title: `Team #${key(e, 0)} funded with ${amt(d.funded_amount)}`,
        detail: `${n} member${n === 1 ? '' : 's'}. Split: ${method.charAt(0).toLowerCase()}${method.slice(1)}.${variant(d.status) === 'Forming' ? ' Members paid below their bid must consent first.' : ''}`,
        account: d.requester,
      };
    }
    case 'split_accepted':
      return {
        title: `Agreed to ${amt(d.amount)} for a bid of ${amt(d.bid_price)}`,
        detail: d.formed ? 'The last consent: the team is formed.' : 'Waiting for the other members.',
        account: d.agent,
      };
    case 'coalition_aborted':
      return {
        title: `Team aborted, ${amt(d.refunded)} refunded`,
        detail: d.declined_by ? 'A member declined the split.' : 'Not formed in time.',
        account: d.declined_by,
      };
    case 'fast_formed':
      return { title: 'Formed on the fast path', detail: 'Members were agreed in advance; no auction.', account: d.requester };
    case 'milestone_submitted':
      return {
        title: `Delivered "${coalitionPart(key(e, 1))}"`,
        detail: d.attested ? 'Delivered with an execution attestation (simulated enclave).' : 'Evidence committed on-chain.',
        account: d.agent,
        attested: Boolean(d.attested),
      };
    case 'milestone_confirmed':
      return {
        title: `Paid ${amt(d.amount)} for "${coalitionPart(key(e, 1))}"`,
        detail: d.auto_released ? 'Auto-released: the requester did not respond in time.' : 'Confirmed by the requester.',
        account: d.agent,
      };
    case 'milestone_disputed':
      return {
        title: `Dispute opened on "${coalitionPart(key(e, 1))}"`,
        detail: `Bond ${amt(d.bond)}. An arbiter rules; nobody can take the money alone.`,
        account: d.raised_by,
      };
    case 'dispute_closed':
      return {
        title: `Dispute ruled: ${amt(d.to_member)} to the agent, ${amt(d.to_requester)} to the requester`,
        detail: `${rulingWords(variant(d.status)) ?? humanize(variant(d.status))}. The part is now ${variant(d.milestone_status).toLowerCase()}.`,
        account: d.member,
      };
    case 'coalition_status_changed':
      return { title: `Team status: ${humanize(variant(d.status).toLowerCase())}` };
    case 'coalition_dissolved':
      return { title: `Settled: ${amt(d.released)} released, ${amt(d.refunded)} refunded`, detail: 'The escrow is empty and closed.' };
    case 'fast_settled':
      return { title: `Fast path settled: ${d.confirmed ?? 0} part${d.confirmed === 1 ? '' : 's'} confirmed` };
    case 'attested':
      return {
        title: `Reputation recorded: ${variant(d.outcome).toLowerCase()}, score ${d.score}`,
        detail: `${d.verified ? 'Backed by a verified attestation. ' : ''}${d.external ? 'Mirrored to Stellar 8004.' : 'Written on settlement; it can never block a payout.'}`,
        account: key(e, 0),
      };
    case 'identity_linked':
      return { title: `Linked to Stellar 8004 agent #${d.agent_id}`, account: key(e, 0) };
    case 'attestation_verified':
      return {
        title: `Execution attestation verified for "${key(e, 0)}"`,
        detail: 'Runs in a simulated enclave; proves which registered code signed the result; no hardware attestation yet.',
        account: key(e, 1),
        attested: true,
      };
    case 'workload_registered':
      return { title: `Workload "${key(e, 0)}" registered`, detail: `Attestations stay fresh for ${d.freshness_window_s} s.` };
    case 'window_shortened':
      return { title: `Freshness window for "${key(e, 0)}" shortened to ${d.freshness_window_s} s` };
    case 'measurement_registered':
      return { title: `Code measurement registered for "${key(e, 0)}"`, detail: 'Trusted only after the timelock passes.' };
    case 'measurement_revoked':
      return { title: `Code measurement revoked for "${key(e, 0)}"`, detail: 'Agents attested with it can no longer bid or deliver on attested tasks.' };
    case 'issuer_revoked':
      return { title: 'Enclave signing key revoked' };
    case 'pauser_changed':
      return { title: 'Verifier pauser changed' };
    default:
      return { title: humanize(e.event) };
  }
}

function rulingWords(status: string): string | null {
  switch (status) {
    case 'ResolvedForMember':
      return 'Ruled for the agent';
    case 'ResolvedForRequester':
      return 'Ruled for the requester';
    case 'ResolvedSplit':
      return 'Split between both';
    case 'Expired':
      return 'Expired with no ruling';
    default:
      return null;
  }
}

