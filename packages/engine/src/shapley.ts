/**
 * Shapley precommit helper.
 *
 * DAO-Agent style reward schemes compute Shapley values *after* the work is
 * done. Muster needs the split fixed *before* work starts, so the requester
 * declares a characteristic function up front (what each sub-coalition of the
 * selected members would be worth to it), this module turns it into basis
 * point shares that sum to exactly 10,000, and the sha256 of the declaration
 * is committed on-chain with the shares (`SplitMethod::ShapleyPrecommit`).
 * Anyone holding the declaration can recompute both the hash and the shares.
 *
 * The computation is exact: values are integers and Shapley values are kept
 * as rationals over n! until the final apportionment.
 */
import { createHash } from 'node:crypto';

export interface CharacteristicFunction {
  /** Player names, in coalition member (subtask) order. */
  players: string[];
  /**
   * Value of each coalition, keyed by its members joined with "+", e.g.
   * `{ "scraper": 10, "scraper+reasoner": 60, ... }`. Member order inside a
   * key does not matter. The empty coalition is worth 0. A coalition that is
   * not listed is worth the best of its listed sub-coalitions (the function
   * is completed monotonically), so only the informative entries are needed.
   * The grand coalition must be listed.
   */
  values: Record<string, number | string | bigint>;
}

export interface ShapleyResult {
  players: string[];
  /** Exact Shapley values as [numerator, denominator]. */
  exact: Array<[bigint, bigint]>;
  /** Shapley values as decimals, for display. */
  values: number[];
  /** Basis-point shares, summing to exactly 10,000, in player order. */
  bps: number[];
  grandValue: bigint;
  /** sha256 of the canonical declaration: the on-chain commitment. */
  commitment: Buffer;
}

export class ShapleyError extends Error {}

const MAX_PLAYERS = 12;
const BPS = 10_000n;

function factorials(n: number): bigint[] {
  const f = [1n];
  for (let i = 1; i <= n; i++) f.push(f[i - 1]! * BigInt(i));
  return f;
}

function popcount(x: number): number {
  let c = 0;
  for (let v = x; v; v &= v - 1) c++;
  return c;
}

/** Parse the declaration into a dense table indexed by member bitmask. */
function table(cf: CharacteristicFunction): bigint[] {
  const n = cf.players.length;
  if (n === 0 || n > MAX_PLAYERS) throw new ShapleyError(`need 1..${MAX_PLAYERS} players, got ${n}`);
  if (new Set(cf.players).size !== n) throw new ShapleyError('player names must be unique');
  if (cf.players.some((p) => p === '' || p.includes('+'))) {
    throw new ShapleyError('player names must be non-empty and must not contain "+"');
  }
  const index = new Map(cf.players.map((p, i) => [p, i]));
  const size = 1 << n;
  const declared: Array<bigint | undefined> = new Array(size).fill(undefined);
  for (const [key, raw] of Object.entries(cf.values)) {
    let mask = 0;
    for (const name of key.split('+').map((s) => s.trim()).filter(Boolean)) {
      const i = index.get(name);
      if (i === undefined) throw new ShapleyError(`unknown player "${name}" in coalition "${key}"`);
      if (mask & (1 << i)) throw new ShapleyError(`player "${name}" repeated in coalition "${key}"`);
      mask |= 1 << i;
    }
    let value: bigint;
    try {
      value = BigInt(raw);
    } catch {
      throw new ShapleyError(`coalition "${key}" has a non-integer value ${String(raw)}`);
    }
    if (value < 0n) throw new ShapleyError(`coalition "${key}" has a negative value`);
    if (mask === 0) {
      if (value !== 0n) throw new ShapleyError('the empty coalition must be worth 0');
      continue;
    }
    if (declared[mask] !== undefined && declared[mask] !== value) {
      throw new ShapleyError(`coalition "${key}" is declared twice with different values`);
    }
    declared[mask] = value;
  }
  if (declared[size - 1] === undefined) throw new ShapleyError('the grand coalition must be declared');

  // Monotone completion, by increasing coalition size.
  const v: bigint[] = new Array(size).fill(0n);
  const order = Array.from({ length: size }, (_, m) => m).sort((a, b) => popcount(a) - popcount(b));
  for (const mask of order) {
    if (mask === 0) continue;
    const d = declared[mask];
    if (d !== undefined) {
      v[mask] = d;
      continue;
    }
    let best = 0n;
    for (let i = 0; i < n; i++) {
      if (mask & (1 << i)) {
        const sub = v[mask & ~(1 << i)]!;
        if (sub > best) best = sub;
      }
    }
    v[mask] = best;
  }
  return v;
}

