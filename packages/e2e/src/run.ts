/**
 * `pnpm e2e:muster`: Muster's scenarios against Stellar testnet (`pnpm e2e`
 * runs them beside Umbra's and the attested coalition).
 *
 * Deploys a fresh Muster instance (admin and arbiter as 2-of-3 multisig
 * accounts), starts the indexer/API, starts six reference agents as separate
 * OS processes with separate keys, and drives these through them:
 *
 *   M. a timelocked admin parameter change: refused with one of the three
 *      admin signatures, accepted with two, applied after the timelock;
 *   0. five bidders committing to one task in the same ledger (contention);
 *   1. full sealed-bid flow under a committed `price_only` rule (the
 *      requester's attempt to award a non-winner is rejected by the
 *      contract), losing and non-revealing bidders, a Shapley precommitted
 *      split that two members must accept on-chain, confirmations,
 *      attestations, dissolution;
 *   2. committed reputation-weighted selection + a requester that goes
 *      silent on one milestone, paid by permissionless auto-release;
 *   3. manual selection; a flat split a member declines (deposit refunded,
 *      task funded again proportionally); a dispute on one member while the
 *      others are paid; a ruling refused with one arbiter signature and
 *      accepted with two;
 *   4. the CoalitionLifecycle fast path, with its ledger span;
 *   5. a coalition whose below-bid member never answers: after the
 *      acceptance deadline anyone returns the deposit to the requester.
 *
 * It then asserts every account's balance change against what the contracts
 * say happened, and that no token is left in the escrow or the bid registry.
 *
 * Flags: --reuse  keep the existing .muster/deployment.json instead of
 *                 deploying a fresh instance.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { Asset, Keypair, Operation } from '@stellar/stellar-sdk';
import { shapley } from '@muster/engine';
import {
  ApiError,
  attachSignatures,
  bidCommitment,
  buildRoleTransaction,
  Chain,
  hashJson,
  ensureFunded,
  loadDeployment,
  loadOrCreateKey,
  Muster,
  MusterApi,
  MusterError,
  newSalt,
  proportionalBps,
  signDetached,
  signedWeight,
  transactionHash,
  trustBountyAsset,
  type Deployment,
} from '@muster/sdk';
import { startService, verifySignature, type Service } from '@muster/server';
import { fmt, type Job, type JobResult } from '@muster/agents';
import { deploy, roleSignerKeys } from './deploy.ts';
import { saveExport } from './export.ts';

const DIR = resolve('.muster');
const RUN = resolve(DIR, 'e2e');
const API_PORT = Number(process.env.MUSTER_E2E_PORT ?? 4310);
const HOOK_PORT = API_PORT + 1;
const UNIT = 10_000_000n;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const log = (msg: string) => console.log(`${new Date().toISOString().slice(11, 19)} [e2e] ${msg}`);

// ------------------------------------------------------------------ checks

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
function check(name: string, ok: boolean, detail = ''): void {
  checks.push({ name, ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
function eq(name: string, actual: unknown, expected: unknown): void {
  check(name, String(actual) === String(expected), `expected ${expected}, got ${actual}`);
}

// --------------------------------------------------------------- processes

const children: ChildProcess[] = [];
function spawnNode(script: string, args: string[], env: Record<string, string> = {}): ChildProcess {
  const child = spawn(process.execPath, [resolve(script), ...args], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, ...env },
  });
  children.push(child);
  return child;
}
function killAll(): void {
  for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
}
const exited = (child: ChildProcess) =>
  new Promise<number>((res) => {
    if (child.exitCode !== null) res(child.exitCode);
    else child.once('exit', (code) => res(code ?? 1));
  });

// -------------------------------------------------------------------- main

interface AgentSpec {
  name: string;
  skill: 'scrape' | 'reason' | 'format';
  price: string;
  extra?: string[];
}

const AGENTS: AgentSpec[] = [
  { name: 'scraper-a', skill: 'scrape', price: '100', extra: ['--stellar-8004'] },
  // Asks more than scraper-a at first, then undercuts by 20% after each loss.
  { name: 'scraper-b', skill: 'scrape', price: '110', extra: ['--undercut', '0.2'] },
  // Will not work for less than 60% of what it bid.
  { name: 'reasoner', skill: 'reason', price: '220', extra: ['--stellar-8004', '--min-accept', '0.6'] },
  { name: 'formatter', skill: 'format', price: '60' },
  // Commits one bid and never reveals it: its bond must be forfeited.
  { name: 'ghost', skill: 'format', price: '40', extra: ['--no-reveal', '--max-tasks', '1'] },
];

const SUBTASKS = [
  { label: 'scrape', weightBps: 3000 },
  { label: 'reason', weightBps: 5000 },
  { label: 'format', weightBps: 2000 },
];

async function main(): Promise<void> {
  const reuse = process.argv.includes('--reuse');
  rmSync(RUN, { recursive: true, force: true });
  mkdirSync(RUN, { recursive: true });

  // ---- deployment
  let d: Deployment;
  if (reuse && existsSync(resolve(DIR, 'deployment.json'))) {
    d = loadDeployment(resolve(DIR, 'deployment.json'));
    log(`reusing deployment from ${d.deployedAt}`);
  } else {
    d = await deploy();
  }
  const chain = new Chain({ rpcUrl: d.rpcUrl, networkPassphrase: d.networkPassphrase });
  const muster = new Muster(d, chain);
  const key = (name: string) => loadOrCreateKey(resolve(RUN, 'keys', `${name}.secret`));
  const issuer = loadOrCreateKey(resolve(DIR, 'keys', 'issuer.secret'));
  if (!d.multisig?.admin || !d.multisig.arbiter) throw new Error('this deployment predates multisig roles; run without --reuse');
  // The admin and arbiter are 2-of-3 accounts. Their signer keys play three
  // separate people here; each signature below is made with one key at a time.
  const adminSigners = roleSignerKeys('admin', d.multisig.admin.signers.length);
  const arbiterSigners = roleSignerKeys('arbiter', d.multisig.arbiter.signers.length);
  const P = d.networkPassphrase;
  const requester = key('requester');
  const agentKeys = new Map(AGENTS.map((a) => [a.name, key(a.name)]));
  const acct = (name: string) => agentKeys.get(name)!.publicKey();

  // ---- accounts: friendbot, trustlines, test-asset balances
  log('creating and funding the participants (friendbot + trustlines + test asset)');
  const asset = new Asset(d.asset.code, d.asset.issuer);
  const participants: Array<[string, Keypair, bigint]> = [
    ['requester', requester, 5_000n * UNIT],
    ...AGENTS.map((a) => [a.name, agentKeys.get(a.name)!, 20n * UNIT] as [string, Keypair, bigint]),
  ];
  for (const [name, kp, grant] of participants) {
    await ensureFunded(chain, d.friendbotUrl!, kp.publicKey());
    await trustBountyAsset(chain, d, kp);
    await chain.sendClassic(
      [Operation.payment({ destination: kp.publicKey(), asset, amount: fmt(grant) })],
      issuer,
      `fund ${name}`,
    );
  }

  const tracked: Record<string, string> = {
    requester: requester.publicKey(),
    ...Object.fromEntries(AGENTS.map((a) => [a.name, acct(a.name)])),
    escrow: d.coalitionEscrow,
    bid_registry: d.bidRegistry,
  };
  const balances = async (): Promise<Record<string, bigint>> => {
    const out: Record<string, bigint> = {};
    for (const [name, address] of Object.entries(tracked)) out[name] = await muster.balance(address);
    return out;
  };
  const report: Record<string, unknown> = { deployment: d };
  const before = await balances();
  log(`starting balances: ${Object.entries(before).map(([k, v]) => `${k}=${fmt(v)}`).join(' ')}`);

  // ---- service + webhook receiver
  const service: Service = await startService({
    deployment: d,
    port: API_PORT,
    dataDir: resolve(RUN, 'pgdata'),
    databaseUrl: process.env.DATABASE_URL || undefined,
    authSecret: Keypair.random().secret(),
    jwtSecret: randomBytes(32).toString('hex'),
    indexerPollMs: 2000,
  });
  const hooks: Array<{ type: string; valid: boolean; data: any }> = [];
  let hookSecret = '';
  const hookServer: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const valid = verifySignature(
        hookSecret,
        String(req.headers['x-muster-timestamp']),
        body,
        String(req.headers['x-muster-signature']),
      );
      hooks.push({ type: String(req.headers['x-muster-event']), valid, data: JSON.parse(body).data });
      res.writeHead(valid ? 200 : 401).end();
    });
  });
  await new Promise<void>((r) => hookServer.listen(HOOK_PORT, '127.0.0.1', () => r()));
  const requesterApi = new MusterApi(service.url, requester);
  const hook = await requesterApi.post('/v1/webhooks', { url: `http://127.0.0.1:${HOOK_PORT}/hook` });
  hookSecret = hook.secret;
  log(`webhook registered for ${hook.events.length} event types`);

  // The API refuses to build transactions for anyone it has not authenticated.
  const anon = await fetch(`${service.url}/v1/tasks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  eq('API rejects unauthenticated state-changing calls', anon.status, 401);

  // SEP-10 against the live ledger: the server publishes its key and endpoint,
  // and checks signatures against the account's real signers and thresholds.
  const toml = await (await fetch(`${service.url}/.well-known/stellar.toml`)).text();
  check('SEP-10 stellar.toml advertises WEB_AUTH_ENDPOINT and SIGNING_KEY', /^WEB_AUTH_ENDPOINT = "http:\/\/127\.0\.0\.1:\d+\/auth"$/m.test(toml) && /^SIGNING_KEY = "G[A-Z2-7]{55}"$/m.test(toml));
  const sep10 = async (identity: ConstructorParameters<typeof MusterApi>[1]) => {
    try {
      await new MusterApi(service.url, identity).authenticate();
      return 'token issued';
    } catch (err) {
      return err instanceof ApiError ? `${err.status} ${err.message}` : `error ${(err as Error).message}`;
    }
  };
  const arbiterMaster = loadOrCreateKey(resolve(DIR, 'keys', 'arbiter.secret'));
  check('SEP-10 one of three arbiter signers cannot authenticate the arbiter account', /^400 .*do not meet threshold 2/.test(await sep10({ account: d.arbiter, signers: [arbiterSigners[0]!] })), await sep10({ account: d.arbiter, signers: [arbiterSigners[0]!] }));
  check('SEP-10 the arbiter account\'s own key (weight 0) cannot authenticate it', /^400 /.test(await sep10(arbiterMaster)), await sep10(arbiterMaster));
  eq('SEP-10 two arbiter signers authenticate the arbiter account', await sep10({ account: d.arbiter, signers: [arbiterSigners[2]!, arbiterSigners[0]!] }), 'token issued');
  const unfunded = Keypair.random();
  eq('SEP-10 an account that does not exist yet authenticates with its master key', await sep10(unfunded), 'token issued');

  /**
   * Run `call` as a multisig role, the way separate signers would: one
   * prepared transaction, first submitted with a single signature (which the
   * network must refuse), then completed with a second and submitted again.
   */
  async function asRole<S>(role: 'admin' | 'arbiter', unsigned: string, signers: Keypair[], label: string, stateAfterRefusal: () => Promise<S>) {
    const account = (await chain.accountSigners(d[role]))!;
    const hash = transactionHash(unsigned, P);
    const one = attachSignatures(unsigned, P, [signDetached(unsigned, P, signers[0]!)]);
    let rejection = 'accepted';
    try {
      await chain.submit(one, label);
    } catch (err) {
      if (!(err instanceof MusterError)) throw err;
      rejection = err.message;
    }
    const weightOne = signedWeight(one, P, account);
    const afterRefusal = await stateAfterRefusal();
    // The refused transaction consumed nothing: the same one, completed, goes through.
    const two = attachSignatures(one, P, [signDetached(unsigned, P, signers[1]!)]);
    const weightTwo = signedWeight(two, P, account);
    const accepted = await chain.submit(two, label);
    log(`${role} multisig: ${label} refused with 1 of ${account.signers.length - 1} signatures (${rejection}); accepted with 2 (tx ${accepted.hash})`);
    return { hash, rejection, weightOne, weightTwo, accepted, afterRefusal, thresholds: account.thresholds, signers: account.signers };
  }

  // =================================================================== M
  // A timelocked admin parameter change by the 2-of-3 admin account.
  log('--- scenario M: admin parameter change by a 2-of-3 multisig admin');
  const maxBidsBefore = await muster.getParam(d.bidRegistry, 'max_bids');
  const proposal = await asRole(
    'admin',
    await buildRoleTransaction(chain, d.admin, muster.calls.proposeParam(d.bidRegistry, 'max_bids', { kind: 'num', value: 60n })),
    [adminSigners[1]!, adminSigners[2]!],
    'propose_param',
    () => muster.pendingParam(d.bidRegistry, 'max_bids'),
  );
  eq('M the admin account is 2-of-3 with a dead master key', JSON.stringify([proposal.thresholds, proposal.signers.map((x) => x.weight)]), JSON.stringify([{ low: 2, med: 2, high: 2 }, [0, 1, 1, 1]]));
  check('M propose_param with one admin signature is refused by the network', /rejected by the network/.test(proposal.rejection) && !proposal.weightOne.ready, proposal.rejection);
  eq('M nothing was queued by the refused proposal', proposal.afterRefusal, null);
  check('M propose_param with two admin signatures is accepted', proposal.weightTwo.ready && proposal.accepted.hash === proposal.hash, `tx ${proposal.accepted.hash}`);
  const pendingChange = await muster.pendingParam(d.bidRegistry, 'max_bids');
  eq('M the change is queued behind the timelock, not applied', `${pendingChange?.value.value}/${(await muster.getParam(d.bidRegistry, 'max_bids'))?.value}`, `60/${maxBidsBefore?.value}`);
  const early = await muster.send(muster.calls.applyParam(d.bidRegistry, 'max_bids'), requester).then(() => 'applied', (err: Error) => err.message);
  check('M applying before the timelock is rejected', /TimelockNotElapsed/.test(early), early);
  report.multisig_admin = {
    account: d.admin,
    signers: d.multisig.admin,
    propose_param_tx: proposal.accepted.hash,
    one_signature_rejection: proposal.rejection,
    applicable_at: Number(pendingChange?.eta ?? 0),
  };

  // =================================================================== 0
  // Five bidders commit to one task with transactions that were all simulated
  // against the same ledger state and submitted together. On Soroban that is
  // exactly the situation in which a counter-based design fails all but one.
  log('--- scenario 0: five sealed bids simulated against the same state and submitted at once; then cancel');
  {
    const posted = await muster.send<bigint>(
      muster.calls.postTask({ requester: requester.publicKey(), specHash: hashJson({ warmup: randomBytes(8).toString('hex') }), bounty: 100n * UNIT, bidWindowSecs: 600 }),
      requester,
    );
    const warmup = BigInt(posted.value);
    await sleep(6000); // let every RPC node see the new task before simulating against it
    const signed: string[] = [];
    for (const a of AGENTS) {
      const kp = agentKeys.get(a.name)!;
      const commitment = bidCommitment({ registry: d.bidRegistry, taskId: warmup, subtaskId: 0n, bidder: kp.publicKey(), price: 50n * UNIT, etaSecs: 60n, salt: newSalt() });
      signed.push(chain.sign(await chain.buildUnsigned(kp.publicKey(), muster.calls.commitBid(kp.publicKey(), warmup, 0n, commitment)), kp));
    }
    const outcomes = await Promise.allSettled(signed.map((x) => chain.submit<bigint>(x, 'commit_bid')));
    const ok = outcomes.filter((o) => o.status === 'fulfilled') as Array<PromiseFulfilledResult<{ ledger: number; value: bigint; hash: string }>>;
    for (const o of outcomes) if (o.status === 'rejected') log(`concurrent commit failed: ${String(o.reason?.message).slice(0, 300)}`);
    eq('S0 all five concurrently submitted commitments succeeded without a retry', ok.length, 5);
    const ledgerCounts = new Map<number, number>();
    for (const o of ok) ledgerCounts.set(o.value.ledger, (ledgerCounts.get(o.value.ledger) ?? 0) + 1);
    const sameLedger = Math.max(0, ...ledgerCounts.values());
    check('S0 at least two of them landed in the same ledger', sameLedger >= 2, `${sameLedger} in one ledger; ledgers ${[...ledgerCounts.keys()].join('/')}`);
    eq('S0 the registry lists five bids', (await muster.bidsForTask(warmup)).length, 5);
    eq('S0 bid ids are the deterministic per-bidder ids', ok.map((o) => String(o.value.value)).sort().join(','), (await Promise.all(AGENTS.map((a) => chain.read<bigint>(muster.calls.bidId(warmup, 0n, acct(a.name)))))).map(String).sort().join(','));
    // Cancelling makes the bidders whole: the sweep returns every bond.
    const cancelled = await muster.send(muster.calls.cancel(requester.publicKey(), warmup), requester);
    const swept = await muster.send<number>(muster.calls.sweepUnrevealed(warmup), requester);
    eq('S0 cancelling returned all five bonds', swept.value, 5);
    eq('S0 bid registry holds nothing after the cancelled task', await muster.balance(d.bidRegistry), 0n);
    report.concurrency = { task_id: warmup.toString(), commit_txs: ok.map((o) => o.value.hash), commits_per_ledger: Object.fromEntries(ledgerCounts), cancel_tx: cancelled.hash, sweep_tx: swept.hash };
  }

  // ---- agents: one OS process and one key each
  const env = { MUSTER_DEPLOYMENT: resolve(DIR, 'deployment.json'), MUSTER_API_URL: service.url };
  for (const a of AGENTS) {
    spawnNode(
      'packages/agents/src/agent.ts',
      [
        '--name', a.name, '--skill', a.skill, '--price', a.price, '--eta', '60',
        '--key', resolve(RUN, 'keys', `${a.name}.secret`),
        '--state', resolve(RUN, 'agents', a.name),
        ...(a.extra ?? []),
      ],
      env,
    );
  }

  async function runLead(job: Job): Promise<JobResult> {
    const jobFile = resolve(RUN, `${job.name}.job.json`);
    const outFile = resolve(RUN, `${job.name}.result.json`);
    writeFileSync(jobFile, JSON.stringify({ ...job, bounty: job.bounty.toString() }, null, 2));
    const child = spawnNode(
      'packages/agents/src/lead.ts',
      ['--job', jobFile, '--out', outFile, '--key', resolve(RUN, 'keys', 'requester.secret'), '--name', 'lead'],
      env,
    );
    const code = await exited(child);
    if (!existsSync(outFile)) throw new Error(`lead agent exited with ${code} without a result for ${job.name}`);
    return JSON.parse(readFileSync(outFile, 'utf8')) as JobResult;
  }

  const spec = (title: string) => ({
    title,
    source: 'https://horizon-testnet.stellar.org/ledgers?order=desc&limit=10',
    question: 'How busy has the Stellar testnet been over the last ten ledgers?',
    nonce: randomBytes(8).toString('hex'),
  });
  const bidWindowSecs = Number(process.env.MUSTER_E2E_BID_WINDOW_SECS ?? 120);
  const results: JobResult[] = [];
  const bidder = (r: JobResult, subtask: number) => r.selection.selections[subtask].winner.bidder as string;
  const settled = async (r: JobResult) => muster.getCoalition(BigInt(r.coalitionId));

  // =================================================================== 1
  log('--- scenario 1: full sealed-bid flow, price-only selection, Shapley precommitted split');
  const characteristicFunction = { scrape: 100, 'scrape+reason': 700, 'scrape+format': 200, 'scrape+reason+format': 1000 };
  const expectedShapley = shapley({ players: SUBTASKS.map((s) => s.label), values: characteristicFunction });
  const r1 = await runLead({
    name: 'scenario-1',
    spec: spec('Testnet activity report #1'),
    bounty: 1_000n * UNIT,
    bidWindowSecs,
    subtasks: SUBTASKS,
    rule: 'price_only',
    split: 'shapley_precommit',
    characteristicFunction,
    policy: { attemptRuleViolation: true },
  });
  results.push(r1);
  {
    const c = await settled(r1);
    const bids = await muster.bidsForTask(BigInt(r1.taskId));
    const t = await muster.getTask(BigInt(r1.taskId));
    eq('S1 the task committed on-chain to price_only', t.selection.kind, 'price_only');
    check(
      'S1 awarding a non-winner under the committed rule is rejected by the contract (RuleViolation)',
      r1.ruleViolation?.rejected === true && r1.ruleViolation.contractError === 'RuleViolation',
      r1.ruleViolation ? `bids ${r1.ruleViolation.attemptedBidIds.join(',')}: ${r1.ruleViolation.message}` : 'no attempt was made',
    );
    eq('S1 the losing bid the requester tried to award was scraper-b\'s', bids.find((b) => b.bidId.toString() === r1.ruleViolation?.attemptedBidIds[0])?.bidder, acct('scraper-b'));
    eq('S1 awarded bids = the contract\'s own rule_winners = the engine\'s selection', t.awards.map((a) => a.bidId).join(','), (await muster.ruleWinners(BigInt(r1.taskId))).join(','));
    eq('S1 engine and contract agree', r1.selection.winning_bid_ids.join(','), r1.selection.contract_winning_bid_ids.join(','));
    // Consent: the Shapley split pays the reasoner and the formatter less than they bid.
    eq('S1 the Shapley split committed "reason" and "format" to less than their bids', r1.consent.map((x) => `${x.split}:${x.belowBid.join('+')}:${x.outcome}`).join(' '), 'shapley_precommit:1+2:accepted');
    check('S1 both members accepted on-chain before the coalition formed', c.members.every((m) => m.accepted) && c.formedAt > c.fundedAt, `funded ${c.fundedAt}, formed ${c.formedAt}`);
    check('S1 accepted amounts are below the bids, and are exactly what was paid', [1, 2].every((i) => c.members[i]!.amount < c.members[i]!.bidPrice && c.members[i]!.paidAmount === c.members[i]!.amount), c.members.map((m) => `${fmt(m.paidAmount)}/${fmt(m.bidPrice)}`).join(' '));
    const acceptances = await service.db.query(`SELECT tx_hash, data FROM chain_event WHERE topic = 'split_accepted' AND data->'topics'->>0 = $1 ORDER BY id`, [r1.coalitionId]);
    eq('S1 two split_accepted events, the second forming the coalition', acceptances.map((a) => String(a.data.formed)).join(','), 'false,true');
    for (const a of acceptances) r1.txs[`accept_split_${a.data.topics[1]}`] = a.tx_hash;
    // What produced the "reason" artifact is stated in the artifact whose hash is on-chain.
    const analysis = JSON.parse((await requesterApi.get(`/v1/artifacts/${c.members[1]!.evidence}`)).content);
    const expectedEngine = process.env.ANTHROPIC_API_KEY ? 'llm' : 'deterministic';
    eq(`S1 the reasoner's artifact declares its engine (${expectedEngine}: ANTHROPIC_API_KEY ${process.env.ANTHROPIC_API_KEY ? 'set' : 'not set'})`, analysis.reasoning?.engine, expectedEngine);
    report.reasoner = { engine: analysis.reasoning?.engine, model: analysis.reasoning?.model ?? null, artifact: c.members[1]!.evidence };
    eq('S1 five sealed bids were committed', bids.length, 5);
    eq('S1 cheapest scraper (scraper-a) won "scrape"', bidder(r1, 0), acct('scraper-a'));
    eq('S1 losing bidder (scraper-b) was rejected', bids.find((b) => b.bidder === acct('scraper-b'))?.status, 'rejected');
    const ghostBid = bids.find((b) => b.bidder === acct('ghost'));
    eq('S1 non-revealing bidder is void', ghostBid?.status, 'void');
    eq('S1 non-revealing bidder bond no longer held', ghostBid?.bondHeld, 0n);
    eq('S1 one unrevealed bid swept', r1.swept, 1);
    eq('S1 escrow funded with the sum of accepted bids', c.fundedAmount, 380n * UNIT);
    eq('S1 split method is shapley_precommit', c.splitMethod, 'shapley_precommit');
    eq('S1 on-chain split commitment = hash of the declared characteristic function', c.splitCommitment, expectedShapley.commitment.toString('hex'));
    eq('S1 committed shares = Shapley shares', c.members.map((m) => m.shareBps).join('/'), expectedShapley.bps.join('/'));
    eq('S1 shares sum to 10000 bps', c.members.reduce((a, m) => a + m.shareBps, 0), 10_000);
    eq('S1 all members paid', c.members.map((m) => m.status).join(','), 'paid,paid,paid');
    eq('S1 paid amounts sum to funded amount', c.members.reduce((a, m) => a + m.paidAmount, 0n), c.fundedAmount);
    eq('S1 coalition dissolved', c.status, 'dissolved');
    eq('S1 task complete', (await muster.getTask(BigInt(r1.taskId))).status, 'complete');
    eq('S1 scraper-a reputation after one delivery', await muster.score(acct('scraper-a')), 20);
  }

  // =================================================================== 2
  log('--- scenario 2: reputation-weighted selection, requester silent on "reason" -> auto-release');
  const r2 = await runLead({
    name: 'scenario-2',
    spec: spec('Testnet activity report #2'),
    bounty: 1_000n * UNIT,
    bidWindowSecs,
    subtasks: SUBTASKS,
    rule: 'price_reputation_weighted',
    ruleOptions: { weight: 1 },
    split: 'proportional_to_bid',
    policy: { silentOn: [1] },
  });
  results.push(r2);
  {
    const c = await settled(r2);
    const t2 = await muster.getTask(BigInt(r2.taskId));
    eq('S2 the task committed on-chain to price_reputation_weighted, weight 1.00', JSON.stringify(t2.selection), JSON.stringify({ kind: 'price_reputation_weighted', weightHundredths: 100 }));
    eq('S2 awarded bids = the contract\'s own rule_winners', t2.awards.map((a) => a.bidId).join(','), (await muster.ruleWinners(BigInt(r2.taskId))).join(','));
    eq('S2 a proportional split needs nobody\'s further consent', r2.consent.map((x) => x.outcome).join(','), 'not_needed');
    const priceOnlyWinner = r2.priceOnlySelection.selections[0].winner.bidder;
    eq('S2 price-only would have picked the cheaper newcomer (scraper-b)', priceOnlyWinner, acct('scraper-b'));
    eq('S2 reputation-weighted rule picked the veteran (scraper-a)', bidder(r2, 0), acct('scraper-a'));
    check('S2 reputation changed the outcome versus price-only', priceOnlyWinner !== bidder(r2, 0));
    eq('S2 split method is proportional_to_bid', c.splitMethod, 'proportional_to_bid');
    eq('S2 every member is paid exactly its bid', c.members.map((m) => m.paidAmount).join(','), [100n * UNIT, 220n * UNIT, 60n * UNIT].join(','));
    check('S2 requester never confirmed "reason"', r2.txs.confirm_1 === undefined);
    const released = (await service.db.query(
      `SELECT data, tx_hash FROM chain_event WHERE topic = 'milestone_confirmed' AND data->'topics'->>0 = $1 AND data->'topics'->>1 = '1'`,
      [r2.coalitionId],
    ))[0];
    eq('S2 "reason" was paid by auto_release', released?.data?.auto_released, true);
    r2.txs.auto_release_1 = released?.tx_hash;
    eq('S2 coalition dissolved', c.status, 'dissolved');
  }

  // =================================================================== 3
  log('--- scenario 3: manual selection, flat split declined then proportional, dispute on "format", 2-of-3 arbiter');
  // The arbiter is an account, not a key: two of its three signers authenticate and sign for it.
  const arbiterApi = new MusterApi(service.url, { account: d.arbiter, signers: [arbiterSigners[0]!, arbiterSigners[1]!] });
  const lead3 = runLead({
    name: 'scenario-3',
    spec: spec('Testnet activity report #3'),
    bounty: 1_000n * UNIT,
    bidWindowSecs,
    subtasks: SUBTASKS,
    rule: 'manual',
    manualPicks: { scrape: acct('scraper-b'), reason: acct('reasoner'), format: acct('formatter') },
    split: 'flat',
    policy: { disputeOn: [2], disputeReason: 'report formatting does not match the brief' },
  });
  // Meanwhile, play the arbiter: wait for the dispute, check the others got paid, then rule.
  let dispute3: { id: string; coalition: string } | undefined;
  for (let i = 0; i < 400 && !dispute3; i++) {
    await sleep(3000);
    const hit = hooks.find((h) => h.type === 'coalition.milestone_disputed' && !results.some((r) => r.coalitionId === h.data.contract_escrow_id));
    if (hit) dispute3 = { id: hit.data.contract_dispute_id, coalition: hit.data.contract_escrow_id };
  }
  if (!dispute3) throw new Error('scenario 3: no dispute was observed');
  log(`arbiter saw dispute ${dispute3.id} on coalition ${dispute3.coalition} (via webhook)`);
  let frozen = await muster.getCoalition(BigInt(dispute3.coalition));
  for (let i = 0; i < 60 && !(frozen.members[0]!.status === 'paid' && frozen.members[1]!.status === 'paid'); i++) {
    await sleep(3000);
    frozen = await muster.getCoalition(BigInt(dispute3.coalition));
  }
  eq('S3 other members were paid while the dispute was open', frozen.members.map((m) => m.status).join(','), 'paid,paid,disputed');
  eq('S3 exactly one dispute open', frozen.openDisputes, 1);
  eq('S3 coalition status is disputed', frozen.status, 'disputed');
  const disputeRow = await muster.getDispute(BigInt(dispute3.id));
  eq('S3 escrow holds exactly the frozen share plus the bond', await muster.balance(d.coalitionEscrow), frozen.members[2]!.amount + disputeRow.bond);
  // The API prepares the ruling for the arbiter account; the signers sign it one at a time.
  const prepared = await arbiterApi.post(`/v1/disputes/${dispute3.id}/resolve`, { outcome: 'split', member_bps: 6000 });
  const ruling = await asRole('arbiter', prepared.xdr, [arbiterSigners[0]!, arbiterSigners[1]!], 'resolve_dispute', async () => (await muster.getDispute(BigInt(dispute3!.id))).status);
  eq('S3 the arbiter account is 2-of-3 with a dead master key', JSON.stringify([ruling.thresholds, ruling.signers.map((x) => x.weight)]), JSON.stringify([{ low: 2, med: 2, high: 2 }, [0, 1, 1, 1]]));
  check('S3 resolve_dispute with one of three arbiter signatures is refused by the network', /rejected by the network/.test(ruling.rejection) && !ruling.weightOne.ready, ruling.rejection);
  eq('S3 the dispute is still open after the refused ruling', ruling.afterRefusal, 'open');
  check('S3 resolve_dispute with two arbiter signatures is accepted', ruling.weightTwo.ready && ruling.accepted.hash === ruling.hash, `tx ${ruling.accepted.hash}`);
  log(`arbiter resolved dispute ${dispute3.id}: 60% to the member, 40% back to the requester (tx ${ruling.accepted.hash})`);
  report.multisig_arbiter = { account: d.arbiter, signers: d.multisig.arbiter, resolve_dispute_tx: ruling.accepted.hash, one_signature_rejection: ruling.rejection };
  const r3 = await lead3;
  r3.txs.resolve_dispute = ruling.accepted.hash;
  results.push(r3);
  const aborted: Awaited<ReturnType<typeof muster.getCoalition>>[] = [];
  {
    const c = await settled(r3);
    const t3 = await muster.getTask(BigInt(r3.taskId));
    eq('S3 the task is labelled manual: its selection is not verified on-chain', t3.selection.kind, 'manual');
    eq('S3 the API says so too', JSON.stringify((await requesterApi.get(`/v1/tasks/${r3.taskId}`)).selection), JSON.stringify({ rule: 'manual', weight_hundredths: null, verified_on_chain: false }));
    eq('S3 manual rule awarded "scrape" to scraper-b', bidder(r3, 0), acct('scraper-b'));
    // Consent: the flat split offered the reasoner about 53% of its bid; it wants 60%.
    eq('S3 funding attempts: flat declined, then proportional', r3.consent.map((x) => `${x.split}:${x.belowBid.join('+')}:${x.outcome}`).join(' '), 'flat:1:declined proportional_to_bid::not_needed');
    eq('S3 it was the reasoner that declined', r3.consent[0]?.declinedBy, acct('reasoner'));
    const first = await muster.getCoalition(BigInt(r3.consent[0]!.coalitionId));
    aborted.push(first);
    eq('S3 the declined coalition is aborted with the whole deposit refunded', `${first.status}/${first.refunded === first.fundedAmount}/${first.released}`, 'aborted/true/0');
    eq('S3 the declined split was flat', `${first.splitMethod} ${first.members.map((m) => m.shareBps).join('/')}`, 'flat 3334/3333/3333');
    check('S3 the flat split offered the reasoner less than 60% of its bid', first.members[1]!.amount * 10n < first.members[1]!.bidPrice * 6n && !first.members[1]!.accepted, `${fmt(first.members[1]!.amount)} of ${fmt(first.members[1]!.bidPrice)}`);
    eq('S3 the task was funded again and its live coalition is the second one', `${t3.coalitionId}`, r3.coalitionId);
    eq('S3 split method is proportional_to_bid after the decline', c.splitMethod, 'proportional_to_bid');
    eq('S3 proportional shares', c.members.map((m) => m.shareBps).join('/'), proportionalBps(c.members.map((m) => m.bidPrice)).join('/'));
    const share = c.members[2]!.amount;
    eq('S3 disputed member received 60% of its share', c.members[2]!.paidAmount, (share * 6000n) / 10_000n);
    eq('S3 requester refunded the remaining 40%', c.refunded, share - (share * 6000n) / 10_000n);
    eq('S3 released + refunded = funded', c.released + c.refunded, c.fundedAmount);
    eq('S3 dispute status', (await muster.getDispute(BigInt(dispute3.id))).status, 'resolved_split');
    eq('S3 coalition dissolved', c.status, 'dissolved');
    eq('S3 formatter carries a "disputed" attestation', (await muster.agentRecord(acct('formatter'))).disputed, 1);
  }

  // =================================================================== 4
  log('--- scenario 4: CoalitionLifecycle fast path');
  const fastMembers = [
    { agent: acct('scraper-a'), price: (30n * UNIT).toString(), share_bps: 3000 },
    { agent: acct('reasoner'), price: (50n * UNIT).toString(), share_bps: 5000 },
    { agent: acct('formatter'), price: (20n * UNIT).toString(), share_bps: 2000 },
  ];
  const formed = await requesterApi.execute<bigint>(chain, '/v1/fast', { spec: spec('Fast-path activity report'), members: fastMembers });
  const fastId = BigInt(formed.tx.value);
  log(`fast_form_and_execute: coalition ${fastId} posted, awarded and funded in ledger ${formed.tx.ledger} (tx ${formed.tx.hash})`);
  await sleep(6000); // let every RPC node see the ledger that created it
  let fast = await muster.getCoalition(fastId);
  for (let i = 0; i < 100 && !fast.members.every((m) => m.status === 'submitted'); i++) {
    await sleep(3000);
    fast = await muster.getCoalition(fastId);
  }
  eq('S4 all fast-path members submitted', fast.members.map((m) => m.status).join(','), 'submitted,submitted,submitted');
  const settledFast = await requesterApi.execute<number>(chain, `/v1/coalitions/${fastId}/fast-settle`);
  fast = await muster.getCoalition(fastId);
  const fastSubmitLedgers = (
    await (async () => {
      for (let i = 0; i < 20; i++) {
        const rows = await service.db.query(`SELECT ledger FROM chain_event WHERE topic = 'milestone_submitted' AND data->'topics'->>0 = $1`, [fastId.toString()]);
        if (rows.length === 3) return rows;
        await sleep(2000);
      }
      return [];
    })()
  ).map((r) => Number(r.ledger));
  const fastSpan = settledFast.tx.ledger - formed.tx.ledger + 1;
  log(`fast_settle confirmed ${settledFast.tx.value} milestones and dissolved in ledger ${settledFast.tx.ledger} (tx ${settledFast.tx.hash})`);
  log(`fast path spanned ${fastSpan} ledgers end to end (form ${formed.tx.ledger}, submits ${fastSubmitLedgers.join('/')}, settle ${settledFast.tx.ledger})`);
  eq('S4 fast_settle confirmed three milestones', settledFast.tx.value, 3);
  eq('S4 fast coalition dissolved', fast.status, 'dissolved');
  eq('S4 fast members paid their pre-agreed prices', fast.members.map((m) => m.paidAmount).join(','), [30n * UNIT, 50n * UNIT, 20n * UNIT].join(','));
  check('S4 fast task flagged fast_path and complete', await muster.getTask(fast.taskId).then((t) => t.fastPath && t.status === 'complete'));
  // Formation itself is one transaction, hence one ledger; a sealed-bid task needs two whole windows first.
  const s1Span = r1.ledgers.dissolve! - r1.ledgers.post_task! + 1;
  check('S4 fast path is far shorter than the auction path', fastSpan < s1Span, `${fastSpan} ledgers vs ${s1Span} for scenario 1`);
  report.fast_path = {
    coalition_id: fastId.toString(),
    form_tx: formed.tx.hash,
    form_ledger: formed.tx.ledger,
    submit_ledgers: fastSubmitLedgers,
    settle_tx: settledFast.tx.hash,
    settle_ledger: settledFast.tx.ledger,
    ledgers_spanned: fastSpan,
    scenario_1_ledgers_spanned: s1Span,
  };

  // =================================================================== 5
  // A member that was committed less than it agreed to and never answers.
  log('--- scenario 5: below-bid member stays silent -> deposit returned after the acceptance deadline');
  const [mute, bystander] = [Keypair.random().publicKey(), Keypair.random().publicKey()];
  const requesterBefore5 = await muster.balance(requester.publicKey());
  const stalled = await requesterApi.execute<bigint>(chain, '/v1/fast', {
    spec: spec('A split nobody agreed to'),
    members: [
      { agent: mute, price: (30n * UNIT).toString(), share_bps: 1000 },
      { agent: bystander, price: (30n * UNIT).toString(), share_bps: 9000 },
    ],
  });
  const stalledId = BigInt(stalled.tx.value);
  await sleep(6000);
  let forming = await muster.getCoalition(stalledId);
  eq('S5 the coalition is forming, not formed', forming.status, 'forming');
  eq('S5 only the member committed below its price has to accept', forming.members.map((m) => `${fmt(m.amount)}/${fmt(m.bidPrice)}/${m.accepted}`).join(' '), '6/30/false 54/30/true');
  eq('S5 the escrow holds the deposit meanwhile', await muster.balance(d.coalitionEscrow), 60n * UNIT);
  eq('S5 the task has not started', (await muster.getTask(forming.taskId)).status, 'awarded');
  const ghostApi = new MusterApi(service.url, agentKeys.get('ghost')!);
  const tooEarly = await ghostApi.post(`/v1/coalitions/${stalledId}/abort`).then(() => 'built', (err: Error) => err.message);
  check('S5 nobody can unwind it before the acceptance deadline', /AcceptWindowOpen/.test(tooEarly), tooEarly);
  const reclaim = await requesterApi.post(`/v1/coalitions/${stalledId}/dissolve`).then(() => 'built', (err: Error) => err.message);
  check('S5 the requester has no call that returns the deposit early', /CoalitionNotFormed/.test(reclaim), reclaim);
  log(`waiting for the acceptance deadline (${Number(forming.acceptDeadline) - (await chain.ledgerTime())}s)`);
  while ((await chain.ledgerTime()) < Number(forming.acceptDeadline)) await sleep(5000);
  // Any account may trigger the refund; here it is one with no stake in the coalition.
  let abortTx: { hash: string; ledger: number } | undefined;
  for (let i = 0; i < 8 && !abortTx; i++) {
    try {
      abortTx = (await ghostApi.execute(chain, `/v1/coalitions/${stalledId}/abort`)).tx;
    } catch (err) {
      if (!/AcceptWindowOpen/.test((err as Error).message)) throw err;
      await sleep(4000); // an RPC node a ledger behind the deadline
    }
  }
  forming = await muster.getCoalition(stalledId);
  aborted.push(forming);
  eq('S5 after the deadline a third party aborted it', forming.status, 'aborted');
  eq('S5 the whole deposit went back to the requester', `${forming.refunded}/${(await muster.balance(requester.publicKey())) - requesterBefore5}`, `${60n * UNIT}/0`);
  eq('S5 the escrow is empty again', await muster.balance(d.coalitionEscrow), 0n);
  report.consent_timeout = { coalition_id: stalledId.toString(), fund_tx: stalled.tx.hash, abort_unformed_tx: abortTx?.hash, accept_deadline: Number(forming.acceptDeadline) };

  // The admin's parameter change, proposed at the start, is long past its timelock: anyone applies it.
  const applied = await muster.send(muster.calls.applyParam(d.bidRegistry, 'max_bids'), requester);
  eq('M after the timelock anyone applies the change the admin signers proposed', (await muster.getParam(d.bidRegistry, 'max_bids'))?.value, 60n);
  (report.multisig_admin as Record<string, unknown>).apply_param_tx = applied.hash;

  // =================================================================== 6
  log('--- scenario 6: balances, reputation, indexer, webhooks');
  // Give in-flight agent transactions (none expected) and the indexer a moment.
  await sleep(8000);
  const after = await balances();
  // Every coalition that held funds, including the two that never formed.
  const coalitions = [...(await Promise.all(results.map(settled))), fast, ...aborted];
  const paidTo = (address: string) =>
    coalitions.reduce((sum, c) => sum + c.members.filter((m) => m.agent === address).reduce((a, m) => a + m.paidAmount, 0n), 0n);
  const bond = BigInt(d.params.bid_bond as string);
  const totalReleased = coalitions.reduce((a, c) => a + c.released, 0n);
  const totalFunded = coalitions.reduce((a, c) => a + c.fundedAmount, 0n);
  const totalRefunded = coalitions.reduce((a, c) => a + c.refunded, 0n);
  const delta = (name: string) => after[name]! - before[name]!;
  for (const a of AGENTS) {
    const expected = a.name === 'ghost' ? -bond : paidTo(acct(a.name));
    eq(`balance: ${a.name} changed by exactly what the contracts paid it`, delta(a.name), expected);
  }
  // Requester: paid every funded amount, got back dispute refunds and the forfeited bond.
  eq('balance: requester = -(funded) + refunds + forfeited bid bond', delta('requester'), -totalFunded + totalRefunded + bond);
  eq('balance: funded = released + refunded across all coalitions', totalFunded, totalReleased + totalRefunded);
  eq('balance: escrow holds nothing', after.escrow, 0n);
  eq('balance: bid registry holds no bonds', after.bid_registry, 0n);
  eq('balance: no token created or destroyed', Object.keys(tracked).reduce((a, k) => a + delta(k), 0n), 0n);

  // Reputation: native log, the 8004 mirror, and the API endpoint.
  const rep = await requesterApi.get(`/v1/agents/${acct('scraper-a')}/reputation`);
  const recA = await muster.agentRecord(acct('scraper-a'));
  eq('reputation: API score matches the contract', rep.score, recA.score);
  eq('reputation: scraper-a delivered three coalitions (S1, S2, fast)', recA.delivered, 3);
  check('reputation: API returns the attestation history', rep.history.length === 3, `${rep.history.length} rows`);
  const attestations = Number(await muster.attestationCount());
  eq('reputation: one attestation per settled member', attestations, 12);
  if (d.stellar8004) {
    const ext = await muster.externalSummary(acct('scraper-a'));
    check(
      'reputation: outcomes mirrored into the live Stellar 8004 Validation Registry',
      ext !== null && ext.count === 3n && ext.averageResponse === 100,
      ext ? `${ext.count} validation responses, average ${ext.averageResponse}` : 'no summary: see agent log',
    );
    eq('reputation: API reports the 8004 score', rep.stellar_8004.score, 100);
    const fmtRep = await requesterApi.get(`/v1/agents/${acct('formatter')}/reputation`);
    eq('reputation: an agent that did not opt in has no 8004 record but keeps its native score', `${fmtRep.stellar_8004.agent_id}/${fmtRep.muster.delivered}`, 'null/3');
    report.stellar_8004 = { ...d.stellar8004, scraper_a_agent_id: rep.stellar_8004.agent_id, validations: Number(ext?.count ?? 0) };
  } else {
    log('Stellar 8004 registries were not reachable at deploy time: native attestation log only');
    report.stellar_8004 = null;
  }

  // Indexer / API read model.
  const t1 = await requesterApi.get(`/v1/tasks/${r1.taskId}`);
  check('API: task 1 indexed with status complete', t1.indexed && t1.status === 'complete', t1.status);
  eq('API: task 1 lists five bids', t1.bids.length, 5);
  eq('API: task 1 bid statuses', t1.bids.map((b: any) => b.status).sort().join(','), 'rejected,selected,selected,selected,void');
  const c3 = await requesterApi.get(`/v1/coalitions/${r3.coalitionId}`);
  eq('API: coalition 3 status', c3.status, 'dissolved');
  eq('API: coalition 3 dispute indexed with its reason', c3.disputes[0]?.reason, 'report formatting does not match the brief');
  eq('API: coalition 3 milestone statuses', c3.members.map((m: any) => m.milestone_status).join(','), 'paid,paid,paid');
  const declined = await requesterApi.get(`/v1/coalitions/${r3.consent[0]!.coalitionId}`);
  eq('API: the declined coalition is indexed as aborted, with who had not accepted', `${declined.status}/${declined.members.map((m: any) => m.accepted).join(',')}`, 'aborted/true,false,true');
  eq('API: task 1 reports its committed rule as verified on-chain', JSON.stringify(t1.selection), JSON.stringify({ rule: 'price_only', weight_hundredths: null, verified_on_chain: true }));
  const events = await service.db.query('SELECT count(*)::int AS n FROM chain_event');
  check('indexer: chain events ingested', events[0]!.n > 60, `${events[0]!.n} events`);

  // Webhooks.
  await sleep(3000);
  const types = [...new Set(hooks.map((h) => h.type))].sort();
  eq(
    'webhooks: all six event types delivered',
    types.join(','),
    'coalition.dissolved,coalition.funded,coalition.milestone_confirmed,coalition.milestone_disputed,task.awarded,task.bid_window_closed',
  );
  check('webhooks: every delivery carried a valid HMAC signature', hooks.length > 0 && hooks.every((h) => h.valid), `${hooks.length} deliveries`);

  // ---- report
  report.scenarios = results.map((r) => ({
    name: r.name,
    task_id: r.taskId,
    coalition_id: r.coalitionId,
    rule: r.selection.rule,
    winners: r.selection.selections.map((s: any) => ({ label: s.label, bidder: s.winner.bidder, price: s.winner.price })),
    members: r.members,
    final: r.final,
    consent: r.consent,
    rule_violation_attempt: r.ruleViolation ?? null,
    txs: r.txs,
  }));
  report.balances = Object.fromEntries(Object.keys(tracked).map((k) => [k, { address: tracked[k], before: before[k]!.toString(), after: after[k]!.toString(), delta: delta(k).toString() }]));
  report.checks = checks;
  report.webhook_deliveries = hooks.length;
  writeFileSync(resolve(DIR, 'e2e-report.json'), JSON.stringify(report, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));

  const exported = await saveExport(service, resolve(DIR, 'e2e-export.json'));
  log(`export: ${exported.events} events in .muster/e2e-export.json (replayable with no chain)`);

  killAll();
  hookServer.close();
  await service.close();

  const failed = checks.filter((c) => !c.ok);
  console.log('\n================ Muster e2e summary ================');
  console.log(`network: ${d.network}   asset: ${d.asset.code} (${d.asset.contractId})`);
  for (const [name, id] of [['TaskBoard', d.taskBoard], ['BidRegistry', d.bidRegistry], ['CoalitionEscrow', d.coalitionEscrow], ['CoalitionLifecycle', d.coalitionLifecycle], ['ReputationBridge', d.reputationBridge]]) {
    console.log(`  ${name!.padEnd(19)} ${id}`);
  }
  for (const r of results) {
    console.log(`\n${r.name}: task ${r.taskId}, coalition ${r.coalitionId}`);
    for (const [step, hash] of Object.entries(r.txs)) console.log(`  ${step.padEnd(18)} ${hash}`);
  }
  console.log('\nmultisig (2-of-3):');
  console.log(`  admin propose_param   ${proposal.accepted.hash}   (1 signature: ${proposal.rejection})`);
  console.log(`  admin apply_param     ${applied.hash}`);
  console.log(`  arbiter resolve       ${ruling.accepted.hash}   (1 signature: ${ruling.rejection})`);
  console.log(`\nconsent timeout: coalition ${stalledId}`);
  console.log(`  fund (forming)     ${stalled.tx.hash}`);
  console.log(`  abort_unformed     ${abortTx?.hash}`);
  console.log(`\nfast path: coalition ${fastId}, ${fastSpan} ledgers`);
  console.log(`  fast_form          ${formed.tx.hash}`);
  console.log(`  fast_settle        ${settledFast.tx.hash}`);
  console.log(`\nbalance changes (${d.asset.code}):`);
  for (const k of Object.keys(tracked)) console.log(`  ${k.padEnd(13)} ${fmt(delta(k)).padStart(8)}`);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed. Report: ${resolve(DIR, 'e2e-report.json')}`);
  if (failed.length) {
    for (const f of failed) console.log(`  FAILED: ${f.name} (${f.detail})`);
    process.exit(1);
  }
  process.exit(0);
}

process.on('SIGINT', () => {
  killAll();
  process.exit(130);
});
main().catch((err) => {
  console.error(`[e2e] aborted: ${(err as Error).stack ?? err}`);
  killAll();
  process.exit(1);
});
