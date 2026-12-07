// SPDX-License-Identifier: Apache-2.0
/**
 * Copies the recorded testnet runs (`muster-run-export/v1` files under
 * docs/evidence/) into public/runs/, with an index the console reads at
 * start. The files are copied byte for byte: the console shows what the
 * end-to-end run exported, nothing re-derived here.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';

const WEB = resolve(import.meta.dirname, '..');
const EVIDENCE = resolve(WEB, '../docs/evidence');
const OUT = join(WEB, 'public/runs');

/** Plain names for the scenarios the e2e runner exports. */
const LABELS: Record<string, string> = {
  muster: 'Six jobs: auctions, consent, disputes, fast path',
  attested: 'One attested job, with a revocation and a dispute',
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/-export-\d{4}-\d{2}-\d{2}\.json$/.test(name)) out.push(p);
  }
  return out;
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const runs = [];
for (const file of existsSync(EVIDENCE) ? walk(EVIDENCE).sort() : []) {
  const data = JSON.parse(readFileSync(file, 'utf8'));
  if (data.format !== 'muster-run-export/v1') continue;
  const name = basename(file, '.json');
  const scenario = name.replace(/-export-.*$/, '');
  copyFileSync(file, join(OUT, `${name}.json`));
  runs.push({
    id: name,
    label: LABELS[scenario] ?? scenario,
    file: `runs/${name}.json`,
    source: relative(resolve(WEB, '..'), file),
    exported_at: data.exported_at,
    last_ledger: data.indexer?.last_ledger ?? null,
    network: data.network,
  });
}
// Newest first; the busiest scenario first within a day, so the default run shows the most.
runs.sort((a, b) => b.exported_at.slice(0, 10).localeCompare(a.exported_at.slice(0, 10)) || (a.id.startsWith('muster') ? -1 : 1));
writeFileSync(join(OUT, 'index.json'), `${JSON.stringify(runs, null, 2)}\n`);
console.log(`runs: ${runs.length} recorded run(s) copied to ${relative(WEB, OUT)}/`);
