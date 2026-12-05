/**
 * The LLM reasoner against a local mock of the Messages API.
 *
 * No request leaves this machine and no real model is involved: these tests
 * pin what the reasoner sends and how it reacts to each kind of answer. The
 * live path (a real ANTHROPIC_API_KEY against api.anthropic.com) is not
 * exercised here or anywhere else in this repository.
 */
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { sha256Hex } from '@muster/sdk';
import { analyse, createReasoner, format, LlmReasoner, parseInterpretation, ReasonerError, type ScrapeArtifact } from '../src/index.ts';

const PORT = 4390;
const baseURL = `http://127.0.0.1:${PORT}`;

const scraped: ScrapeArtifact = {
  kind: 'scrape',
  source: 'https://example.test/ledgers',
  fetched_at: '2026-10-07T10:00:00.000Z',
  records: [
    { sequence: 101, closed_at: '2026-10-07T09:59:50Z', tx_count: 2, op_count: 2 },
    { sequence: 102, closed_at: '2026-10-07T09:59:55Z', tx_count: 9, op_count: 20 },
    { sequence: 103, closed_at: '2026-10-07T10:00:00Z', tx_count: 5, op_count: 12 },
  ],
};
const spec = { title: 'Report', question: 'How busy was the network?' };
const HASH = 'aa'.repeat(32);

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: any;
}
const seen: Seen[] = [];
/** What the mock answers; replaced per test. */
let respond: (res: ServerResponse, n: number) => void;

const message = (over: Record<string, unknown> = {}) => ({
  id: 'msg_mock_01',
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  content: [{ type: 'text', text: JSON.stringify({ finding: 'Three ledgers carried 16 transactions: light, bursty load.', observations: ['Ledger 102 carried more than half of them.'] }) }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 412, output_tokens: 57 },
  ...over,
});
const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', 'request-id': 'req_mock', ...headers });
  res.end(JSON.stringify(body));
};
const apiError = (type: string, msg: string) => ({ type: 'error', error: { type, message: msg } });

const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') });
    respond(res, seen.length);
  });
});
before(() => new Promise<void>((r) => server.listen(PORT, '127.0.0.1', () => r())));
after(() => new Promise<void>((r) => {
  server.closeAllConnections();
  server.close(() => r());
}));
beforeEach(() => {
  seen.length = 0;
  respond = (res) => json(res, 200, message());
});

const llm = (over: Record<string, unknown> = {}) => new LlmReasoner({ apiKey: 'sk-ant-test-key', baseURL, maxRetries: 0, timeoutMs: 5_000, ...over });

test('the request is a well-formed Messages API call for the current default model', async () => {
  await llm().analyse(scraped, HASH, spec);
  assert.equal(seen.length, 1);
  const { method, url, headers, body } = seen[0]!;
  assert.equal(method, 'POST');
  assert.equal(url.split('?')[0], '/v1/messages');
  assert.equal(headers['x-api-key'], 'sk-ant-test-key');
  assert.ok(headers['anthropic-version'], 'anthropic-version header is sent');
  assert.match(String(headers['anthropic-beta']), /server-side-fallback-2026-07-01/);
  assert.match(String(headers['content-type']), /application\/json/);

  assert.equal(body.model, 'claude-opus-5-5');
  assert.equal(body.max_tokens, 16000);
  assert.deepEqual(body.thinking, { type: 'adaptive' });
  assert.equal(body.fallbacks, 'default');
  assert.equal(body.output_config.effort, 'medium');
  assert.equal(body.output_config.format.type, 'json_schema');
  assert.deepEqual(body.output_config.format.schema.required, ['finding', 'observations']);
  assert.equal(body.output_config.format.schema.additionalProperties, false);
  // Parameters current models reject, and the deprecated spelling of structured outputs.
  for (const gone of ['temperature', 'top_p', 'top_k', 'output_format', 'betas']) assert.equal(body[gone], undefined, gone);
  assert.equal(body.thinking.budget_tokens, undefined);
  assert.equal(body.stream, undefined);

  assert.equal(typeof body.system, 'string');
  assert.equal(body.messages.length, 1, 'one user turn, no assistant prefill');
  assert.equal(body.messages[0].role, 'user');
  const prompt: string = body.messages[0].content;
  assert.match(prompt, /Question: How busy was the network\?/);
  // The whole scrape goes in: nothing is truncated or summarised away.
  for (const r of scraped.records) assert.ok(prompt.includes(`"sequence": ${r.sequence}`), `record ${r.sequence}`);
  assert.match(prompt, /"total_transactions": 16/);
  assert.ok(!prompt.includes('"finding"'), 'the deterministic template sentence is not fed to the model');
});

