import assert from "node:assert/strict";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DEMO_ARB_PARAMS,
  DEMO_CREDIT_PARAMS,
  WORKLOADS,
  arb,
  bundleHash,
  canonicalJson,
  credit,
  paramsCommitment,
} from "./index.ts";

const good: credit.CreditInput = {
  monthlyIncome: 6_400,
  monthlyDebt: 900,
  utilizationPct: 18,
  onTimePayments: 71,
  latePayments: 1,
  accountAgeMonths: 96,
};

test("credit score is in range, deterministic, and moves the right way", () => {
  const base = credit.score(DEMO_CREDIT_PARAMS, good);
  assert.ok(base >= 620 && base <= 850, `demo applicant should qualify, got ${base}`);
  assert.equal(credit.score(DEMO_CREDIT_PARAMS, good), base);
  assert.ok(credit.score(DEMO_CREDIT_PARAMS, { ...good, monthlyDebt: 5_000 }) < base);
  assert.ok(credit.score(DEMO_CREDIT_PARAMS, { ...good, utilizationPct: 95 }) < base);
  assert.ok(credit.score(DEMO_CREDIT_PARAMS, { ...good, latePayments: 30 }) < base);
  assert.ok(credit.score(DEMO_CREDIT_PARAMS, { ...good, accountAgeMonths: 6 }) < base);

  const worst = credit.score(DEMO_CREDIT_PARAMS, {
    monthlyIncome: 0,
    monthlyDebt: 4_000,
    utilizationPct: 100,
    onTimePayments: 0,
    latePayments: 40,
    accountAgeMonths: 0,
  });
  assert.ok(worst >= 300 && worst < 620);
});

test("credit output is a 4-byte big-endian score", () => {
  const out = credit.run(DEMO_CREDIT_PARAMS, good);
  assert.equal(out.length, 4);
  assert.equal(credit.decodeOutput(out), credit.score(DEMO_CREDIT_PARAMS, good));
});

test("credit rejects malformed inputs and parameters", () => {
  assert.throws(() => credit.run(DEMO_CREDIT_PARAMS, { ...good, monthlyIncome: "lots" }));
  assert.throws(() => credit.run(DEMO_CREDIT_PARAMS, { ...good, utilizationPct: 140 }));
  assert.throws(() => credit.run(DEMO_CREDIT_PARAMS, null));
  assert.throws(() => credit.run({ ...DEMO_CREDIT_PARAMS, salt: "short" }, good));
  assert.throws(() => credit.run({ ...DEMO_CREDIT_PARAMS, bias: Number.NaN }, good));
});

const market: arb.ArbInput = {
  pair: "XLM/USDC",
  venues: [
    { venue: "soroswap", bid: 0.1242, ask: 0.1244, depth: 9_000 },
    { venue: "aquarius", bid: 0.1251, ask: 0.1253, depth: 6_000 },
    { venue: "sdex", bid: 0.1246, ask: 0.1248, depth: 20_000 },
  ],
  inventory: 4_000,
};

test("arb signal buys cheap and sells dear when the edge clears the threshold", () => {
  const s = arb.decide(DEMO_ARB_PARAMS, market);
  assert.equal(s.action, "arb");
  assert.equal(s.buyVenue, "soroswap");
  assert.equal(s.sellVenue, "aquarius");
  assert.equal(s.limitBuy, "0.1244000");
  assert.equal(s.limitSell, "0.1251000");
  assert.equal(s.edgeBps, 56);
  // min(6000 * 0.25, 500 / 0.1244, 4000)
  assert.equal(s.size, "1500.0000000");
});

test("arb signal holds when the edge is too thin or nothing can be traded", () => {
  assert.equal(arb.decide({ ...DEMO_ARB_PARAMS, minEdgeBps: 100 }, market).action, "hold");
  assert.equal(arb.decide(DEMO_ARB_PARAMS, { ...market, inventory: 0 }).action, "hold");
  const flat = { ...market, venues: market.venues.map((v) => ({ ...v, bid: 0.1244, ask: 0.1246 })) };
  assert.equal(arb.decide(DEMO_ARB_PARAMS, flat).action, "hold");
});

test("arb output is canonical JSON and rejects malformed markets", () => {
  const out = arb.run(DEMO_ARB_PARAMS, market);
  assert.deepEqual(out, arb.run(DEMO_ARB_PARAMS, structuredClone(market)));
  assert.equal(arb.decodeOutput(out).pair, "XLM/USDC");
  assert.ok(out.length <= 512);
  assert.throws(() => arb.run(DEMO_ARB_PARAMS, { ...market, venues: [market.venues[0]] }));
  assert.throws(() => arb.run(DEMO_ARB_PARAMS, { ...market, pair: "xlm-usdc" }));
  assert.throws(() =>
    arb.run(DEMO_ARB_PARAMS, { ...market, venues: [{ venue: "a", bid: 2, ask: 1, depth: 1 }, market.venues[1]] }),
  );
});

test("bundle hash covers every byte of the workload code", () => {
  const original = bundleHash(WORKLOADS.credit!.bundleDir);
  assert.deepEqual(original, bundleHash(WORKLOADS.credit!.bundleDir));
  assert.notDeepEqual(original, bundleHash(WORKLOADS.arb!.bundleDir));

  const copy = mkdtempSync(join(tmpdir(), "umbra-bundle-"));
  cpSync(WORKLOADS.credit!.bundleDir, copy, { recursive: true });
  assert.deepEqual(bundleHash(copy), original);
  // Appending a single byte to the code changes the hash.
  cpSync(join(copy, "workload.ts"), join(copy, "workload.ts.bak"));
  assert.notDeepEqual(bundleHash(copy), original);
  const tampered = mkdtempSync(join(tmpdir(), "umbra-bundle-"));
  cpSync(WORKLOADS.credit!.bundleDir, tampered, { recursive: true });
  writeFileSync(join(tampered, "workload.ts"), "// backdoor\n", { flag: "a" });
  assert.notDeepEqual(bundleHash(tampered), original);
});

test("params commitment is order-independent and value-sensitive", () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
  const reordered = Object.fromEntries(Object.entries(DEMO_CREDIT_PARAMS).reverse());
  assert.deepEqual(paramsCommitment(reordered), paramsCommitment(DEMO_CREDIT_PARAMS));
  assert.notDeepEqual(paramsCommitment({ ...DEMO_CREDIT_PARAMS, bias: -1.2 }), paramsCommitment(DEMO_CREDIT_PARAMS));
});
