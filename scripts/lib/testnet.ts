/**
 * Testnet plumbing for the scripts: throwaway accounts, friendbot funding,
 * WASM build, contract deployment. Keys live only in the project-local,
 * gitignored `.umbra/` directory; nothing touches the global stellar CLI config.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Address, Asset, Keypair, Networks, Operation, hash } from "@stellar/stellar-sdk";
import { tuneNetworking } from "@umbra/protocol";
import { Chain, addr, i128, sym, u32, u64 } from "@umbra/relay";

tuneNetworking();

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const STATE_DIR = join(ROOT, ".umbra");
export const RPC_URL = process.env.UMBRA_RPC_URL ?? "https://soroban-testnet.stellar.org";
export const FRIENDBOT_URL = process.env.UMBRA_FRIENDBOT_URL ?? "https://friendbot.stellar.org";
export const NETWORK_PASSPHRASE = Networks.TESTNET;

/**
 * Funded accounts. `admin` and `pauser` are the role accounts named in the
 * verifier's constructor; after deployment their own keys carry no weight and
 * only their configured signers can act for them (see `Governance`).
 */
export const ACCOUNT_ROLES = [
  "deployer",
  "admin",
  "pauser",
  "relay",
  "lp",
  "alice",
  "bob",
  "carol",
  "agent",
  "aux",
] as const;
export type AccountRole = (typeof ACCOUNT_ROLES)[number];

export interface Deployment {
  network: "testnet";
  rpcUrl: string;
  deployedAt: string;
  /** Registration timelock the verifier was constructed with, in seconds. */
  timelockS: number;
  /** True whenever `timelockS` is below the 48h production value. */
  demoTimelock: boolean;
  secrets: Record<AccountRole, string>;
  governance: Governance;
  contracts: { verifier: string; creditPool: string; signalSettlement: string; nativeToken: string };
  txs: Record<string, string>;
}

/** Secret keys of the signers of one role account. The keys are not funded accounts. */
export interface RoleSigners {
  account: string;
  /** Combined signer weight an action needs. Every signer has weight 1. */
  threshold: number;
  signers: string[];
}

/**
 * The demo's key layout, following the PRD: registering trust needs two of
 * three admin signers; removing trust needs any one of two pauser signers.
 */
export interface Governance {
  admin: RoleSigners;
  pauser: RoleSigners;
}

export const ADMIN_SIGNERS = 3;
export const ADMIN_THRESHOLD = 2;
export const PAUSER_SIGNERS = 2;
export const PAUSER_THRESHOLD = 1;

export const adminSigners = (d: Deployment): Keypair[] => d.governance.admin.signers.map((s) => Keypair.fromSecret(s));
export const pauserSigners = (d: Deployment): Keypair[] => d.governance.pauser.signers.map((s) => Keypair.fromSecret(s));

/**
 * Turn `account` into an n-of-m multisig: add `count` fresh signers of weight
 * 1, set every threshold to `threshold`, and set the account's own key to
 * weight 0 so that it can no longer act alone. One transaction, signed by the
 * account's own key while it still has weight.
 */
async function configureMultisig(
  chain: Chain,
  account: Keypair,
  count: number,
  threshold: number,
): Promise<{ role: RoleSigners; txHash: string }> {
  const signers = Array.from({ length: count }, () => Keypair.random());
  const res = await chain.submitClassic(account.publicKey(), [account], [
    ...signers.map((s) => Operation.setOptions({ signer: { ed25519PublicKey: s.publicKey(), weight: 1 } })),
    Operation.setOptions({ masterWeight: 0, lowThreshold: threshold, medThreshold: threshold, highThreshold: threshold }),
  ]);
  return {
    role: { account: account.publicKey(), threshold, signers: signers.map((s) => s.secret()) },
    txHash: res.txHash,
  };
}

export const PRODUCTION_TIMELOCK_S = 48 * 60 * 60;
export const XLM = 10_000_000n;

