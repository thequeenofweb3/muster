import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { hexOf, hexOrNull, isoOf, isoOrNull, openDb, splitStatements } from '../src/db.ts';
import { friendbot } from '../src/testnet.ts';
import {
  parseSignatureHeader,
  signLegacy,
  signWebhook,
  verifyLegacySignature,
  verifyWebhookSignature,
} from '../src/webhook-signature.ts';

test('db: schema runs on open and is idempotent; transactions commit and roll back', async () => {
  const schema = ['CREATE TABLE IF NOT EXISTS item (id int PRIMARY KEY, label text NOT NULL)'];
  const db = await openDb({ schema });
  assert.equal(db.kind, 'pglite');
  for (const statement of schema) await db.query(statement);

  await db.tx(async (q) => {
    await q.query('INSERT INTO item VALUES ($1, $2)', [1, 'kept']);
  });
  await assert.rejects(
    db.tx(async (q) => {
      await q.query('INSERT INTO item VALUES ($1, $2)', [2, 'rolled back']);
      throw new Error('abort');
    }),
    /abort/,
  );
  assert.deepEqual(await db.query('SELECT id, label FROM item ORDER BY id'), [{ id: 1, label: 'kept' }]);
  await db.close();
});

test('db: PGlite serialises plain queries against an open transaction', async () => {
  const db = await openDb({ schema: ['CREATE TABLE IF NOT EXISTS n (v int)'] });
  const order: string[] = [];
  const inTx = db.tx(async (q) => {
    await q.query('INSERT INTO n VALUES (1)');
    await new Promise((r) => setTimeout(r, 30));
    order.push('tx');
  });
  const outside = db.query('SELECT count(*)::int AS c FROM n').then((rows) => {
    order.push('query');
    return rows[0]!.c as number;
  });
  await inTx;
  assert.equal(await outside, 1, 'the query ran after the transaction committed');
  assert.deepEqual(order, ['tx', 'query']);
  await db.close();
});

test('db: statement splitting and column normalisation', () => {
  assert.deepEqual(splitStatements('-- c\nCREATE TABLE a (x int); -- trailing\n\nCREATE INDEX i ON a (x);\n'), [
    'CREATE TABLE a (x int)',
    'CREATE INDEX i ON a (x)',
  ]);
  assert.equal(hexOf(new Uint8Array([0, 255])), '00ff');
  assert.equal(hexOf(Buffer.from([1])), '01');
  assert.equal(hexOrNull(null), null);
  assert.throws(() => hexOf('00'), /bytea/);
  assert.equal(isoOf(new Date(0)), '1970-01-01T00:00:00.000Z');
  assert.equal(isoOf('1970-01-01T00:00:01Z'), '1970-01-01T00:00:01.000Z');
  assert.equal(isoOrNull(undefined), null);
});

test('webhook signatures: one format, checked against secret, body and time', () => {
  const now = 1_800_000_000;
  const header = signWebhook('whsec_secret_secret', '{"a":1}', now);
  assert.match(header, /^t=1800000000,v1=[0-9a-f]{64}$/);
  assert.deepEqual(parseSignatureHeader(header)?.t, now);
  assert.ok(verifyWebhookSignature('whsec_secret_secret', '{"a":1}', header, 300, now));
  assert.ok(verifyWebhookSignature('whsec_secret_secret', '{"a":1}', header, 300, now + 300));
  assert.ok(!verifyWebhookSignature('whsec_secret_secret', '{"a":1}', header, 300, now + 301), 'stale');
  assert.ok(!verifyWebhookSignature('whsec_wrong_secret!', '{"a":1}', header, 300, now), 'wrong secret');
  assert.ok(!verifyWebhookSignature('whsec_secret_secret', '{"a":2}', header, 300, now), 'altered body');
  assert.ok(!verifyWebhookSignature('whsec_secret_secret', '{"a":1}', undefined, 300, now));
  assert.ok(!verifyWebhookSignature('whsec_secret_secret', '{"a":1}', 'sha256=00', 300, now), 'malformed');
  assert.ok(!verifyWebhookSignature('whsec_secret_secret', '{"a":1}', header.replace(/v1=../, 'v1=zz'), 300, now));
  // A different timestamp inside the header breaks the MAC.
  assert.ok(!verifyWebhookSignature('whsec_secret_secret', '{"a":1}', header.replace(`t=${now}`, `t=${now + 1}`), 300, now));
});

test('webhook signatures: the previous Muster form is still verifiable, and only as itself', () => {
  const now = Date.now() / 1000;
  const t = Math.floor(now);
  const legacy = signLegacy('s', t, 'body');
  assert.match(legacy, /^sha256=[0-9a-f]{64}$/);
  assert.ok(verifyLegacySignature('s', t, 'body', legacy, 300, now));
  assert.ok(!verifyLegacySignature('s', t - 1000, 'body', signLegacy('s', t - 1000, 'body'), 300, now), 'stale');
  assert.ok(!verifyLegacySignature('s', t, 'body', signWebhook('s', 'body', t), 300, now), 'new form is not the legacy form');
  // Both forms sign the same "<t>.<body>" string, so they carry the same MAC.
  assert.equal(legacy.slice('sha256='.length), parseSignatureHeader(signWebhook('s', 'body', t))?.v1);
});

test('friendbot: funds, treats an existing account as funded, and reports a hard failure', async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const addr = new URL(req.url ?? '/', 'http://x').searchParams.get('addr') ?? '';
    seen.push(addr);
    if (addr === 'NEW') return void res.writeHead(200).end('{}');
    if (addr === 'OLD') return void res.writeHead(400).end('{"detail":"createAccountAlreadyExist (op_already_exists)"}');
    res.writeHead(500).end('down');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await friendbot('NEW', url);
    await friendbot('OLD', url);
    await assert.rejects(friendbot('BAD', url, 2), /could not fund BAD: 500 down/);
    assert.deepEqual(seen, ['NEW', 'OLD', 'BAD', 'BAD']);
  } finally {
    server.close();
  }
});

test('the server and the relay can share one database, in either order', async () => {
  const { SCHEMA: server } = await import('../../server/src/schema.ts');
  const { SCHEMA_SQL } = await import('../../../services/relay/src/schema.ts');
  const relay = splitStatements(SCHEMA_SQL);
  for (const order of [
    [server, relay],
    [relay, server],
  ]) {
    const db = await openDb({ schema: order.flat() });
    const tables = (await db.query<{ t: string }>("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public'")).map((r) => r.t);
    assert.ok(tables.includes('webhook_delivery') && tables.includes('relay_webhook_delivery'));
    // Each service's own webhook delivery table keeps its own columns.
    const cols = async (t: string) =>
      (await db.query<{ c: string }>('SELECT column_name AS c FROM information_schema.columns WHERE table_name = $1', [t])).map((r) => r.c);
    assert.ok((await cols('webhook_delivery')).includes('status'));
    assert.ok((await cols('relay_webhook_delivery')).includes('endpoint_id'));
    await db.close();
  }
});
