// SPDX-License-Identifier: Apache-2.0
/** The live page's state, checked against the recorded testnet run, and the job's three scripts. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { chart, deliver, fingerprint, getDay, PARTS, priceCheck, summary, toHex, TOTAL, type Hour } from '../src/live/brief.ts';
import { stateAt, type Recording } from '../src/live/state.ts';

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const rec = read('../src/live/recorded-run.json') as Recording;
const deployment = read('../src/live/deployment.json');

test('the shares cover the whole price and match each part', () => {
  assert.equal(PARTS.reduce((s, p) => s + p.shareBps, 0), 10_000);
  for (const p of PARTS) assert.equal((TOTAL * BigInt(p.shareBps)) / 10_000n, p.price);
});

test('the recorded run ends with two agents paid and one part returned', () => {
  const end = stateAt(rec.events);
  assert.equal(end.phase, 'settled');
  assert.deepEqual(end.parts.map((p) => p.status), ['paid', 'paid', 'refunded']);
  assert.deepEqual(end.parts.map((p) => p.paidBy), ['you', 'agent', undefined]);
  assert.equal(end.paid, 35_000_000n);
  assert.equal(end.returned, 15_000_000n);
  assert.equal(end.locked, 0n);
});

test('at every moment of the recorded run the money adds up', () => {
  for (const e of rec.events) {
    const s = stateAt(rec.events, e.at);
    if (s.coalitionId) assert.equal(s.locked + s.paid + s.returned, TOTAL, `at ${e.at} ms`);
    else assert.equal(s.locked + s.paid + s.returned, 0n);
  }
});

test('an agent collects only after the buyer has been silent, and a refund only after the claim expires', () => {
  const at = (kind: string, part: number) => rec.events.find((e) => e.kind === kind && 'part' in e && e.part === part)!.at;
  const end = stateAt(rec.events);
  assert.ok(at('paid', 1) >= end.parts[1]!.collectAt!);
  assert.ok(at('late', 2) >= end.deadline!);
  assert.ok(at('refunded', 2) >= end.parts[2]!.refundAt!);
});

test('the delivered fingerprint is the hash of the delivered work', async () => {
  for (const p of stateAt(rec.events).parts) if (p.output) assert.equal(toHex(await fingerprint(p.output)), p.evidence);
});

test('nothing published with the page looks like a secret key, and it names testnet', () => {
  assert.equal(deployment.network, 'testnet');
  assert.doesNotMatch(JSON.stringify([rec, deployment]), /\bS[A-Z2-7]{55}\b/);
});

test('the three scripts describe the day they are given', () => {
  const h = (close: number, high: number, low: number): Hour => ({ t: 0, close, high, low, trades: 1000, volume: 1_500_000 });
  const day = [h(0.1, 0.102, 0.099), h(0.12, 0.125, 0.1), h(0.11, 0.121, 0.109)];
  assert.equal(priceCheck(day).text, 'XLM closed the last full hour at $0.1100. Over 24 hours it traded between $0.0990 and $0.1250.');
  assert.match(summary(day).text, /^XLM rose 10\.0% over the day, across 3,000 trades worth 4\.5 million XLM/);
  assert.match(summary([day[1]!, day[0]!]).text, /^XLM fell 16\.7%/);
  assert.match(summary([day[0]!, day[0]!]).text, /^XLM was flat/);
  assert.deepEqual(chart(day).series, [0.1, 0.12, 0.11]);
});

test('when the price source is down, agents work from saved prices and say so', async (t) => {
  const calls = t.mock.method(globalThis, 'fetch', () => Promise.reject(new TypeError('fetch failed')));
  const day = await getDay();
  assert.equal(calls.mock.callCount(), 3);
  assert.equal(day.hours.length, 24);
  assert.match(deliver(PARTS[0]!, day).text, /^From prices saved on 2026-\d\d-\d\d: XLM closed/);
});
