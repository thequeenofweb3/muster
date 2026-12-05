/**
 * The canonical attestation quote and the exact bytes an issuer signs.
 *
 * This mirrors `quote_message` in `contracts/verifier-interface/src/lib.rs`
 * byte for byte. `quote.test.ts` pins the encoding with a fixed vector that
 * the Rust test suite checks as well.
 */
import { Address, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { fromHex, sha256, toHex, u64be } from "./bytes.ts";

export const QUOTE_DOMAIN = Buffer.from("umbra.attestation.v1", "ascii");
export const COMMITMENT_DOMAIN = Buffer.from("umbra.commitment.v1", "ascii");

/** JSON wire form of a quote. All byte fields are lowercase hex. */
export interface Quote {
  measurement: string;
  issuerSig: string;
  nonce: string;
  /** Enclave clock, unix seconds. */
  ts: number;
  /** Stellar address (G... or C...) the result is about. */
  subject: string;
  outputCommitment: string;
  /** Present only for disclosed-output workloads. */
  outputDisclosed: string | null;
}

/** Everything outside the quote that the signature is bound to. */
export interface QuoteContext {
  networkPassphrase: string;
  /** Contract id (C...) of the AttestationVerifier deployment. */
  verifierId: string;
  workloadTag: string;
}

export function networkId(passphrase: string): Buffer {
  return sha256(Buffer.from(passphrase, "utf8"));
}

/**
 * Bytes signed by the issuer (ed25519 over the raw message):
 *
 *   "umbra.attestation.v1"   20 bytes ASCII
 *   network_id               32 bytes, sha256(network passphrase)
 *   verifier                 ScVal XDR of the verifier contract address
 *   workload_tag             ScVal XDR of the symbol
 *   subject                  ScVal XDR of the subject address
 *   measurement              32 bytes
 *   nonce                    32 bytes
 *   ts                        8 bytes big-endian
 *   output_commitment        32 bytes
 *   disclosure                1 byte, 0x01 if the output is disclosed else 0x00
 */
export function quoteMessage(ctx: QuoteContext, quote: Omit<Quote, "issuerSig">): Buffer {
  return Buffer.concat([
    QUOTE_DOMAIN,
    networkId(ctx.networkPassphrase),
    Address.fromString(ctx.verifierId).toScVal().toXDR(),
    xdr.ScVal.scvSymbol(ctx.workloadTag).toXDR(),
    Address.fromString(quote.subject).toScVal().toXDR(),
    fromHex(quote.measurement, 32),
    fromHex(quote.nonce, 32),
    u64be(quote.ts),
    fromHex(quote.outputCommitment, 32),
    Buffer.from([quote.outputDisclosed === null ? 0 : 1]),
  ]);
}

/** Commitment for a disclosed output: sha256(output). */
export function disclosedCommitment(output: Uint8Array): Buffer {
  return sha256(output);
}

/** Commitment for a hidden output: sha256("umbra.commitment.v1" || salt || output). */
export function hiddenCommitment(salt: Uint8Array, output: Uint8Array): Buffer {
  if (salt.length !== 32) throw new Error("salt must be 32 bytes");
  return sha256(COMMITMENT_DOMAIN, salt, output);
}

export function signQuote(
  issuerSeed: Uint8Array,
  ctx: QuoteContext,
  quote: Omit<Quote, "issuerSig">,
): Quote {
  const kp = Keypair.fromRawEd25519Seed(Buffer.from(issuerSeed));
  const issuerSig = toHex(kp.sign(quoteMessage(ctx, quote)));
  return { ...quote, issuerSig };
}

export function verifyEd25519(publicKey: Uint8Array, message: Uint8Array, sig: Uint8Array): boolean {
  try {
    const kp = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(publicKey)));
    return kp.verify(Buffer.from(message), Buffer.from(sig));
  } catch {
    return false;
  }
}

export function ed25519PublicKey(seed: Uint8Array): Buffer {
  return Buffer.from(Keypair.fromRawEd25519Seed(Buffer.from(seed)).rawPublicKey());
}

export function signEd25519(seed: Uint8Array, message: Uint8Array): Buffer {
  return Buffer.from(Keypair.fromRawEd25519Seed(Buffer.from(seed)).sign(Buffer.from(message)));
}

/** Off-chain check of a quote's issuer signature. */
export function verifyQuoteSignature(issuerKeyHex: string, ctx: QuoteContext, quote: Quote): boolean {
  return verifyEd25519(
    fromHex(issuerKeyHex, 32),
    quoteMessage(ctx, quote),
    fromHex(quote.issuerSig, 64),
  );
}

/** Structural validation of an untrusted quote object. Throws on failure. */
export function parseQuote(value: unknown): Quote {
  if (typeof value !== "object" || value === null) throw new Error("quote must be an object");
  const q = value as Record<string, unknown>;
  const hex = (name: string, len: number): string => {
    const v = q[name];
    if (typeof v !== "string") throw new Error(`quote.${name} must be a hex string`);
    fromHex(v, len);
    return v.toLowerCase();
  };
  if (typeof q.ts !== "number" || !Number.isSafeInteger(q.ts) || q.ts < 0) {
    throw new Error("quote.ts must be a non-negative integer");
  }
  if (typeof q.subject !== "string") throw new Error("quote.subject must be a string");
  Address.fromString(q.subject);
  let outputDisclosed: string | null = null;
  if (q.outputDisclosed !== null && q.outputDisclosed !== undefined) {
    if (typeof q.outputDisclosed !== "string") throw new Error("quote.outputDisclosed must be hex");
    fromHex(q.outputDisclosed);
    outputDisclosed = q.outputDisclosed.toLowerCase();
  }
  return {
    measurement: hex("measurement", 32),
    issuerSig: hex("issuerSig", 64),
    nonce: hex("nonce", 32),
    ts: q.ts,
    subject: q.subject,
    outputCommitment: hex("outputCommitment", 32),
    outputDisclosed,
  };
}
