// SPDX-License-Identifier: Apache-2.0
/**
 * The run in progress, kept outside React so that opening another page of the
 * console does not lose it. The Stellar SDK is loaded only when a run starts.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { stateAt, type LiveEvent, type Recording } from './state.ts';
import type { LiveRun } from './run.ts';

export const REPLAY_SPEED = 2;

export interface Session {
  mode: 'live' | 'recorded';
  startedAt: number;
  events: LiveEvent[];
  recordedAt?: string;
}

let session: Session | null = null;
let run: LiveRun | null = null;
const listeners = new Set<() => void>();

function set(next: Session | null): void {
  session = next;
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export async function startLive(failing: ReadonlySet<number>): Promise<void> {
  run?.stop();
  run = null;
  const mine: Session = { mode: 'live', startedAt: Date.now(), events: [] };
  set(mine);
  try {
    const { LiveRun } = await import('./run.ts');
    if (session !== mine) return;
    const r = new LiveRun(failing, (e) => {
      if (run === r && session) set({ ...session, events: [...session.events, e] });
    });
    run = r;
    set({ ...mine, startedAt: r.startedAt });
    void r.start();
  } catch (err) {
    set({ ...mine, events: [{ at: 0, kind: 'failed', message: `The page could not load the Stellar library (${String((err as Error).message)})` }] });
  }
}

export async function startRecorded(): Promise<void> {
  run?.stop();
  run = null;
  const rec = (await import('./recorded-run.json')).default as unknown as Recording;
  set({ mode: 'recorded', startedAt: Date.now(), events: rec.events, recordedAt: rec.recordedAt });
}

export function reset(): void {
  run?.stop();
  run = null;
  set(null);
}

export const approve = (part: number) => void run?.approve(part);
export const claim = (part: number) => void run?.claim(part);

/** The session, its state now, and the run's clock in milliseconds. */
export function useLive() {
  const s = useSyncExternalStore(subscribe, () => session);
  const [, tick] = useState(0);
  const now = s ? (Date.now() - s.startedAt) * (s.mode === 'recorded' ? REPLAY_SPEED : 1) : 0;
  const state = s ? stateAt(s.events, s.mode === 'recorded' ? now : Infinity) : null;
  const moving = state !== null && state.phase !== 'settled' && state.phase !== 'failed';
  useEffect(() => {
    if (!moving) return;
    const t = setInterval(() => tick((n) => n + 1), 250);
    return () => clearInterval(t);
  }, [moving]);
  return { session: s, state, now };
}
