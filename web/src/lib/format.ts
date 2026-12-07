// SPDX-License-Identifier: Apache-2.0
/** Formatting with the kit's copy rules: UTC, full ledgers, exact amounts. */

/** `1500000000` with 7 decimals → `150.00`; keeps every significant digit, at least two decimals. */
export function formatAmount(raw: string | bigint | null | undefined, decimals = 7): string {
  if (raw === null || raw === undefined || raw === '') return '';
  let v = BigInt(raw);
  const neg = v < 0n;
  if (neg) v = -v;
  const base = 10n ** BigInt(decimals);
  const whole = (v / base).toLocaleString('en-US');
  let frac = (v % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  if (frac.length < 2) frac = frac.padEnd(2, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

/** The same amount as a number, for sorting and tiles. Exact below 2^53 / 10^7. */
export function amountNumber(raw: string | bigint | null | undefined, decimals = 7): number {
  if (raw === null || raw === undefined || raw === '') return 0;
  return Number(BigInt(raw)) / 10 ** decimals;
}

export function sumAmounts(values: Array<string | null | undefined>): bigint {
  return values.reduce<bigint>((s, v) => s + (v ? BigInt(v) : 0n), 0n);
}

export function formatLedger(n: number | null | undefined): string {
  return n === null || n === undefined ? '' : n.toLocaleString('en-US');
}

/** `2026-12-07 17:36:04 UTC`. */
export function formatTime(iso: string | null | undefined, withDate = true): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const s = d.toISOString();
  return withDate ? `${s.slice(0, 10)} ${s.slice(11, 19)} UTC` : `${s.slice(11, 19)} UTC`;
}

export function formatDate(iso: string | null | undefined): string {
  return iso ? new Date(iso).toISOString().slice(0, 10) : '';
}

/** `GCK6CL…SAKR`: enough to tell agents apart; the full value goes in the title. */
export function shortAccount(a: string | null | undefined, head = 4, tail = 4): string {
  if (!a) return '';
  return a.length <= head + tail + 1 ? a : `${a.slice(0, head)}…${a.slice(-tail)}`;
}

export function formatBps(bps: number): string {
  return `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
}

export function formatSeconds(s: number | null | undefined): string {
  if (s === null || s === undefined) return '';
  if (s < 120) return `${s} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

/** Sentence case for snake_case identifiers: `price_reputation_weighted` → `Price reputation weighted`. */
export function humanize(id: string): string {
  const s = id.replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}
