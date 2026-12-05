export * from './api.ts';
export * from './chain.ts';
export * from './client.ts';
export * from './commitment.ts';
export * from './contracts.ts';
export * from './errors.ts';
export * from './hash.ts';
export * from './keys.ts';
export * from './multisig.ts';
export * from './split.ts';
export * from './types.ts';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Deployment } from './types.ts';

/** Load a deployment descriptor (default: `.muster/deployment.json`, or `$MUSTER_DEPLOYMENT`). */
export function loadDeployment(path = process.env.MUSTER_DEPLOYMENT ?? '.muster/deployment.json'): Deployment {
  const p = resolve(path);
  if (!existsSync(p)) {
    throw new Error(`no deployment found at ${p}. Run \`pnpm deploy:testnet\` first, or set MUSTER_DEPLOYMENT.`);
  }
  const d = JSON.parse(readFileSync(p, 'utf8')) as Deployment;
  if (/public global stellar network/i.test(d.networkPassphrase)) {
    throw new Error('refusing to load a mainnet deployment: Muster is testnet-only until audited');
  }
  return d;
}
