/**
 * RelayAttestor against a relay stand-in backed by the real simulated
 * enclave: the input is sealed to the enclave's key, the `reason` workload
 * runs, and the output the attestor returns is checked against the artifact
 * an agent computes locally. No chain and no network.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { SimulatedEnclave } from '@umbra/enclave-sim';
import { reason } from '@umbra/workloads';
import { RelayAttestor } from '../src/attestor.ts';

const verifierId = StrKey.encodeContract(Buffer.alloc(32, 9));
const agent = Keypair.random().publicKey();
const input = {
  ...reason.READINESS_INPUT,
  scrape: {
    ...reason.READINESS_INPUT.scrape,
    records: [
      { sequence: 10, closed_at: '2026-12-06T10:00:00.000Z', tx_count: 6, op_count: 12 },
      { sequence: 11, closed_at: '2026-12-06T10:00:05.000Z', tx_count: 2, op_count: 3 },
    ],
  },
  question: 'How busy?',
};

function relay(enclave: SimulatedEnclave) {
  const executions = new Map<string, any>();
  const calls: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const method = init.method ?? 'GET';
    calls.push(`${method} ${path}`);
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (method === 'GET' && path === '/v1/workloads/reason/enclaves') {
      const id = enclave.identity('reason');
      return reply(200, {
        enclaves: [{ vendor: id.vendor, simulated: id.simulated, measurement: id.measurement, issuer_key: id.issuerKey, encryption_key: id.encryptionKey, key_binding_sig: id.keyBindingSig }],
      });
    }
    if (method === 'POST' && path === '/v1/workloads/reason/execute') {
      const b = JSON.parse(String(init.body));
      const result = enclave.execute({
        workloadTag: 'reason', subject: b.agent_id, verifierId, networkPassphrase: Networks.TESTNET, sealedInput: b.input_payload, replyKey: null,
      });
      executions.set('x1', { status: 'attested', simulated: result.simulated, attestation_quote: result.quote, verify_tx_hash: 'abc' });
      return reply(200, { execution_id: 'x1' });
    }
    if (method === 'GET' && path === '/v1/executions/x1') return reply(200, executions.get('x1'));
    return reply(404, { error: 'not_found' });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function chainFor(enclave: SimulatedEnclave, overrides: Record<string, unknown> = {}) {
  const id = enclave.identity('reason');
  return {
    read: async () => ({ issuer_key: Buffer.from(id.issuerKey, 'hex'), workload_tag: 'reason', revoked_at: null, ...overrides }),
  } as any;
}

const make = (enclave: SimulatedEnclave, r: ReturnType<typeof relay>, chain = chainFor(enclave)) =>
  new RelayAttestor({ relayUrl: 'http://relay.test', token: 't', vendor: enclave.vendor, verifierId, chain, fetchImpl: r.fetchImpl, timeoutMs: 5000 });

test('the attested output is the digest of the artifact the agent computes locally', async () => {
  const enclave = new SimulatedEnclave({ vendor: 'sim-test', issuerSeed: Buffer.alloc(32, 3) });
  const r = relay(enclave);
  const att = await make(enclave, r).attest('reason', agent, input);
  const local = reason.artifactContent(reason.attestedAnalysis(reason.parseInput(input)));
  assert.equal(att.outputDisclosed, createHash('sha256').update(local).digest('hex'));
  assert.equal(att.simulated, true, 'the enclave is simulated and the result says so');
  assert.equal(att.measurement, enclave.identity('reason').measurement);
  assert.equal(att.verifyTxHash, 'abc');
});

test('an enclave that is not in the on-chain registry, or is revoked, is refused before anything is sent', async () => {
  const enclave = new SimulatedEnclave({ vendor: 'sim-test', issuerSeed: Buffer.alloc(32, 3) });
  for (const [chain, why] of [
    [{ read: async () => null }, /does not match the on-chain registry/],
    [chainFor(enclave, { issuer_key: Buffer.alloc(32, 1) }), /does not match the on-chain registry/],
    [chainFor(enclave, { workload_tag: 'credit' }), /does not match the on-chain registry/],
    [chainFor(enclave, { revoked_at: 5n }), /revoked/],
  ] as const) {
    const r = relay(enclave);
    await assert.rejects(make(enclave, r, chain as any).attest('reason', agent, input), why);
    assert.ok(!r.calls.some((c) => c.startsWith('POST')), 'nothing was sealed or executed');
  }
});

test('a relay that lists another vendor, or whose enclave key binding is forged, is refused', async () => {
  const enclave = new SimulatedEnclave({ vendor: 'sim-test', issuerSeed: Buffer.alloc(32, 3) });
  const other = new RelayAttestor({ relayUrl: 'http://relay.test', token: 't', vendor: 'sim-other', verifierId, chain: chainFor(enclave), fetchImpl: relay(enclave).fetchImpl });
  await assert.rejects(other.attest('reason', agent, input), /no live sim-other enclave/);

  const forged = (async (url: string) => {
    const id = enclave.identity('reason');
    return new Response(JSON.stringify({ enclaves: [{ vendor: id.vendor, simulated: true, measurement: id.measurement, issuer_key: id.issuerKey, encryption_key: id.encryptionKey, key_binding_sig: '00'.repeat(64) }] }));
  }) as unknown as typeof fetch;
  await assert.rejects(
    new RelayAttestor({ relayUrl: 'http://relay.test', token: 't', vendor: 'sim-test', verifierId, chain: chainFor(enclave), fetchImpl: forged }).attest('reason', agent, input),
    /key binding signature is invalid/,
  );
});

test('malformed input is rejected inside the enclave, not attested', async () => {
  const enclave = new SimulatedEnclave({ vendor: 'sim-test', issuerSeed: Buffer.alloc(32, 3) });
  await assert.rejects(make(enclave, relay(enclave)).attest('reason', agent, { scrape: { kind: 'analysis' } }), /workload_rejected_input|scrape must be a scrape artifact/);
});
