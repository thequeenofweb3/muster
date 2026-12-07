import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { DEMO_REASON_PARAMS, WORKLOADS, bundleHash, reason } from "./index.ts";

const scrape: reason.ScrapeArtifact = {
  kind: "scrape",
  source: "https://horizon-testnet.stellar.org/ledgers?order=desc&limit=3",
  fetched_at: "2026-12-06T10:00:00.000Z",
  records: [
    { sequence: 100, closed_at: "2026-12-06T09:59:50.000Z", tx_count: 4, op_count: 9 },
    { sequence: 101, closed_at: "2026-12-06T09:59:55.000Z", tx_count: 12, op_count: 30 },
    { sequence: 102, closed_at: "2026-12-06T10:00:00.000Z", tx_count: 2, op_count: 2 },
  ],
};
const input: reason.ReasonInput = { scrape, inputHash: "ab".repeat(32), question: "How busy?" };

test("reason: the disclosed output is the sha256 of the published artifact", () => {
  const out = reason.run(DEMO_REASON_PARAMS, input);
  const content = reason.artifactContent(reason.attestedAnalysis(input));
  assert.equal(out.length, 32);
  assert.equal(Buffer.from(out).toString("hex"), createHash("sha256").update(content).digest("hex"));
  // Deterministic: the same input always yields the same digest.
  assert.deepEqual(reason.run(DEMO_REASON_PARAMS, structuredClone(input)), out);
});

test("reason: the attested artifact is labelled and carries the plain statistics", () => {
  const a = reason.attestedAnalysis(input);
  assert.deepEqual(a.reasoning, { engine: "deterministic", attested_workload: "reason", simulated_enclave: true });
  const plain = reason.analyse(scrape, input.inputHash, input.question);
  assert.deepEqual({ ...a, reasoning: plain.reasoning }, plain);
  assert.equal(a.total_transactions, 18);
  assert.equal(a.busiest_ledger.sequence, 101);
  assert.equal(a.based_on, input.inputHash);
});

test("reason: malformed sealed input is refused", () => {
  const bad: unknown[] = [
    null,
    { ...input, scrape: { ...scrape, kind: "analysis" } },
    { ...input, scrape: { ...scrape, records: [] } },
    { ...input, scrape: { ...scrape, records: [{ ...scrape.records[0], tx_count: -1 }] } },
    { ...input, scrape: { ...scrape, records: [{ ...scrape.records[0], closed_at: "yesterday" }] } },
    { ...input, inputHash: "XYZ" },
    { ...input, question: 7 },
  ];
  for (const b of bad) assert.throws(() => reason.run(DEMO_REASON_PARAMS, b));
  assert.throws(() => reason.run({ salt: "short" }, input), /salt/);
});

test("reason: registered as a disclosed workload with its own bundle", () => {
  const def = WORKLOADS.reason!;
  assert.equal(def.disclosure, "disclosed");
  assert.notDeepEqual(bundleHash(def.bundleDir), bundleHash(WORKLOADS.credit!.bundleDir));
});
