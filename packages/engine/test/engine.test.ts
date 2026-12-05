import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createRule,
  registerRule,
  ruleNames,
  selectWinners,
  SelectionError,
  shapley,
  shapleyCommitment,
  ShapleyError,
  type BidCandidate,
} from '../src/index.ts';
import { demoBids, runDemo } from '../src/demo.ts';

const bid = (bidId: number, subtaskId: number, bidder: string, price: number, reputation = 0, etaSecs = 60): BidCandidate => ({
  bidId: BigInt(bidId),
  subtaskId,
  bidder,
  price: BigInt(price),
  etaSecs,
  reputation,
});

test('price_only picks the cheapest bid per subtask with deterministic tie-breaks', () => {
  const bids = [bid(1, 0, 'a', 100), bid(2, 0, 'b', 90), bid(3, 1, 'c', 50, 0, 90), bid(4, 1, 'd', 50, 0, 30), bid(5, 1, 'e', 50, 0, 30)];
  const r = selectWinners('price_only', bids, 2);
  assert.deepEqual(r.winningBidIds, [2n, 4n]);
  assert.equal(r.total, 140n);
  assert.deepEqual(r.selections[1]!.ranking.map((x) => x.bid.bidId), [4n, 5n, 3n]);
});

test('reputation-weighted selection changes the winner versus price-only (reproducible demo)', () => {
  const { byPrice, byReputation } = runDemo();
  assert.equal(byPrice.selections[0]!.winner.bidder, 'newcomer-scraper');
  assert.equal(byReputation.selections[0]!.winner.bidder, 'veteran-scraper');
  // Same inputs, same uncontested subtask, different outcome and total.
  assert.equal(byPrice.selections[1]!.winner.bidder, byReputation.selections[1]!.winner.bidder);
  assert.notEqual(byPrice.total, byReputation.total);
  // 100 / 1.2 = 83.33 beats 88 / 1.0
  assert.equal(byReputation.selections[0]!.ranking[0]!.score, '833333333');
  assert.equal(demoBids.length, 3);
});

test('weight 0 degenerates to price-only and weights are validated', () => {
  const zero = selectWinners('price_reputation_weighted', demoBids, 2, { weight: 0 });
  assert.deepEqual(zero.winningBidIds, selectWinners('price_only', demoBids, 2).winningBidIds);
  assert.throws(() => createRule('price_reputation_weighted', { weight: -1 }), SelectionError);
  assert.throws(() => selectWinners('price_reputation_weighted', [bid(1, 0, 'a', 1, 101), bid(2, 0, 'b', 1, 5)], 1), SelectionError);
});

test('weighted comparison is exact for prices beyond float precision', () => {
  const big = 2n ** 100n;
  const bids: BidCandidate[] = [
    { bidId: 1n, subtaskId: 0, bidder: 'a', price: big * 12n + 1n, etaSecs: 1, reputation: 20 },
    { bidId: 2n, subtaskId: 0, bidder: 'b', price: big * 10n, etaSecs: 1, reputation: 0 },
  ];
  // a's effective price is (12*2^100 + 1)/1.2, larger than b's 10*2^100 by a hair.
  assert.equal(selectWinners('price_reputation_weighted', bids, 1).winningBidIds[0], 2n);
  bids[0]!.price = big * 12n - 1n;
  assert.equal(selectWinners('price_reputation_weighted', bids, 1).winningBidIds[0], 1n);
});

test('manual rule honours picks by bid id or bidder and rejects invalid picks', () => {
  const bids = [bid(1, 0, 'GA', 100), bid(2, 0, 'GB', 90), bid(3, 1, 'GC', 50)];
  assert.deepEqual(selectWinners('manual', bids, 2, { picks: { 0: 'GA', 1: 3 } }).winningBidIds, [1n, 3n]);
  assert.throws(() => selectWinners('manual', bids, 2, { picks: { 0: 'GA' } }), /no pick/);
  assert.throws(() => selectWinners('manual', bids, 2, { picks: { 0: 'GC', 1: 3 } }), /not a revealed bid/);
});

