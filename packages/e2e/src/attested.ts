/**
 * `pnpm e2e:attested`: the attested coalition (ADR-0002) on Stellar testnet.
 *
 *   1. Deploy Muster and the Umbra verifier as one system (its own state
 *      directory, `.muster/attested-run/`, so it can run beside the other scenarios of `pnpm e2e`).
 *   2. Start a SIMULATED enclave and the Umbra relay as separate processes;
 *      register the enclave's `reason` measurement with two of the three
 *      admin signers and wait out the verifier's timelock.
 *   3. A requester posts a task that requires attested reasoners, with two
 *      milestones. An unattested bidder is refused by the contract and keeps
 *      its tokens. An attested reasoner bids on both milestones and wins.
 *   4. It delivers the first milestone with an execution attestation over
 *      exactly the artifact it publishes; the requester confirms and pays;
 *      the reputation record counts a verified delivery.
 *   5. The pauser revokes the enclave's measurement. The reasoner's next
 *      delivery is refused (its client sees the revocation on-chain before
 *      sealing anything, and the escrow refuses the old attestation), and the
 *      unpaid milestone goes back to the requester through the non-delivery
 *      dispute, ruled by two of the three arbiter signers.
 *   6. Every balance change is checked; nothing is left in the escrow.
 *
 * The enclave is a simulated process: an attestation here proves which
 * registered code signed the result, not hardware isolation (gate G-TEE).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Asset, Keypair, Operation } from '@stellar/stellar-sdk';
import { signProposal, type Proposal } from '@umbra/relay';
import { reason } from '@umbra/workloads';
import {
  Chain,
  decodeAttestationStatus,
  ensureFunded,
  loadOrCreateKey,
  Muster,
  MusterApi,
  MusterError,
  SaltStore,
  sendAsRole,
  sha256Hex,
  trustBountyAsset,
  verifierCalls,
  type Deployment,
} from '@muster/sdk';
import { startService, type Service } from '@muster/server';
import { fmt, RelayAttestor, Specialist } from '@muster/agents';
import { saveExport } from './export.ts';

const ROOT = resolve('.');
const DIR = resolve(ROOT, '.muster', 'attested-run');
process.env.MUSTER_DIR = DIR;
const PORTS = { enclave: 4331, relay: 4332, api: 4335 };
const UNIT = 10_000_000n;
const VENDOR = 'sim-alpha';
const t0 = Date.now();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString().slice(11, 19);
const log = (msg: string) => console.log(`${stamp()} [attested] ${msg}`);

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
const txs: Record<string, string> = {};
function check(name: string, ok: boolean, detail = ''): void {
  checks.push({ name, ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
const eq = (name: string, actual: unknown, expected: unknown) => check(name, String(actual) === String(expected), `expected ${expected}, got ${actual}`);
const note = (label: string, hash: string) => {
  txs[label] = hash;
  log(`tx ${label}: ${hash}`);
};

// ------------------------------------------------------------------ processes

const children: ChildProcess[] = [];
function startNode(name: string, script: string, args: string[], env: Record<string, string>): void {
  const child = spawn(process.execPath, [...args.filter((a) => a.startsWith('--env-file')), resolve(ROOT, script), ...args.filter((a) => !a.startsWith('--env-file'))], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  const out: string[] = [];
  child.stdout!.on('data', (b: Buffer) => out.push(b.toString()));
  child.stderr!.on('data', (b: Buffer) => out.push(b.toString()));
  child.once('exit', (code) => {
    if (code && code !== 143) log(`${name} exited with ${code}: ${out.join('').slice(-800)}`);
  });
  children.push(child);
}
async function waitHttp(url: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error(`${url} did not come up`);
    await sleep(1000);
  }
}

/** The relay's environment file, parsed (tokens and keys stay in memory). */
function readEnv(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}

async function relayCall<T>(method: string, path: string, token: string, body?: unknown): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${PORTS.relay}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`relay ${method} ${path}: ${res.status} ${String(json.error)}: ${String(json.message)}`);
  return json as T;
}

/** The contract error a refused call carries, by name. */
async function refusal(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return 'accepted';
  } catch (err) {
    if (err instanceof MusterError) return err.contractError ?? err.message;
    return (err as Error).message;
  }
}

