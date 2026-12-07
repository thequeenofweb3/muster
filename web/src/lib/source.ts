// SPDX-License-Identifier: Apache-2.0
/**
 * Where the console's data comes from. Three sources, one document format:
 *
 * - recorded: a `muster-run-export/v1` file saved by `pnpm e2e` and bundled
 *   with the page (public/runs/). No network.
 * - file: an export the user opens from disk. The page cannot check where it
 *   came from, so its figures carry "Provenance unknown".
 * - live: `GET <api>/v1/export` on a running Muster API, polled every few
 *   seconds. On a failed poll the last good data stays on screen, marked.
 *
 * The choice lives in the query string (`?run=<id>` or `?api=<url>`) so a
 * view can be linked to.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { parseExport, type RunExport } from './export.ts';

export interface RecordedRun {
  id: string;
  label: string;
  file: string;
  source: string;
  exported_at: string;
  last_ledger: number | null;
  network: string;
}

export type SourceChoice = { kind: 'recorded'; id: string | null } | { kind: 'file'; name: string } | { kind: 'live'; url: string };

export interface SourceState {
  choice: SourceChoice;
  runs: RecordedRun[];
  run: RunExport | null;
  /** The recorded run in use, for its label and evidence path. */
  recorded: RecordedRun | null;
  status: 'loading' | 'ready' | 'error';
  error: string | null;
  /** When the data on screen was read (live) or opened (recorded, file). */
  readAt: string | null;
  /** Live only: the last poll failed; the data on screen is from `readAt`. */
  stale: boolean;
}

export const LIVE_POLL_MS = 5000;
export const DEFAULT_API = 'http://localhost:4310';

function initialChoice(): SourceChoice {
  const q = new URLSearchParams(window.location.search);
  const api = q.get('api');
  if (api) return { kind: 'live', url: api };
  return { kind: 'recorded', id: q.get('run') };
}

function writeQuery(choice: SourceChoice) {
  const q = new URLSearchParams(window.location.search);
  q.delete('api');
  q.delete('run');
  if (choice.kind === 'live') q.set('api', choice.url);
  if (choice.kind === 'recorded' && choice.id) q.set('run', choice.id);
  const s = q.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${s ? `?${s}` : ''}${window.location.hash}`);
}

/** `http://localhost:4310/` or `localhost:4310` → `http://localhost:4310`. */
export function normalizeApi(url: string): string {
  const u = url.trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(u) ? u : `http://${u}`;
}

export function useSource(): SourceState & {
  pickRecorded: (id: string) => void;
  connectLive: (url: string) => void;
  openFile: (file: File) => Promise<void>;
  retry: () => void;
} {
  const [state, setState] = useState<SourceState>(() => ({
    choice: initialChoice(),
    runs: [],
    run: null,
    recorded: null,
    status: 'loading',
    error: null,
    readAt: null,
    stale: false,
  }));
  const [nonce, setNonce] = useState(0);
  const runsRef = useRef<RecordedRun[] | null>(null);

  const loadRuns = useCallback(async (): Promise<RecordedRun[]> => {
    if (runsRef.current) return runsRef.current;
    const res = await fetch('runs/index.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`The recorded runs index did not load (HTTP ${res.status}).`);
    runsRef.current = (await res.json()) as RecordedRun[];
    return runsRef.current;
  }, []);

  const choice = state.choice;
  const choiceKey = choice.kind === 'live' ? `live:${choice.url}` : choice.kind === 'recorded' ? `rec:${choice.id}` : `file:${choice.name}`;

  useEffect(() => {
    if (choice.kind === 'file') return; // already loaded by openFile
    let cancelled = false;
    const ctrl = new AbortController();
    setState((s) => (s.run ? s : { ...s, status: 'loading', error: null }));

    if (choice.kind === 'recorded') {
      (async () => {
        try {
          const runs = await loadRuns();
          const rec = runs.find((r) => r.id === choice.id) ?? runs[0];
          if (!rec) throw new Error('No recorded run is bundled with this page. Run `pnpm e2e`, then `pnpm web:build`.');
          const res = await fetch(rec.file, { signal: ctrl.signal });
          if (!res.ok) throw new Error(`The recorded run ${rec.id} did not load (HTTP ${res.status}).`);
          const run = parseExport(await res.json());
          if (!cancelled) setState((s) => ({ ...s, runs, run, recorded: rec, status: 'ready', error: null, readAt: new Date().toISOString(), stale: false }));
        } catch (err) {
          if (!cancelled && (err as Error).name !== 'AbortError') {
            setState((s) => ({ ...s, runs: runsRef.current ?? s.runs, status: 'error', error: (err as Error).message }));
          }
        }
      })();
      return () => {
        cancelled = true;
        ctrl.abort();
      };
    }

    // live: poll, keep the last good document on failure.
    loadRuns().then((runs) => !cancelled && setState((s) => ({ ...s, runs })), () => undefined);
    const poll = async () => {
      try {
        const res = await fetch(`${choice.url}/v1/export`, { signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(LIVE_POLL_MS * 2)]) });
        if (!res.ok) throw new Error(`${choice.url}/v1/export answered HTTP ${res.status}.`);
        const run = parseExport(await res.json());
        if (!cancelled) setState((s) => ({ ...s, run, recorded: null, status: 'ready', error: null, readAt: new Date().toISOString(), stale: false }));
      } catch (err) {
        if (cancelled || (err as Error).name === 'AbortError') return;
        const msg = (err as Error).name === 'TimeoutError' ? `${choice.url} did not answer in time.` : (err as Error).message;
        setState((s) =>
          s.run && !s.recorded
            ? { ...s, stale: true, error: `Last poll failed: ${msg === 'Failed to fetch' ? `could not reach ${choice.url}` : msg}` }
            : { ...s, run: null, status: 'error', error: msg === 'Failed to fetch' ? `Could not reach ${choice.url}. Is the Muster API running (pnpm server)?` : msg },
        );
      }
    };
    void poll();
    const t = window.setInterval(poll, LIVE_POLL_MS);
    return () => {
      cancelled = true;
      ctrl.abort();
      window.clearInterval(t);
    };
    // choiceKey captures the choice; nonce re-runs on retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [choiceKey, nonce, loadRuns]);

  const pickRecorded = useCallback((id: string) => {
    const next: SourceChoice = { kind: 'recorded', id };
    writeQuery(next);
    setState((s) => ({ ...s, choice: next, run: null, status: 'loading', stale: false }));
  }, []);

  const connectLive = useCallback((url: string) => {
    const next: SourceChoice = { kind: 'live', url: normalizeApi(url) };
    writeQuery(next);
    setState((s) => ({ ...s, choice: next, run: null, recorded: null, status: 'loading', stale: false }));
  }, []);

  const openFile = useCallback(async (file: File) => {
    const next: SourceChoice = { kind: 'file', name: file.name };
    writeQuery(next);
    try {
      const run = parseExport(JSON.parse(await file.text()));
      setState((s) => ({ ...s, choice: next, run, recorded: null, status: 'ready', error: null, readAt: new Date().toISOString(), stale: false }));
    } catch (err) {
      const msg = err instanceof SyntaxError ? `${file.name} is not valid JSON.` : (err as Error).message;
      setState((s) => ({ ...s, choice: next, run: null, recorded: null, status: 'error', error: msg }));
    }
  }, []);

  const retry = useCallback(() => setNonce((n) => n + 1), []);

  return { ...state, pickRecorded, connectLive, openFile, retry };
}
