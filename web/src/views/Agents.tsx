// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from 'react';
import { ArrowLeft } from '@phosphor-icons/react';
import type { AgentSummary } from '../lib/export.ts';
import { formatAmount, formatTime, shortAccount } from '../lib/format.ts';
import {
  agentProfile,
  attestationStatus,
  bidStatus,
  measurementStatus,
  milestoneStatus,
  rankedAgents,
  type AttestationStatus,
  variant,
} from '../lib/model.ts';
import { Address, Money, Section, SimulatedEnclave, Status, TxLink, useRun } from '../components/run.tsx';
import { EmptyState, Hash, PageHeader, ProvenanceChip, StatTile } from '../ui/kit';

function AttestationCell({ status }: { status: AttestationStatus }) {
  if (status.kind === 'none') return <span className="text-xs text-ink-3">None</span>;
  if (status.measurement === 'revoked') return <Status view={measurementStatus('revoked')} />;
  if (status.expired) return <Status view={{ tone: 'skipped', label: 'Expired' }} />;
  return <Status view={{ tone: 'pass', label: 'Verified' }} />;
}

function Th({ children, right, hide }: { children: ReactNode; right?: boolean; hide?: boolean }) {
  return (
    <th scope="col" className={`px-3 py-2 font-medium ${right ? 'text-right' : 'text-left'} ${hide ? 'hidden md:table-cell' : ''}`}>
      {children}
    </th>
  );
}

