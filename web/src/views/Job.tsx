// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from 'react';
import { ArrowLeft } from '@phosphor-icons/react';
import type { ChainEvent, Coalition, Task } from '../lib/export.ts';
import { formatBps, formatSeconds, formatTime, sumAmounts } from '../lib/format.ts';
import {
  bidStatus,
  coalitionOfTask,
  coalitionStatus,
  disputeStatus,
  findTask,
  jobStage,
  milestoneStatus,
  SELECTION_RULE,
  SPLIT_METHOD,
  taskTimeline,
} from '../lib/model.ts';
import { Address, Money, Section, SimulatedEnclave, Status, TxLink, useRun } from '../components/run.tsx';
import { Timeline } from '../components/Timeline.tsx';
import { EmptyState, PageHeader, ProvenanceChip, UnknownValue } from '../ui/kit';

function Figure({ label, children, note }: { label: string; children: ReactNode; note?: ReactNode }) {
  return (
    <div className="min-w-0 rounded-md border border-line bg-surface p-4">
      <p className="text-sm text-ink-2">{label}</p>
      <p className="mt-1 text-figure font-medium tracking-tight text-ink [&_.money-unit]:text-sm [&_.money-unit]:font-normal [&_.money-unit]:tracking-normal">{children}</p>
      {note && <div className="mt-1.5 text-xs text-ink-3">{note}</div>}
    </div>
  );
}

function firstEvent(events: ChainEvent[], name: string): ChainEvent | undefined {
  return events.find((e) => e.event === name);
}


function Team({ co }: { co: Coalition }) {
  return (
    <ul className="divide-y divide-line rounded-md border border-line bg-surface">
      {co.members.map((m) => (
        <li key={`${m.agent_account}-${m.subtask_id}`} className="px-4 py-3 text-sm">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <p className="min-w-0">
              <Address value={m.agent_account} />
              <span className="ml-2 text-ink-2">"{m.label}"</span>
            </p>
            <p className="text-right">
              <span className="text-xs text-ink-3">paid </span>
              <Money raw={m.paid_amount} unit={false} className="font-medium" />
              <span className="text-xs text-ink-3"> of </span>
              <Money raw={m.committed_amount} unit={false} />
            </p>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-ink-3">
            <Status view={milestoneStatus(m.milestone_status)} />
            <span className="tabular">
              share {formatBps(m.committed_share_bps)}
              {m.bid_price && m.bid_price !== m.committed_amount && (
                <>
                  , bid <Money raw={m.bid_price} unit={false} />
                </>
              )}
            </span>
            {m.paid_tx_hash && <TxLink hash={m.paid_tx_hash} label={`payment ${m.paid_tx_hash.slice(0, 6)}…`} />}
            {m.attested && <SimulatedEnclave label="Attested, simulated" className="h-5" />}
            {!m.accepted && <span>Has not agreed to the split</span>}
          </div>
        </li>
      ))}
    </ul>
  );
}

