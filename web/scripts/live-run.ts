// SPDX-License-Identifier: Apache-2.0
/**
 * Runs the live page's flow on testnet from the command line, with the same
 * code the page uses: approve the first part, leave the second to be collected
 * by its agent, claim the third back. With --record, saves the run the page
 * falls back to when testnet is slow. --fail names the parts whose agents
 * disappear (default 2; `none` for a run where everyone delivers).
 *
 *   node web/scripts/live-run.ts [--record] [--fail 0,1,2|none]
 */
import { writeFileSync } from 'node:fs';
import { PARTS, TOTAL } from '../src/live/brief.ts';
import { LiveRun } from '../src/live/run.ts';
import { stateAt, type LiveEvent, type Recording } from '../src/live/state.ts';

const failArg = process.argv.includes('--fail') ? process.argv[process.argv.indexOf('--fail') + 1]! : '2';
const failing = new Set(failArg === 'none' ? [] : failArg.split(',').map(Number));
const back = PARTS.filter((p) => failing.has(p.id)).reduce((s, p) => s + p.price, 0n);
const events: LiveEvent[] = [];
await new Promise<void>((done) => {
  const run = new LiveRun(failing, (e) => {
    events.push(e);
    const detail = 'hash' in e ? `${e.what} ${e.hash}` : 'message' in e ? e.message : 'reason' in e ? `part ${e.part}: ${e.reason}` : e.kind === 'delivered' ? `part ${e.part}: ${e.output.text}` : 'part' in e ? `part ${e.part}` : '';
    console.log(`${(e.at / 1000).toFixed(1).padStart(6)}s  ${e.kind.padEnd(10)} ${detail}`);
    if (e.kind === 'delivered' && e.part === 0) setTimeout(() => void run.approve(0), 4000);
    if (e.kind === 'late') setTimeout(() => void run.claim(e.part), 3000);
    if (e.kind === 'settled' || e.kind === 'failed') done();
  });
  void run.start();
});

const end = stateAt(events);
const settledRight = PARTS.every((p) => {
  const got = end.parts[p.id]!;
  return failing.has(p.id) ? got.status === 'refunded' : got.status === 'paid' && got.paidBy === (p.id === 0 ? 'you' : 'agent');
});
const ok = end.phase === 'settled' && settledRight && end.returned === back && end.paid === TOTAL - back;
const usdc = (v: bigint) => (Number(v) / 1e7).toFixed(2);
console.log(`${ok ? 'PASS' : 'FAIL'}: ${end.phase}, ${usdc(end.paid)} USDC paid to agents, ${usdc(end.returned)} USDC returned to the buyer`);
if (!ok) process.exit(1);
if (process.argv.includes('--record')) {
  const rec: Recording = { format: 'muster-live-run/v1', recordedAt: new Date().toISOString(), network: 'testnet', events };
  writeFileSync(new URL('../src/live/recorded-run.json', import.meta.url), `${JSON.stringify(rec, null, 1)}\n`);
  console.log('saved web/src/live/recorded-run.json');
}
process.exit(0);