test('a good response becomes an artifact labelled as LLM output, with code-computed figures', async () => {
  const a = await llm().analyse(scraped, HASH, spec);
  const det = analyse(scraped, HASH, spec);
  assert.equal(a.finding, 'Three ledgers carried 16 transactions: light, bursty load.');
  assert.deepEqual(a.observations, ['Ledger 102 carried more than half of them.']);
  assert.deepEqual(a.reasoning, {
    engine: 'llm',
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    requested_model: 'claude-opus-5-5',
    message_id: 'msg_mock_01',
    usage: { input_tokens: 412, output_tokens: 57 },
  });
  // Every number is the one computed in code, whatever the model wrote.
  for (const k of ['ledgers', 'total_transactions', 'total_operations', 'mean_tx_per_ledger', 'mean_ops_per_tx', 'mean_close_interval_secs'] as const) {
    assert.equal(a[k], det[k], k);
  }
  assert.equal(a.based_on, HASH);
  assert.match(format(a, HASH, spec).markdown, /_Reasoning by claude-opus-5-5 \(LLM\); statistics computed in code\._/);
});

test('thinking blocks before the text are skipped, and a fallback model is reported as the one that answered', async () => {
  respond = (res) =>
    json(res, 200, message({ model: 'claude-opus-4-8', content: [{ type: 'thinking', thinking: '', signature: 'sig' }, ...message().content] }));
  const a = await llm().analyse(scraped, HASH, spec);
  assert.equal(a.reasoning.engine, 'llm');
  assert.equal(a.reasoning.engine === 'llm' && a.reasoning.model, 'claude-opus-4-8');
  assert.equal(a.reasoning.engine === 'llm' && a.reasoning.requested_model, 'claude-opus-5-5');
});

test('a refusal is detected from stop_reason before any content is read', async () => {
  respond = (res) => json(res, 200, message({ content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: 'declined' } }));
  await assert.rejects(llm().analyse(scraped, HASH, spec), (e: ReasonerError) => e.kind === 'refusal' && /cyber/.test(e.message));
});

