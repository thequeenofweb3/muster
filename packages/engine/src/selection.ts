/**
 * Pluggable bid-selection rule engine.
 *
 * A rule looks at the revealed bids of one task and picks exactly one winner
 * per subtask. Rules are pure and deterministic, so anybody can recompute a
 * selection from on-chain data. All money arithmetic is done in bigint.
 *
 * `price_only` and `price_reputation_weighted` are also implemented by the
 * BidRegistry contract (contracts/common/src/selection.rs): a task commits to
 * one of them when it is posted and `award` is rejected on-chain unless it
 * names exactly the winners computed here. The ordering below and the
 * contract's must therefore agree bit for bit; the shared vector file
 * contracts/tests/vectors/selection.json is asserted by both test suites.
 * `manual` and rules added with `registerRule` are NOT verified on-chain.
 */

export interface BidCandidate {
  bidId: bigint;
  subtaskId: number;
  bidder: string;
  /** Revealed price in the bounty asset's smallest unit. */
  price: bigint;
  etaSecs: number;
  /**
   * Bidder reputation, 0..100: the ReputationBridge native score the
   * registry read and stored when the bid was committed (`reputation_at_bid`).
   */
  reputation: number;
}

export interface RankedBid {
  bid: BidCandidate;
  /** The quantity the rule minimises, as a decimal string, for reporting. */
  score: string;
}

export interface SubtaskSelection {
  subtaskId: number;
  winner: BidCandidate;
  /** Every candidate for the subtask, best first. */
  ranking: RankedBid[];
}

export interface SelectionResult {
  rule: string;
  selections: SubtaskSelection[];
  /** Winning bid ids ordered by subtask: the argument to `TaskBoard.award`. */
  winningBidIds: bigint[];
  total: bigint;
}

export interface SelectionRule {
  readonly name: string;
  /** Rank the candidates of a single subtask, best first. */
  rank(candidates: BidCandidate[], subtaskId: number): RankedBid[];
}

export type RuleFactory = (options?: Record<string, unknown>) => SelectionRule;

export class SelectionError extends Error {}

/** Lower is better; ties fall to the shorter ETA, then the numerically lower bid id. */
function tieBreak(a: BidCandidate, b: BidCandidate): number {
  if (a.etaSecs !== b.etaSecs) return a.etaSecs - b.etaSecs;
  return a.bidId < b.bidId ? -1 : a.bidId > b.bidId ? 1 : 0;
}

