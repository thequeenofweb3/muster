// SPDX-License-Identifier: Apache-2.0
/**
 * Replay: a run's on-chain events in ledger order, one step at a time, with
 * the state they add up to after each step. Everything here is derived from
 * the events alone, so a step shows only what the chain had said by then.
 */
import type { ChainEvent, RunExport } from './export.ts';
import { findCoalition, type LaneId } from './model.ts';

export interface ReplayJob {
  id: string;
  lane: LaneId;
  label: string;
}

export interface ReplayState {
  /** Events applied so far (0 = nothing has happened yet). */
  step: number;
  jobs: ReplayJob[];
  /** Sum of the bounties posted. */
  posted: bigint;
  sealedBids: number;
  revealedBids: number;
  /** Funded into escrow and not yet paid out or returned. */
  inEscrow: bigint;
  /** Released to agents: confirmed milestones and the agent's share of dispute rulings. */
  paid: bigint;
  /** Returned to requesters when an escrow closed: funded minus what its agents were paid. */
  returned: bigint;
  openDisputes: number;
  reputationRecords: number;
  attestations: number;
}

const str = (v: unknown) => String(v ?? '');
const big = (v: unknown) => {
  try {
    return BigInt(str(v) || '0');
  } catch {
    return 0n;
  }
};

/** The steps of a replay: every event except plain status changes, in ledger order. */
export function replaySteps(run: RunExport): ChainEvent[] {
  return run.events
    .filter((e) => e.phase !== 'admin')
    .map((e, i) => ({ e, i }))
    .sort((a, b) => a.e.ledger - b.e.ledger || a.i - b.i)
    .map(({ e }) => e);
}

/** The state after the first `step` events of `steps`. */
export function replayState(run: RunExport, steps: ChainEvent[], step: number): ReplayState {
  const n = Math.max(0, Math.min(step, steps.length));
  const jobs = new Map<string, ReplayJob>();
  const escrows = new Map<string, { task: string; funded: bigint; paid: bigint; open: boolean }>();
  const s: ReplayState = {
    step: n,
    jobs: [],
    posted: 0n,
    sealedBids: 0,
    revealedBids: 0,
    inEscrow: 0n,
    paid: 0n,
    returned: 0n,
    openDisputes: 0,
    reputationRecords: 0,
    attestations: 0,
  };
  const setJob = (id: string, lane: LaneId, label: string) => {
    if (id) jobs.set(id, { id, lane, label });
  };
  const escrowTask = (escrowId: string) => escrows.get(escrowId)?.task ?? findCoalition(run, escrowId)?.contract_task_id ?? '';

  for (const e of steps.slice(0, n)) {
    const d = e.data as Record<string, unknown>;
    const k0 = str(e.keys[0]);
    switch (e.event) {
      case 'task_posted':
        s.posted += big(d.bounty);
        setJob(k0, 'bidding', 'Sealed bidding');
        break;
      case 'bid_committed':
        s.sealedBids += 1;
        break;
      case 'bid_revealed':
        s.revealedBids += 1;
        break;
      case 'bid_window_closed':
        setJob(k0, 'bidding', 'Revealing prices');
        break;
      case 'task_awarded':
        setJob(k0, 'awarded', 'Awarded');
        break;
      case 'task_cancelled':
        setJob(k0, 'closed', 'Cancelled');
        break;
      case 'coalition_funded': {
        const task = findCoalition(run, k0)?.contract_task_id ?? '';
        escrows.set(k0, { task, funded: big(d.funded_amount), paid: 0n, open: true });
        s.inEscrow += big(d.funded_amount);
        setJob(task, 'executing', 'Team funded');
        break;
      }
      case 'milestone_confirmed': {
        const amount = big(d.amount);
        s.paid += amount;
        s.inEscrow -= amount;
        const esc = escrows.get(k0);
        if (esc) esc.paid += amount;
        break;
      }
      case 'milestone_disputed':
        s.openDisputes += 1;
        setJob(escrowTask(k0), 'executing', 'In dispute');
        break;
      case 'dispute_closed': {
        const amount = big(d.to_member);
        s.openDisputes = Math.max(0, s.openDisputes - 1);
        s.paid += amount;
        s.inEscrow -= amount;
        const esc = escrows.get(k0);
        if (esc) esc.paid += amount;
        setJob(escrowTask(k0), 'executing', 'Dispute ruled');
        break;
      }
      case 'coalition_dissolved':
      case 'coalition_aborted': {
        const esc = escrows.get(k0);
        if (esc?.open) {
          const back = esc.funded - esc.paid;
          s.returned += back;
          s.inEscrow -= back;
          esc.open = false;
        }
        setJob(escrowTask(k0), 'closed', e.event === 'coalition_dissolved' ? 'Complete' : 'Team aborted, refunded');
        break;
      }
      case 'attested':
        s.reputationRecords += 1;
        break;
      case 'attestation_verified':
        s.attestations += 1;
        break;
    }
  }
  s.jobs = [...jobs.values()].sort((a, b) => Number(a.id) - Number(b.id));
  return s;
}

/** The job a step belongs to, when it belongs to one. */
export function stepJob(run: RunExport, e: ChainEvent): string | null {
  if (['task_board', 'bid_registry'].includes(e.contract_role) && e.event !== 'identity_linked') return str(e.keys[0]) || null;
  if (e.contract_role === 'coalition_escrow') return findCoalition(run, str(e.keys[0]))?.contract_task_id ?? null;
  if (e.event === 'attested') return findCoalition(run, str(e.keys[1]))?.contract_task_id ?? null;
  return null;
}
