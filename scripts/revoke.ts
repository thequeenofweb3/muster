/**
 * Revoke a measurement directly on-chain as one pauser signer, without the
 * relay. For when the relay is down or its pauser key is unavailable.
 *
 *   UMBRA_PAUSER_SIGNER_SECRET=S... UMBRA_FEE_SECRET=S... \
 *     pnpm umbra:revoke --measurement <hex> --reason cve_2025_xxxx
 *
 * UMBRA_PAUSER_SIGNER_SECRET is any one signer of the pauser account (or the
 * pauser account's own key, if it is a plain account). UMBRA_FEE_SECRET is any
 * funded account that pays the fee; it defaults to the signer itself.
 * UMBRA_VERIFIER_ID and UMBRA_RPC_URL are read from the environment (`pnpm umbra:revoke` loads
 * `.muster/relay.env`, or `.umbra/relay.env` for an Umbra-only deployment).
 */
import { parseArgs } from "node:util";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { tuneNetworking } from "@umbra/protocol";
import { Chain, VerifierClient, toReasonSymbol } from "@umbra/relay";

const { values } = parseArgs({ options: { measurement: { type: "string" }, reason: { type: "string", default: "unspecified" } } });
const signerSecret = process.env.UMBRA_PAUSER_SIGNER_SECRET;
const verifierId = process.env.UMBRA_VERIFIER_ID;
if (!values.measurement || !signerSecret || !verifierId) {
  throw new Error("usage: UMBRA_PAUSER_SIGNER_SECRET=S... UMBRA_VERIFIER_ID=C... pnpm umbra:revoke --measurement <hex> [--reason <text>]");
}
tuneNetworking();
const signer = Keypair.fromSecret(signerSecret);
const feePayer = process.env.UMBRA_FEE_SECRET ? Keypair.fromSecret(process.env.UMBRA_FEE_SECRET) : signer;
const chain = new Chain({
  rpcUrl: process.env.UMBRA_RPC_URL ?? "https://soroban-testnet.stellar.org",
  networkPassphrase: process.env.UMBRA_NETWORK_PASSPHRASE ?? Networks.TESTNET,
});
const verifier = new VerifierClient(chain, verifierId, feePayer.publicKey());
const { pauser } = await verifier.config();
const res = await verifier.revokeMeasurement(
  pauser === signer.publicKey() ? signer : { account: pauser, signers: [signer], feePayer },
  values.measurement,
  toReasonSymbol(values.reason),
);
console.log(`revoked ${values.measurement} as pauser ${pauser}, tx ${res.txHash}`);
