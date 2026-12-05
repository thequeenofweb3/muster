/**
 * Collecting signatures for a contract call that a multisig Stellar account
 * must authorize (the registry admin), without any one party holding all keys.
 *
 * A Soroban `Address` can be a classic account with several signers and
 * thresholds. When such an account is not the transaction source, it
 * authorizes a call through a `SorobanAuthorizationEntry`: every signer signs
 * the same 32-byte payload, which commits to the network, the exact contract
 * call (contract, function, arguments), a nonce and an expiration ledger. The
 * host adds up the weights of the valid signatures and compares them with the
 * account's medium threshold.
 *
 * That gives a simple, auditable flow:
 *
 *  1. `proposeCall` builds the call and fixes the nonce and expiration. The
 *     result, a `Proposal`, is plain JSON that can be mailed around.
 *  2. Each signer runs `inspectProposal` (which re-derives the call and the
 *     payload from the authorization entry itself, never trusting the summary
 *     fields) and `signProposal`. This step needs no network access.
 *  3. Anyone holding a funded account submits with `prepareProposal`. The
 *     submitter pays the fee and cannot change what was signed.
 */
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  buildAuthorizationEntryPreimage,
  hash,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { fromHex, toHex, withRetry } from "@umbra/protocol";
import type { Chain, PreparedInvoke } from "./chain.ts";

export interface ProposalSignature {
  /** Signer's Stellar public key (G...). */
  publicKey: string;
  /** Hex, 64 bytes: ed25519 signature over the proposal's payload hash. */
  signature: string;
}

export interface Proposal {
  version: 1;
  networkPassphrase: string;
  contractId: string;
  method: string;
  /** Call arguments in order, each a base64 ScVal XDR. */
  args: string[];
  /** The account whose authorization is being collected. */
  authority: string;
  /** Base64 `SorobanAuthorizationEntry` with nonce and expiration fixed and no signatures. */
  authEntry: string;
  /** Signatures stop being valid at this ledger sequence. */
  expirationLedger: number;
  /** Hex sha256 that each signer signs. Informational: tools recompute it from `authEntry`. */
  payloadHash: string;
  signatures: ProposalSignature[];
}

export class ProposalError extends Error {}

export interface AccountSigners {
  address: string;
  thresholds: { low: number; medium: number; high: number };
  /** Every key with a non-zero weight, including the account's own (master) key. */
  signers: { publicKey: string; weight: number }[];
}

/** Keys that sign for `account` as its registered signers, while `feePayer` is the transaction source. */
export interface DelegatedSigner {
  account: string;
  signers: Keypair[];
  feePayer: Keypair;
}

const DEFAULT_VALID_LEDGERS = 17_280; // about 24 hours at 5 s per ledger

function addressCredentials(entry: xdr.SorobanAuthorizationEntry): xdr.SorobanAddressCredentials {
  const c = entry.credentials;
  if (c.type === "sorobanCredentialsAddress") return c.address;
  if (c.type === "sorobanCredentialsAddressV2") return c.addressV2;
  throw new ProposalError(`unsupported authorization credential type ${c.type}`);
}

function decodeEntry(proposal: Proposal): xdr.SorobanAuthorizationEntry {
  try {
    return xdr.SorobanAuthorizationEntry.fromXDR(proposal.authEntry, "base64");
  } catch {
    throw new ProposalError("authEntry is not a valid SorobanAuthorizationEntry");
  }
}

function payloadOf(entry: xdr.SorobanAuthorizationEntry, expirationLedger: number, networkPassphrase: string): Buffer {
  return Buffer.from(hash(buildAuthorizationEntryPreimage(entry, expirationLedger, networkPassphrase).toXDR()));
}

export interface InspectedProposal {
  authority: string;
  contractId: string;
  method: string;
  /** Arguments decoded to native values, for a human to read before signing. */
  args: unknown[];
  expirationLedger: number;
  /** The payload hash recomputed from the authorization entry. */
  payloadHash: Buffer;
}

/**
 * Decode what a proposal's authorization entry actually authorizes, and fail
 * if any summary field of the proposal disagrees with it. Signers sign the
 * hash returned here, not `proposal.payloadHash`.
 */
