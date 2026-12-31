// SPDX-License-Identifier: Apache-2.0
/**
 * Copies the public part of a deployment into the page: contract ids, the RPC
 * endpoint and the windows. The page pays in Circle's testnet USDC instead of
 * the deployment's own test asset; the escrow takes any Stellar asset.
 *
 *   node web/scripts/live-deployment.ts [.muster/live/deployment.json]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { Asset, Networks } from '@stellar/stellar-sdk';

const USDC = new Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
const from = process.argv[2] ?? '.muster/live/deployment.json';
const d = JSON.parse(readFileSync(from, 'utf8'));
if (d.networkPassphrase !== Networks.TESTNET) throw new Error('the live page is testnet only');

const out = {
  network: 'testnet',
  rpcUrl: d.rpcUrl,
  coalitionLifecycle: d.coalitionLifecycle,
  coalitionEscrow: d.coalitionEscrow,
  taskBoard: d.taskBoard,
  reputationBridge: d.reputationBridge,
  arbiter: d.arbiter,
  asset: { code: USDC.getCode(), issuer: USDC.getIssuer(), contractId: USDC.contractId(Networks.TESTNET) },
  deliverySecs: d.params.fast_eta_secs + d.params.delivery_grace_secs,
  autoReleaseSecs: d.params.auto_release_secs,
  disputeExpirySecs: d.params.dispute_expiry_secs,
  deployedAt: d.deployedAt,
};
const to = new URL('../src/live/deployment.json', import.meta.url);
writeFileSync(to, `${JSON.stringify(out, null, 2)}\n`);
console.log(JSON.stringify(out, null, 2));
