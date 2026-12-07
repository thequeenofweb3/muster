/**
 * The console's read API: timelines, disputes, agents, the verifier registry
 * and the run export, answered from indexed events on an in-memory PGlite
 * database with no chain (the RPC URL points nowhere).
 */
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import { Muster, type Deployment } from '@muster/sdk';
import { applyEvent, Auth, buildRouter, eventFilters, openDb, Webhooks, type ChainEvent, type Db } from '../src/index.ts';

const C = 'CDE3K4COIAGWNNJQQLL26SYI3KBJF5FUDHXG5FA6GYDJCG7T5V7FIWZH';
const V = 'CBXQ6FQXE7O5AUBVX2D2IKPQVN5VSTLEZBWEQX2ASQHQO4G3BAK6ZZOA';
const requester = Keypair.random().publicKey();
const [reasoner, rival, outsider] = [Keypair.random().publicKey(), Keypair.random().publicKey(), Keypair.random().publicKey()];
const deployment: Deployment = {
  network: 'testnet',
  rpcUrl: 'http://127.0.0.1:1',
  networkPassphrase: Networks.TESTNET,
  taskBoard: C,
  bidRegistry: C,
  coalitionEscrow: C,
  coalitionLifecycle: C,
  reputationBridge: C,
  asset: { contractId: C, code: 'MUSDC', issuer: requester, decimals: 7 },
  admin: requester,
  pauser: requester,
  arbiter: requester,
  startLedger: 1,
  params: {},
  deployedAt: '2026-01-01T00:00:00Z',
  verifier: V,
  umbra: { verifier: V, timelockS: 60, demoTimelock: true, relay: requester, workloads: ['reason'], simulatedEnclaves: true },
};

let db: Db;
let base: string;
let close: () => Promise<void>;
let seq = 0;
const T0 = 1_800_000_000;
const h = (n: number) => Buffer.alloc(32, n);
const hex = (n: number) => h(n).toString('hex');

function ev(topic: string, topics: unknown[], data: Record<string, any>, contract = C): ChainEvent {
  seq++;
  return {
    id: `${String(2000 + seq).padStart(10, '0')}-0000000001`,
    ledger: 2000 + seq,
    txHash: `${'ab'.repeat(31)}${String(seq).padStart(2, '0')}`,
    contract,
    topic,
    topics,
    data,
    closedAt: new Date((T0 + seq * 5) * 1000),
  };
}
const apply = (e: ChainEvent) => db.tx((q) => applyEvent(q, e));
const get = async (path: string) => {
  const res = await fetch(base + path);
  return { status: res.status, body: (await res.json()) as any };
};