test('a subtask without bids cannot be staffed, and custom rules plug in', () => {
  assert.throws(() => selectWinners('price_only', [bid(1, 0, 'a', 1)], 2), /no revealed bid for subtask 1/);
  assert.throws(() => createRule('nope'), /unknown selection rule/);
  registerRule('fastest', () => ({
    name: 'fastest',
    rank: (c) => [...c].sort((a, b) => a.etaSecs - b.etaSecs).map((b) => ({ bid: b, score: String(b.etaSecs) })),
  }));
  assert.ok(ruleNames().includes('fastest'));
  assert.equal(selectWinners('fastest', [bid(1, 0, 'a', 1, 0, 50), bid(2, 0, 'b', 9, 0, 10)], 1).winningBidIds[0], 2n);
  assert.throws(() => registerRule('fastest', () => createRule('price_only')), /already registered/);
});

test('shapley: textbook glove game', () => {
  // One left glove (L), two right gloves (R1, R2); a pair is worth 1 (scaled by 600).
  const r = shapley({ players: ['L', 'R1', 'R2'], values: { 'L+R1': 600, 'L+R2': 600, 'L+R1+R2': 600 } });
  assert.deepEqual(r.values, [400, 100, 100]);
  assert.deepEqual(r.bps, [6667, 1667, 1666]);
  assert.equal(r.bps.reduce((a, b) => a + b, 0), 10_000);
});

test('shapley: symmetric players get equal shares and additive games return stand-alone values', () => {
  const sym = shapley({ players: ['a', 'b', 'c', 'd'], values: { 'a+b+c+d': 1000 } });
  assert.deepEqual(sym.bps, [2500, 2500, 2500, 2500]);
  const add = shapley({
    players: ['a', 'b', 'c'],
    values: { a: 10, b: 30, c: 60, 'a+b': 40, 'a+c': 70, 'b+c': 90, 'a+b+c': 100 },
  });
  assert.deepEqual(add.values, [10, 30, 60]);
  assert.deepEqual(add.bps, [1000, 3000, 6000]);
});

test('shapley: shares always sum to exactly 10,000 (randomised)', () => {
  let seed = 42;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
  for (let round = 0; round < 300; round++) {
    const n = 2 + rnd(5);
    const players = Array.from({ length: n }, (_, i) => `p${i}`);
    // A random strictly monotone game: v(S) = (sum of weights)^2 + sum.
    const w = players.map(() => 1 + rnd(50));
    const values: Record<string, number> = {};
    for (let mask = 1; mask < 1 << n; mask++) {
      const members = players.filter((_, i) => mask & (1 << i));
      const s = w.filter((_, i) => mask & (1 << i)).reduce((a, b) => a + b, 0);
      values[members.join('+')] = s * s + s;
    }
    const r = shapley({ players, values });
    assert.equal(r.bps.reduce((a, b) => a + b, 0), 10_000);
    assert.ok(r.bps.every((b) => b >= 1));
    // Efficiency of the exact values.
    const sum = r.exact.reduce((a, [x]) => a + x, 0n);
    assert.equal(sum, r.grandValue * r.exact[0]![1]);
    // A heavier player never gets a smaller share.
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (w[i]! > w[j]!) assert.ok(r.bps[i]! >= r.bps[j]!);
  }
});

test('shapley: commitment is canonical and declarations are validated', () => {
  const a = { players: ['x', 'y'], values: { x: 1, 'x+y': 10 } };
  const b = { players: ['x', 'y'], values: { 'y + x': '10', x: 1n } };
  assert.equal(shapleyCommitment(a).toString('hex'), shapleyCommitment(b).toString('hex'));
  assert.notEqual(shapleyCommitment(a).toString('hex'), shapleyCommitment({ players: ['x', 'y'], values: { x: 2, 'x+y': 10 } }).toString('hex'));
  assert.equal(shapley(a).commitment.length, 32);
  assert.throws(() => shapley({ players: ['x', 'y'], values: { x: 1 } }), /grand coalition/);
  assert.throws(() => shapley({ players: ['x', 'y'], values: { 'x+z': 1, 'x+y': 2 } }), /unknown player/);
  assert.throws(() => shapley({ players: ['x', 'x'], values: { x: 1 } }), /unique/);
  // y adds nothing: it cannot be handed a zero committed share silently.
  assert.throws(() => shapley({ players: ['x', 'y'], values: { x: 10, 'x+y': 10 } }), ShapleyError);
});

