// SPDX-License-Identifier: Apache-2.0
import { useEffect, useMemo, useState } from 'react';
import { Handshake, Kanban, PlayCircle, Scales, ShieldCheck, SquaresFour, UsersThree, WarningCircle } from '@phosphor-icons/react';
import { Mark } from './components/Mark.tsx';
import { provenanceFor, RunProvider, SimulatedEnclave } from './components/run.tsx';
import { SourcePicker } from './components/SourcePicker.tsx';
import { formatTime } from './lib/format.ts';
import { findCoalition } from './lib/model.ts';
import { useSource } from './lib/source.ts';
import { AgentView, Agents } from './views/Agents.tsx';
import { Board } from './views/Board.tsx';
import { Disputes } from './views/Disputes.tsx';
import { Hire } from './views/Hire.tsx';
import { Job } from './views/Job.tsx';
import { Overview } from './views/Overview.tsx';
import { Replay } from './views/Replay.tsx';
import { Verifier } from './views/Verifier.tsx';
import { AppShell, Button, EmptyState, GateBadge, GateNotice, Skeleton, type NavItem } from './ui/kit';

function useHashPath(): string[] {
  const read = () => window.location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const [path, setPath] = useState(read);
  useEffect(() => {
    const on = () => {
      setPath(read());
      window.scrollTo({ top: 0 });
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return path;
}

const NAV: Array<Omit<NavItem, 'active'> & { section: string }> = [
  { label: 'Hire a team', href: '#/', section: '', icon: <Handshake /> },
  { label: 'Overview', href: '#/overview', section: 'overview', icon: <SquaresFour /> },
  { label: 'Job board', href: '#/tasks', section: 'tasks', icon: <Kanban /> },
  { label: 'Agents', href: '#/agents', section: 'agents', icon: <UsersThree /> },
  { label: 'Verifier', href: '#/verifier', section: 'verifier', icon: <ShieldCheck /> },
  { label: 'Disputes', href: '#/disputes', section: 'disputes', icon: <Scales /> },
  { label: 'Replay', href: '#/replay', section: 'replay', icon: <PlayCircle /> },
];

function LoadingView() {
  return (
    <div aria-busy="true" aria-label="Loading the run" className="flex flex-col gap-6">
      <div className="grid grid-cols-1 gap-6 md:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-3 py-2">
          <Skeleton className="h-10 w-40" />
          <Skeleton className="h-12 w-64" />
          <Skeleton className="h-5 w-full max-w-md" />
          <Skeleton className="h-6 w-72" />
        </div>
        <Skeleton className="h-56 w-full" />
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-32 w-full" />
        ))}
      </div>
    </div>
  );
}

export function App() {
  const src = useSource();
  const path = useHashPath();
  const section = path[0] === 'coalitions' ? 'tasks' : (path[0] ?? '');

  const provenance = useMemo(
    () => (src.run ? provenanceFor(src.run, src.choice, src.recorded, src.readAt, src.stale) : null),
    [src.run, src.choice, src.recorded, src.readAt, src.stale],
  );

  // The live page needs no recorded run: it makes its own.
  const hiring = section === '';

  let view = null;
  if (src.run && provenance) {
    const [head, id] = path;
    if (head === 'overview') view = <Overview />;
    else if (head === 'tasks' && id) view = <Job id={id} />;
    else if (head === 'tasks') view = <Board />;
    else if (head === 'coalitions' && id) {
      const co = findCoalition(src.run, id);
      view = co ? (
        <Job id={co.contract_task_id} />
      ) : (
        <EmptyState title={`No team #${id} in this run`}>
          <a className="text-accent underline-offset-2 hover:underline" href="#/tasks">
            Back to the job board
          </a>
        </EmptyState>
      );
    } else if (head === 'agents' && id) view = <AgentView account={id} />;
    else if (head === 'agents') view = <Agents />;
    else if (head === 'verifier') view = <Verifier />;
    else if (head === 'disputes') view = <Disputes />;
    else if (head === 'replay') view = <Replay key={src.choice.kind === 'recorded' ? (src.choice.id ?? 'recorded') : src.choice.kind} initialStep={id} />;
    else
      view = (
        <EmptyState title="Nothing at this address">
          <a className="text-accent underline-offset-2 hover:underline" href="#/overview">
            Go to the overview
          </a>
        </EmptyState>
      );
  }

  return (
    <AppShell
      project={{ name: 'Muster', code: 'MST', family: 'Agent coordination on Stellar', href: '#/', mark: <Mark className="h-7 w-auto shrink-0" /> }}
      gates={
        <>
          <GateBadge kind="testnet-only" />
          <GateBadge kind="unaudited" />
          {!hiring && <SimulatedEnclave />}
        </>
      }
      nav={NAV.map(({ section: s, ...n }) => ({ ...n, active: s === section }))}
      actions={
        hiring ? undefined : <SourcePicker
          choice={src.choice}
          runs={src.runs}
          current={src.recorded}
          onRecorded={src.pickRecorded}
          onLive={src.connectLive}
          onFile={(f) => void src.openFile(f)}
        />
      }
      honesty={
        hiring
          ? 'Testnet only, with throwaway keys. Every payment links to its transaction.'
          : 'Testnet only, with throwaway keys and a test asset. Every figure links to the transaction behind it. Enclaves are simulated.'
      }
      footer={hiring ? undefined : <span>Data: muster-run-export/v1</span>}
    >
      {hiring && <Hire />}
      {!hiring && src.stale && src.error && (
        <GateNotice tone="warning" icon={<WarningCircle weight="bold" />} title="Live data stopped updating" className="mb-6">
          {src.error.replace(/\.$/, '')}. Showing what was read at {formatTime(src.readAt)}; the page keeps trying every few seconds.
        </GateNotice>
      )}
      {!hiring && src.status === 'loading' && !src.run && <LoadingView />}
      {!hiring && src.status === 'error' && !src.run && (
        <EmptyState
          tone="error"
          title="The run did not load"
          detail={src.error ?? undefined}
          action={
            <>
              <Button onClick={src.retry}>Retry</Button>
              {src.choice.kind !== 'recorded' && src.runs[0] && (
                <Button variant="ghost" onClick={() => src.pickRecorded(src.runs[0]!.id)}>
                  Show the recorded run
                </Button>
              )}
            </>
          }
        >
          Nothing on this page was updated. Pick another source from the menu in the header.
        </EmptyState>
      )}
      {!hiring && src.run && provenance && (
        <RunProvider value={{ run: src.run, provenance, choice: src.choice, recorded: src.recorded }}>{view}</RunProvider>
      )}
    </AppShell>
  );
}
