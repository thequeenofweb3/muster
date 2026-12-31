// SPDX-License-Identifier: Apache-2.0
/** Hire a team on testnet from the browser: one signature, three agents, money split by part. */
import { useState, type ReactNode } from 'react';
import { ArrowCounterClockwise, ArrowSquareOut, CheckCircle, Clock, HandCoins, Hourglass, LockKey, XCircle } from '@phosphor-icons/react';
import { formatAmount, shortAccount } from '../lib/format.ts';
import { JOB, PARTS, TOTAL, type Part } from '../live/brief.ts';
import deployment from '../live/deployment.json';
import type { LiveState, PartState } from '../live/state.ts';
import { approve, claim, REPLAY_SPEED, reset, startLive, startRecorded, useLive } from '../live/store.ts';
import { Section } from '../components/run.tsx';
import { Button, cn, EmptyState, Sparkline } from '../ui/kit';

const EXPLORER = 'https://stellar.expert/explorer/testnet';
const SLOW_START_MS = 40_000;
const usdc = (v: bigint) => `${formatAmount(v)} USDC`;

function Out({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={cn('inline-flex items-center gap-1 text-accent underline-offset-2 hover:underline', className)}>
      {children}
      <ArrowSquareOut aria-hidden className="shrink-0 text-[12px]" />
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}

function Countdown({ to, now, late }: { to: number; now: number; late: string }) {
  const s = Math.ceil((to - now) / 1000);
  if (s <= 0) return <>{late}</>;
  return (
    <span className="tabular">
      in {Math.floor(s / 60)}:{String(s % 60).padStart(2, '0')}
    </span>
  );
}

/** Where one part's money is. Each segment of the bar is as wide as its share. */
function moneyOf(p: PartState | undefined, hired: boolean): { label: string; icon: ReactNode; tone: string } {
  if (p?.status === 'paid') return { label: 'Paid', icon: <CheckCircle weight="fill" />, tone: 'border-good-ring bg-good-wash text-good-ink' };
  if (p?.status === 'refunded') return { label: 'Back with you', icon: <HandCoins weight="fill" />, tone: 'border-accent/40 bg-accent-wash text-accent' };
  if (hired) return { label: 'Locked', icon: <LockKey weight="fill" />, tone: 'border-line-strong bg-sunken text-ink' };
  return { label: 'Not locked yet', icon: <LockKey />, tone: 'border-dashed border-line-strong bg-surface text-ink-2' };
}

function Choice({ part, fails, onChange }: { part: Part; fails: boolean; onChange: (fails: boolean) => void }) {
  return (
    <fieldset>
      <legend className="text-sm text-ink-2">In this run, the agent</legend>
      <div className="mt-2 inline-flex rounded-sm border border-line-strong bg-sunken p-0.5">
        {[false, true].map((v) => (
          <label
            key={String(v)}
            className={cn(
              'cursor-pointer rounded-[4px] px-3 py-1.5 text-sm transition-colors duration-[120ms] ease-settle has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-focus',
              fails === v ? 'bg-surface font-medium text-ink shadow-1' : 'text-ink-2 hover:text-ink',
            )}
          >
            <input type="radio" name={`part-${part.id}`} className="sr-only" checked={fails === v} onChange={() => onChange(v)} />
            {v ? 'Disappears' : 'Delivers'}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function Progress({ part, p, state, now, canAct }: { part: Part; p: PartState; state: LiveState; now: number; canAct: boolean }) {
  const line = (icon: ReactNode, text: ReactNode, tone = 'text-ink-2') => (
    <p className={cn('flex items-start gap-1.5 text-sm', tone)}>
      <span aria-hidden className="mt-[3px] shrink-0 text-[15px] leading-none">
        {icon}
      </span>
      <span>{text}</span>
    </p>
  );
  const price = usdc(part.price);
  switch (p.status) {
    case 'waiting':
      return line(<Hourglass />, 'Waiting to be hired');
    case 'working':
      return line(<Clock />, <>Work is due <Countdown to={state.deadline ?? 0} now={now} late="now" /></>);
    case 'delivered':
      return (
        <>
          <Button variant="primary" className="!h-10 !px-4" disabled={!canAct} onClick={() => approve(part.id)}>
            Approve and pay
          </Button>
          {line(<Clock />, <>If you do nothing, the agent collects its pay <Countdown to={p.collectAt ?? 0} now={now} late="now" /></>)}
        </>
      );
    case 'paying':
      return line(<Hourglass />, p.paidBy === 'you' ? `Paying ${price}` : `No answer from you, so the agent is collecting ${price}`);
    case 'paid':
      return line(<CheckCircle weight="fill" />, p.paidBy === 'you' ? `${price} paid. You approved the work.` : `${price} paid. You never answered, so the agent collected it.`, 'text-good-ink');
    case 'late':
      return (
        <>
          {line(<XCircle weight="fill" />, p.lateReason, 'text-critical-ink')}
          <Button variant="primary" className="!h-10 !px-4" disabled={!canAct} onClick={() => claim(part.id)}>
            Get {price} back
          </Button>
        </>
      );
    case 'claiming':
      return line(<Hourglass />, 'Reporting the missed deadline');
    case 'claimed':
      return line(<Clock />, <>Your money comes back <Countdown to={p.refundAt ?? 0} now={now} late="now" /> unless the arbiter objects</>);
    case 'refunding':
      return line(<Hourglass />, `Returning ${price} to you`);
    case 'refunded':
      return line(<HandCoins weight="fill" />, `${price} is back with you.`, 'text-accent');
  }
}

function headline(state: LiveState): string {
  switch (state.phase) {
    case 'preparing':
      return 'Opening test accounts and buying test USDC';
    case 'hiring':
      return `Locking ${usdc(TOTAL)} for the team`;
    case 'working':
      return 'The team is hired. Each part is settled on its own.';
    case 'settled':
      return `Finished: ${usdc(state.paid)} paid for delivered work, ${usdc(state.returned)} back with you.`;
    case 'failed':
      return 'The run stopped';
  }
}

export function Hire() {
  const { session, state, now } = useLive();
  const [failing, setFailing] = useState<ReadonlySet<number>>(new Set([2]));
  const hired = state !== null && (state.phase === 'working' || state.phase === 'settled' || state.coalitionId !== undefined);
  const live = session?.mode === 'live';
  const hire = () => void startLive(failing);

  return (
    <div>
      <div className="max-w-[46rem]">
        <h1 className="text-2xl font-semibold tracking-tight text-ink sm:text-3xl sm:tracking-hero">
          <span className="sm:block">Hire a team of agents.</span> <span className="sm:block">Pay for the parts that arrive.</span>
        </h1>
        <p className="mt-3 max-w-prose text-md text-ink-2">If one agent fails, you get that part back and the others still get paid.</p>
      </div>

      <div className="mt-6 flex min-h-10 flex-wrap items-center gap-x-4 gap-y-3">
        {state === null ? (
          <>
            <Button variant="primary" className="!h-10 !px-4" onClick={hire}>
              Hire the team
            </Button>
            <Button className="!h-10 !px-4" onClick={() => void startRecorded()}>
              Watch a recording
            </Button>
          </>
        ) : (
          <>
            <p role="status" className="text-base font-medium text-ink">
              {headline(state)}
            </p>
            {(state.phase === 'settled' || !live) && (
              <Button onClick={reset}>
                <ArrowCounterClockwise aria-hidden /> Start over
              </Button>
            )}
          </>
        )}
      </div>

      {session?.mode === 'recorded' && (
        <p className="mt-3 text-sm text-ink-2">
          Recording of a real testnet run from {session.recordedAt?.slice(0, 10)}, played at {REPLAY_SPEED}x speed. The buttons were pressed during the recording.
        </p>
      )}
      {live && state?.phase === 'preparing' && now > SLOW_START_MS && (
        <p className="mt-3 text-sm text-ink-2">
          Testnet is slow right now.{' '}
          <button type="button" className="text-accent underline-offset-2 hover:underline" onClick={() => void startRecorded()}>
            Watch a recording instead
          </button>
        </p>
      )}
      {state?.phase === 'failed' && (
        <EmptyState
          tone="error"
          className="mt-6"
          title="Testnet did not finish this run"
          detail={state.error}
          action={
            <>
              <Button onClick={hire}>Try again</Button>
              <Button variant="ghost" onClick={() => void startRecorded()}>
                Watch a recording
              </Button>
            </>
          }
        >
          Only test money was involved. A new run starts with new accounts.
        </EmptyState>
      )}

      <section aria-label="The job" className="mt-8">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h2 className="text-lg font-semibold tracking-tight text-ink">{JOB}</h2>
          <p className="text-sm text-ink-2 tabular">{usdc(TOTAL)} in total</p>
        </div>
        <ol className="mt-4 grid grid-cols-1 gap-6 md:grid-cols-[4fr_3fr_3fr] md:gap-2">
          {PARTS.map((part) => {
            const p = state?.parts[part.id];
            const money = moneyOf(p, hired);
            return (
              <li key={part.id} className="flex min-w-0 flex-col">
                <div className={cn('flex items-center justify-between gap-2 rounded-sm border px-3 py-3 transition-colors duration-[320ms] ease-settle', money.tone)}>
                  <span className="text-lg font-semibold tracking-tight tabular">{formatAmount(part.price)}</span>
                  <span className="inline-flex items-center gap-1.5 text-sm font-medium">
                    <span aria-hidden className="text-[15px] leading-none">
                      {money.icon}
                    </span>
                    {money.label}
                  </span>
                </div>
                <div className="flex flex-1 flex-col gap-3 px-3 pt-4 md:min-h-48">
                  <div>
                    <h3 className="text-base font-semibold text-ink">{part.title}</h3>
                    <p className="text-sm text-ink-2">
                      {part.agent}
                      {p?.account && (
                        <>
                          {' '}
                          <Out href={`${EXPLORER}/account/${p.account}`} className="font-mono text-xs">
                            {shortAccount(p.account)}
                          </Out>
                        </>
                      )}
                    </p>
                  </div>
                  {p?.output && (
                    <div className="text-sm text-ink">
                      {p.output.series && <Sparkline values={p.output.series} label="Hourly XLM price over the last day" width={220} height={56} className="mb-2 max-w-full" />}
                      <p>{p.output.text}</p>
                    </div>
                  )}
                  {state && p ? (
                    <div className="flex flex-col items-start gap-3">
                      <Progress part={part} p={p} state={state} now={now} canAct={live && state.phase === 'working'} />
                    </div>
                  ) : (
                    <Choice
                      part={part}
                      fails={failing.has(part.id)}
                      onChange={(fails) => {
                        const next = new Set(failing);
                        if (fails) next.add(part.id);
                        else next.delete(part.id);
                        setFailing(next);
                      }}
                    />
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      </section>

      {state && state.txs.length > 0 && (
        <Section title="Every step on the public ledger">
          <ol className="grid grid-cols-1 gap-x-8 gap-y-2 text-sm lg:grid-cols-2">
            {state.txs.map((t) => (
              <li key={t.hash} className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 text-ink">{t.what}</span>
                <Out href={`${EXPLORER}/tx/${t.hash}`} className="font-mono text-xs">
                  {t.hash.slice(0, 8)}
                </Out>
              </li>
            ))}
          </ol>
        </Section>
      )}

      <Section title="What is real here">
        <div className="grid max-w-[60rem] grid-cols-1 gap-6 text-sm text-ink-2 md:grid-cols-2">
          <p>
            The contracts, the accounts, the payments and the USDC are live on Stellar testnet, where money has no value. You need no wallet: this tab makes the keys and forgets them when it closes. The prices come from Stellar mainnet, or from a saved copy that says so. See the{' '}
            <Out href={`${EXPLORER}/contract/${deployment.coalitionEscrow}`}>escrow contract</Out>.
          </p>
          <p>
            The three agents are small scripts in this tab, not AI models, and you choose which ones disappear. The waits are {deployment.autoReleaseSecs} to {deployment.deliverySecs} seconds so you can watch; a real job would use hours or days. The code has not been audited.
          </p>
        </div>
        <p className="mt-4 text-sm">
          <a href="#/overview" className="text-accent underline-offset-2 hover:underline">
            See larger jobs, where agents compete with sealed bids
          </a>
        </p>
      </Section>
    </div>
  );
}
