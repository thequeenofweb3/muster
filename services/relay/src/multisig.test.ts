/**
 * Offline tests of the multisig proposal format: what signers inspect and
 * sign, and what the submitter can and cannot change. Acceptance by the real
 * host (threshold enforcement) is exercised on testnet by `pnpm e2e`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, Networks, StrKey, hash, buildAuthorizationEntryPreimage, scValToNative, xdr } from "@stellar/stellar-sdk";
import { toHex } from "@umbra/protocol";
import { addr, bytes, sym } from "./chain.ts";
import {
  ProposalError,
  inspectProposal,
  proposalFromEntry,
  signProposal,
  signatureWeight,
  signedAuthEntry,
  verifyProposalSignature,
  type AccountSigners,
  type Proposal,
} from "./multisig.ts";
import { unsignedEntry } from "./multisig.testutil.ts";

const VERIFIER = StrKey.encodeContract(Buffer.alloc(32, 7));
const admin = Keypair.random().publicKey();
const signers = [Keypair.random(), Keypair.random(), Keypair.random()];
const measurement = "11".repeat(32);
const issuerKey = "22".repeat(32);
const args = [addr(admin), bytes(measurement, 32), bytes(issuerKey, 32), sym("credit")];

const draft = (): Promise<Proposal> =>
  proposalFromEntry(unsignedEntry(admin, VERIFIER, "register_measurement", args, 42n), Networks.TESTNET, 5_000);

test("a proposal describes exactly the call its authorization entry commits to", async () => {
  const p = await draft();
  const call = inspectProposal(p);
  assert.equal(call.authority, admin);
  assert.equal(call.contractId, VERIFIER);
  assert.equal(call.method, "register_measurement");
  assert.deepEqual(call.args, [admin, measurement, issuerKey, "credit"]);
  assert.equal(call.expirationLedger, 5_000);
  // The payload is the standard Soroban authorization preimage hash.
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(p.authEntry, "base64");
  const expected = hash(buildAuthorizationEntryPreimage(entry, 5_000, Networks.TESTNET).toXDR());
  assert.equal(toHex(call.payloadHash), toHex(expected));
  assert.equal(p.payloadHash, toHex(expected));
  assert.deepEqual(JSON.parse(JSON.stringify(p)), p, "a proposal is plain JSON");
});

test("summary fields that disagree with the signed entry are refused", async () => {
  const p = await draft();
  const other = Buffer.from(bytes("33".repeat(32), 32).toXDR()).toString("base64");
  for (const tampered of [
    { ...p, method: "set_pauser" },
    { ...p, contractId: StrKey.encodeContract(Buffer.alloc(32, 8)) },
    { ...p, args: [p.args[0] as string, other, p.args[2] as string, p.args[3] as string] },
    { ...p, authority: Keypair.random().publicKey() },
    { ...p, expirationLedger: 9_999 },
    { ...p, payloadHash: "00".repeat(32) },
    { ...p, authEntry: "not-xdr" },
  ]) {
    assert.throws(() => inspectProposal(tampered), ProposalError);
    assert.throws(() => signProposal(tampered, signers[0] as Keypair), ProposalError);
  }
  // The payload depends on the network and the expiration.
  const elsewhere = await proposalFromEntry(unsignedEntry(admin, VERIFIER, "register_measurement", args, 42n), Networks.PUBLIC, 5_000);
  const later = await proposalFromEntry(unsignedEntry(admin, VERIFIER, "register_measurement", args, 42n), Networks.TESTNET, 5_001);
  assert.notEqual(elsewhere.payloadHash, p.payloadHash);
  assert.notEqual(later.payloadHash, p.payloadHash);
});

test("signatures verify per signer and assemble sorted, without duplicates", async () => {
  const p = await draft();
  const sigs = signers.map((s) => signProposal(p, s));
  for (const sig of sigs) assert.ok(verifyProposalSignature(p, sig));
  assert.ok(!verifyProposalSignature(p, { publicKey: signers[1]!.publicKey(), signature: sigs[0]!.signature }));
  const other = await proposalFromEntry(unsignedEntry(admin, VERIFIER, "register_measurement", args, 43n), Networks.TESTNET, 5_000);
  assert.ok(!verifyProposalSignature(other, sigs[0]!), "a signature is bound to one proposal (nonce)");

  const entry = await signedAuthEntry(p, [sigs[2]!, sigs[0]!, sigs[2]!]);
  assert.equal(entry.credentials.type, "sorobanCredentialsAddress");
  if (entry.credentials.type !== "sorobanCredentialsAddress") return;
  assert.equal(entry.credentials.address.signatureExpirationLedger, 5_000);
  const vec = entry.credentials.address.signature;
  assert.equal(vec.type, "scvVec");
  if (vec.type !== "scvVec") return;
  const keys = (vec.vec ?? []).map((item) => {
    assert.equal(item.type, "scvMap");
    const map = item.type === "scvMap" ? (item.map ?? []) : [];
    assert.deepEqual(map.map((e) => (e.key.type === "scvSymbol" ? e.key.sym.toString() : "")), ["public_key", "signature"]);
    return toHex(scValToNative(map[0]!.val) as Uint8Array);
  });
  assert.equal(keys.length, 2);
  assert.deepEqual(keys, [...keys].sort());
  await assert.rejects(signedAuthEntry(p, [{ publicKey: signers[0]!.publicKey(), signature: "00".repeat(64) }]), ProposalError);
  // Attaching signatures does not change what was signed.
  assert.equal(toHex(hash(buildAuthorizationEntryPreimage(entry, 5_000, Networks.TESTNET).toXDR())), p.payloadHash);
});

test("weights: unknown and repeated signers add nothing", () => {
  const account: AccountSigners = {
    address: admin,
    thresholds: { low: 2, medium: 2, high: 2 },
    signers: signers.map((s) => ({ publicKey: s.publicKey(), weight: 1 })),
  };
  const [a, b] = signers.map((s) => s.publicKey()) as [string, string, string];
  assert.equal(signatureWeight(account, [a]), 1);
  assert.equal(signatureWeight(account, [a, a, a]), 1);
  assert.equal(signatureWeight(account, [a, b]), 2);
  assert.equal(signatureWeight(account, [admin, Keypair.random().publicKey()]), 0);
});
