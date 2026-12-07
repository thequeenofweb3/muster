// SPDX-License-Identifier: Apache-2.0
import { Lightning } from '@phosphor-icons/react';
import type { Task } from '../lib/export.ts';
import { formatTime } from '../lib/format.ts';
import { jobStage, lanes, LANES, SELECTION_RULE } from '../lib/model.ts';
import { Money, SimulatedEnclave, Status, useRun } from '../components/run.tsx';
import { EmptyState, PageHeader, ProvenanceChip } from '../ui/kit';

function JobCard({ task }: { task: Task }) {
  const { run } = useRun();
  const bids = task.bids.length;
  return (
    <li>
      <a
        href={`#/tasks/${task.contract_task_id}`}
        className="block rounded-md border border-line bg-surface p-4 transition-colors duration-[120ms] ease-settle hover:border-line-strong hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sik-focus)]"
      >
        <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
          <p className="text-base font-semibold tracking-tight text-ink">Job #{task.contract_task_id}</p>
          <Status view={jobStage(run, task).status} />
        </div>
        <p className="mt-1 text-sm text-ink-2">{task.subtasks.map((s) => s.label).join(', ')}</p>
        <dl className="mt-3 grid grid-cols-[repeat(auto-fit,minmax(7rem,1fr))] gap-x-4 gap-y-2 text-sm">
          <div>
            <dt className="text-xs text-ink-3">Bounty</dt>
            <dd>
              <Money raw={task.bounty_amount} />
            </dd>
          </div>
          <div>
            <dt className="text-xs text-ink-3">Awarded</dt>
            <dd>{task.awarded_amount ? <Money raw={task.awarded_amount} /> : <span className="text-ink-3">Not yet</span>}</dd>
          </div>
          <div className="col-span-full">
            <dt className="text-xs text-ink-3">How winners are picked</dt>
            <dd className="text-ink-2">{task.fast_path ? 'Agreed in advance (fast path)' : (SELECTION_RULE[task.selection.rule] ?? task.selection.rule)}</dd>
          </div>
        </dl>
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-3">
          <span className="tabular">
            {bids} sealed bid{bids === 1 ? '' : 's'}
          </span>
          <time dateTime={task.created_at} className="tabular">
            posted {formatTime(task.created_at, false)}
          </time>
        </div>
        {(task.required_attestation || task.fast_path) && (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {task.required_attestation && <SimulatedEnclave label="Attested agents only" />}
            {task.fast_path && (
              <span className="inline-flex h-6 items-center gap-1.5 rounded-xs border border-neutral-ring bg-neutral-wash px-2 label-mono text-neutral-ink">
                <Lightning weight="bold" aria-hidden className="text-[12px]" />
                Fast path
              </span>
            )}
          </div>
        )}
      </a>
    </li>
  );
}

export function Board() {
  const { run, provenance } = useRun();
  const byLane = lanes(run);
  return (
    <>
      <PageHeader
        title="Job board"
        lede="Every job in this run, by stage. Open one to follow it from the first sealed bid to the last payment."
        meta={<ProvenanceChip {...provenance} />}
      />
      <ol aria-label="Jobs by stage" className="mb-8 grid grid-cols-2 gap-px overflow-hidden rounded-md border border-line bg-line lg:grid-cols-4">
        {LANES.map((lane) => (
          <li key={lane.id} className="bg-surface px-4 py-3">
            <p className="flex items-baseline justify-between gap-2">
              <span className="text-sm font-medium text-ink">{lane.title}</span>
              <span className={`text-figure font-medium tracking-tight tabular ${byLane[lane.id].length ? 'text-ink' : 'text-ink-3'}`}>{byLane[lane.id].length}</span>
            </p>
            <p className="mt-0.5 text-xs text-ink-3">{lane.hint}</p>
          </li>
        ))}
      </ol>
      {LANES.filter((lane) => byLane[lane.id].length).map((lane) => (
        <section key={lane.id} aria-labelledby={`lane-${lane.id}`} className="mt-8 first-of-type:mt-0">
          <h2 id={`lane-${lane.id}`} className="mb-3 flex items-baseline gap-2 text-lg font-semibold tracking-tight text-ink">
            {lane.title}
            <span className="text-sm font-normal text-ink-3 tabular">{byLane[lane.id].length}</span>
          </h2>
          <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {byLane[lane.id].map((t) => (
              <JobCard key={t.id} task={t} />
            ))}
          </ul>
        </section>
      ))}
      {!run.tasks.length && (
        <EmptyState title="No jobs yet">Jobs appear here as soon as a requester posts one on the task board contract.</EmptyState>
      )}
    </>
  );
}
