import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Keypair, scValToNative, xdr } from '@stellar/stellar-sdk';
import {
  amountsFromBps,
  bidCommitment,
  calls,
  canonicalJson,
  decodeCoalition,
  decodeSplitMethod,
  enumName,
  ERROR_NAMES,
  flatBps,
  hashJson,
  loadOrCreateKey,
  memberAmounts,
  MusterError,
  proportionalBps,
  SaltStore,
  validationRequestHash,
  type Deployment,
} from '../src/index.ts';

const REGISTRY = 'CDE3K4COIAGWNNJQQLL26SYI3KBJF5FUDHXG5FA6GYDJCG7T5V7FIWZH';
const BIDDER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const terms = { registry: REGISTRY, taskId: 7n, subtaskId: 2n, bidder: BIDDER, price: 1_234_567_890n, etaSecs: 3_600n, salt: Buffer.alloc(32, 0xab) };

const deployment: Deployment = {
  network: 'testnet',
  rpcUrl: 'http://127.0.0.1:1',
  networkPassphrase: 'Test SDF Network ; September 2015',
  taskBoard: REGISTRY,
  bidRegistry: REGISTRY,
  coalitionEscrow: REGISTRY,
  coalitionLifecycle: REGISTRY,
  reputationBridge: REGISTRY,
  asset: { contractId: REGISTRY, code: 'MUSDC', issuer: BIDDER, decimals: 7 },
  admin: BIDDER,
  pauser: BIDDER,
  arbiter: BIDDER,
  startLedger: 1,
  params: {},
  deployedAt: '2026-01-01T00:00:00Z',
};

test('bid commitment matches the vector asserted by the contracts (contracts/tests/tests/vectors.rs)', () => {
  assert.equal(bidCommitment(terms).toString('hex'), '777c471f998056a3798708f92f3369ea4220ba924de92b84267283335006fc36');
  assert.equal(validationRequestHash(REGISTRY, 9n, BIDDER).toString('hex'), '9262fcc48774adcf6b6507b80a89affce1cf64820994f69a8c44739be6cac1fd');
});

test('bid commitment binds every field, including bidder and task', () => {
  const base = bidCommitment(terms).toString('hex');
  const other = Keypair.random().publicKey();
  for (const patch of [{ taskId: 8n }, { subtaskId: 3n }, { bidder: other }, { price: 1n }, { etaSecs: 1n }, { salt: Buffer.alloc(32, 1) }]) {
    assert.notEqual(bidCommitment({ ...terms, ...patch }).toString('hex'), base);
  }
  assert.throws(() => bidCommitment({ ...terms, salt: Buffer.alloc(31) }), /32 bytes/);
});

test('split helpers mirror the contract rules', () => {
  assert.deepEqual(flatBps(3), [3334, 3333, 3333]);
  assert.deepEqual(flatBps(4), [2500, 2500, 2500, 2500]);
  assert.deepEqual(flatBps(7).reduce((a, b) => a + b, 0), 10_000);
  // 200 / 500 / 100 of 800, as in the contract tests.
  assert.deepEqual(proportionalBps([200n, 500n, 100n]), [2500, 6250, 1250]);
  assert.deepEqual(proportionalBps([1n, 1n, 1n]), [3333, 3333, 3334]);
  assert.deepEqual(amountsFromBps(1000n, [3334, 3333, 3333]), [333n, 333n, 334n]);
  for (let i = 0; i < 200; i++) {
    const total = BigInt(1 + ((i * 7919) % 100_000));
    const bps = flatBps(1 + (i % 9));
    assert.equal(amountsFromBps(total, bps).reduce((a, b) => a + b, 0n), total);
  }
  assert.deepEqual(memberAmounts({ kind: 'proportional_to_bid' }, [7n, 11n], [3888, 6112]), [7n, 11n]);
  assert.deepEqual(memberAmounts({ kind: 'flat' }, [7n, 11n], [5000, 5000]), [9n, 9n]);
});

