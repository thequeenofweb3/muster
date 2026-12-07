/**
 * The specialist's decisions on attested tasks (ADR-0002), with the API and
 * attestor stubbed: whether it bids, that it attests before it commits, and
 * that it submits only what the attestation binds. The enclave is simulated.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { sha256Hex, type Deployment } from '@muster/sdk';
import { DEMO_REASON_PARAMS, reason } from '@umbra/workloads';
import { Specialist, type AttestationResult, type ExecutionAttestor, type SpecialistConfig } from '../src/index.ts';

const C = StrKey.encodeContract(Buffer.alloc(32, 5));
const VERIFIER = StrKey.encodeContract(Buffer.alloc(32, 6));
const deployment = {
  network: 'testnet', rpcUrl: 'http://127.0.0.1:1', networkPassphrase: Networks.TESTNET,
  taskBoard: C, bidRegistry: C, coalitionEscrow: C, coalitionLifecycle: C, reputationBridge: C,
  asset: { contractId: C, code: 'MUSDC', issuer: C, decimals: 7 },
  admin: C, pauser: C, arbiter: C, startLedger: 1, params: {}, deployedAt: '2026-01-01T00:00:00Z',
} as unknown as Deployment;

const scrapeArtifact = {
  kind: 'scrape' as const, source: 'https://example.test', fetched_at: '2026-12-06T10:00:00.000Z',
  records: [
    { sequence: 1, closed_at: '2026-12-06T09:59:50.000Z', tx_count: 3, op_count: 4 },
    { sequence: 2, closed_at: '2026-12-06T09:59:55.000Z', tx_count: 5, op_count: 9 },
  ],
};
const scrapeJson = JSON.stringify(scrapeArtifact);
const scrapeHash = sha256Hex(scrapeJson);

function setup(opts: { skill?: 'scrape' | 'reason'; attestor?: ExecutionAttestor | null }) {
  const attests: Array<{ tag: string; subject: string; input: any }> = [];
  const attestor: ExecutionAttestor | undefined =
    opts.attestor === null
      ? undefined
      : opts.attestor ?? {
          async attest(tag, subject, input): Promise<AttestationResult> {
            attests.push({ tag, subject, input });
            const out = reason.run(DEMO_REASON_PARAMS, input);
            return { workloadTag: tag, outputDisclosed: Buffer.from(out).toString('hex'), outputCommitment: 'aa'.repeat(32), measurement: 'bb'.repeat(32), simulated: true };
          },
        };
  const cfg: SpecialistConfig = {
    name: 'test', skill: opts.skill ?? 'reason', keypair: Keypair.random(), deployment, apiUrl: 'http://127.0.0.1:1',
    stateDir: mkdtempSync(join(tmpdir(), 'muster-spec-')), basePrice: 100n, etaSecs: 60, attestor,
    reasoner: { engine: 'deterministic', model: null, reason: async () => { throw new Error('the LLM engine must not run on an attested coalition'); } },
  };
  const s = new Specialist(cfg);
  const log: string[] = [];
  const executed: Array<{ path: string; body: any }> = [];
  const posted: Array<{ path: string; body: any }> = [];
  (s as any).log = (m: string) => log.push(m);
  (s.api as any).execute = async (_c: unknown, path: string, body: any) => { executed.push({ path, body }); return { tx: { hash: 'h', value: 1n, ledger: 1 }, response: {} }; };
  (s.api as any).post = async (path: string, body: any) => { posted.push({ path, body }); return { hash: sha256Hex(body.content) }; };
  return { s, attests, executed, posted, log };
}

const task = (required: unknown) => ({
  contract_task_id: '5', fast_path: false, bid_window_closes_at: new Date(Date.now() + 600_000).toISOString(),
  bounty_amount: '1000', required_attestation: required,
  subtasks: [{ subtask_id: 0, label: 'reason', weight_bps: 10000 }],
});

test('an attested task: attest first, then commit; no attestor or another workload means no bid', async () => {
  const withAttestor = setup({});
  (withAttestor.s.api as any).get = async () => ({ tasks: [task({ workload_tag: 'reason', verifier: VERIFIER })] });
  await withAttestor.s.bidOnOpenTasks(Math.floor(Date.now() / 1000));
  assert.equal(withAttestor.attests.length, 1);
  assert.equal(withAttestor.attests[0]!.tag, 'reason');
  assert.equal(withAttestor.attests[0]!.subject, withAttestor.s.account);
  assert.equal(withAttestor.executed.length, 1, `the bid was committed: ${withAttestor.log.join(' / ')}`);
  assert.match(withAttestor.executed[0]!.path, /\/v1\/tasks\/5\/bids$/);

  const none = setup({ attestor: null });
  (none.s.api as any).get = async () => ({ tasks: [task({ workload_tag: 'reason', verifier: VERIFIER })] });
  await none.s.bidOnOpenTasks(Math.floor(Date.now() / 1000));
  assert.equal(none.executed.length, 0);

  const other = setup({});
  (other.s.api as any).get = async () => ({ tasks: [task({ workload_tag: 'credit', verifier: VERIFIER })] });
  await other.s.bidOnOpenTasks(Math.floor(Date.now() / 1000));
  assert.deepEqual([other.attests.length, other.executed.length], [0, 0]);

  // A plain task is bid on as before, with no attestation.
  const plain = setup({});
  (plain.s.api as any).get = async () => ({ tasks: [task(null)] });
  await plain.s.bidOnOpenTasks(Math.floor(Date.now() / 1000));
  assert.deepEqual([plain.attests.length, plain.executed.length], [0, 1]);
});

test('a failed attestation means no bid is committed', async () => {
  const s = setup({ attestor: { attest: async () => { throw new Error('relay down'); } } });
  (s.s.api as any).get = async () => ({ tasks: [task({ workload_tag: 'reason', verifier: VERIFIER })] });
  await s.s.bidOnOpenTasks(Math.floor(Date.now() / 1000));
  assert.equal(s.executed.length, 0);
  assert.ok(s.log.some((l) => /could not get an attestation/.test(l)));
  assert.deepEqual(s.s.state.data.tasks, {}, 'nothing is recorded, so the next tick retries');
});

const coalition = {
  contract_escrow_id: '9', task_spec_hash: 'cc'.repeat(32),
  required_attestation: { workload_tag: 'reason', verifier: VERIFIER },
  members: [
    { subtask_id: 0, agent_account: 'GSCRAPER', evidence_hash: scrapeHash },
    { subtask_id: 1, agent_account: 'ME', label: 'reason' },
  ],
};

function wireDelivery(s: ReturnType<typeof setup>) {
  (s.s.api as any).get = async (path: string) => {
    if (path.startsWith('/v1/specs/')) return { spec: { question: 'How busy?' } };
    if (path === `/v1/artifacts/${scrapeHash}`) return { content: scrapeJson };
    throw new Error(`unexpected GET ${path}`);
  };
}

test('an attested delivery submits the hash of exactly the attested artifact', async () => {
  const s = setup({});
  wireDelivery(s);
  await s.s.deliver(coalition, coalition.members[1], '9:1');
  assert.equal(s.attests.length, 1);
  assert.equal(s.attests[0]!.input.inputHash, scrapeHash);
  assert.equal(s.posted.length, 1);
  const content = s.posted[0]!.body.content as string;
  const artifact = JSON.parse(content);
  assert.deepEqual(artifact.reasoning, { engine: 'deterministic', attested_workload: 'reason', simulated_enclave: true });
  assert.equal(artifact.based_on, scrapeHash);
  assert.equal(s.executed.length, 1);
  assert.match(s.executed[0]!.path, /\/v1\/coalitions\/9\/milestones\/1\/submit$/);
  assert.equal(s.executed[0]!.body.evidence_hash, sha256Hex(content));
  assert.ok(s.log.some((l) => /with an execution attestation \(simulated enclave\)/.test(l)));
});

test('an attestation for different output is never submitted', async () => {
  const s = setup({ attestor: { attest: async (tag) => ({ workloadTag: tag, outputDisclosed: '00'.repeat(32), outputCommitment: 'aa'.repeat(32), measurement: 'bb'.repeat(32), simulated: true }) } });
  wireDelivery(s);
  await assert.rejects(s.s.deliver(coalition, coalition.members[1], '9:1'), /does not match the analysis computed locally/);
  assert.equal(s.posted.length, 0);
  assert.equal(s.executed.length, 0);
});

test('an agent that cannot attest to the coalition workload does not deliver into it', async () => {
  const noAttestor = setup({ attestor: null });
  wireDelivery(noAttestor);
  await noAttestor.s.deliver(coalition, coalition.members[1], '9:1');
  const scraper = setup({ skill: 'scrape' });
  wireDelivery(scraper);
  await scraper.s.deliver(coalition, coalition.members[1], '9:1');
  for (const s of [noAttestor, scraper]) {
    assert.deepEqual([s.posted.length, s.executed.length, s.attests.length], [0, 0, 0]);
    assert.ok(s.log.some((l) => /cannot attest to/.test(l)));
  }
});

test('a plain coalition is delivered as before, by the configured reasoner and without an attestation', async () => {
  const s = setup({});
  wireDelivery(s);
  let reasoned = 0;
  (s.s as any).reasoner = { engine: 'deterministic', model: null, reason: async (i: any, h: string, spec: any) => { reasoned++; return (await import('../src/work.ts')).analyse(i, h, spec); } };
  await s.s.deliver({ ...coalition, required_attestation: null }, coalition.members[1], '9:1');
  assert.equal(reasoned, 1);
  assert.equal(s.attests.length, 0);
  assert.equal(s.executed.length, 1);
});
