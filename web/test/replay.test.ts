// SPDX-License-Identifier: Apache-2.0
// The replay rebuilds a run's state from its events alone; at the last step
// it must agree with the indexed snapshot the API exported.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { parseExport, type RunExport } from '../src/lib/export.ts';
import { sumAmounts } from '../src/lib/format.ts';
import { jobStage, summary } from '../src/lib/model.ts';
import { replayState, replaySteps, stepJob } from '../src/lib/replay.ts';

const EVIDENCE = resolve(import.meta.dirname, '../../docs/evidence/read-api');
const load = (name: string): RunExport => parseExport(JSON.parse(readFileSync(resolve(EVIDENCE, name), 'utf8')));
const runs = [load('muster-export-2026-12-07.json'), load('attested-export-2026-12-07.json')];

test('steps are every non-status event, in ledger order', () => {
  for (const run of runs) {
    const steps = replaySteps(run);
    assert.equal(steps.length, run.events.filter((e) => e.phase !== 'admin').length);
    for (let i = 1; i < steps.length; i++) assert.ok(steps[i]!.ledger >= steps[i - 1]!.ledger);
  }
});

test('step 0 is an empty board', () => {
  const s = replayState(runs[0]!, replaySteps(runs[0]!), 0);
  assert.equal(s.jobs.length, 0);
  assert.equal(s.posted, 0n);
  assert.equal(s.paid, 0n);
});

test('the last step agrees with the exported snapshot', () => {
  for (const run of runs) {
    const steps = replaySteps(run);
    const s = replayState(run, steps, steps.length);
    assert.equal(s.posted, sumAmounts(run.tasks.map((t) => t.bounty_amount)));
    assert.equal(s.paid, summary(run).paidToAgents);
    assert.equal(s.inEscrow, 0n, 'every escrow in the recorded runs is closed');
    assert.equal(s.openDisputes, 0);
    assert.equal(s.sealedBids, run.tasks.flatMap((t) => t.bids).length);
    assert.equal(s.jobs.length, run.tasks.length);
    for (const job of s.jobs) {
      const task = run.tasks.find((t) => t.contract_task_id === job.id)!;
      assert.equal(job.lane, jobStage(run, task).lane, `job ${job.id}`);
    }
    // What came back to requesters is exactly what the escrows reported refunding.
    const refunded = run.events.filter((e) => e.event === 'coalition_dissolved' || e.event === 'coalition_aborted').map((e) => String(e.data.refunded));
    assert.equal(s.returned, sumAmounts(refunded));
  }
});

test('money is never negative and payouts never go backwards', () => {
  for (const run of runs) {
    const steps = replaySteps(run);
    let paid = 0n;
    for (let i = 0; i <= steps.length; i++) {
      const s = replayState(run, steps, i);
      assert.ok(s.inEscrow >= 0n, `escrow at step ${i}`);
      assert.ok(s.paid >= paid, `paid at step ${i}`);
      paid = s.paid;
    }
  }
});

test('job-level steps point at their job', () => {
  const run = runs[0]!;
  for (const e of replaySteps(run)) {
    const job = stepJob(run, e);
    if (['task_posted', 'bid_committed', 'task_awarded', 'coalition_funded', 'milestone_confirmed'].includes(e.event)) {
      assert.ok(job && run.tasks.some((t) => t.contract_task_id === job), `${e.event} ${e.id}`);
    }
    if (e.event === 'measurement_registered' || e.event === 'identity_linked') assert.equal(job, null);
  }
});