async function main(): Promise<void> {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  console.log('Muster attested coalition on Stellar testnet');
  console.log('NOTE: the enclave in this run is a SIMULATED process: it proves which registered code signed a result, not hardware isolation.');

  // ---- 1. one deployment
  const { deploy, roleSignerKeys } = await import('./deploy.ts');
  const d: Deployment = await deploy();
  if (!d.verifier || !d.multisig?.admin || !d.multisig.arbiter) throw new Error('deployment is missing the verifier or multisig roles');
  const chain = new Chain({ rpcUrl: d.rpcUrl, networkPassphrase: d.networkPassphrase });
  const muster = new Muster(d, chain);
  const adminSigners = roleSignerKeys('admin', d.multisig.admin.signers.length, DIR);
  const arbiterSigners = roleSignerKeys('arbiter', d.multisig.arbiter.signers.length, DIR);
  const key = (name: string) => loadOrCreateKey(resolve(DIR, 'keys', `${name}.secret`));
  const issuer = key('issuer');
  const requester = key('requester');
  const attested = key('agent-attested');
  const plain = key('agent-plain');

  log('funding the requester and two agents (friendbot, trustline, test asset)');
  const asset = new Asset(d.asset.code, d.asset.issuer);
  for (const [name, kp, grant] of [
    ['requester', requester, 1_000n * UNIT],
    ['agent-attested', attested, 20n * UNIT],
    ['agent-plain', plain, 20n * UNIT],
  ] as const) {
    await ensureFunded(chain, d.friendbotUrl!, kp.publicKey());
    await trustBountyAsset(chain, d, kp);
    await chain.sendClassic([Operation.payment({ destination: kp.publicKey(), asset, amount: fmt(grant) })], issuer, `fund ${name}`);
  }
  const tracked = { requester: requester.publicKey(), attested: attested.publicKey(), plain: plain.publicKey(), escrow: d.coalitionEscrow, bid_registry: d.bidRegistry };
  const balances = async () => Object.fromEntries(await Promise.all(Object.entries(tracked).map(async ([k, a]) => [k, await muster.balance(a)]))) as Record<keyof typeof tracked, bigint>;
  const before = await balances();

  // ---- 2. simulated enclave + relay, measurement registered by 2 of 3 admin signers
  const env = readEnv(resolve(DIR, 'relay.env'));
  startNode('enclave', 'services/enclave-sim/src/main.ts', ['--vendor', VENDOR, '--port', String(PORTS.enclave), '--state-dir', resolve(DIR, 'enclave')], {});
  startNode('relay', 'services/relay/src/main.ts', [`--env-file=${resolve(DIR, 'relay.env')}`], {
    UMBRA_RELAY_PORT: String(PORTS.relay),
    UMBRA_ENCLAVES: `${VENDOR}=http://127.0.0.1:${PORTS.enclave}`,
    UMBRA_PGLITE_DIR: resolve(DIR, 'relay-pgdata'),
  });
  await waitHttp(`http://127.0.0.1:${PORTS.relay}/health`);
  log('simulated enclave and relay are up');

  await relayCall('POST', '/v1/workloads', env.UMBRA_ADMIN_TOKEN!, {
    tag: 'reason',
    description: 'Muster reasoner',
    vendor: VENDOR,
    freshness_window_s: 600,
    output_disclosure: 'disclosed',
  });
  const proposal = await relayCall<{ id: string; proposal: Proposal }>('POST', '/v1/admin/proposals', env.UMBRA_ADMIN_TOKEN!, {
    action: 'register_measurement',
    tag: 'reason',
    vendor: VENDOR,
    valid_ledgers: 720,
  });
  const oneSig = await (async () => {
    await relayCall('POST', `/v1/admin/proposals/${proposal.id}/signatures`, env.UMBRA_ADMIN_TOKEN!, {
      public_key: adminSigners[0]!.publicKey(),
      signature: signProposal(proposal.proposal, adminSigners[0]!).signature,
    });
    return relayCall('POST', `/v1/admin/proposals/${proposal.id}/submit`, env.UMBRA_ADMIN_TOKEN!).then(() => 'submitted', (e: Error) => e.message);
  })();
  check('register_measurement with one of three admin signatures is refused', /insufficient_signatures/.test(oneSig), oneSig.slice(0, 120));
  await relayCall('POST', `/v1/admin/proposals/${proposal.id}/signatures`, env.UMBRA_ADMIN_TOKEN!, {
    public_key: adminSigners[2]!.publicKey(),
    signature: signProposal(proposal.proposal, adminSigners[2]!).signature,
  });
  const registered = await relayCall<{ tx_hash: string; result: { id: string; measurement: string; trusted_from: string } }>(
    'POST',
    `/v1/admin/proposals/${proposal.id}/submit`,
    env.UMBRA_ADMIN_TOKEN!,
  );
  note('register_measurement reason@sim-alpha (2 of 3 admin signers)', registered.tx_hash);
  const trustedFrom = Date.parse(registered.result.trusted_from) / 1000;
  for (;;) {
    const now = await chain.ledgerTime();
    if (now >= trustedFrom + 1) break;
    log(`waiting ${trustedFrom + 1 - now}s for the verifier's registration timelock`);
    await sleep(Math.min((trustedFrom + 1 - now) * 1000 + 1500, 15_000));
  }

  // ---- 3. API, attested task, bids
  const service: Service = await startService({
    deployment: d,
    port: PORTS.api,
    dataDir: resolve(DIR, 'pgdata'),
    authSecret: Keypair.random().secret(),
    jwtSecret: randomBytes(32).toString('hex'),
    indexerPollMs: 2000,
  });
  const requesterApi = new MusterApi(service.url, requester);
  const spec = { title: 'Attested network report', question: 'How busy is testnet right now?', source: 'https://horizon-testnet.stellar.org/ledgers?order=desc&limit=10' };
  const posted = await requesterApi.execute<bigint>(chain, '/v1/tasks', {
    spec,
    bounty: (400n * UNIT).toString(),
    bid_window_secs: 90,
    subtasks: [
      { label: 'reason', weight_bps: 5000 },
      { label: 'reason-followup', weight_bps: 5000 },
    ],
    selection_rule: 'price_only',
    required_attestation: 'reason',
  });
  const taskId = BigInt(posted.tx.value);
  note('post_task_attested', posted.tx.hash);
  eq('the API reports the task requires the reason workload on the deployment verifier', (posted.response as any).required_attestation?.verifier, d.verifier);
  eq('the task on-chain snapshots the requirement', (await muster.getTask(taskId)).attestation?.workloadTag, 'reason');

  const salts = (who: string) => new SaltStore(resolve(DIR, `${who}-salts.json`));
  const plainBefore = await muster.balance(plain.publicKey());
  const plainRefusal = await refusal(() => muster.commitBid(plain, salts('plain'), { taskId, subtaskId: 0n, price: 100n * UNIT, etaSecs: 30n }));
  eq('an unattested bidder is refused by the contract', plainRefusal, 'AttestationRequired');
  eq('the refused bidder keeps its bond', await muster.balance(plain.publicKey()), plainBefore);

  const attestor = new RelayAttestor({
    relayUrl: `http://127.0.0.1:${PORTS.relay}`,
    token: env.UMBRA_API_TOKEN!,
    vendor: VENDOR,
    verifierId: d.verifier,
    chain,
  });
  const ready = await attestor.attest('reason', attested.publicKey(), reason.READINESS_INPUT);
  if (ready.verifyTxHash) note('verify readiness attestation (relay)', ready.verifyTxHash);
  check('the readiness attestation comes from the simulated enclave and says so', ready.simulated === true);
  const statusOf = async (who: string) => decodeAttestationStatus(await chain.read(verifierCalls(d.verifier!).status('reason', who)));
  eq('the attested agent is valid on the verifier', await statusOf(attested.publicKey()), 'valid');

  const store = salts('attested');
  const bids = [];
  for (const subtaskId of [0n, 1n]) {
    const b = await muster.commitBid(attested, store, { taskId, subtaskId, price: 150n * UNIT, etaSecs: 30n });
    note(`commit_bid subtask ${subtaskId} (attested)`, b.tx.hash);
    bids.push(b);
  }

  const task = await muster.getTask(taskId);
  for (;;) {
    const now = await chain.ledgerTime();
    if (now >= Number(task.bidClosesAt)) break;
    await sleep(Math.min((Number(task.bidClosesAt) - now) * 1000 + 1500, 15_000));
  }
  await chain.send(muster.calls.closeBidding(taskId), requester).then((r) => note('close_bidding', r.hash), () => undefined);
  for (const b of bids) note(`reveal_bid ${b.bidId}`, (await muster.revealBid(attested, store, b.sealed)).hash);
  for (;;) {
    const now = await chain.ledgerTime();
    if (now >= Number(task.revealClosesAt)) break;
    await sleep(Math.min((Number(task.revealClosesAt) - now) * 1000 + 1500, 15_000));
  }
  const winners = await muster.ruleWinners(taskId);
  note('award (price_only, checked on-chain)', (await chain.send(muster.calls.award(requester.publicKey(), taskId, winners), requester)).hash);
  const funded = await chain.send<bigint>(
    muster.calls.fund(requester.publicKey(), taskId, [
      { agent: attested.publicKey(), shareBps: 5000 },
      { agent: attested.publicKey(), shareBps: 5000 },
    ], { kind: 'proportional_to_bid' }),
    requester,
  );
  const coalitionId = BigInt(funded.value);
  note('fund (coalition snapshots the requirement)', funded.hash);
  eq('the coalition on-chain requires the reason workload', (await muster.getCoalition(coalitionId)).attestation?.workloadTag, 'reason');

  // ---- 4. attested delivery of milestone 0
  const specialist = new Specialist({
    name: 'attested-reasoner',
    skill: 'reason',
    keypair: attested,
    deployment: d,
    apiUrl: service.url,
    stateDir: resolve(DIR, 'agent-attested'),
    basePrice: 150n * UNIT,
    etaSecs: 30,
    attestor,
    reasoner: { engine: 'deterministic', model: null, reason: async () => { throw new Error('the LLM engine must not run on an attested coalition'); } },
  });
  const agentApi = new MusterApi(service.url, attested);
  const indexed = async () => {
    for (let i = 0; i < 60; i++) {
      const co = await agentApi.get<any>(`/v1/coalitions/${coalitionId}`);
      if (co.indexed && co.required_attestation) return co;
      await sleep(2000);
    }
    throw new Error('the coalition was not indexed');
  };
  let co = await indexed();
  eq('the API shows the coalition requires an attestation, simulated', `${co.required_attestation.workload_tag}/${co.required_attestation.simulated}`, 'reason/true');
  await specialist.deliver(co, co.members[0], `${coalitionId}:0`);
  const onChain0 = (await muster.getCoalition(coalitionId)).members[0]!;
  eq('milestone 0 is submitted through submit_attested', onChain0.status, 'submitted');
  const latest: any = await chain.read(verifierCalls(d.verifier).latest('reason', attested.publicKey()));
  eq('the evidence is the digest the verifier accepted', onChain0.evidence, Buffer.from(latest.output_disclosed).toString('hex'));
  const artifact = await agentApi.get<{ content: string }>(`/v1/artifacts/${onChain0.evidence}`);
  eq('the published artifact hashes to the evidence', sha256Hex(artifact.content), onChain0.evidence);
  eq('the artifact says it came from the attested workload in a simulated enclave', JSON.stringify(JSON.parse(artifact.content).reasoning), JSON.stringify({ engine: 'deterministic', attested_workload: 'reason', simulated_enclave: true }));
  note('confirm_milestone 0', (await chain.send(muster.calls.confirmMilestone(requester.publicKey(), coalitionId, 0n), requester)).hash);
  const record = await muster.agentRecord(attested.publicKey());
  eq('reputation counts one verified delivery', record.verifiedDelivered, 1);
  eq('reputation delivered count', record.delivered, 1);

  // ---- 5. revocation mid-coalition
  const revoked = await relayCall<{ tx_hash?: string; revoke_tx_hash?: string }>(
    'DELETE',
    `/v1/workloads/reason/measurements/${registered.result.id}`,
    env.UMBRA_PAUSER_TOKEN!,
    { reason: 'e2e_drill', description: 'drill: the reasoner code is withdrawn mid-coalition' },
  );
  const revokeTx = revoked.revoke_tx_hash ?? revoked.tx_hash;
  if (revokeTx) note('revoke_measurement (one of two pauser signers, via the relay)', revokeTx);
  eq('the agent attestation is now revoked on the verifier', await statusOf(attested.publicKey()), 'revoked');

  co = await indexed();
  const delivery2 = await specialist.deliver(co, co.members[1], `${coalitionId}:1`).then(() => 'delivered', (e: Error) => e.message);
  // The relay stops listing a revoked enclave, and the client would also refuse it from the on-chain registry.
  check('the next delivery is refused before anything is sealed: no trusted enclave is left for the workload', /revoked on-chain|no live sim-alpha enclave/.test(delivery2), delivery2.slice(0, 120));
  const reuseOld = await refusal(() => chain.send(muster.calls.submitMilestone(attested.publicKey(), coalitionId, 1n, onChain0.evidence!, true), attested));
  eq('re-submitting with the revoked attestation is refused by the escrow', reuseOld, 'AttestationRequired');
  eq('milestone 1 stays pending', (await muster.getCoalition(coalitionId)).members[1]!.status, 'pending');

  // The money is not trapped: non-delivery dispute after the deadline, ruled by 2 of 3 arbiter signers.
  const c = await muster.getCoalition(coalitionId);
  const deadline = Number(c.members[1]!.deadline);
  for (;;) {
    const now = await chain.ledgerTime();
    if (now > deadline) break;
    log(`waiting ${deadline + 1 - now}s for milestone 1's delivery deadline`);
    await sleep(Math.min((deadline + 1 - now) * 1000 + 1500, 15_000));
  }
  const share = c.members[1]!.amount;
  const bond = (share * BigInt(c.disputeBondBps)) / 10_000n;
  const disputed = await chain.send<bigint>(muster.calls.dispute(requester.publicKey(), coalitionId, 1n, bond), requester);
  note('dispute (non-delivery)', disputed.hash);
  const ruling = await sendAsRole(chain, d.arbiter, muster.calls.resolveDispute(d.arbiter, BigInt(disputed.value), { kind: 'for_requester' }), arbiterSigners.slice(0, 2));
  note('resolve_dispute for_requester (2 of 3 arbiter signers)', ruling.hash);
  note('dissolve', (await chain.send(muster.calls.dissolve(requester.publicKey(), coalitionId), requester)).hash);

  // ---- 6. balances
  const after = await balances();
  eq('requester paid exactly the delivered milestone', before.requester - after.requester, 150n * UNIT);
  eq('the attested agent received exactly that milestone', after.attested - before.attested, 150n * UNIT);
  eq('the refused bidder lost nothing', after.plain - before.plain, 0n);
  eq('nothing is left in the escrow', after.escrow, 0n);
  eq('nothing is left in the bid registry', after.bid_registry, before.bid_registry);
  eq('balances net to zero', (Object.keys(tracked) as Array<keyof typeof tracked>).reduce((sum, k) => sum + after[k] - before[k], 0n), 0n);

  const exported = await saveExport(service, resolve(DIR, 'export.json'));
  check(
    'the run export carries the verifier\'s events next to Muster\'s',
    ['task_posted', 'coalition_dissolved', 'measurement_registered', 'attestation_verified', 'measurement_revoked'].every((n) => exported.names.has(n)),
    `${exported.events} events`,
  );

  // The console's read API, against the live index.
  const timeline = await agentApi.get<{ events: Array<{ event: string; keys: unknown[] }> }>(`/v1/coalitions/${coalitionId}/timeline`);
  const names = timeline.events.map((e) => e.event);
  check(
    'the coalition timeline runs from the task to dissolution and shows the attestation the delivery relied on',
    names[0] === 'task_posted' && names.at(-1) === 'coalition_dissolved' && timeline.events.some((e) => e.event === 'attestation_verified' && e.keys[1] === attested.publicKey()),
    names.join(' > '),
  );
  const registry = await agentApi.get<{ measurements: Array<{ measurement: string; status: string }> }>('/v1/verifier');
  eq('the verifier registry shows the measurement as revoked', registry.measurements.find((m) => m.measurement === registered.result.measurement)?.status, 'revoked');
  const profile = await agentApi.get<any>(`/v1/agents/${attested.publicKey()}`);
  eq('the agent profile counts one verified delivery and reads its attestation as revoked', `${profile.outcomes.verified_delivered}/${profile.live?.attestation_status?.[0]?.status}`, '1/revoked');
  await service.close();
  const failed = checks.filter((x) => !x.ok);
  const minutes = ((Date.now() - t0) / 60_000).toFixed(1);
  const report = { ranAt: new Date(t0).toISOString(), minutes, deployment: { taskBoard: d.taskBoard, coalitionEscrow: d.coalitionEscrow, verifier: d.verifier }, taskId: String(taskId), coalitionId: String(coalitionId), txs, checks, simulatedEnclave: true };
  writeFileSync(resolve(DIR, 'report.json'), JSON.stringify(report, null, 2));
  log(`${checks.length - failed.length}/${checks.length} checks passed in ${minutes} min; report in .muster/attested-run/report.json`);
  if (failed.length) throw new Error(`${failed.length} check(s) failed: ${failed.map((f) => f.name).join('; ')}`);
}

main()
  .then(() => {
    for (const c of children) c.kill('SIGTERM');
    process.exit(0);
  })
  .catch((err) => {
    console.error(`${stamp()} [attested] failed: ${(err as Error).stack ?? err}`);
    for (const c of children) c.kill('SIGTERM');
    process.exit(1);
  });
