// SPDX-License-Identifier: Apache-2.0
/**
 * What the live page knows, rebuilt from a list of events. A live run and a
 * recorded one go through the same function, so the recording cannot show
 * anything a live run would not. Times are milliseconds since the run began.
 */
import { PARTS, TOTAL, type Output } from './brief.ts';

export type LiveEvent = { at: number } & (
  | { kind: 'accounts'; buyer: string; agents: string[] }
  | { kind: 'tx'; what: string; hash: string; part?: number }
  | { kind: 'hiring' }
  | { kind: 'hired'; coalitionId: string; deadline: number; silenceMs: number }
  | { kind: 'delivered'; part: number; output: Output; evidence: string; collectAt: number }
  | { kind: 'paying'; part: number; by: 'you' | 'agent' }
  | { kind: 'paid'; part: number; by: 'you' | 'agent' }
  | { kind: 'late'; part: number; reason: string }
  | { kind: 'claiming'; part: number }
  | { kind: 'claimed'; part: number; bond: string; refundAt: number }
  | { kind: 'refunding'; part: number }
  | { kind: 'refunded'; part: number }
  | { kind: 'settled'; released: string; refunded: string }
  | { kind: 'failed'; message: string }
);

/** Distributes over the union, so each kind keeps its own fields. */
export type NewEvent = LiveEvent extends infer E ? (E extends LiveEvent ? Omit<E, 'at'> : never) : never;

export type PartStatus = 'waiting' | 'working' | 'delivered' | 'paying' | 'paid' | 'late' | 'claiming' | 'claimed' | 'refunding' | 'refunded';

export interface PartState {
  status: PartStatus;
  account?: string;
  output?: Output;
  evidence?: string;
  /** When the agent may collect without the buyer. */
  collectAt?: number;
  /** When an unanswered claim pays the buyer back. */
  refundAt?: number;
  paidBy?: 'you' | 'agent';
  lateReason?: string;
}

export interface LiveState {
  phase: 'preparing' | 'hiring' | 'working' | 'settled' | 'failed';
  buyer?: string;
  coalitionId?: string;
  deadline?: number;
  silenceMs?: number;
  parts: PartState[];
  /** Base units still in escrow, paid out, and returned. Bonds are not counted. */
  locked: bigint;
  paid: bigint;
  returned: bigint;
  txs: Array<{ at: number; what: string; hash: string; part?: number }>;
  error?: string;
}

export function initialState(): LiveState {
  return { phase: 'preparing', parts: PARTS.map(() => ({ status: 'waiting' })), locked: 0n, paid: 0n, returned: 0n, txs: [] };
}

export function reduce(s: LiveState, e: LiveEvent): LiveState {
  const part = (id: number, patch: Partial<PartState>): PartState[] => s.parts.map((p, i) => (i === id ? { ...p, ...patch } : p));
  switch (e.kind) {
    case 'accounts':
      return { ...s, buyer: e.buyer, parts: s.parts.map((p, i) => ({ ...p, account: e.agents[i] })) };
    case 'tx':
      return { ...s, txs: [...s.txs, { at: e.at, what: e.what, hash: e.hash, part: e.part }] };
    case 'hiring':
      return { ...s, phase: 'hiring' };
    case 'hired':
      return {
        ...s,
        phase: 'working',
        coalitionId: e.coalitionId,
        deadline: e.deadline,
        silenceMs: e.silenceMs,
        locked: TOTAL,
        parts: s.parts.map((p) => ({ ...p, status: 'working' })),
      };
    case 'delivered':
      return { ...s, parts: part(e.part, { status: 'delivered', output: e.output, evidence: e.evidence, collectAt: e.collectAt }) };
    case 'paying':
      return { ...s, parts: part(e.part, { status: 'paying', paidBy: e.by }) };
    case 'paid': {
      const amount = PARTS[e.part]!.price;
      return { ...s, locked: s.locked - amount, paid: s.paid + amount, parts: part(e.part, { status: 'paid', paidBy: e.by }) };
    }
    case 'late':
      return { ...s, parts: part(e.part, { status: 'late', lateReason: e.reason }) };
    case 'claiming':
      return { ...s, parts: part(e.part, { status: 'claiming' }) };
    case 'claimed':
      return { ...s, parts: part(e.part, { status: 'claimed', refundAt: e.refundAt }) };
    case 'refunding':
      return { ...s, parts: part(e.part, { status: 'refunding' }) };
    case 'refunded': {
      const amount = PARTS[e.part]!.price;
      return { ...s, locked: s.locked - amount, returned: s.returned + amount, parts: part(e.part, { status: 'refunded' }) };
    }
    case 'settled':
      // The contract's own totals, read after the last transaction.
      return { ...s, phase: 'settled', paid: BigInt(e.released), returned: BigInt(e.refunded), locked: TOTAL - BigInt(e.released) - BigInt(e.refunded) };
    case 'failed':
      return { ...s, phase: 'failed', error: e.message };
  }
}

export const stateAt = (events: LiveEvent[], ms = Infinity): LiveState => events.filter((e) => e.at <= ms).reduce(reduce, initialState());

export interface Recording {
  format: 'muster-live-run/v1';
  recordedAt: string;
  network: 'testnet';
  events: LiveEvent[];
}
