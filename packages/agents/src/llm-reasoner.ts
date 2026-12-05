/**
 * The LLM engine of the reasoner specialist.
 *
 * One Messages API call per analysis, through the official Anthropic SDK.
 * Claude is given the scraped ledger records, the statistics this process
 * computed from them, and the requester's question, and returns a finding
 * and a few observations as JSON constrained by a schema. The numbers in
 * the artifact stay the ones computed in code; the model interprets them.
 *
 * `createReasoner` picks the engine: this one when `ANTHROPIC_API_KEY` is
 * set, the deterministic template in work.ts otherwise. If the API call
 * fails, is refused, times out or returns something unusable, the reasoner
 * still delivers (a member that goes silent forfeits its milestone) but
 * with the deterministic finding, labelled as such together with the reason.
 * Deterministic output is never labelled as LLM output.
 */
import Anthropic from '@anthropic-ai/sdk';
import { analyse, type AnalysisArtifact, type ScrapeArtifact, type TaskSpec } from './work.ts';

export const DEFAULT_REASONER_MODEL = 'claude-opus-5-5';
/** Routes a request the model's safety classifiers decline to Anthropic's recommended fallback model. */
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

export type Reasoner = (input: ScrapeArtifact, inputHash: string, spec: TaskSpec) => Promise<AnalysisArtifact>;

export interface LlmReasonerOptions {
  apiKey: string;
  model?: string;
  /** Override the API base URL (tests point this at a local mock). */
  baseURL?: string;
  /** Per-attempt timeout, milliseconds. */
  timeoutMs?: number;
  /** Retries of timeouts, connection errors, 408/409/429 and 5xx. */
  maxRetries?: number;
  log?: (msg: string) => void;
}

/** Why the LLM could not be used for an artifact. `kind` is stable; `message` is for humans. */
export class ReasonerError extends Error {
  readonly kind: 'refusal' | 'truncated' | 'malformed_output' | 'timeout' | 'connection' | 'authentication' | 'rate_limit' | 'bad_request' | 'api_error';
  constructor(kind: ReasonerError['kind'], message: string) {
    super(message);
    this.name = 'ReasonerError';
    this.kind = kind;
  }
}

interface Interpretation {
  finding: string;
  observations: string[];
}

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    finding: { type: 'string', description: 'One or two sentences answering the question from the data.' },
    observations: { type: 'array', items: { type: 'string' }, description: 'Up to four further points the data supports.' },
  },
  required: ['finding', 'observations'],
  additionalProperties: false,
} as const;

const SYSTEM = [
  'You are the reasoning member of a small team of software agents producing a report on Stellar network activity.',
  'Another agent scraped a sample of recent ledgers; you are given those records, summary statistics already computed from them, and the question the report must answer.',
  'Answer the question from this data alone. The sample is small, so say what it shows without generalising beyond it, and do not restate the statistics table, which the report prints separately.',
  'Use the provided statistics for any figure you quote rather than recomputing them.',
].join(' ');

const MAX_FINDING_CHARS = 1200;
const MAX_OBSERVATIONS = 4;

/** Validate what the model returned. Structured outputs constrain the shape; this guards the content. */
export function parseInterpretation(text: string): Interpretation {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ReasonerError('malformed_output', 'the model did not return JSON');
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new ReasonerError('malformed_output', 'the model returned JSON that is not an object');
  const { finding, observations } = raw as Record<string, unknown>;
  if (typeof finding !== 'string' || finding.trim() === '') throw new ReasonerError('malformed_output', 'the model returned no finding');
  if (finding.length > MAX_FINDING_CHARS) throw new ReasonerError('malformed_output', `the finding is longer than ${MAX_FINDING_CHARS} characters`);
  if (!Array.isArray(observations) || observations.some((o) => typeof o !== 'string' || o.trim() === '')) {
    throw new ReasonerError('malformed_output', 'the model returned observations that are not a list of strings');
  }
  return { finding: finding.trim(), observations: (observations as string[]).slice(0, MAX_OBSERVATIONS).map((o) => o.trim()) };
}

export class LlmReasoner {
  readonly model: string;
  readonly #client: Anthropic;
  readonly #timeoutMs: number;

  constructor(opts: LlmReasonerOptions) {
    this.model = opts.model ?? DEFAULT_REASONER_MODEL;
    this.#timeoutMs = opts.timeoutMs ?? 120_000;
    this.#client = new Anthropic({ apiKey: opts.apiKey, baseURL: opts.baseURL, maxRetries: opts.maxRetries ?? 2 });
  }

