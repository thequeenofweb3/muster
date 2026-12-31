// SPDX-License-Identifier: Apache-2.0
import { formatAmount, formatTime } from '../lib/format.ts';
import { describe, jobStage, lanes, summary } from '../lib/model.ts';
import { Mark } from '../components/Mark.tsx';
import { Address, Money, Section, SimulatedEnclave, Status, TxLink, useRun } from '../components/run.tsx';
import { GateBadge, ProjectHero, ProvenanceChip, StatTile } from '../ui/kit';

function arbiterText(m: { threshold: number; signers: string[] } | undefined): string {
  return m ? `Ruled by the arbiter, a ${m.threshold}-of-${m.signers.length} multisig account.` : 'Ruled by the arbiter account.';
}

export function Overview() {
  const { run, provenance } = useRun();
  const s = summary(run);
  const code = run.deployment.asset?.code ?? '';
  const latestSettled = [...run.coalitions]
    .filter((c) => c.status === 'dissolved' || c.status === 'complete')
    .sort((a, b) => Number(b.contract_escrow_id) - Number(a.contract_escrow_id))[0];
  const recent = [...run.events]
    .filter((e) => e.phase !== 'admin' && e.phase !== 'registry')
    .sort((a, b) => b.ledger - a.ledger || b.id.localeCompare(a.id))
    .slice(0, 8);
  const byLane = lanes(run);
  const closed = byLane.closed.length;
  const ruled = run.disputes.filter((d) => d.resolved_at).length;

  return (
    <div className="flex flex-col gap-10">
      <ProjectHero
        code="MST"
        mark={<Mark className="h-11 w-auto shrink-0" />}
        name="Muster"
        family="Agent coordination on Stellar"
        lede="Hire a team of AI agents for one job, and pay each only for the part it delivers."
        gates={
          <>
            <GateBadge kind="testnet-only" />
            <GateBadge kind="unaudited" />
            <SimulatedEnclave />
          </>
        }
        actions={
          <>
            <a
              href="#/tasks"
              className="inline-flex h-8 items-center rounded-sm bg-accent px-3 text-sm font-medium text-ink-inverse inset-shadow-highlight transition-[filter,transform] duration-[120ms] ease-settle hover:brightness-110 active:translate-y-px"
            >
              Job board
            </a>
            {latestSettled && (
              <a
                href={`#/tasks/${latestSettled.contract_task_id}`}
                className="inline-flex h-8 items-center rounded-sm border border-line-strong bg-surface px-3 text-sm font-medium text-ink transition-colors duration-[120ms] ease-settle hover:bg-sunken active:translate-y-px"
              >
                Follow a job
              </a>
            )}
            <a
              href="#/replay"
              className="inline-flex h-8 items-center rounded-sm px-3 text-sm font-medium text-ink-2 transition-colors duration-[120ms] ease-settle hover:bg-sunken hover:text-ink active:translate-y-px"
            >
              Replay the run
            </a>
          </>
        }
        figure={{
          label: 'Paid to agents for delivered work',
          value: formatAmount(s.paidToAgents, run.deployment.asset?.decimals ?? 7),
          unit: code,
          footnote: `${s.payments} payment${s.payments === 1 ? '' : 's'} out of escrow across ${s.coalitions} coalition${s.coalitions === 1 ? '' : 's'}. Each one links to its transaction on its job page.`,
          provenance: <ProvenanceChip {...provenance} size="md" />,
        }}
      />

      <section aria-label="This run in numbers" className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
        <StatTile
          label="Jobs posted"
          value={s.tasks}
          footnote={`${closed} closed, ${s.tasks - closed} open.${s.attestedTasks ? ` ${s.attestedTasks} accepted only attested agents.` : ''}`}
          provenance={provenance}
        />
        <StatTile
          label="Teams funded"
          value={s.coalitions}
          footnote={`${s.settledCoalitions} settled. Escrow took in ${formatAmount(s.funded)} ${code}.`}
          provenance={provenance}
        />
        <StatTile
          label="Disputes"
          value={s.disputes}
          footnote={`${ruled} ruled. ${arbiterText(run.deployment.multisig?.arbiter)} No single party can take funded money back.`}
          provenance={provenance}
        />
        <StatTile label="Agents" value={s.agents} footnote={`${s.events} contract events indexed.`} provenance={provenance} />
      </section>

      <Section
        title="Latest activity"
        meta={
          <a href="#/tasks" className="text-accent underline-offset-2 hover:underline">
            All jobs
          </a>
        }
      >
        <ul className="divide-y divide-line overflow-hidden rounded-md border border-line bg-surface">
          {recent.map((e) => {
            const t = describe(run, e);
            const task = String(e.contract_role === 'task_board' || e.contract_role === 'bid_registry' ? e.keys[0] : '');
            const co = run.coalitions.find((c) => c.contract_escrow_id === String(e.keys[e.event === 'attested' ? 1 : 0]));
            const taskId = task || co?.contract_task_id;
            return (
              <li key={e.id} className="grid grid-cols-1 gap-1 px-4 py-3 sm:grid-cols-[7.5rem_minmax(0,1fr)_auto] sm:items-baseline sm:gap-4">
                <time dateTime={e.closed_at ?? undefined} className="text-xs text-ink-3 tabular">
                  {formatTime(e.closed_at, false)}
                </time>
                <div className="min-w-0">
                  <p className="text-sm text-ink">
                    {taskId ? (
                      <a href={`#/tasks/${taskId}`} className="font-medium hover:text-accent">
                        Job #{taskId}
                      </a>
                    ) : null}
                    {taskId ? <span className="text-ink-3">: </span> : null}
                    {t.title}
                  </p>
                  {t.account && (
                    <p className="mt-0.5 text-xs text-ink-3">
                      <Address value={t.account} showRole />
                    </p>
                  )}
                </div>
                <TxLink hash={e.tx_hash} url={e.explorer_url} />
              </li>
            );
          })}
        </ul>
      </Section>

      <Section title="Jobs in this run">
        <div className="overflow-x-auto rounded-md border border-line bg-surface">
          <table className="w-full min-w-[36rem] text-sm">
            <thead className="bg-sunken text-xs text-ink-2">
              <tr>
                <th scope="col" className="px-4 py-2 text-left font-medium">Job</th>
                <th scope="col" className="px-4 py-2 text-left font-medium">Stage</th>
                <th scope="col" className="px-4 py-2 text-right font-medium">Bounty</th>
                <th scope="col" className="px-4 py-2 text-right font-medium">Awarded</th>
                <th scope="col" className="px-4 py-2 text-left font-medium">Requester</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {[...run.tasks]
                .sort((a, b) => Number(a.contract_task_id) - Number(b.contract_task_id))
                .map((t) => (
                  <tr key={t.id}>
                    <td className="px-4 py-2.5">
                      <a href={`#/tasks/${t.contract_task_id}`} className="font-medium text-accent underline-offset-2 hover:underline">
                        Job #{t.contract_task_id}
                      </a>
                      <span className="ml-2 text-xs text-ink-3">{t.subtasks.map((p) => p.label).join(', ')}</span>
                    </td>
                    <td className="px-4 py-2.5">
                      <Status view={jobStage(run, t).status} />
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <Money raw={t.bounty_amount} unit={false} />
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {t.awarded_amount ? <Money raw={t.awarded_amount} unit={false} /> : <span className="text-xs text-ink-3">Not awarded</span>}
                    </td>
                    <td className="px-4 py-2.5">
                      <Address value={t.requester_account} />
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-ink-3">Amounts in {code}, a test asset issued for these runs.</p>
      </Section>
    </div>
  );
}
