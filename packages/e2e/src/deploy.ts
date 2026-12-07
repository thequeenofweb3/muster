/**
 * `pnpm deploy:testnet`: deploy a fresh Muster instance to Stellar testnet.
 *
 * - Generates throwaway keys under `.muster/keys/` (gitignored, mode 0600)
 *   and funds them with friendbot. It never reads or writes the global
 *   `stellar` CLI configuration.
 * - Turns the admin and arbiter accounts into m-of-n multisig accounts
 *   (default 2-of-3, master key weight 0) and the pauser into a 1-of-2
 *   account, so no role is a single key.
 *   A separate deployer account, which holds no role, uploads and
 *   instantiates the contracts; the one-shot wiring that only the admin may
 *   do is signed by a threshold of the admin's signers.
 * - Issues a test bounty asset and deploys its Stellar Asset Contract.
 * - Uploads and instantiates the five contracts, wires them together and,
 *   if the Stellar 8004 testnet registries answer, points the
 *   ReputationBridge at them.
 * - Deploys the Umbra AttestationVerifier governed by the same admin and
 *   pauser accounts, registers the `reason` workload on it, and points the
 *   TaskBoard's timelocked `verifier` parameter at it (ADR-0002), so tasks
 *   can require attested agents. `MUSTER_DEPLOY_EXAMPLES=1` also deploys
 *   Umbra's two example contracts (credit pool, signal settlement).
 * - Writes `.muster/deployment.json` (addresses only) and
 *   `.muster/relay.env` (the Umbra relay's environment, mode 0600). Every
 *   secret stays under `.muster/` (gate G-SECRETS).
 *
 * Time parameters default to demo-short values; override with the
 * MUSTER_* environment variables below for anything else.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { Address, Asset, Keypair, nativeToScVal, Networks, Operation, xdr } from '@stellar/stellar-sdk';
import { Chain, configureMultisig, ensureFunded, ERROR_NAMES, loadOrCreateKey, sendAsRole, type Deployment, type RoleSigners } from '@muster/sdk';
import { assertNoSecrets, relayEnv, writeSecretFile } from './state.ts';

const RPC_URL = process.env.MUSTER_RPC_URL ?? 'https://soroban-testnet.stellar.org';
const FRIENDBOT = process.env.MUSTER_FRIENDBOT_URL ?? 'https://friendbot.stellar.org';
const PASSPHRASE = Networks.TESTNET;
const DIR = resolve(process.env.MUSTER_DIR ?? '.muster');
const WASM_DIR = resolve('target/wasm32v1-none/release');

/** Stellar 8004 testnet deployment (github.com/trionlabs/stellar-8004 README). */
const STELLAR_8004 = {
  identityRegistry: 'CDE3K4COIAGWNNJQQLL26SYI3KBJF5FUDHXG5FA6GYDJCG7T5V7FIWZH',
  reputationRegistry: 'CBZEAGIEI3HXMDRLF44KLQJQQOH6LCYWWSGJVSYQYQO2HQ6DDGZ7HT55',
  validationRegistry: 'CC5USZRO26MOIAVNYTTJDS63C2OBBLREOAOET4CPF2EZWO3YFKLMO3SL',
};

const num = (key: string, fallback: number) => Number(process.env[key] ?? fallback);
const params = {
  timelock_delay_secs: num('MUSTER_TIMELOCK_SECS', 60),
  reveal_secs: num('MUSTER_REVEAL_SECS', 90),
  bid_bond: process.env.MUSTER_BID_BOND ?? '10000000', // 1 token
  min_bid_window_secs: num('MUSTER_MIN_BID_WINDOW_SECS', 20),
  max_bids_per_task: num('MUSTER_MAX_BIDS', 50),
  auto_release_secs: num('MUSTER_AUTO_RELEASE_SECS', 30),
  dispute_expiry_secs: num('MUSTER_DISPUTE_EXPIRY_SECS', 600),
  dispute_bond_bps: num('MUSTER_DISPUTE_BOND_BPS', 1000),
  delivery_grace_secs: num('MUSTER_DELIVERY_GRACE_SECS', 30),
  accept_secs: num('MUSTER_ACCEPT_SECS', 180),
  fast_eta_secs: num('MUSTER_FAST_ETA_SECS', 120),
  fast_max_members: num('MUSTER_FAST_MAX_MEMBERS', 8),
};

/** m-of-n for the admin and arbiter roles. */
const MULTISIG = { threshold: num('MUSTER_MULTISIG_THRESHOLD', 2), signers: num('MUSTER_MULTISIG_SIGNERS', 3) };
/** The pauser only removes trust or stops new business, so any one of its signers may act. */
const PAUSER_MULTISIG = { threshold: 1, signers: 2 };

