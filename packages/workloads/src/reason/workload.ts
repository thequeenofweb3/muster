/**
 * Muster reasoner workload (disclosed output: a 32-byte artifact digest).
 *
 * The analysis a Muster reasoner delivers: fixed statistics over the ledger
 * records a scraper fetched, and a template finding. The input (the scraped
 * records, the hash of the artifact they came from, the requester's question)
 * arrives sealed. The output is the sha256 of the analysis artifact's exact
 * bytes, which is also the artifact's content hash and so the milestone
 * evidence Muster records on-chain. The agent publishes the artifact itself:
 * the computation is deterministic, so anyone can re-run it and check the
 * digest.
 *
 * The LLM engine of the reasoner is not part of this workload: an attested
 * analysis is always the deterministic one, and says so.
 *
 * Every file in this directory is part of the measured code bundle.
 */
import { createHash } from "node:crypto";

export interface ReasonParams {
  /** Random value that keeps the public params commitment from being brute-forced. */
  salt: string;
}

export interface LedgerRecord {
  sequence: number;
  closed_at: string;
  tx_count: number;
  op_count: number;
}

export interface ScrapeArtifact {
  kind: "scrape";
  source: string;
  fetched_at: string;
  records: LedgerRecord[];
}

export interface ReasonInput {
  scrape: ScrapeArtifact;
  /** Content hash of the scrape artifact ("" when the reasoner scraped itself). */
  inputHash: string;
  question?: string;
}

export interface DeterministicAnalysis {
  kind: "analysis";
  based_on: string;
  question: string;
  ledgers: number;
  first_sequence: number;
  last_sequence: number;
  total_transactions: number;
  total_operations: number;
  mean_tx_per_ledger: number;
  mean_ops_per_tx: number;
  mean_close_interval_secs: number;
  busiest_ledger: { sequence: number; tx_count: number };
  finding: string;
  reasoning: { engine: "deterministic"; attested_workload?: "reason"; simulated_enclave?: true };
}

export const DEFAULT_QUESTION = "How busy is the network?";
const MAX_RECORDS = 1000;

export function parseParams(value: unknown): ReasonParams {
  if (typeof value !== "object" || value === null) throw new Error("reason params must be an object");
  const o = value as Record<string, unknown>;
  if (typeof o.salt !== "string" || o.salt.length < 16) throw new Error("salt must be a string of 16+ chars");
  return { salt: o.salt };
}

function int(v: unknown, name: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new Error(`${name} must be a non-negative integer`);
  return v;
}

export function parseInput(value: unknown): ReasonInput {
  if (typeof value !== "object" || value === null) throw new Error("reason input must be an object");
  const o = value as Record<string, unknown>;
  const s = o.scrape as Record<string, unknown> | undefined;
  if (typeof s !== "object" || s === null || s.kind !== "scrape") throw new Error("scrape must be a scrape artifact");
  if (typeof s.source !== "string" || typeof s.fetched_at !== "string") throw new Error("scrape.source and scrape.fetched_at must be strings");
  if (!Array.isArray(s.records) || s.records.length === 0 || s.records.length > MAX_RECORDS) {
    throw new Error(`scrape.records must hold 1..${MAX_RECORDS} records`);
  }
  const records = s.records.map((r: any, i: number) => {
    if (typeof r !== "object" || r === null) throw new Error(`record ${i} must be an object`);
    if (typeof r.closed_at !== "string" || Number.isNaN(Date.parse(r.closed_at))) throw new Error(`record ${i}: closed_at must be a date`);
    return {
      sequence: int(r.sequence, `record ${i}: sequence`),
      closed_at: r.closed_at,
      tx_count: int(r.tx_count, `record ${i}: tx_count`),
      op_count: int(r.op_count, `record ${i}: op_count`),
    };
  });
  if (typeof o.inputHash !== "string" || !/^([0-9a-f]{64})?$/.test(o.inputHash)) {
    throw new Error("inputHash must be 64 lowercase hex characters or empty");
  }
  if (o.question !== undefined && (typeof o.question !== "string" || o.question.length > 1000)) {
    throw new Error("question must be a string of at most 1000 characters");
  }
  return {
    scrape: { kind: "scrape", source: s.source, fetched_at: s.fetched_at, records },
    inputHash: o.inputHash,
    question: o.question as string | undefined,
  };
}

const round = (n: number, d = 3): number => Math.round(n * 10 ** d) / 10 ** d;

/** Summarise scraped ledgers with fixed arithmetic and a template sentence. Pure. */
export function analyse(input: ScrapeArtifact, inputHash: string, question?: string): DeterministicAnalysis {
  const r = input.records;
  if (r.length === 0) throw new Error("nothing to analyse");
  const totalTx = r.reduce((a, x) => a + x.tx_count, 0);
  const totalOps = r.reduce((a, x) => a + x.op_count, 0);
  const first = r[0]!;
  const last = r[r.length - 1]!;
  const span = (Date.parse(last.closed_at) - Date.parse(first.closed_at)) / 1000;
  const interval = r.length > 1 ? span / (last.sequence - first.sequence || 1) : 0;
  const busiest = r.reduce((best, x) => (x.tx_count > best.tx_count ? x : best), first);
  const mean = totalTx / r.length;
  const load = mean < 5 ? "light" : mean < 50 ? "moderate" : "heavy";
  return {
    kind: "analysis",
    based_on: inputHash,
    question: typeof question === "string" ? question : DEFAULT_QUESTION,
    ledgers: r.length,
    first_sequence: first.sequence,
    last_sequence: last.sequence,
    total_transactions: totalTx,
    total_operations: totalOps,
    mean_tx_per_ledger: round(mean),
    mean_ops_per_tx: round(totalTx ? totalOps / totalTx : 0),
    mean_close_interval_secs: round(interval),
    busiest_ledger: { sequence: busiest.sequence, tx_count: busiest.tx_count },
    finding:
      `Across ${r.length} ledgers (${first.sequence}-${last.sequence}) the network carried ${totalTx} transactions, ` +
      `${round(mean, 1)} per ledger on average with ledgers closing every ${round(interval, 2)}s: ${load} load.`,
    reasoning: { engine: "deterministic" },
  };
}

/** The analysis an attested reasoner delivers, labelled as produced by this workload. */
export function attestedAnalysis(input: ReasonInput): DeterministicAnalysis {
  const a = analyse(input.scrape, input.inputHash, input.question);
  return { ...a, reasoning: { engine: "deterministic", attested_workload: "reason", simulated_enclave: true } };
}

/** The exact bytes published as the artifact; their sha256 is the evidence. */
export function artifactContent(analysis: DeterministicAnalysis): string {
  return JSON.stringify(analysis);
}

/**
 * A minimal valid input an agent can run to get an attestation before it
 * bids. It proves the agent can run this exact code; it says nothing about
 * the work the agent will later deliver.
 */
export const READINESS_INPUT: ReasonInput = {
  scrape: {
    kind: "scrape",
    source: "muster://readiness-probe",
    fetched_at: "1970-01-01T00:00:00.000Z",
    records: [{ sequence: 1, closed_at: "1970-01-01T00:00:00.000Z", tx_count: 0, op_count: 0 }],
  },
  inputHash: "",
};

/** Entry point: the 32-byte digest of the artifact, disclosed on-chain. */
export function run(params: unknown, input: unknown): Uint8Array {
  parseParams(params);
  const content = artifactContent(attestedAnalysis(parseInput(input)));
  return createHash("sha256").update(content, "utf8").digest();
}