  /** Analyse the scraped records with Claude. Throws `ReasonerError` if no usable answer came back. */
  async analyse(input: ScrapeArtifact, inputHash: string, spec: TaskSpec): Promise<AnalysisArtifact> {
    // The figures: computed here, never by the model.
    const stats = analyse(input, inputHash, spec);
    const { finding: _template, reasoning: _deterministic, ...statistics } = stats;

    let response: Anthropic.Beta.BetaMessage;
    try {
      response = await this.#client.beta.messages.create(
        {
          model: this.model,
          max_tokens: 16000,
          betas: [FALLBACK_BETA],
          fallbacks: 'default',
          thinking: { type: 'adaptive' },
          output_config: { effort: 'medium', format: { type: 'json_schema', schema: OUTPUT_SCHEMA } },
          system: SYSTEM,
          messages: [
            {
              role: 'user',
              content: [
                `Question: ${stats.question}`,
                '',
                'Statistics computed from the sample:',
                JSON.stringify(statistics, null, 2),
                '',
                `Scraped ledger records (source: ${input.source}, fetched ${input.fetched_at}):`,
                JSON.stringify(input.records, null, 2),
              ].join('\n'),
            },
          ],
        },
        { timeout: this.#timeoutMs },
      );
    } catch (err) {
      // Most specific first; `APIConnectionError` is a subclass of `APIError` in this SDK.
      if (err instanceof Anthropic.APIConnectionTimeoutError) throw new ReasonerError('timeout', `no response within ${this.#timeoutMs} ms`);
      if (err instanceof Anthropic.APIConnectionError) throw new ReasonerError('connection', err.message);
      if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
        throw new ReasonerError('authentication', `the API rejected the credentials (HTTP ${err.status})`);
      }
      if (err instanceof Anthropic.RateLimitError) throw new ReasonerError('rate_limit', 'rate limited after retries');
      if (err instanceof Anthropic.BadRequestError) throw new ReasonerError('bad_request', err.message);
      if (err instanceof Anthropic.APIError) throw new ReasonerError('api_error', `HTTP ${err.status ?? '?'}: ${err.message}`);
      throw err;
    }

    // A refusal arrives as a successful response: check before reading content.
    if (response.stop_reason === 'refusal') {
      throw new ReasonerError('refusal', `the model declined the request (category: ${response.stop_details?.category ?? 'unspecified'})`);
    }
    if (response.stop_reason === 'max_tokens') throw new ReasonerError('truncated', 'the response was cut off at max_tokens');
    const text = response.content.find((block) => block.type === 'text');
    if (!text) throw new ReasonerError('malformed_output', 'the response contains no text block');
    const interpretation = parseInterpretation(text.text);

    return {
      ...stats,
      finding: interpretation.finding,
      observations: interpretation.observations,
      reasoning: {
        engine: 'llm',
        provider: 'anthropic',
        model: response.model,
        requested_model: this.model,
        message_id: response.id,
        usage: { input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens },
      },
    };
  }
}

/**
 * The reasoner a specialist should use, chosen from the environment:
 * `ANTHROPIC_API_KEY` selects the LLM engine (`MUSTER_REASONER_MODEL` and
 * `MUSTER_REASONER_TIMEOUT_MS` tune it); without a key the deterministic
 * engine is used and no request is ever made.
 */
export function createReasoner(
  env: Record<string, string | undefined> = process.env,
  overrides: Partial<LlmReasonerOptions> = {},
): { engine: 'llm' | 'deterministic'; model: string | null; reason: Reasoner } {
  const log = overrides.log ?? (() => undefined);
  const apiKey = overrides.apiKey ?? env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return { engine: 'deterministic', model: null, reason: async (input, inputHash, spec) => analyse(input, inputHash, spec) };
  }
  const timeout = Number(env.MUSTER_REASONER_TIMEOUT_MS);
  const llm = new LlmReasoner({
    model: env.MUSTER_REASONER_MODEL || undefined,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : undefined,
    ...overrides,
    apiKey,
  });
  return {
    engine: 'llm',
    model: llm.model,
    reason: async (input, inputHash, spec) => {
      try {
        const artifact = await llm.analyse(input, inputHash, spec);
        if (artifact.reasoning.engine === 'llm') log(`reasoning produced by ${artifact.reasoning.model} (message ${artifact.reasoning.message_id})`);
        return artifact;
      } catch (err) {
        if (!(err instanceof ReasonerError)) throw err;
        // Deliver anyway, with the deterministic finding and an honest label.
        const reason = `${err.kind}: ${err.message}`;
        log(`LLM reasoning unavailable (${reason}); delivering the deterministic analysis, labelled as such`);
        return { ...analyse(input, inputHash, spec), reasoning: { engine: 'deterministic', llm_fallback_reason: reason } };
      }
    },
  };
}