export function keypairs(d: Deployment): Record<AccountRole, Keypair> {
  return Object.fromEntries(
    ACCOUNT_ROLES.map((role) => [role, Keypair.fromSecret(d.secrets[role])]),
  ) as Record<AccountRole, Keypair>;
}

async function fund(publicKey: string): Promise<void> {
  let lastError = "";
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const res = await fetch(`${FRIENDBOT_URL}?addr=${publicKey}`, { signal: AbortSignal.timeout(45_000) });
      if (res.ok) return;
      lastError = `friendbot returned ${res.status}`;
    } catch (err) {
      lastError = (err as Error).message;
    }
    await new Promise((r) => setTimeout(r, attempt * 2000));
  }
  throw new Error(`could not fund ${publicKey}: ${lastError}`);
}

const WASM_DIR = join(ROOT, "target/wasm32v1-none/release");
const WASMS = {
  verifier: "attestation_verifier.wasm",
  creditPool: "credit_pool.wasm",
  signalSettlement: "signal_settlement.wasm",
} as const;

export function buildContracts(log: (msg: string) => void, force = false): void {
  const missing = Object.values(WASMS).some((f) => !existsSync(join(WASM_DIR, f)));
  if (!missing && !force) return;
  log("building contract WASM with `stellar contract build` ...");
  const res = spawnSync("stellar", ["contract", "build"], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? "2" },
  });
  if (res.status !== 0) throw new Error("stellar contract build failed");
}

async function uploadWasm(chain: Chain, deployer: Keypair, file: string): Promise<{ wasmHash: Buffer; txHash: string }> {
  const wasm = readFileSync(join(WASM_DIR, file));
  const res = await chain.invokeOperation<Uint8Array>(deployer, Operation.uploadContractWasm({ wasm }));
  const wasmHash = Buffer.from(res.value);
  if (!wasmHash.equals(hash(wasm))) throw new Error(`uploaded hash mismatch for ${file}`);
  return { wasmHash, txHash: res.txHash };
}

async function createContract(
  chain: Chain,
  deployer: Keypair,
  wasmHash: Buffer,
  constructorArgs: Parameters<typeof Operation.createCustomContract>[0]["constructorArgs"],
): Promise<{ contractId: string; txHash: string }> {
  const res = await chain.invokeOperation<string>(
    deployer,
    Operation.createCustomContract({
      address: Address.fromString(deployer.publicKey()),
      wasmHash,
      salt: randomBytes(32),
      constructorArgs,
    }),
  );
  return { contractId: String(res.value), txHash: res.txHash };
}

export interface DeployOptions {
  timelockS: number;
  log: (msg: string) => void;
}