function cmp(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Cheapest revealed bid wins. A plain reverse auction. */
export const priceOnly: RuleFactory = () => ({
  name: 'price_only',
  rank(candidates) {
    return [...candidates]
      .sort((a, b) => cmp(a.price, b.price) || tieBreak(a, b))
      .map((bid) => ({ bid, score: bid.price.toString() }));
  },
});

const SCALE = 10_000n;
/** Largest weight the rule accepts (and the contract stores): 100.00. */
export const MAX_WEIGHT_HUNDREDTHS = 10_000;

/**
 * The weight as the integer number of hundredths the contract stores.
 * `{ weightHundredths: 150 }` and `{ weight: 1.5 }` are the same rule; a
 * weight with more than two decimals is rejected rather than rounded, so
 * the off-chain rule can never differ from the one committed on-chain.
 */
export function weightHundredths(options: Record<string, unknown> = {}): number {
  let h: number;
  if (options.weightHundredths !== undefined) h = Number(options.weightHundredths);
  else {
    const weight = options.weight === undefined ? 1 : Number(options.weight);
    h = Math.round(weight * 100);
    if (!Number.isFinite(weight) || Math.abs(weight * 100 - h) > 1e-9) {
      throw new SelectionError(`weight must have at most two decimals, got ${options.weight}`);
    }
  }
  if (!Number.isInteger(h) || h < 0 || h > MAX_WEIGHT_HUNDREDTHS) {
    throw new SelectionError(`weight must be within [0, 100], got ${options.weight ?? options.weightHundredths}`);
  }
  return h;
}

/**
 * Effective price = price / (1 + weight * reputation / 100).
 *
 * `weight` is the discount a perfect reputation earns: with the default of 1
 * a bidder with reputation 100 is treated as if it had bid half its price,
 * a bidder with reputation 20 as if it had bid price / 1.2, and an unknown
 * bidder (reputation 0) gets no discount at all. Comparison is exact
 * (cross-multiplied bigints); the reported score is rounded for display only.
 */
export const priceReputationWeighted: RuleFactory = (options = {}) => {
  const weightScaled = BigInt(weightHundredths(options));
  // divisor(rep) = 1 + weight*rep/100, scaled by SCALE
  const divisor = (rep: number) => {
    if (!Number.isInteger(rep) || rep < 0 || rep > 100) {
      throw new SelectionError(`reputation must be an integer within [0, 100], got ${rep}`);
    }
    return SCALE + weightScaled * BigInt(rep);
  };
  return {
    name: 'price_reputation_weighted',
    rank(candidates) {
      return [...candidates]
        .sort(
          (a, b) =>
            // a.price/div(a) < b.price/div(b)  <=>  a.price*div(b) < b.price*div(a)
            cmp(a.price * divisor(b.reputation), b.price * divisor(a.reputation)) ||
            cmp(a.price, b.price) ||
            tieBreak(a, b),
        )
        .map((bid) => ({
          bid,
          score: ((bid.price * SCALE) / divisor(bid.reputation)).toString(),
        }));
    },
  };
};

/**
 * The requester names the winner of each subtask itself, by bid id or by
 * bidder address: `{ picks: { "0": "G...", "1": 17n } }`.
 */
export const manual: RuleFactory = (options = {}) => {
  const picks = (options.picks ?? {}) as Record<string, string | bigint | number>;
  return {
    name: 'manual',
    rank(candidates, subtaskId) {
      const pick = picks[String(subtaskId)];
      if (pick === undefined) {
        throw new SelectionError(`manual rule: no pick given for subtask ${subtaskId}`);
      }
      const chosen = candidates.find((c) =>
        typeof pick === 'string' && !/^\d+$/.test(pick) ? c.bidder === pick : c.bidId === BigInt(pick),
      );
      if (!chosen) {
        throw new SelectionError(`manual rule: pick ${pick} is not a revealed bid on subtask ${subtaskId}`);
      }
      const rest = candidates.filter((c) => c !== chosen).sort((a, b) => cmp(a.price, b.price) || tieBreak(a, b));
      return [chosen, ...rest].map((bid) => ({ bid, score: bid === chosen ? 'picked' : 'not picked' }));
    },
  };
};

/** A selection rule in the form a task commits to on-chain (`SelectionRule` in the contracts). */
export type CommittedRule =
  | { kind: 'manual' }
  | { kind: 'price_only' }
  | { kind: 'price_reputation_weighted'; weightHundredths: number };

/** True for the rules the contracts verify at `award`. */
export const isVerifiedOnChain = (rule: CommittedRule): boolean => rule.kind !== 'manual';

/**
 * The on-chain commitment for an engine rule. Custom rules (`registerRule`)
 * have no on-chain counterpart and can only be committed as `manual`.
 */
export function committedRule(name: string, options: Record<string, unknown> = {}): CommittedRule {
  switch (name) {
    case 'manual':
      return { kind: 'manual' };
    case 'price_only':
      return { kind: 'price_only' };
    case 'price_reputation_weighted':
      return { kind: 'price_reputation_weighted', weightHundredths: weightHundredths(options) };
    default:
      throw new SelectionError(`rule "${name}" cannot be committed on-chain; post the task with the manual rule`);
  }
}

/** Engine rule name and options for a rule read back from a task. */
export function engineRule(rule: CommittedRule): { name: string; options: Record<string, unknown> } {
  return rule.kind === 'price_reputation_weighted'
    ? { name: rule.kind, options: { weightHundredths: rule.weightHundredths } }
    : { name: rule.kind, options: {} };
}

const registry = new Map<string, RuleFactory>([
  ['price_only', priceOnly],
  ['price_reputation_weighted', priceReputationWeighted],
  ['manual', manual],
]);

/** Add a custom rule (marketplace integrators can ship their own policy). */
export function registerRule(name: string, factory: RuleFactory): void {
  if (registry.has(name)) throw new SelectionError(`rule "${name}" is already registered`);
  registry.set(name, factory);
}

export function ruleNames(): string[] {
  return [...registry.keys()];
}

export function createRule(name: string, options?: Record<string, unknown>): SelectionRule {
  const factory = registry.get(name);
  if (!factory) throw new SelectionError(`unknown selection rule "${name}" (known: ${ruleNames().join(', ')})`);
  return factory(options);
}

/**
 * Pick one winner per subtask. Throws if any subtask has no revealed bid:
 * a task that cannot be fully staffed cannot be awarded.
 */
export function selectWinners(
  rule: SelectionRule | string,
  candidates: BidCandidate[],
  subtaskCount: number,
  options?: Record<string, unknown>,
): SelectionResult {
  const r = typeof rule === 'string' ? createRule(rule, options) : rule;
  const selections: SubtaskSelection[] = [];
  for (let subtaskId = 0; subtaskId < subtaskCount; subtaskId++) {
    const pool = candidates.filter((c) => c.subtaskId === subtaskId);
    if (pool.length === 0) throw new SelectionError(`no revealed bid for subtask ${subtaskId}`);
    const ranking = r.rank(pool, subtaskId);
    const winner = ranking[0]?.bid;
    if (!winner) throw new SelectionError(`rule "${r.name}" returned no ranking for subtask ${subtaskId}`);
    selections.push({ subtaskId, winner, ranking });
  }
  return {
    rule: r.name,
    selections,
    winningBidIds: selections.map((s) => s.winner.bidId),
    total: selections.reduce((sum, s) => sum + s.winner.price, 0n),
  };
}
