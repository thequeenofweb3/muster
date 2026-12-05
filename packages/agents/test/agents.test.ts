import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyse, fmt, format, parseAmount, parseArgs, scrape } from '../src/index.ts';

const horizonPage = {
  _embedded: {
    records: [
      { sequence: 103, closed_at: '2026-10-06T10:00:10Z', successful_transaction_count: 4, failed_transaction_count: 1, operation_count: 12 },
      { sequence: 101, closed_at: '2026-10-06T10:00:00Z', successful_transaction_count: 2, failed_transaction_count: 0, operation_count: 2 },
      { sequence: 102, closed_at: '2026-10-06T10:00:05Z', successful_transaction_count: 9, failed_transaction_count: 0, operation_count: 20 },
    ],
  },
};
const fakeFetch = (async () => new Response(JSON.stringify(horizonPage), { status: 200 })) as unknown as typeof fetch;

test('scrape -> analyse -> format pipeline produces a consistent report', async () => {
  const scraped = await scrape({ source: 'https://example.test/ledgers' }, fakeFetch);
  assert.equal(scraped.source, 'https://example.test/ledgers');
  assert.deepEqual(scraped.records.map((r) => r.sequence), [101, 102, 103]);
  assert.equal(scraped.records[2]!.tx_count, 5);

  const analysis = analyse(scraped, 'aa'.repeat(32), { question: 'Busy?' });
  assert.equal(analysis.total_transactions, 16);
  assert.equal(analysis.total_operations, 34);
  assert.equal(analysis.mean_tx_per_ledger, 5.333);
  assert.equal(analysis.mean_close_interval_secs, 5);
  assert.deepEqual(analysis.busiest_ledger, { sequence: 102, tx_count: 9 });
  assert.equal(analysis.based_on, 'aa'.repeat(32));
  assert.match(analysis.finding, /moderate load/);

  const report = format(analysis, 'bb'.repeat(32), { title: 'Report' });
  assert.match(report.markdown, /^# Report\n/);
  assert.match(report.markdown, /\| Transactions \| 16 \|/);
  assert.match(report.markdown, /Busiest ledger \| 102 \(9 tx\)/);
  assert.equal(report.based_on, 'bb'.repeat(32));
});

test('scrape fails loudly on an empty or broken source', async () => {
  const empty = (async () => new Response('{"_embedded":{"records":[]}}', { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(scrape({ source: 'https://example.test/x' }, empty), /no usable ledger records/);
});

test('amount helpers round-trip without floating point', () => {
  assert.equal(parseAmount('12.5'), 125_000_000n);
  assert.equal(parseAmount('0.0000001'), 1n);
  assert.equal(fmt(125_000_000n), '12.5');
  assert.equal(fmt(-1n), '-0.0000001');
  assert.equal(fmt(parseAmount('922337203685.4775807')), '922337203685.4775807');
  assert.throws(() => parseAmount('1.00000001'), /invalid amount/);
  assert.throws(() => parseAmount('-1'), /invalid amount/);
  assert.deepEqual(parseArgs(['task', '7', '--key', 'k', '--no-reveal', '--rule=manual']), {
    positional: ['task', '7'],
    flags: { key: 'k', 'no-reveal': 'true', rule: 'manual' },
  });
});