export function inspectProposal(proposal: Proposal): InspectedProposal {
  if (proposal.version !== 1) throw new ProposalError("unsupported proposal version");
  const entry = decodeEntry(proposal);
  const creds = addressCredentials(entry);
  const authority = Address.fromScAddress(creds.address).toString();
  if (authority !== proposal.authority) throw new ProposalError("authEntry is for a different account than `authority`");
  if (creds.signatureExpirationLedger !== proposal.expirationLedger) {
    throw new ProposalError("authEntry expiration does not match `expirationLedger`");
  }
  const root = entry.rootInvocation;
  if (root.function.type !== "sorobanAuthorizedFunctionTypeContractFn") {
    throw new ProposalError("authEntry does not authorize a contract call");
  }
  if (root.subInvocations.length > 0) throw new ProposalError("authEntry authorizes nested calls, which admin calls never need");
  const fn = root.function.contractFn;
  const contractId = Address.fromScAddress(fn.contractAddress).toString();
  const method = fn.functionName.toString();
  const args = fn.args.map((a) => Buffer.from(a.toXDR()).toString("base64"));
  if (contractId !== proposal.contractId) throw new ProposalError("authEntry targets a different contract than `contractId`");
  if (method !== proposal.method) throw new ProposalError("authEntry calls a different function than `method`");
  if (args.length !== proposal.args.length || args.some((a, i) => a !== proposal.args[i])) {
    throw new ProposalError("authEntry arguments differ from `args`");
  }
  const payloadHash = payloadOf(entry, proposal.expirationLedger, proposal.networkPassphrase);
  if (toHex(payloadHash) !== proposal.payloadHash.toLowerCase()) {
    throw new ProposalError("payloadHash does not match the authorization entry");
  }
  return {
    authority,
    contractId,
    method,
    args: fn.args.map((a) => printable(scValToNative(a))),
    expirationLedger: proposal.expirationLedger,
    payloadHash,
  };
}

function printable(value: unknown): unknown {
  if (value instanceof Uint8Array) return toHex(value);
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(printable);
  return value;
}

/** Sign a proposal after re-deriving what it authorizes. Offline. */
export function signProposal(proposal: Proposal, signer: Keypair): ProposalSignature {
  const { payloadHash } = inspectProposal(proposal);
  return { publicKey: signer.publicKey(), signature: toHex(signer.sign(payloadHash)) };
}

export function verifyProposalSignature(proposal: Proposal, sig: ProposalSignature): boolean {
  try {
    const { payloadHash } = inspectProposal(proposal);
    return Keypair.fromPublicKey(sig.publicKey).verify(payloadHash, fromHex(sig.signature, 64));
  } catch {
    return false;
  }
}

/** Total weight the given signers carry on an account. Unknown and duplicate keys count for nothing. */
export function signatureWeight(account: AccountSigners, publicKeys: string[]): number {
  let total = 0;
  for (const key of new Set(publicKeys)) total += account.signers.find((s) => s.publicKey === key)?.weight ?? 0;
  return total;
}

/**
 * The proposal's authorization entry with the given signatures attached, in
 * the form the host expects for a classic account: a vector of
 * `{public_key, signature}` sorted by public key, without duplicates.
 */
export async function signedAuthEntry(
  proposal: Proposal,
  signatures: ProposalSignature[] = proposal.signatures,
): Promise<xdr.SorobanAuthorizationEntry> {
  inspectProposal(proposal);
  const unique = new Map<string, ProposalSignature>();
  for (const sig of signatures) {
    if (!verifyProposalSignature(proposal, sig)) throw new ProposalError(`invalid signature from ${sig.publicKey}`);
    unique.set(sig.publicKey, sig);
  }
  const sorted = [...unique.values()]
    .map((s) => ({ key: StrKey.decodeEd25519PublicKey(s.publicKey), sig: fromHex(s.signature, 64) }))
    .sort((a, b) => Buffer.compare(a.key, b.key));
  const signatureScVal = xdr.ScVal.scvVec(
    sorted.map((s) =>
      nativeToScVal(
        { public_key: s.key, signature: s.sig },
        { type: { public_key: ["symbol", null], signature: ["symbol", null] } },
      ),
    ),
  );
  return authorizeEntry(
    decodeEntry(proposal),
    async () => ({ signatureScVal }),
    proposal.expirationLedger,
    proposal.networkPassphrase,
  );
}

/** Signers and thresholds of a classic account, read from the ledger. */
export async function accountSigners(chain: Chain, address: string): Promise<AccountSigners> {
  const entry = await withRetry(() => chain.server.getAccountEntry(address));
  const t = Buffer.from(entry.thresholds.toXDR());
  const signers = entry.signers.flatMap((s) =>
    s.key.type === "signerKeyTypeEd25519"
      ? [{ publicKey: StrKey.encodeEd25519PublicKey(Buffer.from(s.key.ed25519.toXDR())), weight: s.weight }]
      : [],
  );
  if ((t[0] ?? 0) > 0) signers.unshift({ publicKey: address, weight: t[0] as number });
  return { address, thresholds: { low: t[1] ?? 0, medium: t[2] ?? 0, high: t[3] ?? 0 }, signers };
}

