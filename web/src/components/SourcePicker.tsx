// SPDX-License-Identifier: Apache-2.0
/** Header control: which run the console shows (recorded, a file, or a live API). */
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Broadcast, CaretDown, FileArrowUp, TestTube } from '@phosphor-icons/react';
import { formatDate, formatLedger } from '../lib/format.ts';
import { DEFAULT_API, type RecordedRun, type SourceChoice } from '../lib/source.ts';
import { Button, cn } from '../ui/kit';

interface Props {
  choice: SourceChoice;
  runs: RecordedRun[];
  current: RecordedRun | null;
  onRecorded: (id: string) => void;
  onLive: (url: string) => void;
  onFile: (file: File) => void;
}

export function SourcePicker({ choice, runs, current, onRecorded, onLive, onFile }: Props) {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState(choice.kind === 'live' ? choice.url : DEFAULT_API);
  const root = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const panelId = useId();
  const urlId = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const label = choice.kind === 'live' ? 'Live' : choice.kind === 'file' ? 'File' : 'Recorded run';
  const icon =
    choice.kind === 'live' ? <Broadcast aria-hidden /> : choice.kind === 'file' ? <FileArrowUp aria-hidden /> : <TestTube aria-hidden />;

  const connect = (e: FormEvent) => {
    e.preventDefault();
    if (!url.trim()) return;
    onLive(url);
    setOpen(false);
  };

  return (
    <div ref={root} className="relative">
      <Button aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((o) => !o)} title="Choose the data source">
        <span className="text-[15px] text-ink-2">{icon}</span>
        <span className="hidden sm:inline">{label}</span>
        <span className="sr-only sm:hidden">Data source: {label}</span>
        <CaretDown aria-hidden className="text-[12px] text-ink-3" />
      </Button>
      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-label="Data source"
          className="absolute right-0 top-10 z-[var(--sik-z-popover)] w-[min(24rem,calc(100vw-2rem))] rounded-md border border-line bg-raised p-4 shadow-2"
        >
          <fieldset>
            <legend className="text-sm font-semibold text-ink">Recorded testnet runs</legend>
            <p className="mt-0.5 text-xs text-ink-3">Saved by the end-to-end run. Replayed with no network.</p>
            <ul className="mt-3 flex flex-col gap-1">
              {runs.map((r) => {
                const active = choice.kind === 'recorded' && current?.id === r.id;
                return (
                  <li key={r.id}>
                    <button
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        onRecorded(r.id);
                        setOpen(false);
                      }}
                      className={cn(
                        'w-full rounded-sm border px-3 py-2 text-left transition-colors duration-[120ms] ease-settle',
                        active ? 'border-accent bg-accent-wash' : 'border-line hover:bg-sunken',
                      )}
                    >
                      <span className={cn('block text-sm', active ? 'font-medium text-accent' : 'text-ink')}>{r.label}</span>
                      <span className="mt-0.5 block text-xs text-ink-3 tabular">
                        {formatDate(r.exported_at)}, up to ledger {formatLedger(r.last_ledger)}
                      </span>
                    </button>
                  </li>
                );
              })}
              {!runs.length && <li className="text-sm text-ink-3">No recorded runs are bundled with this page.</li>}
            </ul>
          </fieldset>

          <div className="mt-4 border-t border-line pt-4">
            <p className="text-sm font-semibold text-ink">An export file</p>
            <p className="mt-0.5 text-xs text-ink-3">Any muster-run-export/v1 file, from GET /v1/export.</p>
            <input
              ref={fileInput}
              type="file"
              accept="application/json,.json"
              className="sr-only"
              tabIndex={-1}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) {
                  onFile(f);
                  setOpen(false);
                }
                e.target.value = '';
              }}
            />
            <Button className="mt-2" onClick={() => fileInput.current?.click()}>
              <FileArrowUp aria-hidden className="text-[15px]" />
              Open file
            </Button>
          </div>

          <form onSubmit={connect} className="mt-4 border-t border-line pt-4">
            <label htmlFor={urlId} className="text-sm font-semibold text-ink">
              Live Muster API
            </label>
            <p className="mt-0.5 text-xs text-ink-3">Start it with pnpm server. The page polls it every 5 s.</p>
            <div className="mt-2 flex gap-2">
              <input
                id={urlId}
                type="url"
                inputMode="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                className="h-8 min-w-0 flex-1 rounded-sm border border-line-strong bg-surface px-2.5 font-mono text-xs text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--sik-focus)]"
              />
              <Button type="submit" variant="primary">
                Connect
              </Button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
