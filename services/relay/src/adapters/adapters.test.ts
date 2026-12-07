/**
 * Partner adapter tests.
 *
 * What these run against, precisely:
 *  - DCAP verification: a recorded quote from real TDX hardware (not Umbra's)
 *    and its recorded Intel collateral, verified offline at a pinned time.
 *  - Phala adapter: the Umbra enclave app talking to a dstack guest agent.
 *    By default that is the in-repo MOCK guest agent. With
 *    UMBRA_DSTACK_SIMULATOR_DIR set (`pnpm umbra:test:dstack-sim`) it is the
 *    official dstack simulator binary. Neither is TDX hardware.
 *  - Acurast adapter: the deployment script running under the in-repo MOCK of
 *    the processor runtime. No phone, no Acurast chain.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import {
  AcurastAttestation,
  DstackAttestation,
  DstackClient,
  EnclaveApp,
  acurastSigner,
  createEnclaveAppServer,
  createMockStd,
  dstackIssuerSigner,
  runMailboxLoop,
  startMockDstack,
  type MockDstack,
} from "@umbra/enclave-app";
import {
  EvidenceError,
  checkTdxEvidence,
  fromHex,
  generateX25519,
  hiddenCommitment,
  open,
  parseTdxQuote,
  seal,
  sealContext,
  toHex,
  verifyKeyBinding,
  verifyQuoteSignature,
  type EnclaveIdentity,
  type ExecuteRequest,
  type TdxDstackEvidence,
  type TeeAdapter,
} from "@umbra/protocol";
import { credit } from "@umbra/workloads";
import { AcurastAdapter } from "./acurast.ts";
import { PhalaAdapter } from "./phala.ts";
import { AdapterError } from "./simulated.ts";
import { verifyTdxQuote } from "./tdx-verify.ts";

const VERIFIER_ID = StrKey.encodeContract(Buffer.alloc(32, 9));
const PORTS = { guestAgent: 4281, app: 4282, lyingApp: 4283, mailbox: 4284, mailbox2: 4285 };
const CREDIT_INPUT = { monthlyIncome: 6_400, monthlyDebt: 900, utilizationPct: 18, onTimePayments: 71, latePayments: 1, accountAgeMonths: 96 };
const ARB_INPUT = {
  pair: "XLM/USDC",
  venues: [
    { venue: "soroswap", bid: 0.1242, ask: 0.1244, depth: 9_000 },
    { venue: "aquarius", bid: 0.1251, ask: 0.1253, depth: 6_000 },
  ],
  inventory: 4_000,
};
const subject = Keypair.random().publicKey();
const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8").trim();

function request(identity: EnclaveIdentity, tag: string, input: unknown, replyKey: string | null): ExecuteRequest {
  return {
    workloadTag: tag,
    subject,
    verifierId: VERIFIER_ID,
    networkPassphrase: Networks.TESTNET,
    sealedInput: seal(fromHex(identity.encryptionKey, 32), Buffer.from(JSON.stringify(input)), sealContext("input", tag, subject)),
    replyKey,
  };
}

/** Run both workloads through an adapter and check the quotes the way a client and the verifier would. */
async function exerciseWorkloads(adapter: TeeAdapter): Promise<void> {
  const ctx = (workloadTag: string) => ({ networkPassphrase: Networks.TESTNET, verifierId: VERIFIER_ID, workloadTag });
  const creditId = await adapter.identity("credit");
  assert.ok(verifyKeyBinding(creditId));
  const disclosed = await adapter.execute(request(creditId, "credit", CREDIT_INPUT, null));
  assert.equal(disclosed.quote.measurement, creditId.measurement);
  assert.ok(verifyQuoteSignature(creditId.issuerKey, ctx("credit"), disclosed.quote), "issuer signature verifies");
  assert.ok(!verifyQuoteSignature(creditId.issuerKey, ctx("arb"), disclosed.quote), "bound to the workload");
  const score = credit.decodeOutput(fromHex(disclosed.quote.outputDisclosed as string));
  assert.ok(score >= 300 && score <= 850, `score ${score}`);
  assert.equal(disclosed.sealedReply, null);

  const arbId = await adapter.identity("arb");
  assert.notEqual(arbId.measurement, creditId.measurement);
  const reply = generateX25519();
  const hidden = await adapter.execute(request(arbId, "arb", ARB_INPUT, toHex(reply.publicKey)));
  assert.equal(hidden.quote.outputDisclosed, null);
  assert.ok(verifyQuoteSignature(arbId.issuerKey, ctx("arb"), hidden.quote));
  const opened = JSON.parse(open(reply, hidden.sealedReply as string, sealContext("reply", "arb", subject)).toString()) as {
    salt: string;
    output: string;
  };
  assert.equal(toHex(hiddenCommitment(fromHex(opened.salt), fromHex(opened.output))), hidden.quote.outputCommitment);

  // An input sealed for another subject is refused by the enclave app.
  const wrong = { ...request(creditId, "credit", CREDIT_INPUT, null), subject: Keypair.random().publicKey() };
  await assert.rejects(adapter.execute(wrong), (err: unknown) => err instanceof AdapterError && err.code === "input_unreadable");
}

