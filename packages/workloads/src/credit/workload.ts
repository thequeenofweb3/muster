/**
 * Confidential credit-scoring workload (disclosed output).
 *
 * The model weights are private parameters provisioned to the enclave. The
 * borrower's financial inputs arrive sealed. Only the resulting score leaves:
 * a 4-byte big-endian integer in 300..=850, published on-chain.
 *
 * Every file in this directory is part of the measured code bundle.
 */

export interface CreditParams {
  /** Random value that keeps the public params commitment from being brute-forced. */
  salt: string;
  bias: number;
  wDebtToIncome: number;
  wUtilization: number;
  wOnTimeRatio: number;
  wAccountAge: number;
  wLatePayments: number;
}

export interface CreditInput {
  monthlyIncome: number;
  monthlyDebt: number;
  /** Revolving credit utilization, 0..100. */
  utilizationPct: number;
  onTimePayments: number;
  latePayments: number;
  accountAgeMonths: number;
}

export const MIN_SCORE = 300;
export const MAX_SCORE = 850;

function num(obj: Record<string, unknown>, key: string, min: number, max: number): number {
  const v = obj[key];
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) {
    throw new Error(`${key} must be a number in [${min}, ${max}]`);
  }
  return v;
}

export function parseParams(value: unknown): CreditParams {
  if (typeof value !== "object" || value === null) throw new Error("credit params must be an object");
  const o = value as Record<string, unknown>;
  if (typeof o.salt !== "string" || o.salt.length < 16) throw new Error("salt must be a string of 16+ chars");
  return {
    salt: o.salt,
    bias: num(o, "bias", -100, 100),
    wDebtToIncome: num(o, "wDebtToIncome", -100, 100),
    wUtilization: num(o, "wUtilization", -100, 100),
    wOnTimeRatio: num(o, "wOnTimeRatio", -100, 100),
    wAccountAge: num(o, "wAccountAge", -100, 100),
    wLatePayments: num(o, "wLatePayments", -100, 100),
  };
}

export function parseInput(value: unknown): CreditInput {
  if (typeof value !== "object" || value === null) throw new Error("credit input must be an object");
  const o = value as Record<string, unknown>;
  return {
    monthlyIncome: num(o, "monthlyIncome", 0, 1e9),
    monthlyDebt: num(o, "monthlyDebt", 0, 1e9),
    utilizationPct: num(o, "utilizationPct", 0, 100),
    onTimePayments: num(o, "onTimePayments", 0, 1e6),
    latePayments: num(o, "latePayments", 0, 1e6),
    accountAgeMonths: num(o, "accountAgeMonths", 0, 1200),
  };
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

export function score(params: CreditParams, input: CreditInput): number {
  const debtToIncome = input.monthlyIncome > 0 ? clamp(input.monthlyDebt / input.monthlyIncome, 0, 1.5) : 1.5;
  const utilization = input.utilizationPct / 100;
  const payments = input.onTimePayments + input.latePayments;
  const onTimeRatio = payments > 0 ? input.onTimePayments / payments : 0.5;
  const accountAge = clamp(input.accountAgeMonths / 180, 0, 1);
  const late = clamp(input.latePayments / 12, 0, 1);

  const z =
    params.bias +
    params.wDebtToIncome * debtToIncome +
    params.wUtilization * utilization +
    params.wOnTimeRatio * onTimeRatio +
    params.wAccountAge * accountAge +
    params.wLatePayments * late;
  const p = 1 / (1 + Math.exp(-z));
  return clamp(Math.round(MIN_SCORE + (MAX_SCORE - MIN_SCORE) * p), MIN_SCORE, MAX_SCORE);
}

/** Entry point: returns the bytes that become the disclosed output. */
export function run(params: unknown, input: unknown): Uint8Array {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(score(parseParams(params), parseInput(input)));
  return out;
}

export function decodeOutput(output: Uint8Array): number {
  if (output.length !== 4) throw new Error("credit output must be 4 bytes");
  return Buffer.from(output).readUInt32BE();
}