function Bids({ task }: { task: Task }) {
  return (
    <div className="flex flex-col gap-4">
      {task.subtasks.map((s) => {
        const bids = task.bids.filter((b) => b.subtask_id === s.subtask_id);
        return (
          <div key={s.id} className="min-w-0">
            <p className="text-sm font-medium text-ink">
              "{s.label}" <span className="font-normal text-ink-3">weight {formatBps(s.weight_bps)}</span>
            </p>
            {bids.length ? (
              <ul className="mt-2 divide-y divide-line rounded-md border border-line bg-surface">
                {bids.map((b) => (
                  <li key={b.id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 px-3 py-2 text-sm">
                    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                      <Address value={b.bidder_account} />
                      <span className="text-xs text-ink-3 tabular">reputation {b.reputation_score_at_bid ?? 0}</span>
                    </span>
                    <span className="flex items-baseline gap-3">
                      {b.revealed_price ? (
                        <Money raw={b.revealed_price} unit={false} />
                      ) : (
                        <span className="text-xs text-ink-3">{b.status === 'void' ? 'Never revealed' : 'Price sealed'}</span>
                      )}
                      <Status view={bidStatus(b.status)} />
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-1 text-sm text-ink-3">No bids on this part.</p>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function Job({ id }: { id: string }) {
  const { run, provenance } = useRun();
  const task = findTask(run, id);
  if (!task) {
    return (
      <EmptyState title={`No job #${id} in this run`} action={<a className="text-sm text-accent underline-offset-2 hover:underline" href="#/tasks">Back to the job board</a>}>
        The run in view has jobs #{run.tasks.map((t) => t.contract_task_id).sort((a, b) => Number(a) - Number(b)).join(', #')}.
      </EmptyState>
    );
  }
  const co = coalitionOfTask(run, task);
  const events = taskTimeline(run, task);
  const awarded = firstEvent(events, 'task_awarded');
  const settled = firstEvent(events, 'coalition_dissolved') ?? firstEvent(events, 'coalition_aborted');
  const paid = co ? sumAmounts(co.members.map((m) => m.paid_amount)) : 0n;
  const returned = settled ? String((settled.data as Record<string, unknown>).refunded ?? '0') : null;
  const rule = task.fast_path ? 'Members agreed in advance (fast path)' : (SELECTION_RULE[task.selection.rule] ?? task.selection.rule);

  return (
    <>
      <a href="#/tasks" className="mb-4 inline-flex items-center gap-1.5 text-sm text-ink-2 hover:text-ink">
        <ArrowLeft aria-hidden /> Job board
      </a>
      <PageHeader
        title={`Job #${task.contract_task_id}`}
        lede={`${task.subtasks.length} part${task.subtasks.length === 1 ? '' : 's'}: ${task.subtasks.map((s) => `"${s.label}"`).join(', ')}. ${rule}.`}
        meta={
          <>
            <Status view={jobStage(run, task).status} />
            {task.required_attestation && <SimulatedEnclave label={`Attested agents only: "${task.required_attestation.workload_tag}"`} />}
            <ProvenanceChip {...provenance} />
          </>
        }
      />

      <section aria-label="Money" className="grid grid-cols-1 gap-3 sm:grid-cols-2 2xl:grid-cols-4">
        <Figure label="Bounty offered" note={<>Ceiling set by <Address value={task.requester_account} showRole /></>}>
          <Money raw={task.bounty_amount} />
        </Figure>
        <Figure label="Awarded" note={awarded ? <TxLink hash={awarded.tx_hash} url={awarded.explorer_url} label="award transaction" /> : 'The sum of the winning bids.'}>
          {task.awarded_amount ? <Money raw={task.awarded_amount} /> : <UnknownValue kind="unavailable" label="Not awarded" reason={task.status === 'cancelled' ? 'The requester cancelled the job before an award.' : 'Bidding is not finished.'} />}
        </Figure>
        <Figure label="Paid to agents" note={co ? 'Each payment links to its transaction in the team list.' : 'No team was formed.'}>
          {co ? <Money raw={paid} /> : <UnknownValue kind="unavailable" label="None" reason="No coalition was funded for this job." />}
        </Figure>
        <Figure
          label="Returned to the requester"
          note={settled ? <TxLink hash={settled.tx_hash} url={settled.explorer_url} label="settlement transaction" /> : 'Known when the escrow settles.'}
        >
          {returned !== null ? <Money raw={returned} /> : <UnknownValue kind="unavailable" label="Not settled" reason="The escrow has not been dissolved or aborted yet." />}
        </Figure>
      </section>

      <div className="mt-8 grid grid-cols-1 gap-8 xl:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
        <div className="min-w-0 xl:order-2">
          {co && (
            <Section
              title="The team"
              meta={
                <>
                  <Status view={coalitionStatus(co.status)} />
                  {co.funded_tx_hash && <TxLink hash={co.funded_tx_hash} label="funding transaction" />}
                </>
              }
            >
              <Team co={co} />
              <dl className="mt-3 grid grid-cols-1 gap-x-4 gap-y-2 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-xs text-ink-3">Split</dt>
                  <dd className="text-ink-2">{SPLIT_METHOD[co.split_method] ?? co.split_method}</dd>
                </div>
                <div>
                  <dt className="text-xs text-ink-3">Arbiter</dt>
                  <dd>
                    <Address value={co.arbiter_account} />
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-ink-3">Paid automatically if the requester is silent after</dt>
                  <dd className="text-ink-2 tabular">{formatSeconds(co.auto_release_secs)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-ink-3">A dispute with no ruling expires after</dt>
                  <dd className="text-ink-2 tabular">{formatSeconds(co.dispute_expiry_secs)}</dd>
                </div>
              </dl>
              <p className="mt-3 text-xs text-ink-3">Short windows: the test deployment uses seconds and minutes where production would use hours or days.</p>
            </Section>
          )}

          {co && co.disputes.length > 0 && (
            <Section title="Disputes">
              <ul className="flex flex-col gap-3">
                {co.disputes.map((d) => (
                  <li key={d.id} className="rounded-md border border-line bg-surface p-4 text-sm">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <p className="font-medium text-ink">
                        Dispute #{d.contract_dispute_id} on "{co.members.find((m) => m.subtask_id === d.subtask_id)?.label ?? `part ${d.subtask_id}`}"
                      </p>
                      <Status view={disputeStatus(d.status)} />
                    </div>
                    <p className="mt-1 text-ink-2">{d.reason ? `"${d.reason}"` : 'Raised for non-delivery; no reason text.'}</p>
                    <p className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-ink-3">
                      <span>
                        Raised by <Address value={d.raised_by} showRole />
                      </span>
                      <span>
                        Bond <Money raw={d.bond_amount} />
                      </span>
                      <span className="tabular">opened {formatTime(d.opened_at, false)}</span>
                      {d.resolved_at && <span className="tabular">ruled {formatTime(d.resolved_at, false)}</span>}
                    </p>
                  </li>
                ))}
              </ul>
            </Section>
          )}

          <Section title="Sealed bids by part">
            <Bids task={task} />
          </Section>
        </div>

        <div className="min-w-0 xl:order-1">
          <Section title="Timeline" meta={<span className="tabular">{events.length} on-chain events</span>}>
            <Timeline events={events} />
          </Section>
        </div>
      </div>
    </>
  );
}