/**
 * Build a proposal for `authority` to call `contractId.method(args)`.
 * `feeSource` is any existing account other than the authority; it is only
 * used to simulate, so that the authority's authorization comes back as a
 * detached entry rather than as transaction-source credentials.
 */
export async function proposeCall(
  chain: Chain,
  feeSource: string,
  authority: string,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  validLedgers = DEFAULT_VALID_LEDGERS,
): Promise<Proposal> {
  if (feeSource === authority) throw new ProposalError("the fee source must differ from the account being authorized");
  const tx = new TransactionBuilder(new Account(feeSource, "0"), {
    fee: BASE_FEE,
    networkPassphrase: chain.networkPassphrase,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(300)
    .build();
  const sim = await withRetry(() => chain.server.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(sim)) throw chain.simulationRejection(sim.error);
  const entries = (sim.result?.auth ?? []).filter((e) => {
    const c = e.credentials;
    const creds = c.type === "sorobanCredentialsAddress" ? c.address : c.type === "sorobanCredentialsAddressV2" ? c.addressV2 : null;
    return creds !== null && Address.fromScAddress(creds.address).toString() === authority;
  });
  if (entries.length !== 1) {
    throw new ProposalError(`expected exactly one authorization by ${authority} for ${method}, found ${entries.length}`);
  }
  return proposalFromEntry(
    entries[0] as xdr.SorobanAuthorizationEntry,
    chain.networkPassphrase,
    sim.latestLedger + validLedgers,
  );
}

/**
 * Turn an unsigned authorization entry for a single contract call into a
 * proposal that expires at `expirationLedger`.
 */
export async function proposalFromEntry(
  entry: xdr.SorobanAuthorizationEntry,
  networkPassphrase: string,
  expirationLedger: number,
): Promise<Proposal> {
  // Fix the expiration with an empty signature vector; signatures are attached at submission.
  const unsigned = await authorizeEntry(
    entry,
    async () => ({ signatureScVal: xdr.ScVal.scvVec([]) }),
    expirationLedger,
    networkPassphrase,
  );
  const fn = unsigned.rootInvocation.function;
  if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn") {
    throw new ProposalError("only contract calls can be proposed");
  }
  return {
    version: 1,
    networkPassphrase,
    contractId: Address.fromScAddress(fn.contractFn.contractAddress).toString(),
    method: fn.contractFn.functionName.toString(),
    args: fn.contractFn.args.map((a) => Buffer.from(a.toXDR()).toString("base64")),
    authority: Address.fromScAddress(addressCredentials(unsigned).address).toString(),
    authEntry: Buffer.from(unsigned.toXDR()).toString("base64"),
    expirationLedger,
    payloadHash: toHex(payloadOf(unsigned, expirationLedger, networkPassphrase)),
    signatures: [],
  };
}

/**
 * Simulate (with the signatures enforced), assemble and sign the transaction
 * that carries a proposal. `feePayer` is the transaction source and needs no
 * relationship to the authorizing account. Throws
 * `ChainRejection(stage="simulation")` if the host or the contract refuses,
 * which includes signatures that do not reach the account's threshold.
 */
export async function prepareProposal(
  chain: Chain,
  feePayer: Keypair,
  proposal: Proposal,
  errorNames: Record<number, string>,
  signatures: ProposalSignature[] = proposal.signatures,
): Promise<PreparedInvoke> {
  if (proposal.networkPassphrase !== chain.networkPassphrase) throw new ProposalError("proposal is for another network");
  return chain.prepareOperation(feePayer, await proposalOperation(proposal, signatures), errorNames);
}

/** The contract call of a proposal, carrying the given signatures as its authorization. */
export async function proposalOperation(
  proposal: Proposal,
  signatures: ProposalSignature[] = proposal.signatures,
): Promise<xdr.Operation> {
  return Operation.invokeContractFunction({
    contract: proposal.contractId,
    function: proposal.method,
    args: proposal.args.map((a) => xdr.ScVal.fromXDR(a, "base64")),
    auth: [await signedAuthEntry(proposal, signatures)],
  });
}

/** Propose, sign with the delegated keys and submit in one step (the fast path a pauser uses). */
export async function invokeAs<T = unknown>(
  chain: Chain,
  who: DelegatedSigner,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  errorNames: Record<number, string>,
): Promise<{ txHash: string; ledger: number; value: T }> {
  return chain.serialize(who.feePayer.publicKey(), async () => {
    const proposal = await proposeCall(chain, who.feePayer.publicKey(), who.account, contractId, method, args, 120);
    const signatures = who.signers.map((s) => signProposal(proposal, s));
    return chain.submit<T>(await prepareProposal(chain, who.feePayer, proposal, errorNames, signatures));
  });
}
