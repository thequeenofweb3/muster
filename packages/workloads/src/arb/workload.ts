/**
 * Confidential arbitrage-signal workload (committed-only output).
 *
 * The strategy thresholds are private parameters. Market observations and
 * inventory arrive sealed. The signal itself must stay hidden until after
 * settlement, so only a salted commitment is attested on-chain; the signal is
 * returned to the operator sealed, and revealed later.
 *
 * Every file in this directory is part of the measured code bundle.
 */

export interface ArbParams {
  /** Random value that keeps the public params commitment from being brute-forced. */
  salt: string;
  /** Minimum cross-venue edge, in basis points, worth acting on. */
  minEdgeBps: number;
  /** Largest position, in quote-asset units. */
  maxNotional: number;
  /** Fraction of the thinner side's depth the strategy is willing to take. */
  depthFraction: number;
}

export interface VenueQuote {
  venue: string;
  bid: number;
  ask: number;
  /** Base-asset depth available at the top of book. */
  depth: number;
}

export interface ArbInput {
  pair: string;
  venues: VenueQuote[];
  /** Base-asset inventory available to sell. */
  inventory: number;
}

export interface ArbSignal {
  v: 1;
  pair: string;
  action: "arb" | "hold";
  buyVenue: string | null;
  sellVenue: string | null;
  size: string;
  limitBuy: string;
  limitSell: string;
  edgeBps: number;
}

function num(obj: Record<string, unknown>, key: string, min: number, max: number): number {
  const v = obj[key];
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) {
    throw new Error(`${key} must be a number in [${min}, ${max}]`);
  }
  return v;
}

export function parseParams(value: unknown): ArbParams {
  if (typeof value !== "object" || value === null) throw new Error("arb params must be an object");
  const o = value as Record<string, unknown>;
  if (typeof o.salt !== "string" || o.salt.length < 16) throw new Error("salt must be a string of 16+ chars");
  return {
    salt: o.salt,
    minEdgeBps: num(o, "minEdgeBps", 0, 10_000),
    maxNotional: num(o, "maxNotional", 0, 1e12),
    depthFraction: num(o, "depthFraction", 0, 1),
  };
}

export function parseInput(value: unknown): ArbInput {
  if (typeof value !== "object" || value === null) throw new Error("arb input must be an object");
  const o = value as Record<string, unknown>;
  if (typeof o.pair !== "string" || !/^[A-Z0-9]{1,12}\/[A-Z0-9]{1,12}$/.test(o.pair)) {
    throw new Error("pair must look like XLM/USDC");
  }
  if (!Array.isArray(o.venues) || o.venues.length < 2 || o.venues.length > 16) {
    throw new Error("venues must list between 2 and 16 venues");
  }
  const venues = o.venues.map((raw: unknown): VenueQuote => {
    if (typeof raw !== "object" || raw === null) throw new Error("venue must be an object");
    const v = raw as Record<string, unknown>;
    if (typeof v.venue !== "string" || !/^[a-z0-9-]{1,24}$/.test(v.venue)) {
      throw new Error("venue name must be lowercase alphanumeric");
    }
    const bid = num(v, "bid", 1e-9, 1e9);
    const ask = num(v, "ask", 1e-9, 1e9);
    if (ask < bid) throw new Error(`venue ${v.venue}: ask below bid`);
    return { venue: v.venue, bid, ask, depth: num(v, "depth", 0, 1e12) };
  });
  return { pair: o.pair, venues, inventory: num(o, "inventory", 0, 1e12) };
}

export function decide(params: ArbParams, input: ArbInput): ArbSignal {
  const hold: ArbSignal = {
    v: 1,
    pair: input.pair,
    action: "hold",
    buyVenue: null,
    sellVenue: null,
    size: "0.0000000",
    limitBuy: "0.0000000",
    limitSell: "0.0000000",
    edgeBps: 0,
  };

  let best: { buy: VenueQuote; sell: VenueQuote; edgeBps: number } | null = null;
  for (const buy of input.venues) {
    for (const sell of input.venues) {
      if (buy.venue === sell.venue) continue;
      const edgeBps = ((sell.bid - buy.ask) / buy.ask) * 10_000;
      if (best === null || edgeBps > best.edgeBps) best = { buy, sell, edgeBps };
    }
  }
  if (best === null || best.edgeBps < params.minEdgeBps) return hold;

  const depth = Math.min(best.buy.depth, best.sell.depth) * params.depthFraction;
  const size = Math.min(depth, params.maxNotional / best.buy.ask, input.inventory);
  if (size <= 0) return hold;

  return {
    v: 1,
    pair: input.pair,
    action: "arb",
    buyVenue: best.buy.venue,
    sellVenue: best.sell.venue,
    size: size.toFixed(7),
    limitBuy: best.buy.ask.toFixed(7),
    limitSell: best.sell.bid.toFixed(7),
    edgeBps: Math.floor(best.edgeBps),
  };
}

/** Entry point: returns the bytes that are committed to (never disclosed in the quote). */
export function run(params: unknown, input: unknown): Uint8Array {
  const signal = decide(parseParams(params), parseInput(input));
  return Buffer.from(JSON.stringify(signal), "utf8");
}

export function decodeOutput(output: Uint8Array): ArbSignal {
  return JSON.parse(Buffer.from(output).toString("utf8")) as ArbSignal;
}
