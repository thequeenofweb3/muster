// SPDX-License-Identifier: Apache-2.0
import { formatTime } from '../lib/format.ts';
import { disputeStatus, findCoalition } from '../lib/model.ts';
import { Address, Money, Status, useRun } from '../components/run.tsx';
import { EmptyState, PageHeader, ProvenanceChip } from '../ui/kit';

export function Disputes() {
  const { run, provenance } = useRun();
  const disputes = [...run.disputes].sort((a, b) => Number(b.contract_dispute_id) - Number(a.contract_dispute_id));
  return (
    <>
      <PageHeader
        title="Disputes"
        lede="When a requester rejects a delivery, or an agent never delivers, an arbiter rules on the money in escrow."
        meta={<ProvenanceChip {...provenance} />}
      />
      {disputes.length ? (
        <ul className="flex flex-col gap-3">
          {disputes.map((d) => {
            const co = findCoalition(run, d.contract_escrow_id);
            const part = co?.members.find((m) => m.subtask_id === d.subtask_id)?.label ?? `part ${d.subtask_id}`;
            return (
              <li key={d.id} className="rounded-md border border-line bg-surface p-4 sm:p-5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="text-base font-semibold tracking-tight text-ink">
                    Dispute #{d.contract_dispute_id}
                    <span className="ml-2 text-sm font-normal text-ink-2">
                      on{' '}
                      <a href={`#/tasks/${d.contract_task_id}`} className="text-accent underline-offset-2 hover:underline">
                        Job #{d.contract_task_id}
                      </a>
                      , "{part}"
                    </span>
                  </p>
                  <Status view={disputeStatus(d.status)} />
                </div>
                <p className="mt-2 text-sm text-ink-2">{d.reason ? `"${d.reason}"` : 'Raised for non-delivery; no reason text.'}</p>
                <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-4">
                  <div>
                    <dt className="text-xs text-ink-3">Raised by</dt>
                    <dd>
                      <Address value={d.raised_by} showRole />
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-ink-3">Agent</dt>
                    <dd>
                      <Address value={d.member_account} />
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-ink-3">Bond</dt>
                    <dd>
                      <Money raw={d.bond_amount} />
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-ink-3">Opened, ruled</dt>
                    <dd className="text-ink-2 tabular">
                      {formatTime(d.opened_at, false)}
                      {d.resolved_at ? `, ${formatTime(d.resolved_at, false)}` : ', not yet'}
                    </dd>
                  </div>
                </dl>
                <p className="mt-3 text-xs text-ink-3">
                  The ruling's transaction and the money it moved are on{' '}
                  <a href={`#/tasks/${d.contract_task_id}`} className="text-accent underline-offset-2 hover:underline">
                    the job's timeline
                  </a>
                  .
                </p>
              </li>
            );
          })}
        </ul>
      ) : (
        <EmptyState title="No disputes in this run">Disputes appear here when a requester rejects a delivery or an agent misses its deadline.</EmptyState>
      )}
    </>
  );
}
