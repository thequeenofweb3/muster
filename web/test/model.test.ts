// SPDX-License-Identifier: Apache-2.0
// The console's views, checked against the two recorded testnet runs in
// docs/evidence/read-api/ (the files the console bundles).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { parseExport, type RunExport } from '../src/lib/export.ts';
import { amountNumber, formatAmount, formatTime, shortAccount, sumAmounts } from '../src/lib/format.ts';
import {
  agentProfile,
  coalitionOfTask,
  coalitionTimeline,
  describe,
  findTask,
  jobStage,
  lanes,
  rankedAgents,
  roleOf,
  summary,
  taskTimeline,
} from '../src/lib/model.ts';

const EVIDENCE = resolve(import.meta.dirname, '../../docs/evidence/read-api');
const load = (name: string): RunExport => parseExport(JSON.parse(readFileSync(resolve(EVIDENCE, name), 'utf8')));
const main = load('muster-export-2026-12-07.json');
const attested = load('attested-export-2026-12-07.json');

test('formatting follows the kit copy rules', () => {
  assert.equal(formatAmount('1500000000'), '150.00');
  assert.equal(formatAmount('1393460000'), '139.346');
  assert.equal(formatAmount('62934600000'), '6,293.46');
  assert.equal(formatAmount('1'), '0.0000001');
  assert.equal(formatAmount('-50000000'), '-5.00');
  assert.equal(amountNumber('1500000000'), 150);
  assert.equal(sumAmounts(['1', null, '2']), 3n);
  assert.equal(formatTime('2026-12-07T17:36:04.000Z'), '2026-12-07 17:36:04 UTC');
  assert.equal(shortAccount('GCK6CLCDTYQTSSY6VOU7H7OWNGMENCHT55OO3M4VP75X6UUNQMA4SAKR'), 'GCK6…SAKR');
});

test('parseExport refuses anything that is not a run export', () => {
  assert.throws(() => parseExport(null), /not a JSON object/);
  assert.throws(() => parseExport({ format: 'other' }), /muster-run-export\/v1/);
  assert.throws(() => parseExport({ format: 'muster-run-export/v1', tasks: [] }), /"coalitions"/);
});

test('the board puts every task in exactly one lane', () => {
  const l = lanes(main);
  const all = [...l.bidding, ...l.awarded, ...l.executing, ...l.closed];
  assert.equal(all.length, main.tasks.length);
  assert.equal(new Set(all.map((t) => t.id)).size, main.tasks.length);
  // Job 6's fast-path team was aborted and refunded: the task row still says
  // awarded, but the job is over.
  assert.equal(findTask(main, '6')!.status, 'awarded');
  assert.equal(jobStage(main, findTask(main, '6')!).status.label, 'Team aborted, refunded');
  assert.deepEqual(l.awarded, []);
  assert.deepEqual(
    l.closed.map((t) => t.contract_task_id),
    ['6', '5', '4', '3', '2', '1'],
  );
});

test('paid to agents agrees with the payment events on chain', () => {
  for (const run of [main, attested]) {
    const s = summary(run);
    const confirmed = run.events.filter((e) => e.event === 'milestone_confirmed').map((e) => String(e.data.amount));
    const ruled = run.events.filter((e) => e.event === 'dispute_closed').map((e) => String(e.data.to_member));
    assert.equal(s.paidToAgents, sumAmounts([...confirmed, ...ruled]), run.exported_at);
    assert.ok(s.lastLedger && s.firstLedger && s.lastLedger >= s.firstLedger);
  }
  assert.equal(summary(attested).paidToAgents, 1_500_000_000n);
});

test('a coalition timeline runs from the first sealed bid to settlement, in ledger order', () => {
  const t = coalitionTimeline(attested, '1');
  const names = t.map((e) => e.event);
  assert.equal(names[0], 'task_posted');
  assert.ok(names.indexOf('bid_committed') < names.indexOf('task_awarded'));
  assert.ok(names.indexOf('coalition_funded') < names.indexOf('milestone_submitted'));
  assert.equal(names.at(-1), 'coalition_dissolved');
  // The attested task pulls in the member's execution attestations and reputation records.
  assert.equal(names.filter((n) => n === 'attestation_verified').length, 2);
  assert.equal(names.filter((n) => n === 'attested').length, 2);
  // Registry events are not part of a job.
  assert.ok(!names.includes('measurement_revoked'));
  for (let i = 1; i < t.length; i++) assert.ok(t[i]!.ledger >= t[i - 1]!.ledger);
});