// ---------------------------------------------------------------------------
// DCAP verification of a recorded hardware quote
// ---------------------------------------------------------------------------

const hardwareQuote = fixture("tdx_quote.hex");
const collateral: unknown = JSON.parse(fixture("tdx_quote_collateral.json"));
const WITHIN_VALIDITY = Math.floor(Date.parse("2025-06-20T00:00:00Z") / 1000);

test("DCAP: a recorded hardware TDX quote verifies against its Intel collateral", async () => {
  const verdict = await verifyTdxQuote(hardwareQuote, { collateral, now: WITHIN_VALIDITY });
  assert.deepEqual(verdict, { tcbStatus: "UpToDate", advisoryIds: [] });
  assert.equal(parseTdxQuote(hardwareQuote).mrtd.length, 96);
});

test("DCAP: altered report data, expired collateral and unaccepted TCB levels are refused", async () => {
  const tampered = Buffer.from(hardwareQuote, "hex");
  tampered[48 + 520] = (tampered[48 + 520] as number) ^ 1; // first byte of report data
  await assert.rejects(verifyTdxQuote(tampered.toString("hex"), { collateral, now: WITHIN_VALIDITY }), EvidenceError);
  await assert.rejects(verifyTdxQuote(hardwareQuote, { collateral, now: Math.floor(Date.now() / 1000) }), /expired/i);
  await assert.rejects(
    verifyTdxQuote(hardwareQuote, { collateral, now: WITHIN_VALIDITY, acceptedTcb: ["SWHardeningNeeded"] }),
    /"UpToDate" is not accepted/,
  );
});

// ---------------------------------------------------------------------------
// Phala adapter against a dstack guest agent (mock, or the official simulator)
// ---------------------------------------------------------------------------

const simulatorDir = process.env.UMBRA_DSTACK_SIMULATOR_DIR ? resolve(process.env.UMBRA_DSTACK_SIMULATOR_DIR) : null;
const guestAgentKind = simulatorDir ? "official dstack simulator binary" : "in-repo MOCK guest agent";
let mockDstack: MockDstack | null = null;
let simulator: ChildProcess | null = null;
let client: DstackClient;
let app: EnclaveApp;
let appServer: Server;
let lyingServer: Server;

const listen = (server: Server, port: number): Promise<void> =>
  new Promise((r) => server.listen(port, "127.0.0.1", () => r()));
const closeServer = (server: Server | undefined): Promise<void> =>
  new Promise((r) => (server ? server.close(() => r()) : r()));

before(async () => {
  if (simulatorDir) {
    const socket = join(simulatorDir, "dstack.sock");
    for (const s of ["dstack.sock", "tappd.sock", "external.sock", "guest.sock"]) rmSync(join(simulatorDir, s), { force: true });
    simulator = spawn(join(simulatorDir, "dstack-simulator"), [], { cwd: simulatorDir, stdio: "ignore" });
    for (let i = 0; i < 100 && !existsSync(socket); i++) await new Promise((r) => setTimeout(r, 100));
    client = new DstackClient(socket);
  } else {
    mockDstack = await startMockDstack(PORTS.guestAgent);
    client = new DstackClient(mockDstack.endpoint);
  }
  app = await EnclaveApp.boot({
    provider: new DstackAttestation({ client, issuerKeySource: "ephemeral", simulated: true }),
    signer: await dstackIssuerSigner(client, "ephemeral"),
  });
  appServer = createEnclaveAppServer(app, () => undefined);
  await listen(appServer, PORTS.app);
  // The same platform, but an app that claims to be real hardware.
  const lying = await EnclaveApp.boot({
    provider: new DstackAttestation({ client, issuerKeySource: "ephemeral", simulated: false }),
    signer: await dstackIssuerSigner(client, "ephemeral"),
  });
  lyingServer = createEnclaveAppServer(lying, () => undefined);
  await listen(lyingServer, PORTS.lyingApp);
});

after(async () => {
  await closeServer(appServer);
  await closeServer(lyingServer);
  await mockDstack?.close();
  simulator?.kill("SIGTERM");
});

