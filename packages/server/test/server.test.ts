/**
 * Server tests that need no network: the projections, the read API, SEP-10
 * auth and webhook signing, all on an in-memory PGlite database. The parts
 * that build transactions need a live chain and are covered by `pnpm e2e`.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, mock, test } from 'node:test';
import { Account, Keypair, MuxedAccount, Networks, TransactionBuilder } from '@stellar/stellar-sdk';
import { Muster, type AccountSigners, type Deployment } from '@muster/sdk';
import {
  applyEvent,
  Auth,
  AuthError,
  buildRouter,
  ChallengeError,
  openDb,
  verifySignature,
  Webhooks,
  WEBHOOK_EVENT_TYPES,
  type ChainEvent,
  type Db,
  type WebhookEvent,
} from '../src/index.ts';
import { sign } from '../src/webhooks.ts';

const C = 'CDE3K4COIAGWNNJQQLL26SYI3KBJF5FUDHXG5FA6GYDJCG7T5V7FIWZH';
const requester = Keypair.random();
const [scraper, reasoner, ghost] = [Keypair.random().publicKey(), Keypair.random().publicKey(), Keypair.random().publicKey()];
const deployment: Deployment = {
  network: 'testnet',
  rpcUrl: 'http://127.0.0.1:1',
  networkPassphrase: Networks.TESTNET,
  taskBoard: C,
  bidRegistry: C,
  coalitionEscrow: C,
  coalitionLifecycle: C,
  reputationBridge: C,
  asset: { contractId: C, code: 'MUSDC', issuer: requester.publicKey(), decimals: 7 },
  admin: requester.publicKey(),
  pauser: requester.publicKey(),
  arbiter: requester.publicKey(),
  startLedger: 1,
  params: {},
  deployedAt: '2026-01-01T00:00:00Z',
};

let db: Db;
let webhooks: Webhooks;
let auth: Auth;
let base: string;
let close: () => Promise<void>;
const emitted: WebhookEvent[] = [];

/**
 * The ledger as the auth server sees it: account -> signers and thresholds.
 * An account that is not in the map does not exist. Accounts used by the
 * other tests are ordinary single-key accounts.
 */
const ledger = new Map<string, AccountSigners>();
const singleKey = (account: string): AccountSigners => ({ thresholds: { low: 0, med: 0, high: 0 }, signers: [{ key: account, weight: 1 }] });
/** client domain -> SIGNING_KEY published in its stellar.toml */
const clientDomains = new Map<string, string>();
const authConfig = () => ({
  serverKey: Keypair.random(),
  networkPassphrase: Networks.TESTNET,
  homeDomains: ['muster.test', 'partner.test'],
  webAuthDomain: 'auth.muster.test',
  webAuthEndpoint: 'https://auth.muster.test/auth',
  jwtSecret: 'x'.repeat(48),
  loadSigners: async (account: string): Promise<AccountSigners | null> => ledger.get(account) ?? null,
  loadClientDomainKey: async (domain: string) => {
    const key = clientDomains.get(domain);
    if (!key) throw new Error('no stellar.toml');
    return key;
  },
});

let seq = 0;
const T0 = 1_800_000_000;
function ev(topic: string, topics: unknown[], data: Record<string, any>): ChainEvent {
  seq++;
  return {
    id: `${String(1000 + seq).padStart(10, '0')}-0000000001`,
    ledger: 1000 + seq,
    txHash: `tx${seq}`,
    contract: C,
    topic,
    topics,
    data,
    closedAt: new Date((T0 + seq * 5) * 1000),
  };
}
async function apply(e: ChainEvent): Promise<WebhookEvent[] | null> {
  const out = await db.tx((q) => applyEvent(q, e));
  if (out) emitted.push(...out);
  return out;
}

before(async () => {
  db = await openDb({ url: process.env.TEST_DATABASE_URL });
  if (db.kind === 'postgres') {
    // A server database outlives the run; start from an empty schema.
    await db.query('DROP SCHEMA public CASCADE');
    await db.query('CREATE SCHEMA public');
    await db.close();
    db = await openDb({ url: process.env.TEST_DATABASE_URL });
  }
  webhooks = new Webhooks(db);
  ledger.set(requester.publicKey(), singleKey(requester.publicKey()));
  auth = new Auth(authConfig());
  const router = buildRouter({ db, deployment, muster: new Muster(deployment), auth, webhooks });
  const server = await router.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = async () => {
    await webhooks.stop();
    await new Promise<void>((r) => server.close(() => r()));
    await db.close();
  };
});
after(() => close());

const get = async (path: string) => {
  const res = await fetch(base + path);
  return { status: res.status, body: (await res.json()) as any };
};

/** Sign a challenge with the given keys and return the signed XDR. */
function signChallenge(ch: { transaction: string; network_passphrase: string }, ...signers: Keypair[]): string {
  const tx = TransactionBuilder.fromXDR(ch.transaction, ch.network_passphrase);
  for (const kp of signers) tx.sign(kp);
  return tx.toXDR();
}

