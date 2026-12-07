// SPDX-License-Identifier: Apache-2.0
/**
 * The run, one transaction at a time. Each step is an on-chain event in
 * ledger order; the figures and the board beside it are rebuilt from the
 * events up to that step, so they show only what the chain had said by then.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowCounterClockwise, CaretLeft, CaretRight, Pause, Play } from '@phosphor-icons/react';
import { formatLedger, formatTime } from '../lib/format.ts';
import { describe, LANES } from '../lib/model.ts';
import { replayState, replaySteps, stepJob } from '../lib/replay.ts';
import { Address, Money, SimulatedEnclave, TxLink, useRun } from '../components/run.tsx';
import { PHASE_ICON, phaseTitle } from '../components/Timeline.tsx';
import { Button, cn, EmptyState, PageHeader, ProvenanceChip } from '../ui/kit';

const SPEEDS = [
  { id: 'slow', label: 'Slow', ms: 2400 },
  { id: 'normal', label: 'Normal', ms: 1200 },
  { id: 'fast', label: 'Fast', ms: 400 },
] as const;
type SpeedId = (typeof SPEEDS)[number]['id'];

function Figure({ label, raw, note }: { label: string; raw: bigint; note: string }) {
  return (
    <div className="min-w-0 bg-surface p-4">
      <p className="text-xs text-ink-3">{label}</p>
      <p className="mt-1 text-xl font-medium tracking-tight text-ink [&_.money-unit]:text-xs [&_.money-unit]:font-normal">
        <Money raw={raw} />
      </p>
      <p className="mt-1 text-xs text-ink-3">{note}</p>
    </div>
  );
}

export function Replay({ initialStep }: { initialStep?: string }) {
  const { run, provenance } = useRun();
  const steps = useMemo(() => replaySteps(run), [run]);
  const total = steps.length;
  const [step, setStep] = useState(() => Math.max(0, Math.min(Number(initialStep) || 0, total)));
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<SpeedId>('normal');

  const go = useCallback((n: number) => setStep(Math.max(0, Math.min(n, total))), [total]);

  // The step lives in the address, so a step can be linked from the demo script.
  useEffect(() => {
    window.history.replaceState(null, '', `#/replay/${step}`);
  }, [step]);

  useEffect(() => {
    if (!playing) return;
    if (step >= total) {
      setPlaying(false);
      return;
    }
    const ms = SPEEDS.find((s) => s.id === speed)!.ms;
    const t = window.setTimeout(() => setStep((s) => Math.min(s + 1, total)), ms);
    return () => window.clearTimeout(t);
  }, [playing, step, speed, total]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target instanceof Element ? e.target : null;
      if (e.altKey || e.ctrlKey || e.metaKey || el?.closest('input, select, textarea, button, a, [contenteditable]')) return;
      if (e.key === 'ArrowRight') go(step + 1);
      else if (e.key === 'ArrowLeft') go(step - 1);
      else if (e.key === 'Home') go(0);
      else if (e.key === 'End') go(total);
      else if (e.key === ' ') setPlaying((p) => (step >= total ? false : !p));
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [go, step, total]);

  const state = useMemo(() => replayState(run, steps, step), [run, steps, step]);

  if (!total) {
    return (
      <>
        <PageHeader title="Replay" meta={<ProvenanceChip {...provenance} />} />
        <EmptyState title="Nothing to replay">This run has no on-chain events yet.</EmptyState>
      </>
    );
  }

  const current = step > 0 ? steps[step - 1]! : null;
  const text = current ? describe(run, current) : null;
  const currentJob = current ? stepJob(run, current) : null;
  const earlier = steps.slice(Math.max(0, step - 6), Math.max(0, step - 1)).reverse();
  const first = steps[0]!;
  const last = steps.at(-1)!;

  return (
    <>
      <PageHeader
        title="Replay"
        lede="The recorded run, one transaction at a time, in the order the ledger closed them. The figures and the board are rebuilt from the steps so far."
        meta={<ProvenanceChip {...provenance} />}
      />

      <section aria-label="Replay controls" className="rounded-md border border-line bg-surface p-3 sm:p-4">
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={() => go(0)} disabled={step === 0} aria-label="Back to the start">
            <ArrowCounterClockwise aria-hidden />
          </Button>
          <Button onClick={() => go(step - 1)} disabled={step === 0} aria-label="Previous step">
            <CaretLeft aria-hidden />
          </Button>
          <Button variant="primary" className="min-w-24 justify-center" onClick={() => (step >= total ? (go(0), setPlaying(true)) : setPlaying((p) => !p))}>
            {playing ? <Pause weight="fill" aria-hidden /> : <Play weight="fill" aria-hidden />}
            {playing ? 'Pause' : step >= total ? 'Replay' : 'Play'}
          </Button>
          <Button onClick={() => go(step + 1)} disabled={step >= total} aria-label="Next step">
            <CaretRight aria-hidden />
          </Button>
          <div role="radiogroup" aria-label="Speed" className="ml-auto inline-flex rounded-sm border border-line-strong p-0.5">
            {SPEEDS.map((s) => (
              <button
                key={s.id}
                type="button"
                role="radio"
                aria-checked={speed === s.id}
                onClick={() => setSpeed(s.id)}
                className={cn('h-7 rounded-xs px-2.5 text-xs font-medium', speed === s.id ? 'bg-accent-wash text-accent' : 'text-ink-2 hover:text-ink')}
              >
                {s.label}
              </button>
            ))}
          </div>
        </div>
        <input
          type="range"
          min={0}
          max={total}
          value={step}
          onChange={(e) => {
            setPlaying(false);
            go(Number(e.target.value));
          }}
          aria-label="Step"
          aria-valuetext={`Step ${step} of ${total}`}
          className="mt-3 w-full accent-[var(--sik-accent)]"
        />
        <div className="mt-1 flex flex-wrap justify-between gap-x-4 text-xs text-ink-3 tabular">
          <span>
            Step <span className="font-medium text-ink">{step}</span> of {total}
          </span>
          <span>
            {formatTime(first.closed_at, false)} to {formatTime(last.closed_at, false)}, ledgers {formatLedger(first.ledger)} to {formatLedger(last.ledger)}
          </span>
        </div>
        <p className="mt-2 hidden text-xs text-ink-3 sm:block">Keys: space plays or pauses; the arrow keys step; Home and End jump.</p>
      </section>

      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
        <div className="min-w-0">
          <article aria-live="polite" aria-atomic="true" className="rounded-md border border-line bg-surface p-4 sm:p-5">
            {current && text ? (
              <>
                <p className="flex items-center gap-2 text-xs font-medium text-ink-3">
                  <span aria-hidden className="grid size-6 place-items-center rounded-xs border border-line text-[13px] text-ink-2">
                    {PHASE_ICON[current.phase]}
                  </span>
                  {phaseTitle(current.phase)}
                  {currentJob && <span className="font-normal">· job #{currentJob}</span>}
                </p>
                <h2 className="mt-3 text-xl font-semibold tracking-tight text-ink sm:text-2xl">{text.title}</h2>
                {text.detail && <p className="mt-2 max-w-prose text-ink-2">{text.detail}</p>}
                <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-ink-3">
                  <time dateTime={current.closed_at ?? undefined} className="tabular">
                    {formatTime(current.closed_at)}
                  </time>
                  <span className="tabular">ledger {formatLedger(current.ledger)}</span>
                  {text.account && <Address value={text.account} showRole />}
                  {text.attested && <SimulatedEnclave label="Attested, simulated" className="h-5" />}
                </div>
                <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line pt-3 text-sm">
                  <TxLink hash={current.tx_hash} url={current.explorer_url} label="View the transaction" className="text-sm" />
                  {currentJob && (
                    <a href={`#/tasks/${currentJob}`} className="text-accent underline-offset-2 hover:underline">
                      Open job #{currentJob}
                    </a>
                  )}
                </div>
              </>
            ) : (
              <>
                <h2 className="text-xl font-semibold tracking-tight text-ink">Before the first transaction</h2>
                <p className="mt-2 max-w-prose text-ink-2">
                  Nothing is on chain yet. Press play, or step forward, to watch {total} transactions from this run: jobs posted, sealed bids, awards, teams funded, deliveries, payments, disputes and reputation.
                </p>
              </>
            )}
          </article>

          {earlier.length > 0 && (
            <section aria-label="Earlier steps" className="mt-4">
              <h3 className="mb-2 text-xs font-medium text-ink-3">Just before</h3>
              <ol className="divide-y divide-line rounded-md border border-line">
                {earlier.map((e, i) => {
                  const n = step - 1 - i;
                  return (
                    <li key={e.id}>
                      <button
                        type="button"
                        onClick={() => {
                          setPlaying(false);
                          go(n);
                        }}
                        className="flex w-full items-baseline justify-between gap-3 px-3 py-2 text-left text-sm text-ink-2 hover:bg-sunken hover:text-ink"
                      >
                        <span className="min-w-0 truncate">
                          <span className="mr-2 text-xs text-ink-3 tabular">{n}</span>
                          {describe(run, e).title}
                        </span>
                        <span className="shrink-0 text-xs text-ink-3 tabular">{formatTime(e.closed_at, false)}</span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            </section>
          )}
        </div>

        <div className="flex min-w-0 flex-col gap-6">
          <section aria-label="Money so far">
            <div className="grid grid-cols-2 gap-px overflow-hidden rounded-md border border-line bg-line">
              <Figure label="Bounties posted" raw={state.posted} note="Ceilings, not money moved" />
              <Figure label="Held in escrow" raw={state.inEscrow} note="Funded and not yet released" />
              <Figure label="Paid to agents" raw={state.paid} note="For delivered parts" />
              <Figure label="Returned to requesters" raw={state.returned} note="When an escrow closed" />
            </div>
            <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-ink-3 sm:grid-cols-3 lg:grid-cols-2 xl:grid-cols-3">
              {[
                ['Sealed bids', state.sealedBids],
                ['Prices revealed', state.revealedBids],
                ['Open disputes', state.openDisputes],
                ['Reputation records', state.reputationRecords],
                ['Attestations verified', state.attestations],
              ].map(([k, v]) => (
                <div key={k} className="flex justify-between gap-2">
                  <dt>{k}</dt>
                  <dd className="font-medium text-ink tabular">{v}</dd>
                </div>
              ))}
            </dl>
          </section>

          <section aria-label="Jobs so far">
            <h3 className="mb-2 text-sm font-medium text-ink">Jobs so far</h3>
            <ol className="grid grid-cols-2 gap-px overflow-hidden rounded-md border border-line bg-line">
              {LANES.map((lane) => {
                const jobs = state.jobs.filter((j) => j.lane === lane.id);
                return (
                  <li key={lane.id} className="min-w-0 bg-surface p-3">
                    <p className="flex items-baseline justify-between text-xs font-medium text-ink-2">
                      {lane.title}
                      <span className="text-ink-3 tabular">{jobs.length}</span>
                    </p>
                    <ul className="mt-2 flex flex-col gap-1.5">
                      {jobs.map((j) => (
                        <li
                          key={j.id}
                          className={cn(
                            'rounded-xs border px-2 py-1 text-xs',
                            j.id === currentJob ? 'border-accent bg-accent-wash text-ink' : 'border-line text-ink-2',
                          )}
                        >
                          <span className="font-medium text-ink">#{j.id}</span> {j.label}
                        </li>
                      ))}
                      {!jobs.length && <li className="text-xs text-ink-3">None</li>}
                    </ul>
                  </li>
                );
              })}
            </ol>
          </section>
        </div>
      </div>
    </>
  );
}