/** Stable JSON: players in order, coalition keys normalised and sorted. */
export function canonicalDeclaration(cf: CharacteristicFunction): string {
  const index = new Map(cf.players.map((p, i) => [p, i]));
  const entries = Object.entries(cf.values)
    .map(([key, value]) => {
      const names = key.split('+').map((s) => s.trim()).filter(Boolean);
      names.sort((a, b) => (index.get(a) ?? 0) - (index.get(b) ?? 0));
      return [names.join('+'), BigInt(value).toString()] as const;
    })
    .filter(([key]) => key !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify({ muster: 'shapley-precommit/v1', players: cf.players, values: entries });
}

export function shapleyCommitment(cf: CharacteristicFunction): Buffer {
  return createHash('sha256').update(canonicalDeclaration(cf)).digest();
}

/**
 * Largest-remainder apportionment of 10,000 basis points to weights
 * `num[i] / den` whose sum is `total / den`. Ties go to the earlier player.
 */
function apportion(num: bigint[], total: bigint): number[] {
  const floors = num.map((x) => (x * BPS) / total);
  const rema = num.map((x, i) => ({ i, r: (x * BPS) % total }));
  let left = Number(BPS - floors.reduce((a, b) => a + b, 0n));
  rema.sort((a, b) => (a.r > b.r ? -1 : a.r < b.r ? 1 : a.i - b.i));
  const out = floors.map(Number);
  for (const { i } of rema) {
    if (left <= 0) break;
    out[i]! += 1;
    left--;
  }
  return out;
}

export function shapley(cf: CharacteristicFunction): ShapleyResult {
  const n = cf.players.length;
  const v = table(cf);
  const fact = factorials(n);
  const full = (1 << n) - 1;
  const grand = v[full]!;
  if (grand <= 0n) throw new ShapleyError('the grand coalition must be worth more than 0');

  // phi_i * n! = sum over S not containing i of |S|! (n-|S|-1)! (v(S+i) - v(S))
  const numer: bigint[] = [];
  for (let i = 0; i < n; i++) {
    let acc = 0n;
    for (let s = 0; s <= full; s++) {
      if (s & (1 << i)) continue;
      const k = popcount(s);
      acc += fact[k]! * fact[n - k - 1]! * (v[s | (1 << i)]! - v[s]!);
    }
    numer.push(acc);
  }
  const den = fact[n]!;
  if (numer.some((x) => x <= 0n)) {
    const who = cf.players.filter((_, i) => numer[i]! <= 0n).join(', ');
    throw new ShapleyError(
      `non-positive Shapley value for ${who}: a member that adds nothing cannot be given a committed share`,
    );
  }
  // Efficiency: the numerators sum to grand * n!.
  const total = numer.reduce((a, b) => a + b, 0n);
  if (total !== grand * den) throw new ShapleyError('internal error: Shapley values do not sum to v(N)');

  const bps = apportion(numer, total);
  if (bps.some((b) => b < 1)) {
    throw new ShapleyError('a Shapley share rounds to less than one basis point; it cannot be committed on-chain');
  }
  return {
    players: [...cf.players],
    exact: numer.map((x) => [x, den]),
    values: numer.map((x) => Number((x * 1_000_000n) / den) / 1_000_000),
    bps,
    grandValue: grand,
    commitment: shapleyCommitment(cf),
  };
}