// ------------------------------------------------- cross-language vectors
//
// contracts/tests/vectors/selection.json is read by this test and by
// contracts/tests/tests/selection.rs. Here the engine must reproduce every
// recorded ranking; there the contract's comparator must. Regenerate with
// UPDATE_VECTORS=1 (then both suites must still pass).

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { committedRule, engineRule, isVerifiedOnChain, weightHundredths, type CommittedRule } from '../src/index.ts';

const VECTORS = fileURLToPath(new URL('../../../contracts/tests/vectors/selection.json', import.meta.url));
/** i128::MAX / (10_000 + 10_000 * 100): the contract's bounty cap for the weighted rule. */
const MAX_WEIGHTED_BOUNTY = (2n ** 127n - 1n) / 1_010_000n;

interface VectorCase {
  name: string;
  rule: 'price_only' | 'price_reputation_weighted';
  weight_hundredths: number;
  candidates: Array<{ bid_id: string; price: string; eta_secs: number; reputation: number }>;
  /** Bid ids, best first. */
  ranking: string[];
}

function generateVectors(): VectorCase[] {
  let seed = 0x5eed1234n;
  const next = (n: bigint) => {
    seed = (seed * 6364136223846793005n + 1442695040888963407n) & (2n ** 64n - 1n);
    return (seed >> 11n) % n;
  };
  const cases: Array<Omit<VectorCase, 'ranking'>> = [
    {
      name: 'veteran at 100 with reputation 20 beats a newcomer at 88',
      rule: 'price_reputation_weighted',
      weight_hundredths: 100,
      candidates: [
        { bid_id: '11', price: '1000000000', eta_secs: 60, reputation: 20 },
        { bid_id: '12', price: '880000000', eta_secs: 60, reputation: 0 },
      ],
    },
    {
      name: 'equal effective price falls to the lower raw price',
      rule: 'price_reputation_weighted',
      weight_hundredths: 100,
      candidates: [
        { bid_id: '1', price: '120', eta_secs: 60, reputation: 20 },
        { bid_id: '2', price: '100', eta_secs: 60, reputation: 0 },
        { bid_id: '3', price: '200', eta_secs: 60, reputation: 100 },
      ],
    },
    {
      name: 'identical price and reputation fall to eta, then to the lower bid id',
      rule: 'price_only',
      weight_hundredths: 0,
      candidates: [
        { bid_id: '18446744073709551615', price: '50', eta_secs: 30, reputation: 0 },
        { bid_id: '9223372036854775808', price: '50', eta_secs: 30, reputation: 90 },
        { bid_id: '7', price: '50', eta_secs: 31, reputation: 0 },
        { bid_id: '8', price: '51', eta_secs: 1, reputation: 100 },
      ],
    },
    {
      name: 'largest bounty the weighted rule admits does not overflow',
      rule: 'price_reputation_weighted',
      weight_hundredths: 10_000,
      candidates: [
        { bid_id: '1', price: MAX_WEIGHTED_BOUNTY.toString(), eta_secs: 5, reputation: 100 },
        { bid_id: '2', price: (MAX_WEIGHTED_BOUNTY / 101n).toString(), eta_secs: 5, reputation: 0 },
        { bid_id: '3', price: (MAX_WEIGHTED_BOUNTY / 101n + 1n).toString(), eta_secs: 5, reputation: 0 },
        { bid_id: '4', price: (MAX_WEIGHTED_BOUNTY - 1n).toString(), eta_secs: 5, reputation: 99 },
      ],
    },
    {
      name: 'weight 0 is price-only',
      rule: 'price_reputation_weighted',
      weight_hundredths: 0,
      candidates: [
        { bid_id: '1', price: '100', eta_secs: 60, reputation: 100 },
        { bid_id: '2', price: '99', eta_secs: 60, reputation: 0 },
      ],
    },
  ];
  for (let i = 0; i < 40; i++) {
    const weighted = i % 4 !== 0;
    const n = Number(next(7n)) + 2;
    // Few distinct prices and reputations, so ties at every level are common.
    const base = next(10n ** BigInt(1 + Number(next(20n)))) + 1n;
    cases.push({
      name: `random ${i}`,
      rule: weighted ? 'price_reputation_weighted' : 'price_only',
      weight_hundredths: weighted ? Number(next(5n) === 0n ? next(10_001n) : [0n, 50n, 100n, 250n, 10_000n][Number(next(5n))]!) : 0,
      candidates: Array.from({ length: n }, () => ({
        bid_id: next(3n) === 0n ? next(2n ** 64n).toString() : (next(40n) + 1n).toString(),
        price: (base * (next(4n) + 1n) * (next(3n) === 0n ? 6n : 5n)).toString(),
        eta_secs: Number(next(3n)) * 30 + 30,
        reputation: [0, 0, 20, 25, 50, 100][Number(next(6n))]!,
      })).filter((c, j, all) => all.findIndex((x) => x.bid_id === c.bid_id) === j),
    });
  }
  return cases.map((c) => ({ ...c, ranking: rank(c) }));
}