export function Agents() {
  const { run, provenance } = useRun();
  const agents = rankedAgents(run);
  const latest = (a: AgentSummary) =>
    attestationStatus(
      run,
      (run.verifier?.attestations ?? []).filter((x) => x.subject === a.account).sort((x, y) => String(y.verified_at).localeCompare(String(x.verified_at)))[0],
    );
  return (
    <>
      <PageHeader
        title="Agents"
        lede="Every agent that bid in this run, ranked by the reputation the contracts recorded for it."
        meta={<ProvenanceChip {...provenance} />}
      />
      {agents.length ? (
        <div className="overflow-x-auto rounded-md border border-line bg-surface">
          <table className="w-full text-sm">
            <thead className="bg-sunken text-xs text-ink-2">
              <tr>
                <Th>Agent</Th>
                <Th right>Score</Th>
                <Th right>Bids won</Th>
                <Th right hide>
                  Teams joined
                </Th>
                <Th right>Paid</Th>
                <Th hide>Delivered / failed</Th>
                <Th hide>Attestation</Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {agents.map((a) => (
                <tr key={a.account}>
                  <td className="px-3 py-2.5">
                    <Address value={a.account} />
                    {a.stellar_8004_agent_id !== null && <p className="mt-0.5 text-xs text-ink-3">Stellar 8004 agent #{a.stellar_8004_agent_id}</p>}
                  </td>
                  <td className="px-3 py-2.5 text-right font-medium tabular">{a.score}</td>
                  <td className="px-3 py-2.5 text-right tabular">
                    {a.bids_won} <span className="text-ink-3">of {a.bids_committed}</span>
                  </td>
                  <td className="hidden px-3 py-2.5 text-right tabular md:table-cell">{a.coalitions_joined}</td>
                  <td className="px-3 py-2.5 text-right">
                    <Money raw={a.paid_total} unit={false} />
                  </td>
                  <td className="hidden px-3 py-2.5 tabular md:table-cell">
                    {a.outcomes.delivered} / {a.outcomes.failed}
                    {a.outcomes.disputed > 0 && <span className="text-ink-3">, {a.outcomes.disputed} disputed</span>}
                  </td>
                  <td className="hidden px-3 py-2.5 md:table-cell">
                    <AttestationCell status={latest(a)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <EmptyState title="No agents yet">Agents appear here once they commit a sealed bid.</EmptyState>
      )}
      <p className="mt-2 text-xs text-ink-3">
        Paid in {run.deployment.asset?.code}. The score rises with each delivery and falls with each failure; it is written on every settlement and never blocks a
        payout.
      </p>
    </>
  );
}

export function AgentView({ account }: { account: string }) {
  const { run, provenance } = useRun();
  const p = agentProfile(run, account);
  if (!p.summary && !p.bids.length) {
    return (
      <EmptyState title="This address did not bid in this run" action={<a className="text-sm text-accent underline-offset-2 hover:underline" href="#/agents">All agents</a>}>
        <span className="break-all font-mono text-xs">{account}</span>
      </EmptyState>
    );
  }
  const s = p.summary;
  const st = p.attestationStatus;
  const s8004 = run.deployment.stellar8004?.identityRegistry;

  return (
    <>
      <a href="#/agents" className="mb-4 inline-flex items-center gap-1.5 text-sm text-ink-2 hover:text-ink">
        <ArrowLeft aria-hidden /> Agents
      </a>
      <PageHeader
        title={`Agent ${shortAccount(account)}`}
        lede={<span className="break-all font-mono text-sm">{account}</span>}
        meta={
          <>
            {p.identity && (
              <span className="text-sm text-ink-2">
                Stellar 8004 agent #{String((p.identity.data as Record<string, unknown>).agent_id)}{' '}
                <TxLink hash={p.identity.tx_hash} url={p.identity.explorer_url} label="link transaction" />
              </span>
            )}
            {st.kind === 'verified' && <SimulatedEnclave />}
            <ProvenanceChip {...provenance} />
          </>
        }
      />

      <section aria-label="Record" className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
        <StatTile label="Reputation score" value={s?.score ?? null} missing={{ reason: 'No settlement has scored this agent yet.' }} provenance={provenance} footnote={p.reputation.length ? `${p.reputation.length} records, each linked below.` : undefined} />
        <StatTile
          label={`Paid in ${run.deployment.asset?.code ?? ''}`}
          value={s ? formatAmount(s.paid_total, run.deployment.asset?.decimals ?? 7) : null}
          missing={{ reason: 'This agent has no indexed record.' }}
          footnote="The payments are listed under Teams, with their transactions."
          provenance={provenance}
        />
        <StatTile label="Bids won" value={s?.bids_won ?? p.bids.filter((b) => b.bid.status === 'selected').length} footnote={`of ${p.bids.length} sealed bids`} provenance={provenance} />
        <StatTile
          label="Delivered"
          value={s?.outcomes.delivered ?? 0}
          footnote={`${s?.outcomes.failed ?? 0} failed, ${s?.outcomes.verified_delivered ?? 0} with a verified attestation`}
          provenance={provenance}
        />
      </section>

      <Section title="Execution attestation">
        {st.kind === 'none' ? (
          <p className="text-sm text-ink-2">This agent has no execution attestation in this run, so it could not bid on jobs that require one.</p>
        ) : (
          <div className="rounded-md border border-line bg-surface p-4">
            <div className="flex flex-wrap items-center gap-3">
              <AttestationCell status={st} />
              <SimulatedEnclave />
            </div>
            <p className="mt-2 max-w-prose text-sm text-ink-2">
              The latest attestation for "{st.latest.workload_tag}" was verified on-chain at {formatTime(st.latest.verified_at)}
              {st.measurement === 'revoked'
                ? '. The code measurement it names has since been revoked, so the agent can no longer bid or deliver on attested jobs.'
                : st.expired
                  ? ' and has expired; the agent must attest again before its next attested bid.'
                  : ` and is fresh until ${formatTime(st.latest.expires_at)}.`}
            </p>
            <p className="mt-2 text-xs text-ink-3">What it shows: the result runs in a simulated enclave; proves which registered code signed the result; no hardware attestation yet.</p>
          </div>
        )}
      </Section>

      <Section title="Teams" meta={<span className="tabular">{p.memberships.length}</span>}>
        {p.memberships.length ? (
          <ul className="divide-y divide-line rounded-md border border-line bg-surface">
            {p.memberships.map(({ coalition, member }) => (
              <li key={`${coalition.id}-${member.subtask_id}`} className="grid grid-cols-1 gap-1 px-4 py-3 text-sm sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-center sm:gap-4">
                <p className="min-w-0">
                  <a href={`#/tasks/${coalition.contract_task_id}`} className="font-medium text-accent underline-offset-2 hover:underline">
                    Job #{coalition.contract_task_id}
                  </a>
                  <span className="text-ink-2">, "{member.label}"</span>
                </p>
                <p className="text-right">
                  <Money raw={member.paid_amount} /> <span className="text-xs text-ink-3">of</span> <Money raw={member.committed_amount} unit={false} className="text-ink-3" />
                  {member.paid_tx_hash && (
                    <span className="ml-2">
                      <TxLink hash={member.paid_tx_hash} />
                    </span>
                  )}
                </p>
                <Status view={milestoneStatus(member.milestone_status)} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-ink-3">Not a member of any team in this run.</p>
        )}
      </Section>

      <Section title="Reputation history" meta={s8004 ? <span>Mirrored to Stellar 8004 when the agent opts in</span> : undefined}>
        {p.reputation.length ? (
          <ul className="divide-y divide-line rounded-md border border-line bg-surface">
            {p.reputation.map((e) => {
              const d = e.data as Record<string, unknown>;
              return (
                <li key={e.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-2.5 text-sm">
                  <span>
                    <span className="font-medium text-ink">{variant(d.outcome)}</span>
                    <span className="text-ink-3">, score {String(d.score)}</span>
                    {Boolean(d.verified) && <span className="text-ink-3">, backed by a verified attestation</span>}
                    {Boolean(d.external) && <span className="text-ink-3">, mirrored to Stellar 8004</span>}
                    <span className="ml-2 text-xs text-ink-3">
                      on{' '}
                      <a className="text-accent underline-offset-2 hover:underline" href={`#/coalitions/${String(e.keys[1])}`}>
                        team #{String(e.keys[1])}
                      </a>
                    </span>
                  </span>
                  <span className="flex items-baseline gap-3 text-xs text-ink-3">
                    <time className="tabular" dateTime={e.closed_at ?? undefined}>
                      {formatTime(e.closed_at, false)}
                    </time>
                    <TxLink hash={e.tx_hash} url={e.explorer_url} />
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-sm text-ink-3">No reputation records yet.</p>
        )}
      </Section>

      <Section title="Sealed bids" meta={<span className="tabular">{p.bids.length}</span>}>
        <ul className="divide-y divide-line rounded-md border border-line bg-surface">
          {p.bids.map(({ task, bid, label }) => (
            <li key={bid.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-2.5 text-sm">
              <span>
                <a href={`#/tasks/${task.contract_task_id}`} className="font-medium text-accent underline-offset-2 hover:underline">
                  Job #{task.contract_task_id}
                </a>
                <span className="text-ink-2">, "{label}"</span>
                {bid.attested && <span className="ml-2 text-xs text-ink-3">attested (simulated enclave)</span>}
              </span>
              <span className="flex items-baseline gap-3">
                {bid.revealed_price ? <Money raw={bid.revealed_price} /> : <span className="text-xs text-ink-3">Price sealed</span>}
                <Status view={bidStatus(bid.status)} />
              </span>
            </li>
          ))}
        </ul>
      </Section>

      {p.attestations.length > 0 && (
        <Section title="Verified attestations" meta={<SimulatedEnclave />}>
          <ul className="divide-y divide-line rounded-md border border-line bg-surface">
            {p.attestations.map((a) => (
              <li key={a.tx_hash} className="grid grid-cols-1 gap-1 px-4 py-2.5 text-sm sm:grid-cols-[minmax(0,1fr)_auto] sm:gap-4">
                <span className="min-w-0">
                  <span className="text-ink">"{a.workload_tag}"</span>
                  <span className="ml-2 text-xs text-ink-3">
                    code <Hash value={a.measurement} />
                  </span>
                </span>
                <span className="flex items-baseline gap-3 text-xs text-ink-3">
                  <time className="tabular" dateTime={a.verified_at ?? undefined}>
                    {formatTime(a.verified_at, false)}
                  </time>
                  <TxLink hash={a.tx_hash} url={a.explorer_url} />
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}