test('SaltStore persists the salt before the bid id is known and survives a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-salts-'));
  try {
    const path = join(dir, 'nested', 'salts.json');
    const store = new SaltStore(path);
    const sealed = store.seal({ registry: REGISTRY, taskId: 1n, subtaskId: 0n, bidder: BIDDER, price: 50n, etaSecs: 60n });
    // On disk immediately, private, and reproducible from its own contents.
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const onDisk = JSON.parse(readFileSync(path, 'utf8'))[0];
    assert.equal(onDisk.saltHex, sealed.saltHex);
    assert.equal(
      bidCommitment({ registry: REGISTRY, taskId: 1n, subtaskId: 0n, bidder: BIDDER, price: 50n, etaSecs: 60n, salt: Buffer.from(sealed.saltHex, 'hex') }).toString('hex'),
      sealed.commitmentHex,
    );
    store.update(sealed.commitmentHex, { bidId: '12' });
    const reopened = new SaltStore(path);
    assert.equal(reopened.forTask(1n)[0]!.bidId, '12');
    assert.equal(reopened.forTask(2n).length, 0);
    // Two bids never share a salt.
    const second = reopened.seal({ registry: REGISTRY, taskId: 1n, subtaskId: 0n, bidder: BIDDER, price: 50n, etaSecs: 60n });
    assert.notEqual(second.saltHex, sealed.saltHex);
    assert.throws(() => reopened.update('00', { revealed: true }), /unknown sealed bid/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('call builders encode contract arguments in the shape Soroban expects', () => {
  const c = calls(deployment);
  const post = c.postTask({
    requester: BIDDER,
    specHash: 'aa'.repeat(32),
    bounty: 1000n,
    bidWindowSecs: 60,
    subtasks: [{ label: 'scrape', specHash: 'bb'.repeat(32), weightBps: 10_000 }],
  });
  assert.equal(post.method, 'post_task_decomposed');
  const native = post.args.map((a) => scValToNative(a));
  assert.equal(native[0], BIDDER);
  assert.equal(native[2], 1000n);
  assert.equal(native[5], null);
  assert.deepEqual(Object.keys(native[6][0]), ['label', 'spec_hash', 'weight_bps']);
  assert.equal(c.postTask({ requester: BIDDER, specHash: 'aa'.repeat(32), bounty: 1n, bidWindowSecs: 60, minReputation: 5 }).method, 'post_task');

  const fund = c.fund(BIDDER, 3n, [{ agent: BIDDER, shareBps: 10_000 }], { kind: 'shapley_precommit', commitment: Buffer.alloc(32, 9) });
  const split = scValToNative(fund.args[3]!);
  assert.equal(split[0], 'ShapleyPrecommit');
  assert.deepEqual(decodeSplitMethod(split), { method: 'shapley_precommit', commitment: '09'.repeat(32) });
  assert.deepEqual(scValToNative(fund.args[2]!), [[BIDDER, 10_000]]);
  assert.deepEqual(scValToNative(c.resolveDispute(BIDDER, 1n, { kind: 'split', memberBps: 6000 }).args[2]!), ['Split', 6000]);
  assert.equal(c.submitMilestone(BIDDER, 1n, 0n).method, 'submit_milestone');
  assert.equal(c.submitMilestone(BIDDER, 1n, 0n, 'cc'.repeat(32)).method, 'submit_with_evidence');
  assert.throws(() => c.commitBid(BIDDER, 1n, 0n, 'abcd'), /32 bytes/);
});

test('decoders reshape contract values into typed views', () => {
  assert.equal(enumName(['BiddingClosed']), 'bidding_closed');
  assert.equal(enumName(['ResolvedForMember']), 'resolved_for_member');
  const coalition = decodeCoalition({
    id: 4n, task_id: 9n, requester: BIDDER, asset: REGISTRY, split_method: ['Flat'], funded_amount: 100n, funded_at: 1n,
    released: 40n, refunded: 0n, status: ['Executing'], open_disputes: 0, arbiter: BIDDER, auto_release_secs: 30n,
    dispute_expiry_secs: 600n, dispute_bond_bps: 1000, accept_deadline: 120n, formed_at: 0n,
    members: [{ agent: BIDDER, subtask_id: 0n, share_bps: 10_000, amount: 100n, status: ['Submitted'], deadline: 5n, submitted_at: 2n, evidence: Buffer.alloc(32, 1), paid_amount: 0n, dispute_id: null, bid_price: 130n, accepted: false }],
  });
  assert.deepEqual([coalition.acceptDeadline, coalition.formedAt, coalition.members[0]!.bidPrice, coalition.members[0]!.accepted], [120n, 0n, 130n, false]);
  assert.equal(decodeCoalition({ ...({ id: 4n, task_id: 9n, requester: BIDDER, asset: REGISTRY, split_method: ['Flat'], funded_amount: 100n, funded_at: 1n, released: 0n, refunded: 100n, open_disputes: 0, arbiter: BIDDER, auto_release_secs: 30n, dispute_expiry_secs: 600n, dispute_bond_bps: 1000, accept_deadline: 120n, formed_at: 0n, members: [] }), status: ['Aborted'] }).status, 'aborted');
  assert.equal(coalition.status, 'executing');
  assert.equal(coalition.splitMethod, 'flat');
  assert.equal(coalition.members[0]!.status, 'submitted');
  assert.equal(coalition.members[0]!.evidence, '01'.repeat(32));
  assert.equal(coalition.members[0]!.disputeId, null);
});

test('contract errors are decoded by name', () => {
  const err = new MusterError('reveal_bid', 'HostError: Error(Contract, #24)\n\nEvent log (newest first): ...', ERROR_NAMES);
  assert.equal(err.code, 24);
  assert.equal(err.contractError, 'CommitmentMismatch');
  assert.match(err.message, /reveal_bid failed: CommitmentMismatch/);
  assert.equal(new MusterError('x', 'socket hang up').contractError, undefined);
  // Codes of non-Muster contracts (e.g. the asset's TrustlineMissing = #13) are never given Muster names.
  const foreign = new MusterError('balance', 'Error(Contract, #13)');
  assert.equal(foreign.code, 13);
  assert.equal(foreign.contractError, undefined);
});

test('hashing is canonical, and key files are private', () => {
  assert.equal(canonicalJson({ b: 1, a: [{ d: 1n, c: 2 }] }), '{"a":[{"c":2,"d":"1"}],"b":1}');
  assert.equal(hashJson({ a: 1, b: 2 }), hashJson({ b: 2, a: 1 }));
  assert.notEqual(hashJson({ a: 1 }), hashJson({ a: 2 }));
  const dir = mkdtempSync(join(tmpdir(), 'muster-keys-'));
  try {
    const path = join(dir, 'k', 'agent.secret');
    const kp = loadOrCreateKey(path);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(loadOrCreateKey(path).publicKey(), kp.publicKey());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(xdr.ScVal.scvVoid());
});

// ------------------------------------------------- multisig roles, committed rules

import { Account, BASE_FEE, Keypair as Kp, Networks as Net, Operation as Op, scValToNative as toNative, TransactionBuilder as Tb } from '@stellar/stellar-sdk';
import {
  attachSignatures,
  calls as buildCalls,
  decodeParam,
  decodeRule,
  encodeRule,
  signDetached,
  signedBy,
  signedWeight,
  transactionHash,
  type AccountSigners,
  type Deployment as Dep,
} from '../src/index.ts';

test('multisig: signatures are collected separately, verified, and counted against the threshold', () => {
  const role = Kp.random();
  const [a, b, c, outsider] = [Kp.random(), Kp.random(), Kp.random(), Kp.random()];
  const account: AccountSigners = {
    thresholds: { low: 2, med: 2, high: 2 },
    signers: [{ key: role.publicKey(), weight: 0 }, ...[a, b, c].map((k) => ({ key: k.publicKey(), weight: 1 }))],
  };
  const build = (seq: string) =>
    new Tb(new Account(role.publicKey(), seq), { fee: BASE_FEE, networkPassphrase: Net.TESTNET })
      .addOperation(Op.manageData({ name: 'x', value: 'y' }))
      .setTimeout(0)
      .build()
      .toXDR();
  const unsigned = build('7');
  const hash = transactionHash(unsigned, Net.TESTNET);

  // Each signer works from the same unsigned XDR and returns 64 bytes.
  const [sa, sb, sc] = [a, b, c].map((k) => signDetached(unsigned, Net.TESTNET, k)) as [any, any, any];
  assert.equal(sa.signer, a.publicKey());
  assert.equal(Buffer.from(sa.signature, 'base64').length, 64);
  assert.equal(transactionHash(unsigned, Net.TESTNET), hash, 'signing detached does not touch the transaction');
  assert.deepEqual(signedWeight(unsigned, Net.TESTNET, account), { weight: 0, needed: 2, ready: false });

  const one = attachSignatures(unsigned, Net.TESTNET, [sa]);
  assert.deepEqual(signedWeight(one, Net.TESTNET, account), { weight: 1, needed: 2, ready: false });
  assert.equal(transactionHash(one, Net.TESTNET), hash, 'signatures do not change the transaction id');
  // Adding the same signature again, in any call, does not double-count it.
  assert.deepEqual(signedWeight(attachSignatures(one, Net.TESTNET, [sa, sa]), Net.TESTNET, account).weight, 1);

  const two = attachSignatures(one, Net.TESTNET, [sc]);
  assert.deepEqual(signedWeight(two, Net.TESTNET, account), { weight: 2, needed: 2, ready: true });
  assert.deepEqual(signedBy(two, Net.TESTNET, account.signers.map((s) => s.key)).sort(), [a.publicKey(), c.publicKey()].sort());
  assert.equal(signedWeight(attachSignatures(two, Net.TESTNET, [sb]), Net.TESTNET, account).weight, 3);

  // The role account's own key has weight 0: its signature counts for nothing.
  const master = attachSignatures(unsigned, Net.TESTNET, [signDetached(unsigned, Net.TESTNET, role)]);
  assert.deepEqual(signedWeight(master, Net.TESTNET, account), { weight: 0, needed: 2, ready: false });
  // An outsider's valid signature attaches but carries no weight either.
  const padded = attachSignatures(one, Net.TESTNET, [signDetached(unsigned, Net.TESTNET, outsider)]);
  assert.equal(signedWeight(padded, Net.TESTNET, account).weight, 1);

  // A signature made for another transaction, or another network, is refused when attached.
  const other = build('8');
  assert.throws(() => attachSignatures(unsigned, Net.TESTNET, [signDetached(other, Net.TESTNET, b)]), /Invalid signature/i);
  assert.throws(() => attachSignatures(unsigned, Net.TESTNET, [signDetached(unsigned, Net.PUBLIC, b)]), /Invalid signature/i);
  assert.throws(() => attachSignatures(unsigned, Net.TESTNET, [{ signer: b.publicKey(), signature: sa.signature }]), /Invalid signature/i);

  // With all-zero thresholds (an ordinary account) one real signature is still needed.
  const plain: AccountSigners = { thresholds: { low: 0, med: 0, high: 0 }, signers: [{ key: a.publicKey(), weight: 1 }] };
  assert.equal(signedWeight(unsigned, Net.TESTNET, plain).ready, false);
  assert.equal(signedWeight(one, Net.TESTNET, plain).ready, true);
});

test('selection rules, consent calls and parameters encode to what the contracts expect', () => {
  const C = 'CDE3K4COIAGWNNJQQLL26SYI3KBJF5FUDHXG5FA6GYDJCG7T5V7FIWZH';
  const G = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
  const d = { taskBoard: C, bidRegistry: C, coalitionEscrow: C, coalitionLifecycle: C, reputationBridge: C, asset: { contractId: C } } as Dep;
  const c = buildCalls(d);
  const base = { requester: G, specHash: '11'.repeat(32), bounty: 5n, bidWindowSecs: 60 };

  // Rules round-trip through their on-chain encoding.
  for (const rule of [{ kind: 'manual' }, { kind: 'price_only' }, { kind: 'price_reputation_weighted', weightHundredths: 250 }] as const) {
    assert.deepEqual(decodeRule(toNative(encodeRule(rule))), rule);
  }
  assert.deepEqual(toNative(encodeRule({ kind: 'price_reputation_weighted', weightHundredths: 250 })), ['PriceReputationWeighted', 250]);

  // A task with no rule, or the manual one, uses the PRD entrypoints; a committed rule uses post_task_ruled.
  assert.equal(c.postTask(base).method, 'post_task');
  assert.equal(c.postTask({ ...base, rule: { kind: 'manual' } }).method, 'post_task');
  assert.equal(c.postTask({ ...base, subtasks: [{ label: 'a', specHash: '22'.repeat(32), weightBps: 10_000 }] }).method, 'post_task_decomposed');
  const ruled = c.postTask({ ...base, rule: { kind: 'price_only' } });
  assert.equal(ruled.method, 'post_task_ruled');
  assert.equal(ruled.args.length, 8);
  assert.deepEqual(toNative(ruled.args[6]!), [], 'no subtasks: the contract makes it a single-piece task');
  assert.deepEqual(toNative(ruled.args[7]!), ['PriceOnly']);
  const decomposed = c.postTask({ ...base, subtasks: [{ label: 'a', specHash: '22'.repeat(32), weightBps: 10_000 }], rule: { kind: 'price_reputation_weighted', weightHundredths: 100 } });
  assert.deepEqual([decomposed.method, toNative(decomposed.args[6]!).length, toNative(decomposed.args[7]!)], ['post_task_ruled', 1, ['PriceReputationWeighted', 100]]);

  // Consent names the amount; the refund paths take no account at all.
  const accept = c.acceptSplit(G, 3n, 1n, 1_168_000_000n);
  assert.deepEqual([accept.method, ...accept.args.map((a) => toNative(a))], ['accept_split', G, 3n, 1n, 1_168_000_000n]);
  assert.deepEqual([c.declineSplit(G, 3n, 1n).method, c.abortUnformed(3n).method, c.abortUnformed(3n).args.length], ['decline_split', 'abort_unformed', 1]);
  assert.equal(c.ruleWinners(9n).method, 'rule_winners');

  // Timelocked parameters.
  const propose = c.proposeParam(C, 'max_bids', { kind: 'num', value: 60n });
  assert.deepEqual([propose.method, ...propose.args.map((a) => toNative(a))], ['propose_param', 'max_bids', ['Num', 60n]]);
  assert.deepEqual(toNative(c.proposeParam(C, 'arbiter', { kind: 'addr', value: G }).args[1]!), ['Addr', G]);
  assert.deepEqual(decodeParam(['Num', 60n]), { kind: 'num', value: 60n });
  assert.deepEqual(decodeParam(['Addr', G]), { kind: 'addr', value: G });
  assert.equal(decodeParam(null), null);
});