/** The SEP-10 round trip over HTTP for `account`, signed by `signers`. */
async function exchange(account: string, signers: Keypair[], query = ''): Promise<{ status: number; body: any }> {
  const ch = await get(`/auth?account=${account}${query}`);
  if (ch.status !== 200) return ch;
  const res = await fetch(`${base}/auth`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ transaction: signChallenge(ch.body, ...signers) }),
  });
  return { status: res.status, body: await res.json() };
}

async function token(kp: Keypair): Promise<string> {
  const res = await exchange(kp.publicKey(), [kp]);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.token;
}

const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString());

test('the full event stream of a coalition projects into the PRD data model', async () => {
  const h = (n: number) => Buffer.alloc(32, n);
  await apply(
    ev('task_posted', [7n], {
      requester: requester.publicKey(), spec_hash: h(1), bounty: 1000n, bounty_asset: C,
      bid_closes_at: BigInt(T0 + 60), reveal_closes_at: BigInt(T0 + 120), bid_bond: 10n, min_reputation: null, fast_path: false,
      selection: ['PriceReputationWeighted', 150],
      subtasks: [
        { label: 'scrape', spec_hash: h(2), weight_bps: 4000 },
        { label: 'reason', spec_hash: h(3), weight_bps: 6000 },
      ],
    }),
  );
  await apply(ev('bid_committed', [7n, 1n], { subtask_id: 0n, bidder: scraper, commitment: h(4), reputation_at_bid: 20, bond: 10n }));
  await apply(ev('bid_committed', [7n, 2n], { subtask_id: 1n, bidder: reasoner, commitment: h(5), reputation_at_bid: 0, bond: 10n }));
  await apply(ev('bid_committed', [7n, 3n], { subtask_id: 1n, bidder: ghost, commitment: h(6), reputation_at_bid: 0, bond: 10n }));
  let t = (await get('/v1/tasks/7')).body;
  assert.equal(t.status, 'open');
  assert.deepEqual(t.selection, { rule: 'price_reputation_weighted', weight_hundredths: 150, verified_on_chain: true });
  assert.equal(t.bids.length, 3);
  assert.ok(t.bids.every((b: any) => b.revealed_price === null && b.status === 'committed'), 'prices are sealed until revealed');

  assert.equal((await apply(ev('bid_window_closed', [7n], { reveal_closes_at: BigInt(T0 + 120) })))![0]!.type, 'task.bid_window_closed');
  await apply(ev('bid_revealed', [7n, 1n], { bidder: scraper, price: 300n, eta_secs: 60n }));
  await apply(ev('bid_revealed', [7n, 2n], { bidder: reasoner, price: 500n, eta_secs: 90n }));
  await apply(ev('bid_voided', [7n, 3n], { bidder: ghost, bond_forfeited: 10n, bond_returned: 0n }));
  await apply(ev('bids_settled', [7n], { selected: [1n, 2n], rejected: [] }));
  await apply(
    ev('task_awarded', [7n], {
      awarded_amount: 800n,
      awards: [
        { subtask_id: 0n, bid_id: 1n, bidder: scraper, price: 300n, eta_secs: 60n },
        { subtask_id: 1n, bid_id: 2n, bidder: reasoner, price: 500n, eta_secs: 90n },
      ],
    }),
  );
  // A first funding commits the reasoner to less than it bid: the coalition
  // is only forming, the reasoner declines, and the deposit goes back.
  const fundedFlat = await apply(
    ev('coalition_funded', [2n, 7n], {
      requester: requester.publicKey(), asset: C, split_method: ['Flat'], funded_amount: 800n,
      arbiter: requester.publicKey(), auto_release_secs: 30n, dispute_expiry_secs: 600n,
      status: ['Forming'], accept_deadline: BigInt(T0 + 400),
      members: [
        { agent: scraper, subtask_id: 0n, share_bps: 5000, amount: 400n, bid_price: 300n, accepted: true },
        { agent: reasoner, subtask_id: 1n, share_bps: 5000, amount: 400n, bid_price: 500n, accepted: false },
      ],
    }),
  );
  assert.deepEqual(
    [fundedFlat![0]!.payload.status, (fundedFlat![0]!.payload.members as any[]).map((m) => m.accepted)],
    ['forming', [true, false]],
  );
  let forming = (await get('/v1/coalitions/2')).body;
  assert.equal(forming.status, 'forming');
  assert.equal(forming.accept_deadline, new Date((T0 + 400) * 1000).toISOString());
  assert.equal(forming.formed_at, null);
  assert.deepEqual(forming.members.map((m: any) => [m.committed_amount, m.bid_price, m.accepted]), [['400', '300', true], ['400', '500', false]]);
  assert.equal((await get('/v1/tasks/7')).body.status, 'awarded', 'a forming coalition does not start the task');
  await apply(ev('coalition_status_changed', [2n], { status: ['Aborted'] }));
  await apply(ev('coalition_aborted', [2n, 7n], { refunded: 800n, declined_by: reasoner }));
  forming = (await get('/v1/coalitions/2')).body;
  assert.equal(forming.status, 'aborted');
  assert.equal((await get('/v1/coalitions?status=aborted')).body.coalitions.length, 1);

  // The requester funds again: the scraper is at its bid, the reasoner
  // slightly below it and accepts, which forms the coalition.
  await apply(
    ev('coalition_funded', [3n, 7n], {
      requester: requester.publicKey(), asset: C, split_method: ['ShapleyPrecommit', h(9)], funded_amount: 800n,
      arbiter: requester.publicKey(), auto_release_secs: 30n, dispute_expiry_secs: 600n,
      status: ['Forming'], accept_deadline: BigInt(T0 + 900),
      members: [
        { agent: scraper, subtask_id: 0n, share_bps: 3750, amount: 300n, bid_price: 300n, accepted: true },
        { agent: reasoner, subtask_id: 1n, share_bps: 6250, amount: 500n, bid_price: 510n, accepted: false },
      ],
    }),
  );
  const accepted = ev('split_accepted', [3n, 1n], { agent: reasoner, amount: 500n, bid_price: 510n, formed: true });
  await apply(accepted);
  await apply(ev('coalition_status_changed', [3n], { status: ['Funded'] }));
  await apply(ev('task_status_changed', [7n], { status: ['Executing'], coalition_id: 3n }));
  const formed = (await get('/v1/coalitions/3')).body;
  assert.equal(formed.status, 'funded');
  assert.equal(formed.formed_at, accepted.closedAt.toISOString());
  assert.deepEqual(formed.members.map((m: any) => m.accepted), [true, true]);
  await apply(ev('milestone_submitted', [3n, 0n], { agent: scraper, evidence: h(7), auto_release_at: BigInt(T0 + 500) }));
  await apply(ev('coalition_status_changed', [3n], { status: ['Executing'] }));
  const confirmed = ev('milestone_confirmed', [3n, 0n], { agent: scraper, amount: 300n, auto_released: false });
  await apply(confirmed);
  await apply(ev('attested', [scraper, 3n], { attestation_id: 1n, outcome: ['Delivered'], attestor: C, score: 20, external: true }));
  await apply(ev('milestone_submitted', [3n, 1n], { agent: reasoner, evidence: null, auto_release_at: BigInt(T0 + 600) }));
  await db.query(`INSERT INTO dispute_reason VALUES ('3', 1, $1, 'late and wrong')`, [requester.publicKey()]);
  await apply(
    ev('milestone_disputed', [3n, 1n], { dispute_id: 1n, member: reasoner, raised_by: requester.publicKey(), bond: 50n, expires_at: BigInt(T0 + 900) }),
  );
  await apply(ev('coalition_status_changed', [3n], { status: ['Disputed'] }));
  await apply(ev('task_status_changed', [7n], { status: ['Disputed'], coalition_id: 3n }));

  let c = (await get('/v1/coalitions/3')).body;
  assert.equal(c.status, 'disputed');
  assert.equal(c.split_method, 'shapley_precommit');
  assert.equal(c.split_commitment, '09'.repeat(32));
  assert.deepEqual(c.members.map((m: any) => m.milestone_status), ['paid', 'disputed']);
  assert.equal(c.members[0].paid_tx_hash, confirmed.txHash);
  assert.equal(c.members[0].evidence_hash, '07'.repeat(32));
  assert.equal(c.disputes[0].reason, 'late and wrong');
  assert.equal(c.disputes[0].status, 'open');
  assert.equal((await get('/v1/tasks/7')).body.status, 'disputed');

  await apply(
    ev('dispute_closed', [3n, 1n], { dispute_id: 1n, status: ['ResolvedSplit'], member: reasoner, to_member: 300n, to_requester: 200n, milestone_status: ['Paid'] }),
  );
  await apply(ev('attested', [reasoner, 3n], { attestation_id: 2n, outcome: ['Disputed'], attestor: C, score: 5, external: false }));
  await apply(ev('coalition_status_changed', [3n], { status: ['Complete'] }));
  await apply(ev('task_status_changed', [7n], { status: ['Complete'], coalition_id: 3n }));
  await apply(ev('coalition_dissolved', [3n, 7n], { released: 600n, refunded: 200n }));

  c = (await get('/v1/coalitions/3')).body;
  assert.equal(c.status, 'dissolved');
  assert.equal(c.members[1].paid_amount, '300');
  assert.equal(c.members[1].milestone_status, 'paid');
  assert.equal(c.disputes[0].status, 'resolved_split');
  t = (await get('/v1/tasks/7')).body;
  assert.equal(t.status, 'complete');
  assert.equal(t.awarded_amount, '800');
  assert.deepEqual(t.bids.map((b: any) => b.status), ['selected', 'selected', 'void']);
  assert.deepEqual(t.award.winning_bid_ids, ['1', '2']);
  assert.equal(t.coalition.contract_escrow_id, '3', 'the live coalition, not the aborted one');
  assert.equal(t.subtasks[1].label, 'reason');

  // Addressable by uuid as well as by on-chain id; listable with filters.
  assert.equal((await get(`/v1/tasks/${t.id}`)).body.contract_task_id, '7');
  assert.equal((await get('/v1/tasks?status=complete')).body.tasks.length, 1);
  assert.equal((await get('/v1/tasks?status=open')).body.tasks.length, 0);
  assert.equal((await get(`/v1/coalitions?member=${reasoner}`)).body.coalitions.length, 2);
  assert.equal((await get(`/v1/coalitions?member=${ghost}`)).body.coalitions.length, 0);

  const att = await db.query('SELECT agent_account, outcome, external_8004, score_after FROM reputation_attestation ORDER BY contract_attestation_id');
  assert.deepEqual(att.map((a) => [a.outcome, a.external_8004, a.score_after]), [['delivered', true, 20], ['disputed', false, 5]]);

  // All six webhook event types were produced, each stamped with its transaction.
  assert.deepEqual([...new Set(emitted.map((e) => e.type))].sort(), [...WEBHOOK_EVENT_TYPES].sort());
  assert.ok(emitted.every((e) => typeof e.payload.tx_hash === 'string' && typeof e.payload.ledger === 'number'));
});

