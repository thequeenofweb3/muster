// SPDX-License-Identifier: Apache-2.0
/**
 * The job on the live page: a one-day XLM brief in three parts. Each agent is
 * a small deterministic script, not an AI model. The input is real: hourly
 * XLM/USDC trades on the Stellar mainnet exchange, read from public Horizon.
 */
import saved from './saved-day.json' with { type: 'json' };

const MAINNET_HORIZON = 'https://horizon.stellar.org';
const MAINNET_USDC = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

export interface Hour {
  /** Start of the hour, unix ms. */
  t: number;
  close: number;
  high: number;
  low: number;
  trades: number;
  /** XLM traded. */
  volume: number;
}

export interface Output {
  /** What the agent hands over, in words. */
  text: string;
  /** Series for the chart part. */
  series?: number[];
}

export interface Day {
  hours: Hour[];
  /** Set when the price source did not answer and the page used its saved copy. */
  savedOn?: string;
}

/** The last 24 full hours, or the saved copy when the source does not answer three times. */
export async function getDay(): Promise<Day> {
  for (let i = 0; i < 3; i++) {
    try {
      return { hours: await fetchDay() };
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return { hours: saved.hours, savedOn: saved.savedOn };
}

/** One agent's delivery. Work done from the saved copy says so. */
export function deliver(part: Part, day: Day): Output {
  const out = part.work(day.hours);
  return day.savedOn ? { ...out, text: `From prices saved on ${day.savedOn}: ${out.text}` } : out;
}

export async function fetchDay(now = Date.now()): Promise<Hour[]> {
  const end = Math.floor(now / 3_600_000) * 3_600_000;
  const q = new URLSearchParams({
    base_asset_type: 'native',
    counter_asset_type: 'credit_alphanum4',
    counter_asset_code: 'USDC',
    counter_asset_issuer: MAINNET_USDC,
    resolution: '3600000',
    start_time: String(end - 24 * 3_600_000),
    end_time: String(end),
    limit: '24',
    order: 'asc',
  });
  const res = await fetch(`${MAINNET_HORIZON}/trade_aggregations?${q}`, { signal: AbortSignal.timeout(9_000) });
  if (!res.ok) throw new Error(`the price source answered ${res.status}`);
  const body = (await res.json()) as { _embedded: { records: Array<Record<string, string>> } };
  const day = body._embedded.records.map((r) => ({
    t: Number(r.timestamp),
    close: Number(r.close),
    high: Number(r.high),
    low: Number(r.low),
    trades: Number(r.trade_count),
    volume: Number(r.base_volume),
  }));
  if (day.length < 2) throw new Error('the price source had no trades for the last day');
  return day;
}

const usd = (n: number) => `$${n.toFixed(4)}`;

export function priceCheck(day: Hour[]): Output {
  const last = day[day.length - 1]!;
  const high = Math.max(...day.map((h) => h.high));
  const low = Math.min(...day.map((h) => h.low));
  return { text: `XLM closed the last full hour at ${usd(last.close)}. Over 24 hours it traded between ${usd(low)} and ${usd(high)}.` };
}

export function summary(day: Hour[]): Output {
  const first = day[0]!.close;
  const last = day[day.length - 1]!.close;
  const pct = ((last - first) / first) * 100;
  const trades = day.reduce((s, h) => s + h.trades, 0);
  const volume = day.reduce((s, h) => s + h.volume, 0);
  const move = Math.abs(pct) < 0.05 ? 'was flat' : `${pct > 0 ? 'rose' : 'fell'} ${Math.abs(pct).toFixed(1)}%`;
  return {
    text: `XLM ${move} over the day, across ${trades.toLocaleString('en-US')} trades worth ${(volume / 1e6).toFixed(1)} million XLM on Stellar's own exchange.`,
  };
}

export function chart(day: Hour[]): Output {
  return { text: `Hourly closing price, last ${day.length} hours.`, series: day.map((h) => h.close) };
}

export interface Part {
  id: number;
  agent: string;
  title: string;
  /** Price in USDC base units (7 decimals). */
  price: bigint;
  shareBps: number;
  work: (day: Hour[]) => Output;
}

export const PARTS: Part[] = [
  { id: 0, agent: 'Price agent', title: 'Look up the price', price: 20_000_000n, shareBps: 4000, work: priceCheck },
  { id: 1, agent: 'Writer agent', title: 'Write the summary', price: 15_000_000n, shareBps: 3000, work: summary },
  { id: 2, agent: 'Chart agent', title: 'Draw the chart', price: 15_000_000n, shareBps: 3000, work: chart },
];

export const TOTAL = PARTS.reduce((s, p) => s + p.price, 0n);
export const JOB = 'A one-day brief on the price of XLM';

/** SHA-256 of the delivered work, as recorded with the delivery on-chain. */
export async function fingerprint(value: unknown): Promise<Uint8Array> {
  const bytes = new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

export const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