test('truncated and malformed output is rejected, not delivered', async () => {
  const cases: Array<[Record<string, unknown>, ReasonerError['kind']]> = [
    [{ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"finding": "Three ledg' }] }, 'truncated'],
    [{ content: [{ type: 'text', text: 'Sure! Here is my analysis: the network was busy.' }] }, 'malformed_output'],
    [{ content: [{ type: 'text', text: '["finding"]' }] }, 'malformed_output'],
    [{ content: [{ type: 'text', text: '{"finding": "", "observations": []}' }] }, 'malformed_output'],
    [{ content: [{ type: 'text', text: '{"finding": "ok", "observations": "none"}' }] }, 'malformed_output'],
    [{ content: [{ type: 'text', text: '{"finding": "ok", "observations": [1, 2]}' }] }, 'malformed_output'],
    [{ content: [{ type: 'text', text: JSON.stringify({ finding: 'x'.repeat(1201), observations: [] }) }] }, 'malformed_output'],
    [{ content: [{ type: 'thinking', thinking: '', signature: 's' }] }, 'malformed_output'],
  ];
  for (const [over, kind] of cases) {
    respond = (res) => json(res, 200, message(over));
    await assert.rejects(llm().analyse(scraped, HASH, spec), (e: ReasonerError) => e instanceof ReasonerError && e.kind === kind, JSON.stringify(over).slice(0, 80));
  }
  assert.deepEqual(parseInterpretation('{"finding":" a ","observations":["1","2","3","4","5"]}'), { finding: 'a', observations: ['1', '2', '3', '4'] });
});

test('API errors are classified; transient ones are retried and permanent ones are not', async () => {
  // 529 overloaded twice, then success: two retries make it through.
  respond = (res, n) => (n < 3 ? json(res, 529, apiError('overloaded_error', 'Overloaded'), { 'retry-after-ms': '1' }) : json(res, 200, message()));
  assert.equal((await llm({ maxRetries: 2 }).analyse(scraped, HASH, spec)).reasoning.engine, 'llm');
  assert.equal(seen.length, 3);

  // Persistent 500: retried up to the limit, then reported.
  seen.length = 0;
  respond = (res) => json(res, 500, apiError('api_error', 'Internal server error'), { 'retry-after-ms': '1' });
  await assert.rejects(llm({ maxRetries: 2 }).analyse(scraped, HASH, spec), (e: ReasonerError) => e.kind === 'api_error' && /500/.test(e.message));
  assert.equal(seen.length, 3);

  // 429 after retries.
  seen.length = 0;
  respond = (res) => json(res, 429, apiError('rate_limit_error', 'Rate limited'), { 'retry-after-ms': '1' });
  await assert.rejects(llm({ maxRetries: 1 }).analyse(scraped, HASH, spec), (e: ReasonerError) => e.kind === 'rate_limit');
  assert.equal(seen.length, 2);

  // Bad credentials and bad requests are final: exactly one attempt each.
  for (const [status, type, kind] of [[401, 'authentication_error', 'authentication'], [403, 'permission_error', 'authentication'], [400, 'invalid_request_error', 'bad_request']] as const) {
    seen.length = 0;
    respond = (res) => json(res, status, apiError(type, 'nope'));
    await assert.rejects(llm({ maxRetries: 2 }).analyse(scraped, HASH, spec), (e: ReasonerError) => e.kind === kind, String(status));
    assert.equal(seen.length, 1, `${status} is not retried`);
  }
});

test('a server that does not answer in time is a timeout, and an unreachable one a connection error', async () => {
  respond = (res) => void setTimeout(() => json(res, 200, message()), 600);
  await assert.rejects(llm({ timeoutMs: 150 }).analyse(scraped, HASH, spec), (e: ReasonerError) => e.kind === 'timeout' && /150 ms/.test(e.message));
  // Every attempt is bounded by the same timeout.
  seen.length = 0;
  await assert.rejects(llm({ timeoutMs: 150, maxRetries: 1 }).analyse(scraped, HASH, spec), (e: ReasonerError) => e.kind === 'timeout');
  assert.equal(seen.length, 2);
  // Nothing listens on this port of the project's range.
  await assert.rejects(llm({ baseURL: 'http://127.0.0.1:4391' }).analyse(scraped, HASH, spec), (e: ReasonerError) => e.kind === 'connection');
});

test('engine selection: no key means the deterministic engine and no request at all', async () => {
  const logs: string[] = [];
  const det = createReasoner({}, { log: (m) => logs.push(m) });
  assert.deepEqual([det.engine, det.model], ['deterministic', null]);
  const a = await det.reason(scraped, HASH, spec);
  assert.deepEqual(a.reasoning, { engine: 'deterministic' });
  assert.equal(a.observations, undefined);
  assert.equal(seen.length, 0);
  assert.match(format(a, HASH, spec).markdown, /_Reasoning by a deterministic template, not an LLM\._/);
  // An empty key is no key.
  assert.equal(createReasoner({ ANTHROPIC_API_KEY: '' }).engine, 'deterministic');

  const withKey = createReasoner({ ANTHROPIC_API_KEY: 'sk-ant-test-key', MUSTER_REASONER_MODEL: 'claude-sonnet-5-5', MUSTER_REASONER_TIMEOUT_MS: '4000' }, { baseURL, maxRetries: 0, log: (m) => logs.push(m) });
  assert.deepEqual([withKey.engine, withKey.model], ['llm', 'claude-sonnet-5-5']);
  const b = await withKey.reason(scraped, HASH, spec);
  assert.equal(b.reasoning.engine, 'llm');
  assert.equal(seen[0]!.body.model, 'claude-sonnet-5-5');
  assert.match(logs.at(-1)!, /reasoning produced by claude-opus-5-5 \(message msg_mock_01\)/);
});

test('when the LLM cannot be used the agent still delivers, and never passes the template off as LLM output', async () => {
  const logs: string[] = [];
  const r = createReasoner({ ANTHROPIC_API_KEY: 'sk-ant-test-key' }, { baseURL, maxRetries: 0, timeoutMs: 2_000, log: (m) => logs.push(m) });
  const failures: Array<[() => void, RegExp]> = [
    [() => (respond = (res) => json(res, 200, message({ content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: null, explanation: null } }))), /^refusal: /],
    [() => (respond = (res) => json(res, 401, apiError('authentication_error', 'invalid x-api-key'))), /^authentication: /],
    [() => (respond = (res) => json(res, 200, message({ content: [{ type: 'text', text: 'not json' }] }))), /^malformed_output: /],
    [() => (respond = (res) => json(res, 500, apiError('api_error', 'boom'))), /^api_error: /],
  ];
  const det = analyse(scraped, HASH, spec);
  for (const [arrange, reason] of failures) {
    arrange();
    const a = await r.reason(scraped, HASH, spec);
    assert.equal(a.reasoning.engine, 'deterministic');
    assert.match((a.reasoning.engine === 'deterministic' && a.reasoning.llm_fallback_reason) || '', reason);
    assert.equal(a.finding, det.finding);
    assert.match(logs.at(-1)!, /delivering the deterministic analysis, labelled as such/);
    assert.match(format(a, HASH, spec).markdown, /not an LLM \(LLM unavailable: /);
    // The label is part of the content whose hash goes on-chain as evidence.
    assert.notEqual(sha256Hex(JSON.stringify(a)), sha256Hex(JSON.stringify(det)));
  }
});