/**
 * The Umbra verifier's registration timelock. Demo-short by default; the
 * production value is 48 h (172800).
 */
const VERIFIER_TIMELOCK_SECS = num('MUSTER_VERIFIER_TIMELOCK_SECS', 60);
/** Workloads registered at deployment: tag, freshness window, disclosure (0 disclosed, 1 committed only). */
const WORKLOADS: Array<{ tag: string; freshnessS: number; disclosure: 0 | 1 }> = [{ tag: 'reason', freshnessS: 600, disclosure: 0 }];
const UMBRA_WASMS = { verifier: 'attestation_verifier.wasm', creditPool: 'credit_pool.wasm', signalSettlement: 'signal_settlement.wasm' };

const log = (msg: string) => console.log(`[deploy] ${msg}`);

/** The signer keys of a multisig role, from `.muster/keys/<role>-signer-<n>.secret`. */
export function roleSignerKeys(role: 'admin' | 'arbiter' | 'pauser', count: number, dir = DIR): Keypair[] {
  return Array.from({ length: count }, (_, i) => loadOrCreateKey(resolve(dir, 'keys', `${role}-signer-${i + 1}.secret`)));
}
const addr = (a: string) => Address.fromString(a).toScVal();
const u64 = (n: number) => nativeToScVal(BigInt(n), { type: 'u64' });
const u32 = (n: number) => nativeToScVal(n, { type: 'u32' });
const i128 = (n: string) => nativeToScVal(BigInt(n), { type: 'i128' });
const opt = (a: string | undefined) => (a ? addr(a) : xdr.ScVal.scvVoid());

