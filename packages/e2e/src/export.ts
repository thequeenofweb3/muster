/**
 * Save a run's export (`GET /v1/export`) next to its report, once the indexer
 * has caught up: it must have moved two ledgers past the moment of the call
 * and ingested nothing new for two polls in a row. The console replays the
 * file with no chain.
 */
import { writeFileSync } from 'node:fs';
import type { Service } from '@muster/server';
import { assertNoSecrets } from './state.ts';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function saveExport(service: Service, path: string, timeoutMs = 120_000): Promise<{ events: number; names: Set<string> }> {
  const { indexer } = service;
  const target = indexer.lastLedger + 2;
  const deadline = Date.now() + timeoutMs;
  let quiet = 0;
  let seen = indexer.eventsIngested;
  while (Date.now() < deadline && (indexer.lastLedger < target || quiet < 2)) {
    await sleep(3000);
    quiet = indexer.eventsIngested === seen ? quiet + 1 : 0;
    seen = indexer.eventsIngested;
  }
  const res = await fetch(`${service.url}/v1/export`);
  if (!res.ok) throw new Error(`export failed: ${res.status}`);
  const body = (await res.json()) as { events: Array<{ event: string }> };
  assertNoSecrets(body, 'the run export');
  writeFileSync(path, JSON.stringify(body, null, 2));
  return { events: body.events.length, names: new Set(body.events.map((e) => e.event)) };
}
