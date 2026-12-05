/**
 * Split arithmetic, mirroring contracts/common/src/split.rs rule for rule so
 * the member list computed here is exactly what `CoalitionEscrow.fund`
 * accepts.
 */
export const BPS = 10_000;

/** Equal shares; the remainder goes one basis point each to the earliest members. */
export function flatBps(n: number): number[] {
  if (!Number.isInteger(n) || n <= 0) throw new Error('flatBps: n must be a positive integer');
  const base = Math.floor(BPS / n);
  const rem = BPS % n;
  return Array.from({ length: n }, (_, i) => (i < rem ? base + 1 : base));
}

/** floor(price_i * 10_000 / total) each; leftover basis points go to the last member. */
export function proportionalBps(prices: bigint[]): number[] {
  if (prices.length === 0 || prices.some((p) => p <= 0n)) throw new Error('proportionalBps: prices must be positive');
  const total = prices.reduce((a, b) => a + b, 0n);
  let used = 0;
  return prices.map((p, i) => {
    if (i === prices.length - 1) return BPS - used;
    const b = Number((p * BigInt(BPS)) / total);
    used += b;
    return b;
  });
}

/** floor(total * bps_i / 10_000) each; rounding dust goes to the last member. */
export function amountsFromBps(total: bigint, bps: number[]): bigint[] {
  let used = 0n;
  return bps.map((b, i) => {
    if (i === bps.length - 1) return total - used;
    const a = (total * BigInt(b)) / BigInt(BPS);
    used += a;
    return a;
  });
}

export type SplitMethod =
  | { kind: 'flat' }
  | { kind: 'proportional_to_bid' }
  | { kind: 'shapley_precommit'; commitment: Uint8Array };

/** The exact amount each member will be paid under a split. */
export function memberAmounts(method: SplitMethod, prices: bigint[], bps: number[]): bigint[] {
  const total = prices.reduce((a, b) => a + b, 0n);
  return method.kind === 'proportional_to_bid' ? [...prices] : amountsFromBps(total, bps);
}