export async function deploy(): Promise<Deployment> {
  mkdirSync(resolve(DIR, 'keys'), { recursive: true });
  const key = (name: string) => loadOrCreateKey(resolve(DIR, 'keys', `${name}.secret`));
  // `admin` and `arbiter` are the role accounts; after `configureMultisig`
  // their own (master) keys can sign nothing.
  const deployer = key('deployer');
  const admin = key('admin');
  const pauser = key('pauser');
  const arbiter = key('arbiter');
  const issuer = key('issuer');
  // Submits attestation quotes to the verifier; holds no role.
  const relay = key('relay');
  const adminSigners = roleSignerKeys('admin', MULTISIG.signers);
  const arbiterSigners = roleSignerKeys('arbiter', MULTISIG.signers);
  const pauserSigners = roleSignerKeys('pauser', PAUSER_MULTISIG.signers);
  const chain = new Chain({ rpcUrl: RPC_URL, networkPassphrase: PASSPHRASE });
  const txs: Record<string, string> = {};

  const wasms = [
    ...['task_board', 'bid_registry', 'coalition_escrow', 'coalition_lifecycle', 'reputation_bridge'].map((n) => `muster_${n}.wasm`),
    ...Object.values(UMBRA_WASMS),
  ];
  for (const file of wasms) {
    if (!existsSync(resolve(WASM_DIR, file))) throw new Error(`missing ${WASM_DIR}/${file}. Run \`pnpm build:contracts\` first.`);
  }

  log('funding deployment accounts with friendbot');
  for (const kp of [deployer, admin, pauser, arbiter, issuer, relay]) await ensureFunded(chain, FRIENDBOT, kp.publicKey());
  const startLedger = (await chain.latestLedger()).sequence;

  // ---- admin and arbiter become m-of-n accounts before they are given any role
  const multisig: { admin: RoleSigners; arbiter: RoleSigners; pauser: RoleSigners } = {
    admin: { threshold: MULTISIG.threshold, signers: adminSigners.map((k) => k.publicKey()) },
    arbiter: { threshold: MULTISIG.threshold, signers: arbiterSigners.map((k) => k.publicKey()) },
    pauser: { threshold: PAUSER_MULTISIG.threshold, signers: pauserSigners.map((k) => k.publicKey()) },
  };
  for (const [role, master] of [['admin', admin], ['arbiter', arbiter], ['pauser', pauser]] as const) {
    const { threshold, signers } = multisig[role];
    const hash = await configureMultisig(chain, master, signers, threshold);
    if (hash) txs[`multisig_${role}`] = hash;
    log(`${role} ${master.publicKey()} is a ${threshold}-of-${signers.length} account, master key weight 0${hash ? ` (tx ${hash})` : ' (already configured)'}`);
  }

  // ---- bounty asset: a test asset issued for this deployment, wrapped as a SAC
  const code = process.env.MUSTER_ASSET_CODE ?? 'MUSDC';
  const asset = new Asset(code, issuer.publicKey());
  const assetContract = asset.contractId(PASSPHRASE);
  try {
    const res = await chain.sendOperation(Operation.createStellarAssetContract({ asset }), deployer, 'deploy asset contract');
    txs.asset_contract = res.hash;
    log(`deployed SAC for ${code}:${issuer.publicKey()} -> ${assetContract} (tx ${res.hash})`);
  } catch (err) {
    if (!/exist/i.test(String((err as Error).message))) throw err;
    log(`SAC for ${code} already deployed at ${assetContract}`);
  }

  // ---- Stellar 8004: only wire it if the registries actually answer
  let stellar8004: Deployment['stellar8004'];
  if (process.env.MUSTER_SKIP_8004 !== '1') {
    try {
      const version = await chain.read<string>({ contractId: STELLAR_8004.validationRegistry, method: 'version', args: [] });
      const identity = await chain.read<string>({ contractId: STELLAR_8004.validationRegistry, method: 'get_identity_registry', args: [] });
      if (identity !== STELLAR_8004.identityRegistry) throw new Error(`validation registry points at ${identity}`);
      stellar8004 = STELLAR_8004;
      log(`Stellar 8004 validation registry is live (version ${version}); wiring the ReputationBridge to it`);
    } catch (err) {
      log(`Stellar 8004 registries not usable (${(err as Error).message.slice(0, 120)}); using the native attestation log only`);
    }
  }

  // ---- upload + instantiate
  async function install(name: string, args: xdr.ScVal[], file = `muster_${name}.wasm`): Promise<string> {
    const wasm = readFileSync(resolve(WASM_DIR, file));
    const up = await chain.sendOperation<Uint8Array>(Operation.uploadContractWasm({ wasm }), deployer, `upload ${name}`);
    const wasmHash = Buffer.from(up.value);
    const created = await chain.sendOperation<string>(
      Operation.createCustomContract({
        address: Address.fromString(deployer.publicKey()),
        wasmHash,
        constructorArgs: args,
        salt: Keypair.random().rawPublicKey(),
      }),
      deployer,
      `create ${name}`,
    );
    txs[`upload_${name}`] = up.hash;
    txs[`create_${name}`] = created.hash;
    log(`${name}: ${created.value} (${wasm.length} bytes, tx ${created.hash})`);
    return created.value;
  }

  const A = admin.publicKey();
  const taskBoard = await install('task_board', [
    addr(A),
    addr(pauser.publicKey()),
    u64(params.timelock_delay_secs),
    u64(params.reveal_secs),
    i128(params.bid_bond),
    u64(params.min_bid_window_secs),
  ]);
  const reputationBridge = await install('reputation_bridge', [
    addr(A),
    u64(params.timelock_delay_secs),
    opt(stellar8004?.validationRegistry),
    opt(stellar8004?.identityRegistry),
  ]);
  const bidRegistry = await install('bid_registry', [
    addr(A),
    u64(params.timelock_delay_secs),
    addr(taskBoard),
    addr(reputationBridge),
    u32(params.max_bids_per_task),
  ]);
  const coalitionEscrow = await install('coalition_escrow', [
    addr(A),
    addr(pauser.publicKey()),
    u64(params.timelock_delay_secs),
    addr(taskBoard),
    addr(reputationBridge),
    addr(arbiter.publicKey()),
    u64(params.auto_release_secs),
    u64(params.dispute_expiry_secs),
    u32(params.dispute_bond_bps),
    u64(params.delivery_grace_secs),
    u64(params.accept_secs),
  ]);
  const coalitionLifecycle = await install('coalition_lifecycle', [
    addr(A),
    u64(params.timelock_delay_secs),
    addr(taskBoard),
    addr(coalitionEscrow),
    u64(params.fast_eta_secs),
    u32(params.fast_max_members),
  ]);

  // Wiring is admin-only, so it is the multisig admin's first act: the
  // transaction's source is the admin account and a threshold of its signers sign it.
  const quorum = adminSigners.slice(0, MULTISIG.threshold);
  const wireBoard = await sendAsRole(
    chain,
    A,
    { contractId: taskBoard, method: 'wire', args: [addr(bidRegistry), addr(coalitionEscrow), addr(coalitionLifecycle)] },
    quorum,
  );
  const wireBridge = await sendAsRole(
    chain,
    A,
    { contractId: reputationBridge, method: 'wire', args: [xdr.ScVal.scvVec([addr(coalitionEscrow)])] },
    quorum,
  );
  txs.wire_task_board = wireBoard.hash;
  txs.wire_reputation_bridge = wireBridge.hash;
  log(`wired TaskBoard and ReputationBridge with ${MULTISIG.threshold} admin signatures`);

  // ---- Umbra AttestationVerifier: same admin and pauser accounts as Muster
  const verifier = await install(
    'attestation_verifier',
    [addr(A), addr(pauser.publicKey()), u64(VERIFIER_TIMELOCK_SECS)],
    UMBRA_WASMS.verifier,
  );
  for (const w of WORKLOADS) {
    const res = await sendAsRole(
      chain,
      A,
      {
        contractId: verifier,
        method: 'register_workload',
        args: [addr(A), xdr.ScVal.scvSymbol(w.tag), u64(w.freshnessS), xdr.ScVal.scvU32(w.disclosure)],
      },
      quorum,
    );
    txs[`register_workload_${w.tag}`] = res.hash;
    log(`verifier: registered workload "${w.tag}" (freshness ${w.freshnessS}s, ${w.disclosure === 0 ? 'disclosed' : 'committed only'}; tx ${res.hash})`);
  }

  // ---- TaskBoard.verifier: a timelocked parameter, like every other dependency
  const proposed = await sendAsRole(
    chain,
    A,
    { contractId: taskBoard, method: 'propose_param', args: [xdr.ScVal.scvSymbol('verifier'), xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Addr'), addr(verifier)])] },
    quorum,
  );
  txs.propose_verifier = proposed.hash;
  log(`TaskBoard: proposed verifier = ${verifier}; applying after the ${params.timelock_delay_secs}s timelock (tx ${proposed.hash})`);
  for (;;) {
    try {
      const applied = await chain.send({ contractId: taskBoard, method: 'apply_param', args: [xdr.ScVal.scvSymbol('verifier')], errors: ERROR_NAMES }, deployer);
      txs.apply_verifier = applied.hash;
      log(`TaskBoard: verifier applied (tx ${applied.hash})`);
      break;
    } catch (err) {
      if (!/TimelockNotElapsed/.test((err as Error).message)) throw err;
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }

  // ---- optional: Umbra's two example consumers of the verifier
  let examples: { creditPool: string; signalSettlement: string; nativeToken: string } | undefined;
  if (process.env.MUSTER_DEPLOY_EXAMPLES === '1') {
    const nativeToken = Asset.native().contractId(PASSPHRASE);
    const creditPool = await install(
      'credit_pool',
      [addr(verifier), xdr.ScVal.scvSymbol('credit'), addr(nativeToken), u32(620), i128('500000000')],
      UMBRA_WASMS.creditPool,
    );
    const signalSettlement = await install('signal_settlement', [addr(verifier), xdr.ScVal.scvSymbol('arb')], UMBRA_WASMS.signalSettlement);
    examples = { creditPool, signalSettlement, nativeToken };
    log('Umbra examples deployed; their workloads (credit, arb) are not registered: register them with `pnpm umbra:admin` to use them');
  }

  const deployment: Deployment = {
    network: 'testnet',
    rpcUrl: RPC_URL,
    networkPassphrase: PASSPHRASE,
    friendbotUrl: FRIENDBOT,
    taskBoard,
    bidRegistry,
    coalitionEscrow,
    coalitionLifecycle,
    reputationBridge,
    asset: { contractId: assetContract, code, issuer: issuer.publicKey(), decimals: 7 },
    admin: A,
    pauser: pauser.publicKey(),
    arbiter: arbiter.publicKey(),
    deployer: deployer.publicKey(),
    multisig,
    stellar8004,
    verifier,
    umbra: {
      verifier,
      timelockS: VERIFIER_TIMELOCK_SECS,
      demoTimelock: VERIFIER_TIMELOCK_SECS < 48 * 60 * 60,
      relay: relay.publicKey(),
      workloads: WORKLOADS.map((w) => w.tag),
      simulatedEnclaves: true,
      ...(examples ?? {}),
    },
    startLedger,
    params,
    deployedAt: new Date().toISOString(),
    deployTxs: txs,
  };
  assertNoSecrets(deployment, 'deployment.json');
  const out = resolve(DIR, 'deployment.json');
  writeFileSync(out, JSON.stringify(deployment, null, 2));
  log(`wrote ${relative(process.cwd(), out)}`);
  const env = writeSecretFile(
    DIR,
    'relay.env',
    relayEnv({ rpcUrl: RPC_URL, verifierId: verifier, relaySecret: relay.secret(), pauserSignerSecret: pauserSigners[0]!.secret(), pgliteDir: resolve(DIR, 'relay-pgdata') }),
  );
  const envRel = relative(process.cwd(), env);
  log(`wrote ${envRel} (mode 0600): start the relay with \`node --env-file=${envRel} services/relay/src/main.ts\``);
  return deployment;
}

if (import.meta.main) {
  await deploy().catch((err) => {
    console.error(`[deploy] failed: ${(err as Error).stack ?? err}`);
    process.exit(1);
  });
}
