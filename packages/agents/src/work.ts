/**
 * The work the reference specialists actually perform.
 *
 * It is deliberately simple, but it is real: the scraper fetches live data
 * over HTTP, the reasoner analyses what the scraper delivered, the formatter
 * renders the reasoner's findings. Each output is a content-addressed
 * artifact whose hash goes on-chain with the milestone.
 *
 * The reasoner has two engines. The statistics are always computed here, in
 * code. The interpretation of them (`finding`, `observations`) comes from
 * Claude when `ANTHROPIC_API_KEY` is set (llm-reasoner.ts) and from the
 * fixed template in `analyse` below otherwise. Every analysis artifact says
 * which engine produced it in `reasoning`, and because the artifact's hash
 * is the milestone's on-chain evidence, that label is committed with it.
 */

import { reason } from '@umbra/workloads';

export interface TaskSpec {
  title?: string;
  /** URL the scraper should fetch (JSON). */
  source?: string;
  question?: string;
  [extra: string]: unknown;
}

export interface ScrapeArtifact {
  kind: 'scrape';
  source: string;
  fetched_at: string;
  records: Array<{ sequence: number; closed_at: string; tx_count: number; op_count: number }>;
}

export interface AnalysisArtifact {
  kind: 'analysis';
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
  /** Further points the reasoner drew from the data (LLM engine only). */
  observations?: string[];
  /** What produced `finding` and `observations`. */
  reasoning: ReasoningProvenance;
}

export type ReasoningProvenance =
  | {
      engine: 'llm';
      provider: 'anthropic';
      /** The model that answered, as reported by the API response. */
      model: string;
      /** The model that was requested (differs from `model` if a fallback served the request). */
      requested_model: string;
      message_id: string;
      usage: { input_tokens: number; output_tokens: number };
    }
  | {
      engine: 'deterministic';
      /** Present when an LLM was configured but could not be used for this artifact. */
      llm_fallback_reason?: string;
    };

export interface ReportArtifact {
  kind: 'report';
  based_on: string;
  markdown: string;
}

export const DEFAULT_SOURCE = 'https://horizon-testnet.stellar.org/ledgers?order=desc&limit=10';

/** Fetch the source and keep the fields the task cares about. */
export async function scrape(spec: TaskSpec, fetchImpl: typeof fetch = fetch): Promise<ScrapeArtifact> {
  const source = typeof spec.source === 'string' && /^https?:\/\//.test(spec.source) ? spec.source : DEFAULT_SOURCE;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetchImpl(source, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`source answered HTTP ${res.status}`);
      const body = (await res.json()) as any;
      const rows: any[] = body?._embedded?.records ?? (Array.isArray(body) ? body : []);
      const records = rows
        .map((r) => ({
          sequence: Number(r.sequence),
          closed_at: String(r.closed_at),
          tx_count: Number(r.successful_transaction_count ?? r.tx_count ?? 0) + Number(r.failed_transaction_count ?? 0),
          op_count: Number(r.operation_count ?? r.op_count ?? 0),
        }))
        .filter((r) => Number.isFinite(r.sequence) && !Number.isNaN(Date.parse(r.closed_at)))
        .sort((a, b) => a.sequence - b.sequence);
      if (records.length === 0) throw new Error('source returned no usable ledger records');
      return { kind: 'scrape', source, fetched_at: new Date().toISOString(), records };
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  throw new Error(`scrape failed: ${String((lastErr as Error)?.message ?? lastErr)}`);
}

/**
 * Summarise scraped ledgers with fixed arithmetic and a template sentence.
 * Pure, no model involved. The code is the Umbra `reason` workload's, so an
 * attested reasoner and a plain one compute the same statistics.
 */
export function analyse(input: ScrapeArtifact, inputHash: string, spec: TaskSpec): AnalysisArtifact {
  return reason.analyse(input, inputHash, typeof spec.question === 'string' ? spec.question : undefined);
}

/** Render an analysis as a Markdown report. Pure. */
export function format(input: AnalysisArtifact, inputHash: string, spec: TaskSpec): ReportArtifact {
  const rows: Array<[string, string | number]> = [
    ['Ledgers sampled', input.ledgers],
    ['Sequence range', `${input.first_sequence} - ${input.last_sequence}`],
    ['Transactions', input.total_transactions],
    ['Operations', input.total_operations],
    ['Mean transactions / ledger', input.mean_tx_per_ledger],
    ['Mean operations / transaction', input.mean_ops_per_tx],
    ['Mean close interval (s)', input.mean_close_interval_secs],
    ['Busiest ledger', `${input.busiest_ledger.sequence} (${input.busiest_ledger.tx_count} tx)`],
  ];
  // Reports written before provenance existed came from the deterministic engine.
  const by = input.reasoning ?? { engine: 'deterministic' };
  const markdown = [
    `# ${typeof spec.title === 'string' ? spec.title : 'Network activity report'}`,
    '',
    `**Question:** ${input.question}`,
    '',
    `**Finding:** ${input.finding}`,
    '',
    ...(input.observations?.length ? [...input.observations.map((o) => `- ${o}`), ''] : []),
    by.engine === 'llm'
      ? `_Reasoning by ${by.model} (LLM); statistics computed in code._`
      : `_Reasoning by a deterministic template, not an LLM${by.llm_fallback_reason ? ` (LLM unavailable: ${by.llm_fallback_reason})` : ''}._`,
    '',
    '| Metric | Value |',
    '|---|---|',
    ...rows.map(([k, v]) => `| ${k} | ${v} |`),
    '',
    `_Analysis artifact: \`${inputHash}\`_`,
    '',
  ].join('\n');
  return { kind: 'report', based_on: inputHash, markdown };
}
