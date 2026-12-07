/**
 * `pnpm deploy:verify`: read back from testnet what `pnpm deploy:testnet`
 * set up: the TaskBoard's \`verifier\` parameter, that the verifier is
 * governed by Muster's own admin and pauser accounts, the workloads it
 * knows, and the m-of-n signer sets of the roles. Read-only.
 */
import { xdr } from '@stellar/stellar-sdk';
import { Chain, loadDeployment, verifierCalls, decodeParam } from '@muster/sdk';
const d = loadDeployment();
if (!d.verifier) throw new Error('this deployment has no verifier: redeploy with `pnpm deploy:testnet`');
const chain = new Chain({ rpcUrl: d.rpcUrl, networkPassphrase: d.networkPassphrase });
const param = await chain.read({ contractId: d.taskBoard, method: 'get_param', args: [xdr.ScVal.scvSymbol('verifier')] });
const cfg: any = await chain.read({ contractId: d.verifier!, method: 'config', args: [] });
const workloads = Object.fromEntries(
  await Promise.all((d.umbra?.workloads ?? ['reason']).map(async (w) => [w, await chain.read(verifierCalls(d.verifier!).workload(w))])),
);
const out = {
  taskBoardVerifierParam: decodeParam(param),
  verifierMatches: decodeParam(param)?.value === d.verifier,
  verifierAdminIsMusterAdmin: cfg.admin === d.admin,
  verifierPauserIsMusterPauser: cfg.pauser === d.pauser,
  verifierConfig: cfg,
  workloads,
  roles: { admin: d.multisig?.admin, arbiter: d.multisig?.arbiter, pauser: d.multisig?.pauser },
};
console.log(JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