before(async () => {
  db = await openDb();
  const webhooks = new Webhooks(db);
  const auth = new Auth({
    serverKey: Keypair.random(),
    networkPassphrase: Networks.TESTNET,
    homeDomains: ['muster.test'],
    webAuthDomain: 'auth.muster.test',
    webAuthEndpoint: 'https://auth.muster.test/auth',
    jwtSecret: 'x'.repeat(48),
    loadSigners: async () => null,
  });
  const router = buildRouter({ db, deployment, muster: new Muster(deployment), auth, webhooks, liveReads: false });
  const server = await router.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = async () => {
    await webhooks.stop();
    await new Promise<void>((r) => server.close(() => r()));
    await db.close();
  };

  // The verifier registry, as its events record it.
  await apply(ev('workload_registered', ['reason'], { freshness_window_s: 600n, disclosure: 0 }, V));
  await apply(ev('measurement_registered', ['reason'], { measurement: h(0xa1), issuer_key: h(0xb1), trusted_from: BigInt(T0) }, V));
  await apply(ev('measurement_registered', ['reason'], { measurement: h(0xa2), issuer_key: h(0xb2), trusted_from: BigInt(T0 + 10 ** 9) }, V));
  // An attestation long before the job: not part of its timeline.
  await apply(ev('attestation_verified', ['reason', reasoner], { measurement: h(0xa1), nonce: h(1), output_commitment: h(2), expires_at: BigInt(T0 + 600) }, V));

  // One attested task: two sealed bids on one subtask, the reasoner wins.
  await apply(
    ev('task_posted', [5n], {
      requester, spec_hash: h(10), bounty: 1000n, bounty_asset: C,
      bid_closes_at: BigInt(T0 + 300), reveal_closes_at: BigInt(T0 + 400), bid_bond: 10n, min_reputation: null, fast_path: false,
      selection: ['PriceOnly'],
      attestation: ['Required', { verifier: V, workload_tag: 'reason' }],
      subtasks: [{ label: 'reason', spec_hash: h(11), weight_bps: 10000 }],
    }),
  );
  await apply(ev('bid_committed', [5n, 1n], { subtask_id: 0n, bidder: reasoner, commitment: h(12), reputation_at_bid: 0, bond: 10n, attested: true }));
  await apply(ev('bid_committed', [5n, 2n], { subtask_id: 0n, bidder: rival, commitment: h(13), reputation_at_bid: 0, bond: 10n, attested: true }));
  await apply(ev('bid_window_closed', [5n], { reveal_closes_at: BigInt(T0 + 400) }));
  await apply(ev('bid_revealed', [5n, 1n], { bidder: reasoner, price: 600n, eta_secs: 60n }));
  await apply(ev('bid_revealed', [5n, 2n], { bidder: rival, price: 700n, eta_secs: 60n }));
  await apply(ev('bids_settled', [5n], { selected: [1n], rejected: [2n] }));
  await apply(ev('task_awarded', [5n], { awarded_amount: 600n, awards: [{ subtask_id: 0n, bid_id: 1n, bidder: reasoner, price: 600n, eta_secs: 60n }] }));
  await apply(
    ev('coalition_funded', [4n, 5n], {
      requester, asset: C, split_method: ['ProportionalToBid'], funded_amount: 600n,
      arbiter: requester, auto_release_secs: 30n, dispute_expiry_secs: 600n, status: ['Funded'],
      members: [{ agent: reasoner, subtask_id: 0n, share_bps: 10000, amount: 600n, bid_price: 600n, accepted: true }],
    }),
  );
  // Attestations during the job: the member's counts, another account's does not.
  await apply(ev('attestation_verified', ['reason', reasoner], { measurement: h(0xa1), nonce: h(3), output_commitment: h(20), expires_at: BigInt(T0 + 1200) }, V));
  await apply(ev('attestation_verified', ['reason', outsider], { measurement: h(0xa1), nonce: h(4), output_commitment: h(21), expires_at: BigInt(T0 + 1200) }, V));
  await apply(ev('milestone_submitted', [4n, 0n], { agent: reasoner, evidence: h(20), auto_release_at: BigInt(T0 + 900), attested: true }));
  await apply(ev('milestone_disputed', [4n, 0n], { dispute_id: 3n, member: reasoner, raised_by: requester, bond: 60n, expires_at: BigInt(T0 + 1500) }));
  await apply(
    ev('dispute_closed', [4n, 0n], { dispute_id: 3n, status: ['ResolvedForMember'], member: reasoner, to_member: 660n, to_requester: 0n, milestone_status: ['Paid'] }),
  );
  await apply(ev('attested', [reasoner, 4n], { attestation_id: 1n, outcome: ['Delivered'], attestor: C, score: 20, external: false, verified: true }));
  await apply(ev('coalition_dissolved', [4n, 5n], { released: 600n, refunded: 0n }));
  await apply(ev('measurement_revoked', ['reason'], { measurement: h(0xa1), reason: 'e2e_drill', revoked_at: BigInt(T0 + 2000) }, V));
});
after(() => close());

test('a task timeline shows sealed bids, reveals and the award in ledger order, each linked to its transaction', async () => {
  const { status, body } = await get('/v1/tasks/5/timeline');
  assert.equal(status, 200);
  const names = body.events.map((e: any) => e.event);
  assert.deepEqual(names, ['task_posted', 'bid_committed', 'bid_committed', 'bid_window_closed', 'bid_revealed', 'bid_revealed', 'bids_settled', 'task_awarded']);
  const committed = body.events[1];
  assert.equal(committed.phase, 'bidding');
  assert.equal(committed.data.commitment, hex(12));
  assert.equal(committed.data.price, undefined, 'a commitment carries no price');
  assert.equal(body.events[4].data.price, '600');
  assert.ok(body.events.every((e: any) => e.explorer_url === `https://stellar.expert/explorer/testnet/tx/${e.tx_hash}`));
  assert.ok(body.events.every((e: any, i: number, a: any[]) => i === 0 || a[i - 1].ledger <= e.ledger));
  assert.equal((await get('/v1/tasks/99/timeline')).status, 404);
});

test("a coalition timeline runs from the first sealed bid to the payout, with its members' attestations only", async () => {
  const { status, body } = await get('/v1/coalitions/4/timeline');
  assert.equal(status, 200);
  const names = body.events.map((e: any) => e.event);
  assert.equal(names[0], 'task_posted');
  assert.equal(names.at(-1), 'coalition_dissolved');
  for (const n of ['bid_committed', 'task_awarded', 'coalition_funded', 'milestone_submitted', 'milestone_disputed', 'dispute_closed', 'attested']) {
    assert.ok(names.includes(n), `${n} is on the timeline`);
  }
  const atts = body.events.filter((e: any) => e.event === 'attestation_verified');
  assert.equal(atts.length, 1, 'only the member attestation made during the job');
  assert.deepEqual(atts[0].keys, ['reason', reasoner]);
  assert.equal(atts[0].data.output_commitment, hex(20));
  assert.equal(atts[0].contract_role, 'attestation_verifier');
  assert.ok(!names.includes('measurement_revoked'), 'registry events stay in the registry view');
  assert.equal((await get('/v1/coalitions/77/timeline')).status, 404);
});

