// SPDX-License-Identifier: Apache-2.0
/** Console-wide pieces: the run in view, its provenance, and the links every figure carries. */
import { createContext, useContext, type ReactNode } from 'react';
import { ArrowSquareOut, Cpu } from '@phosphor-icons/react';
import type { RunExport } from '../lib/export.ts';
import { formatAmount, shortAccount } from '../lib/format.ts';
import { roleOf, type StatusView } from '../lib/model.ts';
import type { RecordedRun, SourceChoice } from '../lib/source.ts';
import { cn, StatusLabel, type Provenance } from '../ui/kit';

export interface RunContextValue {
  run: RunExport;
  provenance: Provenance;
  choice: SourceChoice;
  recorded: RecordedRun | null;
}

const RunContext = createContext<RunContextValue | null>(null);
export const RunProvider = RunContext.Provider;

export function useRun(): RunContextValue {
  const v = useContext(RunContext);
  if (!v) throw new Error('useRun outside RunProvider');
  return v;
}

/** The provenance chip every figure on screen carries, from the source in use. */
export function provenanceFor(run: RunExport, choice: SourceChoice, recorded: RecordedRun | null, readAt: string | null, stale = false): Provenance {
  const ledger = run.indexer?.last_ledger ?? undefined;
  if (choice.kind === 'live' && stale) {
    // The kit allows "live" only while reads succeed: a stalled feed shows its last good read, without the pulse.
    return {
      kind: 'testnet',
      ledger,
      date: readAt ?? run.exported_at,
      source: new URL(choice.url).host,
      note: `Last read from ${choice.url}/v1/export at this time; the API has stopped answering, so these figures are not updating.`,
    };
  }
  if (choice.kind === 'live') {
    return {
      kind: 'live',
      ledger,
      date: readAt ?? run.exported_at,
      source: new URL(choice.url).host,
      note: `Read from ${choice.url}/v1/export by this page, polled every few seconds. The API indexes Stellar ${run.network}.`,
    };
  }
  if (choice.kind === 'file') {
    return {
      kind: 'unknown',
      ledger,
      date: run.exported_at,
      source: choice.name,
      note: 'Opened from a local file. The page cannot check where the file came from, so treat its figures as unverified.',
    };
  }
  return {
    kind: 'testnet',
    ledger,
    date: run.exported_at,
    source: recorded?.source,
    note: 'Recorded by `pnpm e2e` on Stellar testnet with throwaway keys and replayed from its muster-run-export/v1 file. Nothing is fetched.',
  };
}

const explorerBase = (run: RunExport) =>
  run.network === 'testnet' ? 'https://stellar.expert/explorer/testnet' : run.network === 'public' ? 'https://stellar.expert/explorer/public' : null;

/** A transaction hash linking to the explorer, opening in a new tab. */
export function TxLink({ hash, url, label, className }: { hash: string | null | undefined; url?: string | null; label?: ReactNode; className?: string }) {
  const { run } = useRun();
  if (!hash) return null;
  const href = url ?? (explorerBase(run) ? `${explorerBase(run)}/tx/${hash}` : null);
  const shown = label ?? `${hash.slice(0, 6)}…${hash.slice(-4)}`;
  if (!href) {
    return (
      <span title={hash} className={cn('font-mono text-xs', className)}>
        {shown}
      </span>
    );
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={`Transaction ${hash} on stellar.expert`}
      className={cn('inline-flex items-center gap-1 font-mono text-xs text-accent underline-offset-2 hover:underline', className)}
    >
      <span>{shown}</span>
      <ArrowSquareOut aria-hidden className="shrink-0 text-[12px]" />
      <span className="sr-only">(transaction {hash}, opens stellar.expert in a new tab)</span>
    </a>
  );
}

/**
 * An account or contract address. Agents link to their profile in the
 * console; everything else links to the explorer. The role, when the run
 * names one, is shown next to it.
 */
export function Address({ value, showRole = false, className }: { value: string | null | undefined; showRole?: boolean; className?: string }) {
  const { run } = useRun();
  if (!value) return null;
  const role = roleOf(run, value);
  const isAgent = run.agents.some((a) => a.account === value);
  const base = explorerBase(run);
  const external = !isAgent && base ? `${base}/${value.startsWith('C') ? 'contract' : 'account'}/${value}` : null;
  const text = (
    <>
      <span aria-hidden className="font-mono">
        {shortAccount(value)}
      </span>
      <span className="sr-only">{value}</span>
    </>
  );
  return (
    <span className={cn('inline-flex min-w-0 items-baseline gap-1.5', className)}>
      {isAgent ? (
        <a href={`#/agents/${value}`} title={`Agent ${value}`} className="text-accent underline-offset-2 hover:underline">
          {text}
        </a>
      ) : external ? (
        <a href={external} target="_blank" rel="noopener noreferrer" title={`${role ?? 'Address'} ${value} on stellar.expert`} className="text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink">
          {text}
        </a>
      ) : (
        <span title={value}>{text}</span>
      )}
      {showRole && role && role !== 'Agent' && <span className="text-xs text-ink-3">{role}</span>}
    </span>
  );
}

/** An amount in the run's asset, tabular. */
export function Money({ raw, className, unit = true }: { raw: string | bigint | null | undefined; className?: string; unit?: boolean }) {
  const { run } = useRun();
  if (raw === null || raw === undefined) return null;
  const code = run.deployment.asset?.code ?? '';
  return (
    <span className={cn('tabular whitespace-nowrap', className)}>
      {formatAmount(typeof raw === 'bigint' ? raw : String(raw), run.deployment.asset?.decimals ?? 7)}
      {unit && code && <span className="money-unit ml-1 text-ink-3">{code}</span>}
    </span>
  );
}

export function Status({ view }: { view: StatusView }) {
  return <StatusLabel status={view.tone} label={view.label} />;
}

/**
 * Gate G-TEE: every UI element that names an enclave says it is simulated,
 * with the fixed wording in its description.
 */
export const ATTESTATION_SCOPE = 'runs in a simulated enclave; proves which registered code signed the result; no hardware attestation yet';

export function SimulatedEnclave({ label = 'Simulated enclave', className }: { label?: string; className?: string }) {
  return (
    <span
      title={`Execution attestation: ${ATTESTATION_SCOPE}.`}
      className={cn(
        'inline-flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xs border border-neutral-ring bg-neutral-wash px-2 label-mono text-neutral-ink',
        className,
      )}
    >
      <Cpu weight="bold" aria-hidden className="text-[12px]" />
      <span>{label}</span>
      <span className="sr-only">: execution attestation {ATTESTATION_SCOPE}</span>
    </span>
  );
}

/** A titled block inside a view, separated by a top hairline (kit 4: app sections). */
export function Section({ title, meta, children, className, id }: { title: ReactNode; meta?: ReactNode; children: ReactNode; className?: string; id?: string }) {
  return (
    <section id={id} className={cn('mt-8 border-t border-line pt-6 first:mt-0 first:border-t-0 first:pt-0', className)}>
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
        <h2 className="text-lg font-semibold tracking-tight text-ink">{title}</h2>
        {meta && <div className="flex flex-wrap items-center gap-2 text-xs text-ink-3">{meta}</div>}
      </div>
      {children}
    </section>
  );
}