test('every event on every timeline links to its transaction', () => {
  for (const run of [main, attested]) {
    for (const co of run.coalitions) {
      for (const e of coalitionTimeline(run, co.contract_escrow_id)) {
        assert.match(e.explorer_url ?? '', /^https:\/\/stellar\.expert\/explorer\/testnet\/tx\/[0-9a-f]{64}$/);
      }
    }
  }
});

test('a cancelled task with no coalition shows only its own events', () => {
  const task = findTask(main, '1')!;
  assert.equal(task.status, 'cancelled');
  assert.equal(coalitionOfTask(main, task), undefined);
  const t = taskTimeline(main, task);
  assert.ok(t.length > 0);
  assert.ok(t.every((e) => String(e.keys[0]) === '1' && e.contract_role !== 'coalition_escrow'));
  assert.ok(t.some((e) => e.event === 'task_cancelled'));
});

test('every recorded event has its own plain-language description', () => {
  for (const run of [main, attested]) {
    for (const e of run.events) {
      const text = describe(run, e);
      assert.ok(text.title.length > 0);
      assert.doesNotMatch(text.title, /undefined|NaN|\[object/);
      assert.doesNotMatch(text.detail ?? '', /undefined|NaN|\[object/);
      // No em or en dashes in UI copy (kit rule).
      assert.doesNotMatch(`${text.title} ${text.detail ?? ''}`, /[—–]/);
      // The default branch only humanizes the name: every recorded event has its own wording.
      assert.notEqual(text.title, e.event.charAt(0).toUpperCase() + e.event.slice(1).replace(/_/g, ' '), e.event);
    }
  }
  const paid = main.events.find((e) => e.event === 'milestone_confirmed' && e.data.auto_released)!;
  assert.match(describe(main, paid).detail!, /did not respond/);
});

test('an agent profile gathers bids, memberships, reputation and attestation status', () => {
  const agent = attested.agents[0]!.account;
  const p = agentProfile(attested, agent);
  assert.equal(p.bids.length, 2);
  assert.ok(p.bids.every((b) => b.bid.attested));
  assert.equal(p.memberships.length, 2);
  assert.equal(p.reputation.length, 2);
  assert.equal(p.attestations.length, 2);
  // The pauser revoked the code measurement mid-coalition in this run.
  assert.equal(p.attestationStatus.kind, 'verified');
  if (p.attestationStatus.kind === 'verified') assert.equal(p.attestationStatus.measurement, 'revoked');

  const veteran = rankedAgents(main)[0]!;
  const vp = agentProfile(main, veteran.account);
  assert.equal(vp.attestationStatus.kind, 'none');
  assert.equal(vp.bids.length, veteran.bids_committed);
  assert.equal(vp.memberships.length, veteran.coalitions_joined);
  assert.ok(vp.identity, 'the veteran is linked to a Stellar 8004 identity');
});

test('addresses get plain roles', () => {
  assert.equal(roleOf(main, main.deployment.coalitionEscrow), 'Coalition escrow contract');
  assert.equal(roleOf(main, main.tasks[0]!.requester_account), 'Requester');
  assert.equal(roleOf(main, main.agents[0]!.account), 'Agent');
  assert.equal(roleOf(main, 'GUNKNOWN'), null);
});

test('enum values are read as variants, not as truthy arrays', () => {
  const posted = (run: RunExport, id: string) => main.events.concat(attested.events).find((e) => e.event === 'task_posted' && String(e.keys[0]) === id && run.events.includes(e))!;
  const plain = describe(main, posted(main, '4')).detail!;
  assert.doesNotMatch(plain, /attestation/);
  assert.match(plain, /chosen by the requester/);
  assert.match(describe(main, posted(main, '3')).detail!, /Price weighted by reputation/);
  assert.match(describe(attested, posted(attested, '1')).detail!, /execution attestation for "reason".*simulated enclave/);
  const funded = main.events.find((e) => e.event === 'coalition_funded' && String(e.keys[0]) === '1')!;
  assert.match(describe(main, funded).detail!, /contribution-weighted/);
});