test('disputes are listed and readable with their outcome and timeline', async () => {
  const list = (await get('/v1/disputes')).body.disputes;
  assert.equal(list.length, 1);
  assert.equal(list[0].contract_escrow_id, '4');
  assert.equal(list[0].raised_by_requester, true);
  assert.equal((await get('/v1/disputes?status=open')).body.disputes.length, 0);
  assert.equal((await get('/v1/disputes?coalition=4')).body.disputes.length, 1);
  const d = (await get('/v1/disputes/3')).body;
  assert.equal(d.status, 'resolved_for_member');
  assert.deepEqual(d.outcome, { to_member: '660', to_requester: '0' });
  assert.deepEqual(d.timeline.map((e: any) => e.event), ['milestone_disputed', 'dispute_closed']);
  assert.equal((await get('/v1/disputes/42')).status, 404);
});

test('agent profiles combine bids, memberships, reputation and execution attestations; live reads degrade to null', async () => {
  const agents = (await get('/v1/agents')).body.agents;
  assert.deepEqual(agents.map((a: any) => a.account), [reasoner, rival], 'ranked by score');
  const a = (await get(`/v1/agents/${reasoner}`)).body;
  assert.equal(a.score, 20);
  assert.deepEqual([a.bids_committed, a.bids.length, a.bids_won, a.attested_bids, a.coalitions_joined], [1, 1, 1, 1, 1]);
  assert.equal(a.paid_total, '660', 'the share plus the dispute bond returned by the ruling');
  assert.deepEqual(a.outcomes, { delivered: 1, disputed: 0, failed: 0, verified_delivered: 1 });
  assert.equal(a.memberships[0].evidence_hash, hex(20));
  assert.equal(a.reputation_history[0].verified, true);
  assert.equal(a.execution_attestations.simulated, true);
  assert.match(a.execution_attestations.scope, /simulated enclave/);
  assert.equal(a.execution_attestations.verified.length, 2);
  assert.equal(a.live, null, 'no chain behind this test');
  const r = (await get(`/v1/agents/${rival}`)).body;
  assert.deepEqual([r.bids_committed, r.bids_won, r.coalitions_joined, r.score], [1, 0, 0, 0]);
  assert.equal((await get(`/v1/agents/${outsider}`)).status, 404);
  assert.equal((await get('/v1/agents/nope')).status, 400);
});

test('the verifier registry shows workloads, measurement states and attestations, labelled simulated', async () => {
  const v = (await get('/v1/verifier')).body;
  assert.equal(v.verifier, V);
  assert.equal(v.simulated, true);
  assert.deepEqual(v.workloads.map((w: any) => [w.workload_tag, w.freshness_window_s, w.output_disclosure]), [['reason', 600, 'disclosed']]);
  const byHash = Object.fromEntries(v.measurements.map((m: any) => [m.measurement, m]));
  assert.equal(byHash[hex(0xa1)].status, 'revoked');
  assert.equal(byHash[hex(0xa1)].revoked.reason, 'e2e_drill');
  assert.equal(byHash[hex(0xa2)].status, 'pending_timelock');
  assert.equal(v.attestations.length, 3);
  assert.equal(v.attestations[0].subject, outsider, 'newest first');
});

test('the export replays the run with no chain: final state plus every event, and no secrets', async () => {
  const { status, body } = await get('/v1/export');
  assert.equal(status, 200);
  assert.equal(body.format, 'muster-run-export/v1');
  assert.equal(body.simulated_enclaves, true);
  assert.equal(body.events.length, seq, 'every indexed event');
  assert.deepEqual(body.tasks.map((t: any) => t.contract_task_id), ['5']);
  assert.equal(body.tasks[0].bids.length, 2);
  assert.deepEqual(body.coalitions.map((c: any) => [c.contract_escrow_id, c.status]), [['4', 'dissolved']]);
  assert.equal(body.coalitions[0].members[0].attested, true);
  assert.equal(body.disputes.length, 1);
  assert.equal(body.agents.length, 2);
  assert.equal(body.verifier.measurements.length, 2);
  assert.equal(body.deployment.verifier, V);
  assert.doesNotMatch(JSON.stringify(body), /\bS[A-Z2-7]{55}\b/);
});

test('the indexer splits its contracts into RPC filters of at most five ids', () => {
  const ids = (d: Deployment) => eventFilters(d).map((f) => f.contractIds?.length);
  const { verifier: _v, umbra: _u, ...plain } = deployment;
  assert.deepEqual(ids(plain as Deployment), [5]);
  assert.deepEqual(ids(deployment), [5, 1], 'the verifier goes into a second filter');
});
