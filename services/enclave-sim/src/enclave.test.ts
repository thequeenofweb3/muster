import assert from "node:assert/strict";
import { test } from "node:test";
import { Networks, StrKey } from "@stellar/stellar-sdk";
import {
  fromHex,
  generateX25519,
  hiddenCommitment,
  open,
  seal,
  sealContext,
  sha256,
  toHex,
  verifyKeyBinding,
  verifyQuoteSignature,
  type ExecuteRequest,
} from "@umbra/protocol";
import { DEMO_CREDIT_PARAMS, credit } from "@umbra/workloads";
import { EnclaveError, SimulatedEnclave } from "./enclave.ts";

const subject = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
const verifierId = StrKey.encodeContract(Buffer.alloc(32, 1));
const creditInput = {
  monthlyIncome: 6_400,
  monthlyDebt: 900,
  utilizationPct: 18,
  onTimePayments: 71,
  latePayments: 1,
  accountAgeMonths: 96,
};
const arbInput = {
  pair: "XLM/USDC",
  venues: [
    { venue: "soroswap", bid: 0.1242, ask: 0.1244, depth: 9_000 },
    { venue: "aquarius", bid: 0.1251, ask: 0.1253, depth: 6_000 },
  ],
  inventory: 4_000,
};

function enclave(vendor = "sim-alpha", seed = 1, now = 1_800_000_000): SimulatedEnclave {
  return new SimulatedEnclave({ vendor, issuerSeed: Buffer.alloc(32, seed), now: () => now });
}

function request(e: SimulatedEnclave, tag: string, input: unknown, replyKey: string | null = null): ExecuteRequest {
  return {
    workloadTag: tag,
    subject,
    verifierId,
    networkPassphrase: Networks.TESTNET,
    sealedInput: seal(
      fromHex(e.identity(tag).encryptionKey, 32),
      Buffer.from(JSON.stringify(input)),
      sealContext("input", tag, subject),
    ),
    replyKey,
  };
}

test("refuses a vendor label that could pass for real hardware", () => {
  assert.throws(() => new SimulatedEnclave({ vendor: "phala", issuerSeed: Buffer.alloc(32, 1) }));
  assert.throws(() => new SimulatedEnclave({ vendor: "sim-x", issuerSeed: Buffer.alloc(31, 1) }));
});

test("identity is self-consistent and always marked simulated", () => {
  const e = enclave();
  for (const tag of ["credit", "arb"]) {
    const id = e.identity(tag);
    assert.equal(id.simulated, true);
    assert.equal(id.vendor, "sim-alpha");
    assert.ok(verifyKeyBinding(id));
  }
  assert.notEqual(e.identity("credit").measurement, e.identity("arb").measurement);
  assert.throws(() => e.identity("nope"), EnclaveError);
});

test("two vendors have distinct measurements and issuer keys for the same workload", () => {
  const alpha = enclave("sim-alpha", 1).identity("credit");
  const beta = enclave("sim-beta", 2).identity("credit");
  assert.notEqual(alpha.measurement, beta.measurement);
  assert.notEqual(alpha.issuerKey, beta.issuerKey);
  // The measurement does not depend on the issuer key, only on what runs.
  assert.equal(enclave("sim-alpha", 9).identity("credit").measurement, alpha.measurement);
});

test("changing the private parameters changes the measurement", () => {
  const tuned = new SimulatedEnclave({
    vendor: "sim-alpha",
    issuerSeed: Buffer.alloc(32, 1),
    params: { credit: { ...DEMO_CREDIT_PARAMS, bias: -0.5 } },
  });
  assert.notEqual(tuned.identity("credit").measurement, enclave().identity("credit").measurement);
  assert.equal(tuned.identity("arb").measurement, enclave().identity("arb").measurement);
});

test("disclosed workload: signed quote carries the score and its hash", () => {
  const e = enclave();
  const res = e.execute(request(e, "credit", creditInput));
  assert.equal(res.simulated, true);
  assert.equal(res.sealedReply, null);
  const q = res.quote;
  assert.equal(q.ts, 1_800_000_000);
  assert.equal(q.subject, subject);
  assert.equal(q.measurement, e.identity("credit").measurement);
  assert.equal(credit.decodeOutput(fromHex(q.outputDisclosed as string)), credit.score(DEMO_CREDIT_PARAMS, creditInput));
  assert.equal(q.outputCommitment, toHex(sha256(fromHex(q.outputDisclosed as string))));
  assert.ok(
    verifyQuoteSignature(e.issuerKey, { networkPassphrase: Networks.TESTNET, verifierId, workloadTag: "credit" }, q),
  );
  // Every execution uses a fresh nonce.
  assert.notEqual(e.execute(request(e, "credit", creditInput)).quote.nonce, q.nonce);
});

test("committed-only workload: output only leaves sealed to the reply key", () => {
  const e = enclave();
  const reply = generateX25519();
  const res = e.execute(request(e, "arb", arbInput, toHex(reply.publicKey)));
  assert.equal(res.quote.outputDisclosed, null);
  assert.ok(res.sealedReply);
  const opened = JSON.parse(open(reply, res.sealedReply, sealContext("reply", "arb", subject)).toString()) as {
    salt: string;
    output: string;
  };
  assert.equal(toHex(hiddenCommitment(fromHex(opened.salt, 32), fromHex(opened.output))), res.quote.outputCommitment);
  assert.equal(JSON.parse(fromHex(opened.output).toString()).action, "arb");
  // Someone else's key cannot open it, and the quote does not contain the output.
  assert.throws(() => open(generateX25519(), res.sealedReply as string, sealContext("reply", "arb", subject)));
  assert.equal(JSON.stringify(res.quote).includes(opened.output), false);

  assert.throws(
    () => e.execute(request(e, "arb", arbInput, null)),
    (err: unknown) => err instanceof EnclaveError && err.code === "reply_key_required",
  );
});

test("inputs sealed for another enclave, workload or subject are refused", () => {
  const alpha = enclave("sim-alpha", 1);
  const beta = enclave("sim-beta", 2);
  const unreadable = (err: unknown): boolean => err instanceof EnclaveError && err.code === "input_unreadable";
  assert.throws(() => beta.execute(request(alpha, "credit", creditInput)), unreadable);
  assert.throws(() => alpha.execute({ ...request(alpha, "credit", creditInput), workloadTag: "arb" }), unreadable);
  assert.throws(
    () =>
      alpha.execute({
        ...request(alpha, "credit", creditInput),
        subject: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3)),
      }),
    unreadable,
  );
  assert.throws(
    () => alpha.execute({ ...request(alpha, "credit", creditInput), sealedInput: Buffer.from("plaintext").toString("base64") }),
    unreadable,
  );
  assert.throws(
    () => alpha.execute(request(alpha, "credit", { ...creditInput, utilizationPct: 400 })),
    (err: unknown) => err instanceof EnclaveError && err.code === "workload_rejected_input",
  );
});