test('execution attestations: required on the task, flagged on bids, milestones and reputation', async () => {
  const h = (n: number) => Buffer.alloc(32, n);
  const verifier = 'CBXQ6FQXE7O5AUBVX2D2IKPQVN5VSTLEZBWEQX2ASQHQO4G3BAK6ZZOA';
  await apply(
    ev('task_posted', [21n], {
      requester: requester.publicKey(), spec_hash: h(31), bounty: 900n, bounty_asset: C,
      bid_closes_at: BigInt(T0 + 60), reveal_closes_at: BigInt(T0 + 120), bid_bond: 10n, min_reputation: null, fast_path: false,
      selection: ['PriceOnly'],
      attestation: ['Required', { verifier, workload_tag: 'reason' }],
      subtasks: [{ label: 'reason', spec_hash: h(32), weight_bps: 10000 }],
    }),
  );
  await apply(ev('bid_committed', [21n, 40n], { subtask_id: 0n, bidder: reasoner, commitment: h(33), reputation_at_bid: 0, bond: 10n, attested: true }));
  const task = (await get('/v1/tasks/21')).body;
  assert.deepEqual(task.required_attestation, {
    workload_tag: 'reason', verifier, simulated: true,
    scope: 'runs in a simulated enclave; proves which registered code signed the result; no hardware attestation yet',
  });
  assert.equal(task.bids[0].attested, true);
  assert.equal((await get('/v1/tasks?requester=' + requester.publicKey())).body.tasks.find((t: any) => t.contract_task_id === '21').required_attestation.workload_tag, 'reason');

  // Plain tasks say they require nothing.
  assert.equal((await get('/v1/tasks/7')).body.required_attestation, null);
  assert.equal((await get('/v1/tasks/7')).body.bids[0].attested, false);

  await apply(
    ev('coalition_funded', [9n, 21n], {
      requester: requester.publicKey(), asset: C, split_method: ['Flat'], funded_amount: 900n,
      arbiter: requester.publicKey(), auto_release_secs: 30n, dispute_expiry_secs: 600n, status: ['Funded'],
      members: [{ agent: reasoner, subtask_id: 0n, share_bps: 10000, amount: 900n, bid_price: 900n, accepted: true }],
    }),
  );
  const co = (await get('/v1/coalitions/9')).body;
  assert.equal(co.required_attestation.workload_tag, 'reason');
  assert.equal(co.members[0].attested, false);
  assert.equal((await get('/v1/coalitions?member=' + reasoner)).body.coalitions.find((c: any) => c.contract_escrow_id === '9').required_attestation.verifier, verifier);

  await apply(ev('milestone_submitted', [9n, 0n], { agent: reasoner, evidence: h(34), auto_release_at: BigInt(T0 + 900), attested: true }));
  assert.equal((await get('/v1/coalitions/9')).body.members[0].attested, true);
  await apply(ev('attested', [reasoner, 9n], { attestation_id: 7n, outcome: ['Delivered'], attestor: C, score: 20, external: false, verified: true }));
});

