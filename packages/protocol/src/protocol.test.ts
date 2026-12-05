import assert from "node:assert/strict";
import { test } from "node:test";
import { Networks, StrKey } from "@stellar/stellar-sdk";
import {
  computeMeasurement,
  disclosedCommitment,
  ed25519PublicKey,
  generateX25519,
  hiddenCommitment,
  keyBindingMessage,
  open,
  parseQuote,
  quoteMessage,
  seal,
  sealContext,
  sha256,
  signEd25519,
  signQuote,
  toHex,
  verifyKeyBinding,
  verifyQuoteSignature,
  type Quote,
  type QuoteContext,
} from "./index.ts";

const ctx: QuoteContext = {
  networkPassphrase: Networks.TESTNET,
  verifierId: StrKey.encodeContract(Buffer.alloc(32, 1)),
  workloadTag: "credit",
};
const subject = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
const unsigned: Omit<Quote, "issuerSig"> = {
  measurement: "03".repeat(32),
  nonce: "04".repeat(32),
  ts: 1_800_000_000,
  subject,
  outputCommitment: "05".repeat(32),
  outputDisclosed: "000002d0",
};

/**
 * Cross-language test vector. The same constant is asserted by
 * `signed_message_matches_the_cross_language_vector` in
 * contracts/attestation-verifier/src/test.rs.
 */
export const QUOTE_MESSAGE_VECTOR =
  "756d6272612e6174746573746174696f6e2e7631" +
  "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472" +
  "00000012000000010101010101010101010101010101010101010101010101010101010101010101" +
  "0000000f00000006637265646974" + "0000" +
  "0000001200000000000000000202020202020202020202020202020202020202020202020202020202020202" +
  "03".repeat(32) +
  "04".repeat(32) +
  "000000006b49d200" +
  "05".repeat(32) +
  "01";

test("quote message has the documented layout", () => {
  assert.equal(toHex(quoteMessage(ctx, unsigned)), QUOTE_MESSAGE_VECTOR);
});

test("quote message distinguishes disclosed from committed-only", () => {
  const hidden = toHex(quoteMessage(ctx, { ...unsigned, outputDisclosed: null }));
  assert.equal(hidden.slice(0, -2), QUOTE_MESSAGE_VECTOR.slice(0, -2));
  assert.equal(hidden.slice(-2), "00");
});

test("signature is bound to every field and to the context", () => {
  const seed = Buffer.alloc(32, 7);
  const issuerKey = toHex(ed25519PublicKey(seed));
  const quote = signQuote(seed, ctx, unsigned);
  assert.ok(verifyQuoteSignature(issuerKey, ctx, quote));

  const mutations: Partial<Quote>[] = [
    { measurement: "aa".repeat(32) },
    { nonce: "bb".repeat(32) },
    { ts: quote.ts + 1 },
    { subject: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9)) },
    { outputCommitment: "cc".repeat(32) },
    { outputDisclosed: null },
  ];
  for (const m of mutations) {
    assert.equal(verifyQuoteSignature(issuerKey, ctx, { ...quote, ...m }), false, JSON.stringify(m));
  }
  const contexts: QuoteContext[] = [
    { ...ctx, networkPassphrase: Networks.PUBLIC },
    { ...ctx, verifierId: StrKey.encodeContract(Buffer.alloc(32, 8)) },
    { ...ctx, workloadTag: "arb" },
  ];
  for (const c of contexts) assert.equal(verifyQuoteSignature(issuerKey, c, quote), false);
  assert.equal(verifyQuoteSignature(toHex(ed25519PublicKey(Buffer.alloc(32, 8))), ctx, quote), false);
});

test("commitments", () => {
  const out = Buffer.from("signal");
  assert.deepEqual(disclosedCommitment(out), sha256(out));
  const salt = Buffer.alloc(32, 1);
  const c = hiddenCommitment(salt, out);
  assert.deepEqual(c, sha256(Buffer.from("umbra.commitment.v1"), salt, out));
  assert.notDeepEqual(c, hiddenCommitment(Buffer.alloc(32, 2), out));
  assert.notDeepEqual(c, hiddenCommitment(salt, Buffer.from("signal2")));
  assert.throws(() => hiddenCommitment(Buffer.alloc(31), out));
});

test("parseQuote validates untrusted input", () => {
  const quote = signQuote(Buffer.alloc(32, 7), ctx, unsigned);
  assert.deepEqual(parseQuote(JSON.parse(JSON.stringify(quote))), quote);
  assert.throws(() => parseQuote({ ...quote, measurement: "zz" }));
  assert.throws(() => parseQuote({ ...quote, nonce: "00" }));
  assert.throws(() => parseQuote({ ...quote, ts: -1 }));
  assert.throws(() => parseQuote({ ...quote, subject: "not-an-address" }));
  assert.throws(() => parseQuote(null));
});

test("sealed boxes round-trip and are bound to their context", () => {
  const enclave = generateX25519();
  const aad = sealContext("input", "credit", subject);
  const box = seal(enclave.publicKey, Buffer.from('{"income":1}'), aad);
  assert.equal(open(enclave, box, aad).toString(), '{"income":1}');

  // Same plaintext seals differently every time.
  assert.notEqual(box, seal(enclave.publicKey, Buffer.from('{"income":1}'), aad));
  // Wrong recipient, wrong context, tampered ciphertext.
  assert.throws(() => open(generateX25519(), box, aad));
  assert.throws(() => open(enclave, box, sealContext("input", "arb", subject)));
  assert.throws(() => open(enclave, box, sealContext("reply", "credit", subject)));
  const raw = Buffer.from(box, "base64");
  raw[50] = (raw[50] as number) ^ 1;
  assert.throws(() => open(enclave, raw.toString("base64"), aad));
  // The ciphertext does not contain the plaintext.
  assert.equal(Buffer.from(box, "base64").includes(Buffer.from("income")), false);
});

test("key binding ties an encryption key to a measurement and issuer", () => {
  const seed = Buffer.alloc(32, 5);
  const identity = {
    vendor: "sim-test",
    simulated: true,
    workloadTag: "credit",
    measurement: "11".repeat(32),
    issuerKey: toHex(ed25519PublicKey(seed)),
    encryptionKey: toHex(generateX25519().publicKey),
    keyBindingSig: "",
  };
  identity.keyBindingSig = toHex(signEd25519(seed, keyBindingMessage(identity.measurement, identity.encryptionKey)));
  assert.ok(verifyKeyBinding(identity));
  assert.equal(verifyKeyBinding({ ...identity, encryptionKey: toHex(generateX25519().publicKey) }), false);
  assert.equal(verifyKeyBinding({ ...identity, measurement: "22".repeat(32) }), false);
});

test("measurement depends on runtime, bundle and parameters", () => {
  const bundle = sha256(Buffer.from("bundle"));
  const params = sha256(Buffer.from("params"));
  const m = computeMeasurement("umbra-enclave-sim/sim-alpha/v1", bundle, params);
  assert.equal(m.length, 32);
  assert.notDeepEqual(m, computeMeasurement("umbra-enclave-sim/sim-beta/v1", bundle, params));
  assert.notDeepEqual(m, computeMeasurement("umbra-enclave-sim/sim-alpha/v1", params, params));
  assert.notDeepEqual(m, computeMeasurement("umbra-enclave-sim/sim-alpha/v1", bundle, bundle));
});