test(`phala adapter (${guestAgentKind}): identity is accepted only with consistent TDX evidence`, async () => {
  const adapter = new PhalaAdapter({ appUrl: `http://127.0.0.1:${PORTS.app}`, mode: "simulator" });
  assert.equal(adapter.vendor, "sim-phala");
  assert.equal(adapter.simulated, true);
  assert.equal((await adapter.health()).ok, true);
  const { identity, attestation } = await adapter.attest("credit");
  assert.equal(identity.simulated, true);
  assert.equal(attestation.dcap, null, "simulator mode verifies no signature and says so");
  assert.equal(attestation.measurement, identity.measurement);
  assert.match(attestation.composeHash, /^[0-9a-f]{64}$/);
  if (mockDstack) assert.equal(attestation.composeHash, mockDstack.composeHash);
  const evidence = identity.evidence as TdxDstackEvidence;
  assert.equal(parseTdxQuote(evidence.quote).rtmr3, attestation.registers.rtmr3);

  // Each binding is load-bearing: change one input and the evidence no longer supports the identity.
  const swap = (hex: string): string => (hex.startsWith("00") ? "11" : "00") + hex.slice(2);
  assert.throws(() => checkTdxEvidence({ ...identity, issuerKey: swap(identity.issuerKey) }, evidence), /report data/);
  assert.throws(() => checkTdxEvidence({ ...identity, encryptionKey: swap(identity.encryptionKey) }, evidence), /report data/);
  assert.throws(() => checkTdxEvidence({ ...identity, workloadTag: "arb" }, evidence), /report data/);
  assert.throws(() => checkTdxEvidence(identity, { ...evidence, paramsCommitment: swap(evidence.paramsCommitment) }), /report data/);
  assert.throws(() => checkTdxEvidence(identity, { ...evidence, issuerKeySource: "dstack-kms" }), /report data/);
  assert.throws(() => checkTdxEvidence({ ...identity, measurement: swap(identity.measurement) }, evidence), /measurement/);
  const events = JSON.parse(evidence.eventLog) as { event: string; event_payload: string }[];
  const forged = events.map((e) => (e.event === "compose-hash" ? { ...e, event_payload: "ff".repeat(32) } : e));
  assert.throws(() => checkTdxEvidence(identity, { ...evidence, eventLog: JSON.stringify(forged) }), /digest does not match/);
  const dropped = events.filter((e) => e.event !== "instance-id");
  assert.throws(() => checkTdxEvidence(identity, { ...evidence, eventLog: JSON.stringify(dropped) }), /RTMR3/);
});

test(`phala adapter (${guestAgentKind}): both workloads execute end to end`, async () => {
  await exerciseWorkloads(new PhalaAdapter({ appUrl: `http://127.0.0.1:${PORTS.app}`, mode: "simulator" }));
});

test(`phala adapter (${guestAgentKind}): a restart or the KMS key source changes the measurement`, async () => {
  const boot = async (source: "ephemeral" | "dstack-kms") =>
    EnclaveApp.boot({
      provider: new DstackAttestation({ client, issuerKeySource: source, simulated: true }),
      signer: await dstackIssuerSigner(client, source),
    });
  const [again, kmsA, kmsB] = [await boot("ephemeral"), await boot("dstack-kms"), await boot("dstack-kms")];
  assert.notEqual(again.identity("credit").issuerKey, app.identity("credit").issuerKey);
  assert.notEqual(again.identity("credit").measurement, app.identity("credit").measurement, "a new ephemeral key is a new measurement");
  assert.equal(kmsA.identity("credit").issuerKey, kmsB.identity("credit").issuerKey, "the KMS-derived key is stable");
  assert.equal(kmsA.identity("credit").measurement, kmsB.identity("credit").measurement);
});

test(`phala adapter (${guestAgentKind}): hardware mode refuses anything that is not a verifying quote`, async () => {
  // An honest simulator-backed app is refused outright because of its label.
  const mislabelled = new PhalaAdapter({ appUrl: `http://127.0.0.1:${PORTS.app}`, mode: "hardware" });
  assert.equal(mislabelled.vendor, "phala");
  assert.equal(mislabelled.simulated, false);
  await assert.rejects(mislabelled.identity("credit"), /identifies as sim-phala/);
  assert.equal((await mislabelled.health()).ok, false);

  // An app that claims to be hardware gets as far as DCAP, where its quote fails.
  // The recorded collateral stands in for a PCCS so that this runs offline.
  const hardware = new PhalaAdapter({
    appUrl: `http://127.0.0.1:${PORTS.lyingApp}`,
    mode: "hardware",
    verifyQuote: (quote) => verifyTdxQuote(quote, { collateral, now: WITHIN_VALIDITY }),
  });
  await assert.rejects(hardware.identity("credit"), (err: unknown) => err instanceof AdapterError && err.code === "evidence_rejected" && /TDX quote verification failed/.test(err.message));
  // And the simulator-mode adapter does not accept an app that claims to be hardware.
  await assert.rejects(new PhalaAdapter({ appUrl: `http://127.0.0.1:${PORTS.lyingApp}`, mode: "simulator" }).identity("credit"), /identifies as phala/);
});

