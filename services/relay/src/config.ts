import { Keypair, Networks } from "@stellar/stellar-sdk";

export interface RelayConfig {
  port: number;
  host: string;
  rpcUrl: string;
  networkPassphrase: string;
  verifierId: string;
  enclaves: string;
  databaseUrl: string | undefined;
  pgliteDir: string | undefined;
  relaySecret: string;
  adminSecret: string | undefined;
  pauserSecret: string | undefined;
  apiToken: string;
  adminToken: string;
  pauserToken: string;
  monitorIntervalMs: number;
  webhookUrl: string | undefined;
  webhookSecret: string | undefined;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`missing required environment variable ${name}`);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const networkPassphrase = env.UMBRA_NETWORK_PASSPHRASE ?? Networks.TESTNET;
  if (networkPassphrase === Networks.PUBLIC) {
    throw new Error("refusing to start against the Stellar public network: Umbra is testnet-only");
  }
  const port = Number(env.UMBRA_RELAY_PORT ?? "4200");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("UMBRA_RELAY_PORT is not a valid port");
  const tokens = {
    apiToken: required(env, "UMBRA_API_TOKEN"),
    adminToken: required(env, "UMBRA_ADMIN_TOKEN"),
    pauserToken: required(env, "UMBRA_PAUSER_TOKEN"),
  };
  for (const [name, value] of Object.entries(tokens)) {
    if (value.length < 24) throw new Error(`${name} must be at least 24 characters`);
  }
  const relaySecret = required(env, "UMBRA_RELAY_SECRET");
  Keypair.fromSecret(relaySecret);
  return {
    port,
    host: env.UMBRA_RELAY_HOST ?? "127.0.0.1",
    rpcUrl: env.UMBRA_RPC_URL ?? "https://soroban-testnet.stellar.org",
    networkPassphrase,
    verifierId: required(env, "UMBRA_VERIFIER_ID"),
    enclaves: env.UMBRA_ENCLAVES ?? "sim-alpha=http://127.0.0.1:4210,sim-beta=http://127.0.0.1:4211",
    databaseUrl: env.DATABASE_URL || undefined,
    pgliteDir: env.UMBRA_PGLITE_DIR || undefined,
    relaySecret,
    adminSecret: env.UMBRA_ADMIN_SECRET || undefined,
    pauserSecret: env.UMBRA_PAUSER_SECRET || undefined,
    ...tokens,
    monitorIntervalMs: Number(env.UMBRA_MONITOR_INTERVAL_S ?? "15") * 1000,
    webhookUrl: env.UMBRA_WEBHOOK_URL || undefined,
    webhookSecret: env.UMBRA_WEBHOOK_SECRET || undefined,
  };
}
