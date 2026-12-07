// SPDX-License-Identifier: Apache-2.0
import { Cpu } from '@phosphor-icons/react';
import { formatSeconds, formatTime } from '../lib/format.ts';
import { measurementStatus } from '../lib/model.ts';
import { Address, ATTESTATION_SCOPE, Section, SimulatedEnclave, Status, TxLink, useRun } from '../components/run.tsx';
import { EmptyState, GateNotice, Hash, PageHeader, ProvenanceChip } from '../ui/kit';

const ROLE_WORDS: Record<string, string> = {
  admin: 'Registers workloads and code measurements (after a timelock)',
  arbiter: 'Rules disputes in the escrow; no power over the verifier',
  pauser: 'Revokes a measurement or a signing key at once',
};

export function Verifier() {
  const { run, provenance } = useRun();
  const v = run.verifier;
  const header = (
    <PageHeader
      title="Attestation verifier"
      lede="The contract that checks which registered code signed an agent's result before it may bid or deliver on an attested job."
      meta={
        <>
          <SimulatedEnclave />
          <ProvenanceChip {...provenance} />
        </>
      }
    />
  );
  if (!v) {
    return (
      <>
        {header}
        <EmptyState title="No attestation verifier in this deployment">This run was deployed without the verifier, so no job could require an attestation.</EmptyState>
      </>
    );
  }
  const multisig = v.governance.multisig ?? {};
  return (
    <>
      {header}
      <GateNotice tone="warning" icon={<Cpu weight="bold" />} title="Simulated enclave, gate G-TEE closed">
        An execution attestation here {ATTESTATION_SCOPE}. The enclaves are ordinary processes that follow the enclave protocol; whoever runs one can read its
        inputs and sign anything for its measurement.
      </GateNotice>

      <Section title="Role accounts" meta={v.verifier ? <Address value={v.verifier} showRole /> : undefined}>
        <ul className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {(['admin', 'arbiter', 'pauser'] as const).map((role) => {
            const m = multisig?.[role];
            const account = role === 'admin' ? v.governance.admin : role === 'pauser' ? v.governance.pauser : run.deployment.arbiter;
            return (
              <li key={role} className="rounded-md border border-line bg-surface p-4">
                <p className="text-sm font-semibold capitalize text-ink">{role}</p>
                <p className="mt-0.5 text-xs text-ink-3">{ROLE_WORDS[role]}</p>
                <p className="mt-3 text-figure font-medium tracking-tight text-ink tabular">
                  {m ? (
                    <>
                      {m.threshold}
                      <span className="text-lg font-normal text-ink-3"> of {m.signers.length} signers</span>
                    </>
                  ) : (
                    <span className="text-lg font-normal text-ink-3">Single key</span>
                  )}
                </p>
                {account && (
                  <p className="mt-2 text-xs">
                    <Address value={account} />
                  </p>
                )}
              </li>
            );
          })}
        </ul>
        <p className="mt-3 text-xs text-ink-3">
          Muster and the verifier share these accounts. The network refuses a role transaction with too few signatures. In the demo every signer key sits in one directory, so the separation of people is not
          shown. New code is trusted only after a {formatSeconds(v.registration_timelock_s)} timelock in this deployment.
        </p>
      </Section>

      <Section title="Workloads" meta={<span className="tabular">{v.workloads.length}</span>}>
        <ul className="divide-y divide-line rounded-md border border-line bg-surface">
          {v.workloads.map((w) => (
            <li key={w.workload_tag} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-3 text-sm">
              <span>
                <span className="font-medium text-ink">"{w.workload_tag}"</span>
                <span className="ml-2 text-ink-2">
                  fresh for {formatSeconds(w.freshness_window_s)}, output {w.output_disclosure === 'disclosed' ? 'disclosed on delivery' : 'committed only'}
                </span>
              </span>
              <span className="flex items-baseline gap-3 text-xs text-ink-3">
                <span className="tabular">{formatTime(w.registered_at)}</span>
                <TxLink hash={w.tx_hash} url={w.explorer_url} />
              </span>
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Code measurements" meta={<span className="tabular">{v.measurements.length}</span>}>
        <div className="overflow-x-auto rounded-md border border-line bg-surface">
          <table className="w-full min-w-[38rem] text-sm">
            <thead className="bg-sunken text-xs text-ink-2">
              <tr>
                <th scope="col" className="px-4 py-2 text-left font-medium">Measurement</th>
                <th scope="col" className="px-4 py-2 text-left font-medium">Workload</th>
                <th scope="col" className="px-4 py-2 text-left font-medium">Trusted from</th>
                <th scope="col" className="px-4 py-2 text-left font-medium">State</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {v.measurements.map((m) => (
                <tr key={m.measurement} className="align-top">
                  <td className="px-4 py-2.5">
                    <Hash value={m.measurement} />
                    <p className="mt-0.5">
                      <TxLink hash={m.tx_hash} url={m.explorer_url} label="registered" />
                    </p>
                  </td>
                  <td className="px-4 py-2.5 text-ink-2">"{m.workload_tag}"</td>
                  <td className="px-4 py-2.5 text-ink-2 tabular">{formatTime(m.trusted_from)}</td>
                  <td className="px-4 py-2.5">
                    <Status view={measurementStatus(m.status)} />
                    {m.revoked && (
                      <p className="mt-1 text-xs text-ink-3">
                        {formatTime(m.revoked.revoked_at, false)}, reason "{String(m.revoked.reason)}"{' '}
                        <TxLink hash={m.revoked.tx_hash} url={m.revoked.explorer_url} label="revocation" />
                      </p>
                    )}
                    {m.issuer_revoked && <p className="mt-1 text-xs text-ink-3">Its enclave signing key was revoked.</p>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-ink-3">Measurements are self-reported by the simulator: a hash of the workload code, parameters and vendor id. No hardware vouches for them.</p>
      </Section>

      <Section title="Recent attestations" meta={<span className="tabular">{v.attestations.length}</span>}>
        {v.attestations.length ? (
          <ul className="divide-y divide-line rounded-md border border-line bg-surface">
            {v.attestations.map((a) => (
              <li key={a.tx_hash} className="grid grid-cols-1 gap-1 px-4 py-2.5 text-sm sm:grid-cols-[minmax(0,1fr)_auto] sm:gap-4">
                <span className="min-w-0">
                  <Address value={a.subject} />
                  <span className="ml-2 text-ink-2">"{a.workload_tag}"</span>
                  <span className="ml-2 text-xs text-ink-3">
                    output <Hash value={a.output_commitment} />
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
        ) : (
          <p className="text-sm text-ink-3">No attestation has been verified yet.</p>
        )}
      </Section>
    </>
  );
}
