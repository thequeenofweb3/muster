/**
 * The deployment's state directory (default `.muster/`, gitignored).
 *
 * Gate G-SECRETS: every secret a deployment creates lives under this one
 * directory, in files of mode 0600: the key files under `keys/` and the
 * relay's environment file. `deployment.json` holds addresses and
 * transaction hashes only, and `assertNoSecrets` refuses to write it if a
 * secret key ever ends up in it.
 */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** A Stellar secret seed: `S` followed by 55 base32 characters. */
const SECRET_SEED = /\bS[A-Z2-7]{55}\b/;

/** Throw if `value`, serialised, contains anything shaped like a secret seed. */
export function assertNoSecrets(value: unknown, what: string): void {
  const text = JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  const m = SECRET_SEED.exec(text);
  if (m) throw new Error(`refusing to write ${what}: it contains a secret key (${m[0].slice(0, 4)}...)`);
}

export interface RelayEnvInput {
  rpcUrl: string;
  verifierId: string;
  /** Secret of the account that submits quotes to the verifier. */
  relaySecret: string;
  /** Secret of one pauser signer, so a revocation is a single relay call. */
  pauserSignerSecret: string;
  port?: number;
  enclaves?: string;
  pgliteDir?: string;
  /** Fixed tokens (tests); fresh random ones otherwise. */
  tokens?: { api: string; admin: string; pauser: string };
}

/** The Umbra relay's environment, in `KEY=value` lines. Contains secrets: write it only into the state directory. */
export function relayEnv(i: RelayEnvInput): string {
  const token = () => randomBytes(24).toString('hex');
  const tokens = i.tokens ?? { api: token(), admin: token(), pauser: token() };
  return [
    '# Written by `pnpm deploy:testnet`. Testnet throwaway keys only. Never commit or copy out of this directory.',
    `UMBRA_RPC_URL=${i.rpcUrl}`,
    `UMBRA_VERIFIER_ID=${i.verifierId}`,
    `UMBRA_RELAY_SECRET=${i.relaySecret}`,
    '# No admin key: the admin is an m-of-n account; its signer keys stay in keys/.',
    `UMBRA_PAUSER_SECRET=${i.pauserSignerSecret}`,
    `UMBRA_API_TOKEN=${tokens.api}`,
    `UMBRA_ADMIN_TOKEN=${tokens.admin}`,
    `UMBRA_PAUSER_TOKEN=${tokens.pauser}`,
    `UMBRA_RELAY_PORT=${i.port ?? 4200}`,
    `UMBRA_ENCLAVES=${i.enclaves ?? 'sim-alpha=http://127.0.0.1:4210,sim-beta=http://127.0.0.1:4211'}`,
    `UMBRA_PGLITE_DIR=${i.pgliteDir ?? '.muster/relay-pgdata'}`,
    '',
  ].join('\n');
}

export function writeSecretFile(dir: string, name: string, content: string): string {
  const path = resolve(dir, name);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
}
