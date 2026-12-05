/** Project-local key handling and testnet account bootstrap. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Asset, Keypair, Operation } from '@stellar/stellar-sdk';
import type { Chain } from './chain.ts';
import type { Deployment } from './types.ts';

/**
 * Load a keypair from a secret file, generating one on first use. Files are
 * created with mode 0600 and are expected to live under a gitignored
 * directory; Muster never stores keys anywhere else.
 */
export function loadOrCreateKey(path: string): Keypair {
  if (existsSync(path)) return Keypair.fromSecret(readFileSync(path, 'utf8').trim());
  const kp = Keypair.random();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${kp.secret()}\n`, { mode: 0o600 });
  return kp;
}

/** Create and fund an account with testnet friendbot (no-op if it exists). */
export async function friendbot(friendbotUrl: string, account: string): Promise<void> {
  let last = '';
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const res = await fetch(`${friendbotUrl.replace(/\/$/, '')}/?addr=${account}`, { signal: AbortSignal.timeout(45_000) });
      if (res.ok) return;
      last = `${res.status} ${await res.text()}`;
      if (res.status === 400 && /exist|already funded|op_already_exists/i.test(last)) return;
    } catch (err) {
      last = String((err as Error).message);
    }
    await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
  }
  throw new Error(`friendbot could not fund ${account}: ${last.slice(0, 300)}`);
}

/**
 * Fund `account` with friendbot and wait until Soroban RPC can see it.
 * Friendbot answers as soon as its transaction is accepted, which can be a
 * ledger or two before the RPC node serves the new account.
 */
export async function ensureFunded(chain: Chain, friendbotUrl: string, account: string): Promise<void> {
  for (let round = 0; round < 3; round++) {
    if (await chain.accountExists(account)) return;
    await friendbot(friendbotUrl, account);
    for (let i = 0; i < 20; i++) {
      if (await chain.accountExists(account)) return;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw new Error(`account ${account} is still not visible on the network after friendbot funding`);
}

/** Open a trustline to the deployment's bounty asset (classic accounts need one to hold it). */
export async function trustBountyAsset(chain: Chain, d: Deployment, signer: Keypair): Promise<string> {
  const asset = new Asset(d.asset.code, d.asset.issuer);
  const res = await chain.sendClassic([Operation.changeTrust({ asset })], signer, 'changeTrust');
  return res.hash;
}