function rank(c: Omit<VectorCase, 'ranking'>): string[] {
  const candidates: BidCandidate[] = c.candidates.map((x) => ({
    bidId: BigInt(x.bid_id),
    subtaskId: 0,
    bidder: `bidder-${x.bid_id}`,
    price: BigInt(x.price),
    etaSecs: x.eta_secs,
    reputation: x.reputation,
  }));
  const options = c.rule === 'price_only' ? {} : { weightHundredths: c.weight_hundredths };
  return selectWinners(c.rule, candidates, 1, options).selections[0]!.ranking.map((r) => r.bid.bidId.toString());
}

test('selection rankings match the cross-language vector file the contracts are tested against', () => {
  if (process.env.UPDATE_VECTORS === '1' || !existsSync(VECTORS)) {
    writeFileSync(VECTORS, `${JSON.stringify({ max_weighted_bounty: MAX_WEIGHTED_BOUNTY.toString(), cases: generateVectors() }, null, 1)}\n`);
  }
  const file = JSON.parse(readFileSync(VECTORS, 'utf8')) as { max_weighted_bounty: string; cases: VectorCase[] };
  assert.equal(file.max_weighted_bounty, MAX_WEIGHTED_BOUNTY.toString());
  assert.ok(file.cases.length >= 40);
  for (const c of file.cases) assert.deepEqual(rank(c), c.ranking, c.name);
  // The file is exactly what the generator produces: nobody hand-edited an expectation.
  assert.deepEqual(file.cases, generateVectors());
  // Every tie-break level is actually exercised somewhere in the file.
  const by = (k: 'price' | 'eta_secs', c: VectorCase, a: string, b: string) =>
    c.candidates.find((x) => x.bid_id === a)![k] === c.candidates.find((x) => x.bid_id === b)![k];
  assert.ok(file.cases.some((c) => by('price', c, c.ranking[0]!, c.ranking[1]!) && by('eta_secs', c, c.ranking[0]!, c.ranking[1]!)), 'a bid-id tie-break at the top');
  assert.ok(file.cases.some((c) => by('price', c, c.ranking[0]!, c.ranking[1]!) && !by('eta_secs', c, c.ranking[0]!, c.ranking[1]!)), 'an eta tie-break at the top');
});

test('rules map to and from their on-chain commitment without rounding', () => {
  assert.deepEqual(committedRule('price_only'), { kind: 'price_only' });
  assert.deepEqual(committedRule('manual', { picks: {} }), { kind: 'manual' });
  assert.deepEqual(committedRule('price_reputation_weighted'), { kind: 'price_reputation_weighted', weightHundredths: 100 });
  assert.deepEqual(committedRule('price_reputation_weighted', { weight: 2.5 }), { kind: 'price_reputation_weighted', weightHundredths: 250 });
  assert.equal(weightHundredths({ weight: 0.07 }), 7);
  assert.throws(() => committedRule('price_reputation_weighted', { weight: 0.125 }), /at most two decimals/);
  assert.throws(() => committedRule('price_reputation_weighted', { weight: 100.01 }), SelectionError);
  assert.throws(() => committedRule('price_reputation_weighted', { weightHundredths: 1.5 }), SelectionError);
  assert.throws(() => committedRule('no-such-rule'), /cannot be committed on-chain/);
  const c: CommittedRule = { kind: 'price_reputation_weighted', weightHundredths: 250 };
  assert.deepEqual(committedRule(engineRule(c).name, engineRule(c).options), c);
  assert.equal(isVerifiedOnChain(c), true);
  assert.equal(isVerifiedOnChain({ kind: 'manual' }), false);
});