test('the attestation status route needs a wired verifier and a valid workload', async () => {
  assert.equal((await get(`/v1/agents/${reasoner}/attestation`)).status, 404);
  assert.equal((await get(`/v1/agents/${reasoner}/attestation?workload=bad-tag!&verifier=${C}`)).status, 400);
  assert.equal((await get(`/v1/agents/${reasoner}/attestation?verifier=nope`)).status, 400);
  assert.equal((await get('/v1/agents/nope/attestation')).status, 400);
});

test('ingestion is idempotent: replaying an event changes nothing', async () => {
  const count = async () => (await db.query('SELECT count(*)::int AS n FROM chain_event'))[0]!.n;
  const n = await count();
  const dup: ChainEvent = { ...ev('bid_revealed', [7n, 1n], { bidder: scraper, price: 1n, eta_secs: 1n }), id: '0000001005-0000000001' };
  assert.equal(await apply(dup), null);
  assert.equal(await count(), n);
  assert.equal((await get('/v1/tasks/7')).body.bids[0].revealed_price, '300');
  const events = (await get('/v1/events?topic=coalition_dissolved')).body.events;
  assert.equal(events.length, 1);
  assert.equal(events[0].data.released, '600');
});

test('SEP-10: a signed challenge yields a JWT; everything else is refused', async () => {
  const kp = Keypair.random();
  ledger.set(kp.publicKey(), singleKey(kp.publicKey()));
  const jwt = await token(kp);
  assert.equal(auth.verify(`Bearer ${jwt}`), kp.publicKey());
  const claims = claimsOf(jwt);
  assert.equal(claims.iss, 'https://auth.muster.test/auth');
  assert.equal(claims.sub, kp.publicKey());
  assert.equal(claims.home_domain, 'muster.test');
  assert.match(claims.jti, /^[0-9a-f]{64}$/);
  assert.ok(claims.exp - claims.iat === 3600 && Math.abs(claims.iat - Date.now() / 1000) < 60);

  // The challenge itself is what the specification describes.
  const ch = (await get(`/auth?account=${kp.publicKey()}`)).body;
  assert.equal(ch.network_passphrase, Networks.TESTNET);
  const tx = TransactionBuilder.fromXDR(ch.transaction, ch.network_passphrase) as any;
  assert.equal(tx.sequence, '0', 'sequence number 0: the challenge can never be submitted');
  assert.equal(tx.source, auth.serverAccount);
  assert.equal(Number(tx.timeBounds.maxTime) - Number(tx.timeBounds.minTime), 900);
  assert.deepEqual(tx.operations.map((o: any) => [o.type, o.name, o.source]), [
    ['manageData', 'muster.test auth', kp.publicKey()],
    ['manageData', 'web_auth_domain', auth.serverAccount],
  ]);
  assert.equal(Buffer.from(tx.operations[0].value).length, 64, '48 random bytes, base64-encoded');
  assert.equal(Buffer.from(tx.operations[1].value).toString(), 'auth.muster.test');

  // Unsigned challenge, challenge signed by someone else, tampered token, no token.
  await assert.rejects(auth.token(ch.transaction), ChallengeError);
  await assert.rejects(auth.token(signChallenge(ch, Keypair.random())), ChallengeError);
  // The right key plus a signature that belongs to nobody: unrecognised signatures are refused.
  await assert.rejects(auth.token(signChallenge(ch, kp, Keypair.random())), /unrecognized signatures/);
  const [head, payload, sig] = jwt.split('.') as [string, string, string];
  const other = Buffer.from(JSON.stringify({ ...claims, sub: Keypair.random().publicKey() })).toString('base64url');
  assert.throws(() => auth.verify(`Bearer ${head}.${other}.${sig}`), /bad token signature/);
  assert.throws(() => auth.verify(`Bearer ${head}.${payload}.${sig.slice(0, -2)}xx`), AuthError);
  assert.throws(() => auth.verify(undefined), /missing or malformed/);
  // Invalid requests are 400s with an `error` member, as the specification asks.
  const bad = await get('/auth?account=nope');
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /must be a Stellar account/);
  assert.equal((await get('/auth')).status, 400);

  // A signed challenge buys one token, not a supply of them.
  const once = signChallenge(ch, kp);
  await auth.token(once);
  await assert.rejects(auth.token(once), /already been exchanged/);

  // A token minted by another server (same secret, same account) is not accepted here.
  const elsewhere = new Auth({ ...authConfig(), webAuthDomain: 'other.test', webAuthEndpoint: 'https://other.test/auth' });
  const foreign = await elsewhere.token(signChallenge(await elsewhere.challenge({ account: kp.publicKey() }), kp));
  assert.throws(() => auth.verify(`Bearer ${foreign.token}`), /another server/);
  // Nor is a challenge another server issued, even signed by the right key.
  await assert.rejects(auth.token(signChallenge(await elsewhere.challenge({ account: kp.publicKey() }), kp)), ChallengeError);

  // The token endpoint also takes the form encoding SEP-10 allows.
  const form = await fetch(`${base}/auth`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ transaction: signChallenge((await get(`/auth?account=${kp.publicKey()}`)).body, kp) }),
  });
  assert.equal(form.status, 200);
  assert.equal(auth.verify(`Bearer ${((await form.json()) as any).token}`), kp.publicKey());
  // The pre-existing /v1/auth/* paths still answer.
  const legacy = (await get(`/v1/auth/challenge?account=${kp.publicKey()}`)).body;
  const viaLegacy = await fetch(`${base}/v1/auth/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ transaction: signChallenge(legacy, kp) }) });
  assert.equal(viaLegacy.status, 200);
});

test('SEP-10: signatures are checked against the account\'s real signers and thresholds', async () => {
  // A 2-of-3 account whose master key has been disabled (how the arbiter and admin roles are run).
  const master = Keypair.random();
  const [s1, s2, s3] = [Keypair.random(), Keypair.random(), Keypair.random()];
  const account = master.publicKey();
  ledger.set(account, {
    thresholds: { low: 2, med: 2, high: 2 },
    signers: [{ key: account, weight: 0 }, ...[s1, s2, s3].map((s) => ({ key: s.publicKey(), weight: 1 }))],
  });
  const reason = async (signers: Keypair[]) => (await exchange(account, signers)).body.error as string;

  assert.match(await reason([s1]), /signers with weight 1 do not meet threshold 2/);
  assert.match(await reason([master]), /None of the given signers match/, 'a master key of weight 0 has no authority');
  assert.match(await reason([master, s1]), /unrecognized signatures/, 'and cannot pad a short signature set');
  assert.match(await reason([s1, Keypair.random()]), /unrecognized signatures/);
  assert.match(await reason([s1, s1]), /unrecognized signatures|do not meet threshold/, 'one signer signing twice is still one signer');
  for (const pair of [[s1, s2], [s2, s3], [s3, s1], [s1, s2, s3]]) {
    const ok = await exchange(account, pair);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(auth.verify(`Bearer ${ok.body.token}`), account);
  }

  // A non-master signer with enough weight on its own authenticates the account...
  const [owner, delegate, weak] = [Keypair.random(), Keypair.random(), Keypair.random()];
  ledger.set(owner.publicKey(), {
    thresholds: { low: 1, med: 5, high: 10 },
    signers: [{ key: owner.publicKey(), weight: 10 }, { key: delegate.publicKey(), weight: 5 }, { key: weak.publicKey(), weight: 4 }],
  });
  assert.equal((await exchange(owner.publicKey(), [delegate])).status, 200);
  assert.equal((await exchange(owner.publicKey(), [owner])).status, 200);
  // ...and one below the medium threshold does not, though it is a signer.
  const short = await exchange(owner.publicKey(), [weak]);
  assert.equal(short.status, 400);
  assert.match(short.body.error, /weight 4 do not meet threshold 5/);
  // Which threshold applies is the server's choice; a stricter server wants the high one.
  const strict = new Auth({ ...authConfig(), threshold: 'high' as const });
  const ch = await strict.challenge({ account: owner.publicKey() });
  await assert.rejects(strict.token(signChallenge(ch, delegate)), /do not meet threshold 10/);
  assert.equal((await strict.token(signChallenge(await strict.challenge({ account: owner.publicKey() }), delegate, weak, owner))).account, owner.publicKey());

  // A key that was removed from the account no longer authenticates it,
  // and all-zero thresholds still need one real signer.
  const rotated = Keypair.random();
  const current = Keypair.random();
  ledger.set(rotated.publicKey(), { thresholds: { low: 0, med: 0, high: 0 }, signers: [{ key: rotated.publicKey(), weight: 0 }, { key: current.publicKey(), weight: 1 }] });
  assert.equal((await exchange(rotated.publicKey(), [rotated])).status, 400);
  assert.equal((await exchange(rotated.publicKey(), [current])).status, 200);
  ledger.set(rotated.publicKey(), { thresholds: { low: 0, med: 0, high: 0 }, signers: [{ key: rotated.publicKey(), weight: 0 }] });
  assert.match((await exchange(rotated.publicKey(), [rotated])).body.error, /no signer that can sign/);
});

test('SEP-10: an account that does not exist yet authenticates with its master key only', async () => {
  const fresh = Keypair.random();
  assert.equal(ledger.has(fresh.publicKey()), false);
  const ok = await exchange(fresh.publicKey(), [fresh]);
  assert.equal(ok.status, 200);
  assert.equal(auth.verify(`Bearer ${ok.body.token}`), fresh.publicKey());
  // Exactly one client signature, by the master key: nothing else can stand in for it.
  assert.equal((await exchange(fresh.publicKey(), [Keypair.random()])).status, 400);
  assert.match((await exchange(fresh.publicKey(), [fresh, Keypair.random()])).body.error, /unrecognized signatures/);
  assert.equal((await exchange(fresh.publicKey(), [])).status, 400);

  // If the ledger cannot be read, that is an error, not "the account does not exist".
  const down = new Auth({ ...authConfig(), loadSigners: async () => Promise.reject(new Error('RPC unreachable')) });
  const ch = await down.challenge({ account: fresh.publicKey() });
  await assert.rejects(down.token(signChallenge(ch, fresh)), /RPC unreachable/);
});

test('SEP-10: home domain, web auth domain, memo, muxed accounts and client domains', async () => {
  const kp = Keypair.random();
  const G = kp.publicKey();
  ledger.set(G, singleKey(G));

  // home_domain: one of the domains this server serves, bound into the challenge.
  const partner = await exchange(G, [kp], '&home_domain=partner.test');
  assert.equal(partner.status, 200);
  assert.equal(claimsOf(partner.body.token).home_domain, 'partner.test');
  const unknown = await get(`/auth?account=${G}&home_domain=evil.test`);
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error, /does not issue tokens for home domain "evil.test"/);
  // A challenge for a home domain or web auth domain this server does not serve is refused at the token step.
  const cfg = authConfig();
  const sameKey = new Auth({ ...cfg, homeDomains: ['evil.test'] });
  const twin = new Auth({ ...cfg, homeDomains: ['muster.test'] });
  await assert.rejects(twin.token(signChallenge(await sameKey.challenge({ account: G }), kp)), /does not match the expected home domain/);
  const otherWeb = new Auth({ ...cfg, webAuthDomain: 'phish.test' });
  await assert.rejects(twin.token(signChallenge(await otherWeb.challenge({ account: G }), kp)), /'web_auth_domain' operation value does not match auth.muster.test/);
  assert.throws(() => new Auth({ ...cfg, webAuthDomain: 'not a domain' }), /not a valid domain/);

  // memo: only an unsigned 64-bit integer, only with a G account; it qualifies the subject.
  const withMemo = await exchange(G, [kp], '&memo=18446744073709551615');
  assert.equal(withMemo.status, 200);
  assert.equal(claimsOf(withMemo.body.token).sub, `${G}:18446744073709551615`);
  assert.equal(auth.verify(`Bearer ${withMemo.body.token}`), G, 'the API still acts for the underlying account');
  for (const memo of ['abc', '-1', '18446744073709551616']) assert.equal((await get(`/auth?account=${G}&memo=${memo}`)).status, 400, memo);

  // Muxed account: signed by the underlying account's signers, subject is the M address.
  const M = new MuxedAccount(new Account(G, '0'), '42').accountId();
  const muxed = await exchange(M, [kp]);
  assert.equal(muxed.status, 200, JSON.stringify(muxed.body));
  assert.equal(claimsOf(muxed.body.token).sub, M);
  assert.equal(auth.verify(`Bearer ${muxed.body.token}`), G);
  assert.match((await get(`/auth?account=${M}&memo=7`)).body.error, /only permitted with a G/);

  // client_domain: the server looks up the domain's SIGNING_KEY, binds it
  // into the challenge, and requires that key's signature too.
  const wallet = Keypair.random();
  clientDomains.set('wallet.test', wallet.publicKey());
  const ch = (await get(`/auth?account=${G}&client_domain=wallet.test`)).body;
  const ops = (TransactionBuilder.fromXDR(ch.transaction, ch.network_passphrase) as any).operations;
  assert.deepEqual([ops[2].name, ops[2].source, Buffer.from(ops[2].value).toString()], ['client_domain', wallet.publicKey(), 'wallet.test']);
  await assert.rejects(auth.token(signChallenge(ch, kp)), /not signed by the source account of the 'client_domain'/);
  await assert.rejects(auth.token(signChallenge(ch, wallet)), ChallengeError, 'the wallet alone cannot speak for the account');
  const attributed = await auth.token(signChallenge(ch, kp, wallet));
  assert.equal(claimsOf(attributed.token).client_domain, 'wallet.test');
  assert.equal(claimsOf(await token(kp)).client_domain, undefined);
  assert.match((await get(`/auth?account=${G}&client_domain=unknown.test`)).body.error, /unable to fetch the SIGNING_KEY/);
  clientDomains.set('broken.test', 'not-a-key');
  assert.match((await get(`/auth?account=${G}&client_domain=broken.test`)).body.error, /does not publish a valid SIGNING_KEY/);
});

test('SEP-10: challenges expire, and stellar.toml advertises the endpoint and signing key', async () => {
  const res = await fetch(`${base}/.well-known/stellar.toml`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type')!, /^text\/plain/);
  assert.equal(res.headers.get('access-control-allow-origin'), '*', 'SEP-1 requires CORS on stellar.toml');
  const toml = Object.fromEntries([...(await res.text()).matchAll(/^(\w+) = "(.*)"$/gm)].map((m) => [m[1], m[2]]));
  assert.equal(toml.SIGNING_KEY, auth.serverAccount);
  assert.equal(toml.WEB_AUTH_ENDPOINT, 'https://auth.muster.test/auth');
  assert.equal(toml.NETWORK_PASSPHRASE, Networks.TESTNET);
  // The advertised key is the one that signs challenges.
  const kp = Keypair.random();
  const ch = await auth.challenge({ account: kp.publicKey() });
  const tx = TransactionBuilder.fromXDR(ch.transaction, ch.network_passphrase);
  assert.ok(Keypair.fromPublicKey(toml.SIGNING_KEY!).verify(tx.hash(), Buffer.from(tx.signatures[0]!.signature.value)));

  // Fifteen minutes (plus the SDK's five-minute grace for clock skew) later the same challenge is dead.
  const signed = signChallenge(ch, kp);
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 21 * 60 * 1000 });
  try {
    await assert.rejects(auth.token(signed), /expired/);
  } finally {
    mock.timers.reset();
  }
  assert.equal((await auth.token(signed)).account, kp.publicKey());
});

test('state-changing endpoints require authentication and validate their input', async () => {
  const post = async (path: string, body: unknown, jwt?: string) => {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(jwt ? { authorization: `Bearer ${jwt}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  for (const path of ['/v1/tasks', '/v1/tasks/7/bids', '/v1/tasks/7/award', '/v1/coalitions', '/v1/coalitions/3/milestones/0/confirm', '/v1/coalitions/3/milestones/0/dispute', '/v1/coalitions/3/members/1/accept', '/v1/coalitions/3/members/1/decline', '/v1/coalitions/3/abort', '/v1/webhooks', '/v1/transactions']) {
    assert.equal((await post(path, {})).status, 401, path);
  }
  const jwt = await token(requester);
  assert.match((await post('/v1/tasks', { bounty: '-5', bid_window_secs: 60, spec: {} }, jwt)).body.error, /"bounty"/);
  assert.match((await post('/v1/tasks', { bounty: '5', bid_window_secs: 60 }, jwt)).body.error, /spec/);
  assert.match(
    (await post('/v1/tasks', { bounty: '5', bid_window_secs: 60, spec: { a: 1 }, subtasks: [{ label: 'x', weight_bps: 9000 }] }, jwt)).body.error,
    /sum to 10000/,
  );
  // A rule that cannot be committed on-chain is refused before anything is built.
  const ruled = { bounty: '5', bid_window_secs: 60, spec: { a: 1 } };
  assert.match((await post('/v1/tasks', { ...ruled, selection_rule: 'cheapest-on-tuesdays' }, jwt)).body.error, /cannot be committed on-chain/);
  assert.match((await post('/v1/tasks', { ...ruled, selection_rule: 'price_reputation_weighted', selection_options: { weight: 0.125 } }, jwt)).body.error, /two decimals/);
  assert.match((await post('/v1/coalitions/3/members/1/accept', {}, jwt)).body.error, /"amount"/);
  assert.match((await post('/v1/tasks/7/bids', { commitment: 'abc' }, jwt)).body.error, /commitment/);
  assert.match((await post('/v1/tasks/7/award', { winning_bid_ids: ['nope'] }, jwt)).body.error, /bid id must be/);
  assert.match((await post('/v1/disputes/1/resolve', { outcome: 'burn' }, jwt)).body.error, /outcome/);
  assert.equal((await post('/v1/tasks/not-an-id/close', {}, jwt)).status, 400);
  assert.equal((await get('/v1/nope')).status, 404);
  assert.equal((await post('/health', {})).status, 405);
  const bad = await fetch(`${base}/v1/tasks`, { method: 'POST', headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' }, body: '{not json' });
  assert.equal(bad.status, 400);
  // Liveness endpoint reports the database flavour.
  const health = (await get('/health')).body;
  assert.equal(health.ok, true);
  assert.equal(health.database, process.env.TEST_DATABASE_URL ? 'postgres' : 'pglite');
});

test('webhooks are HMAC-signed, retried on failure, and filtered by subscription', async () => {
  const received: Array<{ headers: Record<string, any>; body: string }> = [];
  let failFirst = true;
  const sink = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (failFirst) {
        failFirst = false;
        res.writeHead(500).end();
        return;
      }
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((r) => sink.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(sink.address() as AddressInfo).port}/hook`;
  try {
    const jwt = await token(requester);
    const res = await fetch(`${base}/v1/webhooks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${jwt}` },
      body: JSON.stringify({ url, events: ['coalition.funded'] }),
    });
    assert.equal(res.status, 201);
    const hook = (await res.json()) as any;
    assert.match(hook.secret, /^whsec_[0-9a-f]{48}$/);
    await assert.rejects(webhooks.register(requester.publicKey(), url, ['task.exploded']), /unknown event type/);
    await assert.rejects(webhooks.register(requester.publicKey(), 'ftp://x'), /http/);

    await webhooks.enqueue([
      { type: 'coalition.funded', payload: { contract_escrow_id: '3' } },
      { type: 'task.awarded', payload: { contract_task_id: '7' } }, // not subscribed
    ]);
    // First attempt gets a 500; force the retry instead of waiting out the backoff.
    for (let i = 0; i < 50 && received.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
      await db.query(`UPDATE webhook_delivery SET next_attempt_at = now() WHERE status = 'pending'`);
      await webhooks.flush();
    }
    assert.equal(received.length, 1);
    const d = received[0]!;
    assert.equal(d.headers['x-muster-event'], 'coalition.funded');
    assert.ok(verifySignature(hook.secret, d.headers['x-muster-timestamp'], d.body, d.headers['x-muster-signature']));
    // Wrong secret, altered body, or a stale timestamp all fail verification.
    assert.ok(!verifySignature('whsec_wrong', d.headers['x-muster-timestamp'], d.body, d.headers['x-muster-signature']));
    assert.ok(!verifySignature(hook.secret, d.headers['x-muster-timestamp'], `${d.body} `, d.headers['x-muster-signature']));
    const old = Math.floor(Date.now() / 1000) - 3600;
    assert.ok(!verifySignature(hook.secret, old, d.body, sign(hook.secret, old, d.body)));
    assert.deepEqual(JSON.parse(d.body).data, { contract_escrow_id: '3' });
    const rows = await db.query('SELECT status, attempts FROM webhook_delivery');
    assert.deepEqual(rows.map((r) => [r.status, r.attempts]), [['delivered', 2]]);

    const list = await (await fetch(`${base}/v1/webhooks`, { headers: { authorization: `Bearer ${jwt}` } })).json() as any;
    assert.equal(list.webhooks.length, 1);
    assert.equal(list.webhooks[0].secret, undefined, 'the secret is shown only at creation');
    const del = await fetch(`${base}/v1/webhooks/${hook.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${jwt}` } });
    assert.equal(del.status, 200);
  } finally {
    await new Promise<void>((r) => sink.close(() => r()));
  }
});