// ---------------------------------------------------------------------------
// Acurast adapter against the mock processor runtime
// ---------------------------------------------------------------------------

test("acurast adapter (MOCK processor runtime): mailbox round trip, both workloads", async () => {
  const adapter = new AcurastAdapter({
    listen: { host: "127.0.0.1", port: PORTS.mailbox },
    mode: "simulator",
    pollWaitMs: 500,
    executeTimeoutMs: 5_000,
  });
  const stop = new AbortController();
  try {
    assert.equal(adapter.vendor, "sim-acurast");
    assert.equal(adapter.simulated, true);
    assert.equal((await adapter.health()).ok, false, "no processor yet");
    await assert.rejects(adapter.identity("credit"), /no processor is polling/);

    const std = createMockStd({ seed: Buffer.alloc(32, 5) });
    const signer = acurastSigner(std);
    const deployed = await EnclaveApp.boot({ provider: new AcurastAttestation(std, true), signer });
    const loop = runMailboxLoop(deployed, signer, { mailboxUrl: await adapter.mailboxUrl(), signal: stop.signal, retryDelayMs: 100 });
    for (let i = 0; i < 50 && !(await adapter.health()).ok; i++) await new Promise((r) => setTimeout(r, 100));

    const identity = await adapter.identity("credit");
    assert.equal(identity.issuerKey, std.job.getPublicKeys().ed25519, "the issuer key is the deployment's ed25519 key");
    assert.equal(identity.evidence?.kind, "acurast");
    assert.equal(identity.simulated, true);
    await exerciseWorkloads(adapter);

    // Mailbox authentication: unsigned or foreign messages get nowhere.
    const mailbox = await adapter.mailboxUrl();
    const post = (path: string, body: unknown) =>
      fetch(`${mailbox}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await post("/v1/mailbox/poll", { payload: "{}", publicKey: identity.issuerKey, signature: "00".repeat(64) })).status, 401);
    const stranger = createMockStd();
    const strangerSigner = acurastSigner(stranger);
    const envelope = async (payload: Record<string, unknown>) => {
      const text = JSON.stringify({ ...payload, ts: Math.floor(Date.now() / 1000) });
      const signature = toHex(await strangerSigner.sign(Buffer.from(`umbra.acurast.mailbox.v1\n${text}`)));
      return { payload: text, publicKey: strangerSigner.publicKey, signature };
    };
    assert.equal((await post("/v1/mailbox/poll", await envelope({}))).status, 403, "a key that never said hello cannot poll");
    // A hello whose identity belongs to another key, or whose measurement is made up, is refused.
    assert.equal((await post("/v1/mailbox/hello", await envelope({ identities: [identity] }))).status, 403);
    const other = await EnclaveApp.boot({ provider: new AcurastAttestation(stranger, true), signer: strangerSigner });
    const forged = { ...other.identity("credit"), measurement: "ab".repeat(32) };
    assert.equal((await post("/v1/mailbox/hello", await envelope({ identities: [forged] }))).status, 403);
    assert.equal((await adapter.identity("credit")).issuerKey, identity.issuerKey, "the registered processor is unchanged");

    stop.abort();
    await loop;
  } finally {
    stop.abort();
    await adapter.close();
  }
});

test("acurast adapter: the real vendor is refused without a chain reader, and checked with one", async () => {
  assert.throws(() => new AcurastAdapter({ listen: { host: "127.0.0.1", port: PORTS.mailbox2 }, mode: "hardware" }), /AcurastChainReader/);
  // With a reader, hardware mode consults it for every announced identity.
  const seen: string[] = [];
  const adapter = new AcurastAdapter({
    listen: { host: "127.0.0.1", port: PORTS.mailbox2 },
    mode: "hardware",
    chain: {
      check: async (evidence, issuerKey) => {
        seen.push(`${evidence.processor}:${issuerKey}`);
        throw new EvidenceError("no such assignment on the Acurast chain");
      },
    },
  });
  try {
    const std = createMockStd({ seed: Buffer.alloc(32, 6) });
    const signer = acurastSigner(std);
    const claimsHardware = await EnclaveApp.boot({ provider: new AcurastAttestation(std, false), signer });
    const text = JSON.stringify({ identities: [claimsHardware.identity("credit")], ts: Math.floor(Date.now() / 1000) });
    const signature = toHex(await signer.sign(Buffer.from(`umbra.acurast.mailbox.v1\n${text}`)));
    const res = await fetch(`${await adapter.mailboxUrl()}/v1/mailbox/hello`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ payload: text, publicKey: signer.publicKey, signature }),
    });
    assert.equal(res.status, 403);
    assert.deepEqual(seen, [`mock-processor:${signer.publicKey}`]);
    await assert.rejects(adapter.identity("credit"), /no processor is polling/);
  } finally {
    await adapter.close();
  }
});
