// SPDX-License-Identifier: Apache-2.0
/**
 * A job's timeline: every on-chain event in ledger order, grouped into the
 * phases it passes through, each with its time, ledger, the account that
 * acted and a link to its transaction.
 */
import { useId, useState, type ReactNode } from 'react';
import {
  ArrowsClockwise,
  CheckSquareOffset,
  Coins,
  Cpu,
  Eye,
  Gavel,
  ListChecks,
  LockKey,
  Megaphone,
  Package,
  Scales,
  Star,
  UsersThree,
} from '@phosphor-icons/react';
import type { ChainEvent } from '../lib/export.ts';
import { formatLedger, formatTime } from '../lib/format.ts';
import { describe, PHASES } from '../lib/model.ts';
import { cn } from '../ui/kit';
import { Address, SimulatedEnclave, TxLink, useRun } from './run.tsx';

export const PHASE_ICON: Record<string, ReactNode> = {
  post: <Megaphone />,
  bidding: <LockKey />,
  reveal: <Eye />,
  award: <Gavel />,
  formation: <UsersThree />,
  attestation: <Cpu />,
  delivery: <Package />,
  payment: <Coins />,
  dispute: <Scales />,
  reputation: <Star />,
  settlement: <CheckSquareOffset />,
  registry: <ListChecks />,
  admin: <ArrowsClockwise />,
};
export const phaseTitle = (id: string) => PHASES.find((p) => p.id === id)?.title ?? id;

/** Consecutive events of the same phase, so the reader sees the job's stages. */
function groups(events: ChainEvent[]): Array<{ phase: string; events: ChainEvent[] }> {
  const out: Array<{ phase: string; events: ChainEvent[] }> = [];
  for (const e of events) {
    const last = out.at(-1);
    if (last && last.phase === e.phase) last.events.push(e);
    else out.push({ phase: e.phase, events: [e] });
  }
  return out;
}

export function Timeline({ events, empty }: { events: ChainEvent[]; empty?: ReactNode }) {
  const { run } = useRun();
  const [showAdmin, setShowAdmin] = useState(false);
  const toggleId = useId();
  const adminCount = events.filter((e) => e.phase === 'admin').length;
  const shown = showAdmin ? events : events.filter((e) => e.phase !== 'admin');
  if (!events.length) return <>{empty ?? <p className="text-sm text-ink-3">No on-chain events for this yet.</p>}</>;

  return (
    <div>
      {adminCount > 0 && (
        <div className="mb-4 flex items-center gap-2 text-sm text-ink-2">
          <input
            id={toggleId}
            type="checkbox"
            checked={showAdmin}
            onChange={(e) => setShowAdmin(e.target.checked)}
            className="size-4 rounded-xs accent-[var(--sik-accent)]"
          />
          <label htmlFor={toggleId}>
            Show status changes <span className="tabular text-ink-3">({adminCount})</span>
          </label>
        </div>
      )}
      <ol className="relative">
        {groups(shown).map((g, gi) => (
          <li key={`${g.phase}-${gi}`} className="group relative grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3 pb-5 last:pb-0">
            {/* The rail: a hairline between phase markers. */}
            <span aria-hidden className="absolute bottom-0 left-[0.8125rem] top-8 w-px bg-line group-last:hidden" />
            <span
              aria-hidden
              className="relative z-[1] mt-0.5 grid size-7 place-items-center rounded-sm border border-line bg-surface text-[15px] text-ink-2"
            >
              {PHASE_ICON[g.phase] ?? <ArrowsClockwise />}
            </span>
            <div className="min-w-0">
              <h3 className="pt-1 text-xs font-medium text-ink-3">{phaseTitle(g.phase)}</h3>
              <ul className="mt-2 flex flex-col gap-2">
                {g.events.map((e) => {
                  const t = describe(run, e);
                  return (
                    <li key={e.id} className="rounded-md border border-line bg-surface px-3.5 py-3 sm:px-4">
                      <div className="flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
                        <p className="min-w-0 text-sm font-medium text-ink">{t.title}</p>
                        <TxLink hash={e.tx_hash} url={e.explorer_url} className="shrink-0 sm:pt-0.5" />
                      </div>
                      {t.detail && <p className="mt-1 max-w-prose text-sm text-ink-2">{t.detail}</p>}
                      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-ink-3">
                        <time dateTime={e.closed_at ?? undefined} className="tabular">
                          {formatTime(e.closed_at, false)}
                        </time>
                        <span className="tabular">ledger {formatLedger(e.ledger)}</span>
                        {t.account && <Address value={t.account} showRole />}
                        {t.attested && <SimulatedEnclave label="Attested, simulated" className={cn('h-5')} />}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}