/** Create fresh funded accounts and deploy all three contracts to testnet. */
export async function deploy(options: DeployOptions): Promise<Deployment> {
  const { log, timelockS } = options;
  if (!Number.isSafeInteger(timelockS) || timelockS < 1) throw new Error("timelock must be a positive integer");
  buildContracts(log);

  const kps = Object.fromEntries(ACCOUNT_ROLES.map((r) => [r, Keypair.random()])) as Record<AccountRole, Keypair>;
  log(`funding ${ACCOUNT_ROLES.length} throwaway testnet accounts via friendbot ...`);
  for (const role of ACCOUNT_ROLES) {
    await fund(kps[role].publicKey());
    log(`  ${role.padEnd(7)} ${kps[role].publicKey()}`);
  }

  const chain = new Chain({ rpcUrl: RPC_URL, networkPassphrase: NETWORK_PASSPHRASE });
  const txs: Record<string, string> = {};
  const nativeToken = Asset.native().contractId(NETWORK_PASSPHRASE);

  log(`configuring the admin account as a ${ADMIN_THRESHOLD}-of-${ADMIN_SIGNERS} multisig ...`);
  const admin = await configureMultisig(chain, kps.admin, ADMIN_SIGNERS, ADMIN_THRESHOLD);
  txs.admin_multisig_setup = admin.txHash;
  log(`  admin ${admin.role.account} (tx ${admin.txHash})`);
  log(`configuring the pauser account as a ${PAUSER_THRESHOLD}-of-${PAUSER_SIGNERS} multisig ...`);
  const pauser = await configureMultisig(chain, kps.pauser, PAUSER_SIGNERS, PAUSER_THRESHOLD);
  txs.pauser_multisig_setup = pauser.txHash;
  log(`  pauser ${pauser.role.account} (tx ${pauser.txHash})`);

  log("uploading WASM ...");
  const hashes: Record<keyof typeof WASMS, Buffer> = { verifier: Buffer.alloc(0), creditPool: Buffer.alloc(0), signalSettlement: Buffer.alloc(0) };
  for (const key of Object.keys(WASMS) as (keyof typeof WASMS)[]) {
    const up = await uploadWasm(chain, kps.deployer, WASMS[key]);
    hashes[key] = up.wasmHash;
    txs[`upload_${key}`] = up.txHash;
    log(`  ${WASMS[key]} -> ${up.wasmHash.toString("hex")} (tx ${up.txHash})`);
  }

  log(`deploying AttestationVerifier with timelock_s=${timelockS} ...`);
  const verifier = await createContract(chain, kps.deployer, hashes.verifier, [
    addr(kps.admin.publicKey()),
    addr(kps.pauser.publicKey()),
    u64(timelockS),
  ]);
  txs.deploy_verifier = verifier.txHash;
  log(`  verifier ${verifier.contractId} (tx ${verifier.txHash})`);

  const pool = await createContract(chain, kps.deployer, hashes.creditPool, [
    addr(verifier.contractId),
    sym("credit"),
    addr(nativeToken),
    u32(620),
    i128(50n * XLM),
  ]);
  txs.deploy_credit_pool = pool.txHash;
  log(`  credit pool ${pool.contractId} (tx ${pool.txHash})`);

  const settlement = await createContract(chain, kps.deployer, hashes.signalSettlement, [
    addr(verifier.contractId),
    sym("arb"),
  ]);
  txs.deploy_signal_settlement = settlement.txHash;
  log(`  signal settlement ${settlement.contractId} (tx ${settlement.txHash})`);

  const deposit = await chain.invoke(
    kps.lp,
    pool.contractId,
    "deposit",
    [addr(kps.lp.publicKey()), i128(200n * XLM)],
    {},
  );
  txs.pool_deposit = deposit.txHash;
  log(`  lp deposited 200 XLM into the credit pool (tx ${deposit.txHash})`);

  const deployment: Deployment = {
    network: "testnet",
    rpcUrl: RPC_URL,
    deployedAt: new Date().toISOString(),
    timelockS,
    demoTimelock: timelockS < PRODUCTION_TIMELOCK_S,
    secrets: Object.fromEntries(ACCOUNT_ROLES.map((r) => [r, kps[r].secret()])) as Record<AccountRole, string>,
    governance: { admin: admin.role, pauser: pauser.role },
    contracts: {
      verifier: verifier.contractId,
      creditPool: pool.contractId,
      signalSettlement: settlement.contractId,
      nativeToken,
    },
    txs,
  };
  saveDeployment(deployment);
  return deployment;
}

const DEPLOYMENT_FILE = join(STATE_DIR, "testnet.json");

export function saveDeployment(d: Deployment): void {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(DEPLOYMENT_FILE, `${JSON.stringify(d, null, 2)}\n`, { mode: 0o600 });
}

export function loadDeployment(): Deployment {
  if (!existsSync(DEPLOYMENT_FILE)) {
    throw new Error("no deployment found: run `pnpm deploy:testnet` first");
  }
  return JSON.parse(readFileSync(DEPLOYMENT_FILE, "utf8")) as Deployment;
}

export const explorerTx = (txHash: string): string => `https://stellar.expert/explorer/testnet/tx/${txHash}`;
