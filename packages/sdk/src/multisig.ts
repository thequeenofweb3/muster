/**
 * Operating a Muster role (admin, arbiter, pauser) as an m-of-n account.
 *
 * A Soroban `Address` can be a classic Stellar account, and a classic
 * account can require several signers. When such an account is the source
 * of the transaction that invokes a contract, `require_auth` for it is
 * satisfied by the transaction's own signatures, which the network checks
 * against the account's signer weights and its medium threshold. So a role
 * needs no contract support to become multisig: configure the account
 * (`configureMultisig`), then for every call
 *
 *   1. `buildRoleTransaction`  one party builds the prepared transaction;
 *   2. `signDetached`          each signer signs it, wherever its key lives;
 *   3. `attachSignatures`      anyone combines the signatures;
 *   4. `Chain.submit`          anyone submits.
 *
 * Signers never share keys and never see each other's; what travels between
 * them is the unsigned XDR and 64-byte signatures. A transaction short of
 * the threshold is refused by the network with `txBadAuth` and consumes
 * nothing, so the same transaction can be completed and resubmitted.
 */
import { Keypair, Operation, StrKey, Transaction, TransactionBuilder, WebAuth, type xdr } from '@stellar/stellar-sdk';
import type { Call, Chain } from './chain.ts';

export interface AccountSigners {
  thresholds: { low: number; med: number; high: number };
  /** Every ed25519 signer including the master key, with its weight (0 = cannot sign). */
  signers: Array<{ key: string; weight: number }>;
}

/** Signers and thresholds from a ledger `AccountEntry`. */
export function signersOf(account: string, entry: xdr.AccountEntry): AccountSigners {
  const t = entry.thresholds.value;
  const signers = [{ key: account, weight: t[0]! }];
  for (const s of entry.signers) {
    // Pre-authorised transactions and hash(x) signers cannot sign a challenge or a role transaction.
    if (s.key.type === 'signerKeyTypeEd25519') {
      signers.push({ key: StrKey.encodeEd25519PublicKey(Buffer.from(s.key.ed25519.value)), weight: s.weight });
    }
  }
  return { thresholds: { low: t[1]!, med: t[2]!, high: t[3]! }, signers };
}

export interface DetachedSignature {
  /** Public key (G...) of the signer. */
  signer: string;
  /** Base64 ed25519 signature over the transaction hash. */
  signature: string;
}

function parse(txXdr: string, networkPassphrase: string): Transaction {
  const tx = TransactionBuilder.fromXDR(txXdr, networkPassphrase);
  if (!(tx instanceof Transaction)) throw new Error('expected a plain transaction, not a fee bump');
  return tx;
}

/** Hex hash of a transaction: what every signer signs, and its id on the network. */
export function transactionHash(txXdr: string, networkPassphrase: string): string {
  return Buffer.from(parse(txXdr, networkPassphrase).hash()).toString('hex');
}

/** Sign a prepared transaction without modifying it. */
export function signDetached(txXdr: string, networkPassphrase: string, signer: Keypair): DetachedSignature {
  return { signer: signer.publicKey(), signature: parse(txXdr, networkPassphrase).getKeypairSignature(signer) };
}

/**
 * Add signatures to a transaction and return the new XDR. Each signature is
 * verified against the transaction hash first, so a signature made for a
 * different transaction (or network) is rejected here rather than on-chain;
 * a signer already present is not added twice.
 */
export function attachSignatures(txXdr: string, networkPassphrase: string, signatures: DetachedSignature[]): string {
  const tx = parse(txXdr, networkPassphrase);
  const present = new Set(signedBy(txXdr, networkPassphrase, signatures.map((s) => s.signer)));
  for (const s of signatures) {
    if (present.has(s.signer)) continue;
    tx.addSignature(s.signer, s.signature); // throws on an invalid signature
    present.add(s.signer);
  }
  return tx.toXDR();
}

/** Which of `candidates` have a valid signature on the transaction. */
export function signedBy(txXdr: string, networkPassphrase: string, candidates: string[]): string[] {
  return WebAuth.gatherTxSigners(parse(txXdr, networkPassphrase), [...new Set(candidates)]);
}

/**
 * Signing weight a transaction has collected for an account, and whether it
 * meets the threshold contract calls need (medium).
 */
export function signedWeight(txXdr: string, networkPassphrase: string, account: AccountSigners): { weight: number; needed: number; ready: boolean } {
  const weights = new Map(account.signers.map((s) => [s.key, s.weight]));
  const weight = signedBy(txXdr, networkPassphrase, [...weights.keys()]).reduce((sum, key) => sum + weights.get(key)!, 0);
  // A threshold of 0 still needs one signature with non-zero weight.
  const needed = Math.max(account.thresholds.med, 1);
  return { weight, needed, ready: weight >= needed };
}

/**
 * Turn a funded single-key account into an m-of-n account: the given keys
 * become signers of weight 1, every threshold becomes `threshold`, and the
 * master key's weight drops to 0, so no single key controls the role. One
 * transaction signed by the master key; returns its hash, or `null` if the
 * account is already configured exactly like this.
 */
export async function configureMultisig(chain: Chain, master: Keypair, signerKeys: string[], threshold: number): Promise<string | null> {
  const keys = [...new Set(signerKeys)];
  if (keys.length !== signerKeys.length || keys.includes(master.publicKey())) throw new Error('signers must be distinct and must not include the master key');
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > keys.length || keys.length > 20) {
    throw new Error(`cannot require ${threshold} of ${keys.length} signers`);
  }
  for (const k of keys) if (!StrKey.isValidEd25519PublicKey(k)) throw new Error(`invalid signer ${k}`);

  const current = await chain.accountSigners(master.publicKey());
  if (!current) throw new Error(`account ${master.publicKey()} does not exist`);
  const live = new Map(current.signers.filter((s) => s.weight > 0).map((s) => [s.key, s.weight]));
  const t = current.thresholds;
  const same = live.size === keys.length && keys.every((k) => live.get(k) === 1) && t.low === threshold && t.med === threshold && t.high === threshold;
  if (same) return null;
  if (!live.has(master.publicKey())) {
    throw new Error(`account ${master.publicKey()} is already a multisig account with a different signer set; change it with its current signers`);
  }
  const ops = keys.map((k) => Operation.setOptions({ signer: { ed25519PublicKey: k, weight: 1 } }));
  // Last, so the master key is still authoritative while the signers are added.
  ops.push(Operation.setOptions({ masterWeight: 0, lowThreshold: threshold, medThreshold: threshold, highThreshold: threshold }));
  return (await chain.sendClassic(ops, master, 'configure multisig')).hash;
}

/**
 * Prepared, unsigned transaction invoking `call` with the role account as
 * its source. Hand the XDR to the signers.
 */
export function buildRoleTransaction(chain: Chain, roleAccount: string, call: Call): Promise<string> {
  return chain.buildUnsigned(roleAccount, call);
}

/**
 * Convenience for a party that holds several of the role's keys (tests, a
 * single operator with keys on separate devices): build, sign with every
 * given key, submit.
 */
export async function sendAsRole<T = unknown>(chain: Chain, roleAccount: string, call: Call, signers: Keypair[]) {
  const unsigned = await buildRoleTransaction(chain, roleAccount, call);
  const signed = attachSignatures(unsigned, chain.networkPassphrase, signers.map((s) => signDetached(unsigned, chain.networkPassphrase, s)));
  return chain.submit<T>(signed, call.method, call.errors);
}
