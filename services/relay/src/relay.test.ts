/**
 * Relay tests: real schema on in-memory PGlite, real HTTP server, real
 * simulated enclaves, real webhook deliveries. Only the chain is replaced, by
 * a small in-memory model of the AttestationVerifier's rules.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { SimulatedEnclave } from "@umbra/enclave-sim";
import {
  fromHex,
  generateX25519,
  seal,
  sealContext,
  toHex,
  verifyQuoteSignature,
  type ExecuteRequest,
  type Quote,
  type TeeAdapter,
} from "@umbra/protocol";
import type { FastifyInstance } from "fastify";
import { PhalaAdapter, adaptersFromSpec } from "./adapters/index.ts";
import {
  ChainRejection,
  addr,
  bytes,
  quoteToScVal,
  sym,
  toReasonSymbol,
  u32,
  u64,
  type MeasurementRecord,
  type VerifierClient,
} from "./chain.ts";
import {
  inspectProposal,
  proposalFromEntry,
  signProposal,
  signatureWeight,
  verifyProposalSignature,
  type AccountSigners,
  type Proposal,
} from "./multisig.ts";
import { unsignedEntry } from "./multisig.testutil.ts";
import { loadConfig } from "./config.ts";
import { openDb, splitStatements, type Db } from "./db.ts";
import { SCHEMA_SQL } from "./schema.ts";
import { buildServer } from "./server.ts";
import { RelayService } from "./service.ts";
import {
  SIGNATURE_HEADER,
  WebhookDispatcher,
  signWebhook,
  verifyWebhookSignature,
  type WebhookEvent,
} from "./webhooks.ts";

const VERIFIER_ID = StrKey.encodeContract(Buffer.alloc(32, 1));
const TOKENS = { api: "a".repeat(32), admin: "b".repeat(32), pauser: "c".repeat(32) };
const WEBHOOK_SECRET = "s".repeat(32);
const HOOK_PORT = 4291;

/** In-memory stand-in for the on-chain verifier, enforcing the same rules. */
class FakeVerifier {
  readonly contractId = VERIFIER_ID;
  readonly chain = { networkPassphrase: Networks.TESTNET };
  timelockS = 0;
  now = (): number => Math.floor(Date.now() / 1000);
  workloads = new Map<string, { freshnessWindowS: number; disclosure: "disclosed" | "committed_only" }>();
  records = new Map<string, MeasurementRecord>();
  nonces = new Set<string>();
  /** The admin role is a 2-of-3 multisig account; the pauser role is a single key. */
  readonly admin = Keypair.random().publicKey();
  readonly adminKeys = [Keypair.random(), Keypair.random(), Keypair.random()];
  pauser = "";
  private n = 0;
  private tx(): string {
    return (++this.n).toString(16).padStart(64, "0");
  }
  async config() {
    return { admin: this.admin, pauser: this.pauser, timelockS: this.timelockS };
  }
  async adminSigners(): Promise<AccountSigners> {
    return {
      address: this.admin,
      thresholds: { low: 2, medium: 2, high: 2 },
      signers: this.adminKeys.map((k) => ({ publicKey: k.publicKey(), weight: 1 })),
    };
  }
  async proposeRegisterWorkload(_fee: string, admin: string, tag: string, window: number, disclosure: "disclosed" | "committed_only") {
    const args = [addr(admin), sym(tag), u64(window), u32(disclosure === "disclosed" ? 0 : 1)];
    return proposalFromEntry(unsignedEntry(admin, VERIFIER_ID, "register_workload", args, BigInt(++this.n)), Networks.TESTNET, 1_000);
  }
  async proposeRegisterMeasurement(_fee: string, admin: string, measurement: string, issuerKey: string, tag: string) {
    const args = [addr(admin), bytes(measurement, 32), bytes(issuerKey, 32), sym(tag)];
    return proposalFromEntry(unsignedEntry(admin, VERIFIER_ID, "register_measurement", args, BigInt(++this.n)), Networks.TESTNET, 1_000);
  }
  /** Like the host: every signature must verify and the weights must reach the threshold. */
  async submitProposal(_fee: Keypair, proposal: Proposal) {
    const call = inspectProposal(proposal);
    const account = await this.adminSigners();
    const valid = proposal.signatures.every((s) => verifyProposalSignature(proposal, s));
    if (!valid || signatureWeight(account, proposal.signatures.map((s) => s.publicKey)) < account.thresholds.medium) {
      throw new ChainRejection("simulation", null, "HostError", null, "");
    }
    const a = call.args as [string, string, string, string | number];
    if (call.method === "register_workload") {
      return this.registerWorkload(_fee, a[1], Number(a[2]), a[3] === 0 ? "disclosed" : "committed_only");
    }
    // A real submission returns the contract's raw return value, not the decoded record.
    const res = await this.registerMeasurement(_fee, a[1], a[2], String(a[3]));
    const value = {
      measurement: fromHex(res.value.measurement),
      issuer_key: fromHex(res.value.issuerKey),
      workload_tag: res.value.workloadTag,
      registered_at: BigInt(res.value.registeredAt),
      trusted_from: BigInt(res.value.trustedFrom),
      revoked_at: null,
      revoke_reason: null,
    };
    return { ...res, value };
  }
  async workload(tag: string) {
    return this.workloads.get(tag) ?? null;
  }
  async registerWorkload(_a: Keypair, tag: string, freshnessWindowS: number, disclosure: "disclosed" | "committed_only") {
    this.workloads.set(tag, { freshnessWindowS, disclosure });
    return { txHash: this.tx(), ledger: 1, value: undefined };
  }
  async registerMeasurement(_a: Keypair, measurement: string, issuerKey: string, tag: string) {
    if (this.records.has(measurement)) throw new ChainRejection("simulation", 7, "MeasurementExists", null, "");
    const record: MeasurementRecord = {
      measurement,
      issuerKey,
      workloadTag: tag,
      registeredAt: this.now(),
      trustedFrom: this.now() + this.timelockS,
      revokedAt: null,
      revokeReason: null,
    };
    this.records.set(measurement, record);
    return { txHash: this.tx(), ledger: 1, value: record };
  }
  async revokeMeasurement(_p: Keypair, measurement: string, reason: string) {
    const r = this.records.get(measurement);
    if (!r) throw new ChainRejection("simulation", 8, "MeasurementNotFound", null, "");
    r.revokedAt = this.now();
    r.revokeReason = reason;
    return { txHash: this.tx(), ledger: 1, value: undefined };
  }
  async measurement(m: string) {
    return this.records.get(m) ?? null;
  }
  async issuerRevoked() {
    return false;
  }
  async verify(_relay: Keypair, tag: string, quote: Quote) {
    const w = this.workloads.get(tag);
    const r = this.records.get(quote.measurement);
    const reject = (code: number, reason: string): never => {
      throw new ChainRejection("simulation", code, reason, null, "");
    };
    if (!w) reject(3, "WorkloadNotFound");
    if (!r) reject(8, "MeasurementNotFound");
    if (r!.revokedAt !== null) reject(9, "MeasurementRevoked");
    if (this.now() < r!.trustedFrom) reject(10, "MeasurementPending");
    if (this.now() > quote.ts + w!.freshnessWindowS) reject(13, "QuoteStale");
    if (this.nonces.has(quote.measurement + quote.nonce)) reject(15, "NonceReplayed");
    const ctx = { networkPassphrase: Networks.TESTNET, verifierId: VERIFIER_ID, workloadTag: tag };
    if (!verifyQuoteSignature(r!.issuerKey, ctx, quote)) reject(0, "HostError");
    this.nonces.add(quote.measurement + quote.nonce);
    return {
      txHash: this.tx(),
      ledger: 1,
      value: {
        workloadTag: tag,
        subject: quote.subject,
        measurement: quote.measurement,
        nonce: quote.nonce,
        quoteTs: quote.ts,
        verifiedTs: this.now(),
        expiresAt: quote.ts + w!.freshnessWindowS,
        outputCommitment: quote.outputCommitment,
        outputDisclosed: quote.outputDisclosed,
      },
    };
  }
}

/** Adapter that calls a simulated enclave in-process. */
function inProcess(enclave: SimulatedEnclave): TeeAdapter {
  return {
    vendor: enclave.vendor,
    simulated: true,
    identity: async (tag) => enclave.identity(tag),
    execute: async (req: ExecuteRequest) => enclave.execute(req),
    health: async () => ({ ok: true, detail: "in-process simulator" }),
  };
}

const CREDIT_INPUT = {
  monthlyIncome: 6_400,
  monthlyDebt: 900,
  utilizationPct: 18,
  onTimePayments: 71,
  latePayments: 1,
  accountAgeMonths: 96,
};

let db: Db;
let chain: FakeVerifier;
let service: RelayService;
let webhooks: WebhookDispatcher;
let app: FastifyInstance;
let hookServer: Server;
const alpha = new SimulatedEnclave({ vendor: "sim-alpha", issuerSeed: Buffer.alloc(32, 1) });
const beta = new SimulatedEnclave({ vendor: "sim-beta", issuerSeed: Buffer.alloc(32, 2) });
const hooks: { event: WebhookEvent; valid: boolean }[] = [];
const subject = Keypair.random().publicKey();
const ids: Record<string, string> = {};

async function api(method: string, url: string, token: string | null, payload?: unknown) {
  const res = await app.inject({
    method: method as "GET",
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload: payload as object | undefined,
  });
  return { status: res.statusCode, body: res.json() as Record<string, any> };
}

function sealFor(enclave: SimulatedEnclave, tag: string, who: string, input: unknown): string {
  return seal(
    fromHex(enclave.identity(tag).encryptionKey, 32),
    Buffer.from(JSON.stringify(input)),
    sealContext("input", tag, who),
  );
}

async function settle(executionId: string): Promise<Record<string, any>> {
  await service.idle();
  return (await api("GET", `/v1/executions/${executionId}`, TOKENS.api)).body;
}

const hooksOf = (type: string): WebhookEvent[] => hooks.filter((h) => h.event.type === type).map((h) => h.event);

before(async () => {
  db = await openDb({ databaseUrl: process.env.TEST_DATABASE_URL });
  if (db.kind === "postgres") {
    // A server database outlives the run; start from an empty schema.
    await db.query("DROP SCHEMA public CASCADE");
    await db.query("CREATE SCHEMA public");
    await db.close();
    db = await openDb({ databaseUrl: process.env.TEST_DATABASE_URL });
  }
  chain = new FakeVerifier();
  webhooks = new WebhookDispatcher(db, { retryDelaysMs: [20] });
  hookServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString();
      hooks.push({
        event: JSON.parse(raw) as WebhookEvent,
        valid: verifyWebhookSignature(WEBHOOK_SECRET, raw, req.headers[SIGNATURE_HEADER] as string),
      });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((r) => hookServer.listen(HOOK_PORT, "127.0.0.1", r));
  await webhooks.registerEndpoint(`http://127.0.0.1:${HOOK_PORT}/hooks`, WEBHOOK_SECRET);
  const pauser = Keypair.random();
  chain.pauser = pauser.publicKey();
  service = new RelayService({
    db,
    verifier: chain as unknown as VerifierClient,
    adapters: new Map([
      ["sim-alpha", inProcess(alpha)],
      ["sim-beta", inProcess(beta)],
    ]),
    webhooks,
    keys: { relay: Keypair.random(), admin: Keypair.random(), pauser },
  });
  app = buildServer(service, webhooks, TOKENS);
  await app.ready();
});

after(async () => {
  await service.idle();
  await webhooks.drain();
  await app.close();
  await new Promise<void>((r) => hookServer.close(() => r()));
  await db.close();
});

test("schema is plain Postgres SQL covering the PRD data model", async () => {
  const statements = splitStatements(SCHEMA_SQL);
  assert.ok(statements.every((s) => /^CREATE (TABLE|INDEX) IF NOT EXISTS/.test(s)));
  const tables = await db.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
  );
  const names = tables.map((t) => t.table_name);
  for (const t of ["workload", "enclave_measurement", "attestation_submission", "partner_account", "incident_log"]) {
    assert.ok(names.includes(t), `missing table ${t}`);
  }
  await assert.rejects(
    db.query(
      `INSERT INTO workload (id, tag, vendor, freshness_window_s, output_disclosure)
       VALUES (gen_random_uuid(), 'bad', 'v', 60, 'public')`,
    ),
  );
});

test("endpoints require the right bearer token", async () => {
  assert.equal((await api("GET", "/health", null)).status, 200);
  assert.equal((await api("GET", "/v1/workloads/credit/status", null)).status, 401);
  assert.equal((await api("GET", "/v1/workloads/credit/status", "wrong")).status, 401);
  const body = { tag: "x", vendor: "sim-alpha", freshness_window_s: 60, output_disclosure: "disclosed" };
  assert.equal((await api("POST", "/v1/workloads", TOKENS.api, body)).status, 401);
  assert.equal((await api("POST", "/v1/workloads/credit/measurements", TOKENS.pauser, { vendor: "sim-alpha" })).status, 401);
  assert.equal((await api("DELETE", "/v1/workloads/credit/measurements/x", TOKENS.admin)).status, 401);
});

test("admin registers workloads and measurements; state follows the timelock", async () => {
  for (const [tag, disclosure, window] of [
    ["credit", "disclosed", 300],
    ["arb", "committed_only", 45],
  ] as const) {
    const res = await api("POST", "/v1/workloads", TOKENS.admin, {
      tag,
      description: tag,
      vendor: "sim-alpha",
      freshness_window_s: window,
      output_disclosure: disclosure,
    });
    assert.equal(res.status, 201);
    assert.match(res.body.tx_hash, /^[0-9a-f]{64}$/);
  }
  assert.equal((await api("POST", "/v1/workloads", TOKENS.admin, { tag: "credit", vendor: "v", freshness_window_s: 1, output_disclosure: "disclosed" })).status, 409);
  assert.equal((await api("POST", "/v1/workloads", TOKENS.admin, { tag: "bad tag", vendor: "v", freshness_window_s: 1, output_disclosure: "disclosed" })).status, 400);

  chain.timelockS = 3600;
  const pending = await api("POST", "/v1/workloads/credit/measurements", TOKENS.admin, { vendor: "sim-alpha" });
  assert.equal(pending.status, 201);
  assert.equal(pending.body.simulated, true);
  assert.equal(pending.body.measurement, alpha.identity("credit").measurement);
  ids["credit@alpha"] = pending.body.id;
  let status = (await api("GET", "/v1/workloads/credit/status", TOKENS.api)).body;
  assert.equal(status.measurements[0].state, "pending_timelock");

  // An execution against a pending measurement is refused by the verifier.
  const exec = await api("POST", "/v1/workloads/credit/execute", TOKENS.api, {
    agent_id: subject,
    input_payload: sealFor(alpha, "credit", subject, CREDIT_INPUT),
    enclave_measurement: pending.body.measurement,
  });
  assert.equal(exec.status, 202);
  assert.equal(exec.body.status, "pending");
  const view = await settle(exec.body.execution_id);
  assert.equal(view.status, "failed");
  assert.equal(view.failure_reason, "MeasurementPending");

  // Let the timelock pass.
  chain.records.get(pending.body.measurement)!.trustedFrom = 0;
  await db.query("UPDATE enclave_measurement SET trusted_from = now() - interval '1 second'");
  chain.timelockS = 0;
  for (const [tag, vendor] of [["credit", "sim-beta"], ["arb", "sim-alpha"], ["arb", "sim-beta"]] as const) {
    const r = await api("POST", `/v1/workloads/${tag}/measurements`, TOKENS.admin, { vendor });
    assert.equal(r.status, 201);
    ids[`${tag}@${vendor.slice(4)}`] = r.body.id;
  }
  await db.query("UPDATE enclave_measurement SET trusted_from = now() - interval '1 second'");
  status = (await api("GET", "/v1/workloads/credit/status", TOKENS.api)).body;
  assert.deepEqual(status.measurements.map((m: any) => m.state), ["trusted", "trusted"]);
  assert.equal((await api("POST", "/v1/workloads/credit/measurements", TOKENS.admin, { vendor: "sim-alpha" })).status, 409);
  assert.equal((await api("POST", "/v1/workloads/credit/measurements", TOKENS.admin, { vendor: "sgx" })).status, 400);
});

test("multisig admin: a proposal is submitted only with signatures that reach the threshold", async () => {
  const [s1, s2] = chain.adminKeys as [Keypair, Keypair, Keypair];
  const post = (path: string, payload?: unknown) => api("POST", `/v1/admin/proposals${path}`, TOKENS.admin, payload);
  assert.equal((await api("POST", "/v1/admin/proposals", TOKENS.api, { action: "register_workload" })).status, 401);
  assert.equal((await post("", { action: "upgrade" })).status, 400);
  assert.equal(
    (await post("", { action: "register_workload", tag: "credit", vendor: "v", freshness_window_s: 300, output_disclosure: "disclosed" })).status,
    409,
    "an existing workload is not proposed again",
  );

  const drafted = await post("", {
    action: "register_workload",
    tag: "msig",
    description: "registered by two of three signers",
    vendor: "sim-alpha",
    freshness_window_s: 120,
    output_disclosure: "disclosed",
  });
  assert.equal(drafted.status, 201);
  const id = drafted.body.id as string;
  const proposal = drafted.body.proposal as Proposal;
  assert.deepEqual(inspectProposal(proposal).args, [chain.admin, "msig", "120", 0]);
  assert.equal(drafted.body.status, "open");

  // Signatures: must verify, and must come from a signer of the admin account.
  const sign = (k: Keypair) => ({ public_key: k.publicKey(), signature: signProposal(proposal, k).signature });
  assert.equal((await post(`/${id}/signatures`, { public_key: s1.publicKey(), signature: "00".repeat(64) })).status, 400);
  assert.equal((await post(`/${id}/signatures`, sign(Keypair.random()))).status, 403);
  const one = await post(`/${id}/signatures`, sign(s1));
  assert.equal(one.status, 200);
  assert.deepEqual([one.body.weight, one.body.threshold], [1, 2]);
  assert.equal((await post(`/${id}/signatures`, sign(s1))).body.weight, 1, "the same signer twice still counts once");

  const early = await post(`/${id}/submit`);
  assert.equal(early.status, 409);
  assert.equal(early.body.error, "insufficient_signatures");
  assert.equal(await chain.workload("msig"), null);

  assert.equal((await post(`/${id}/signatures`, sign(s2))).body.weight, 2);
  const done = await post(`/${id}/submit`);
  assert.equal(done.status, 200);
  assert.equal(done.body.status, "submitted");
  assert.match(done.body.tx_hash, /^[0-9a-f]{64}$/);
  assert.deepEqual(await chain.workload("msig"), { freshnessWindowS: 120, disclosure: "disclosed" });
  assert.equal((await api("GET", "/v1/workloads/msig/status", TOKENS.api)).status, 200);
  assert.equal((await post(`/${id}/submit`)).status, 409, "a proposal is submitted once");
  assert.equal((await post(`/${id}/signatures`, sign(s2))).status, 409);

  // A measurement, with the pair given explicitly, mirrored once it is on-chain.
  const m = await post("", {
    action: "register_measurement",
    tag: "msig",
    vendor: "sim-alpha",
    measurement: "ab".repeat(32),
    issuer_key: "cd".repeat(32),
  });
  assert.equal(m.status, 201);
  const mp = m.body.proposal as Proposal;
  for (const k of [s1, s2]) {
    await post(`/${m.body.id}/signatures`, { public_key: k.publicKey(), signature: signProposal(mp, k).signature });
  }
  const registered = await post(`/${m.body.id}/submit`);
  assert.equal(registered.status, 200);
  assert.equal(registered.body.result.measurement, "ab".repeat(32));
  assert.equal(registered.body.result.simulated, true);
  assert.equal(chain.records.get("ab".repeat(32))?.issuerKey, "cd".repeat(32));
  assert.equal((await api("GET", `/v1/admin/proposals/${m.body.id}`, TOKENS.admin)).body.signed_by.length, 2);
});

test("disclosed execution: sealed input in, verified attestation out", async () => {
  const enclaves = (await api("GET", "/v1/workloads/credit/enclaves", TOKENS.api)).body.enclaves;
  assert.equal(enclaves.length, 2);
  assert.ok(enclaves.every((e: any) => e.simulated === true && e.vendor.startsWith("sim-")));

  const sealed = sealFor(alpha, "credit", subject, CREDIT_INPUT);
  const exec = await api("POST", "/v1/workloads/credit/execute", TOKENS.api, {
    agent_id: subject,
    input_payload: sealed,
    enclave_measurement: alpha.identity("credit").measurement,
  });
  const view = await settle(exec.body.execution_id);
  assert.equal(view.status, "attested");
  assert.equal(view.vendor, "sim-alpha");
  assert.equal(view.simulated, true);
  assert.match(view.verify_tx_hash, /^[0-9a-f]{64}$/);
  assert.equal(view.output_disclosed.length, 8);
  assert.ok(new Date(view.expires_at).getTime() > Date.now());

  // The relay stored only ciphertext: the plaintext input appears nowhere.
  const rows = await db.query("SELECT sealed_input, attestation_quote::text AS q FROM execution WHERE id = $1", [
    exec.body.execution_id,
  ]);
  assert.equal(rows[0]!.sealed_input, sealed);
  const dump = JSON.stringify(await db.query("SELECT * FROM execution"));
  assert.equal(dump.includes("monthlyIncome"), false);

  const sub = await db.query("SELECT * FROM attestation_submission WHERE verified ORDER BY submitted_at DESC LIMIT 1");
  assert.equal(sub[0]!.subject_address, subject);
  assert.equal(sub[0]!.relay_tx_hash, view.verify_tx_hash);
  ids.quote = JSON.stringify(view.attestation_quote);
  await webhooks.drain();
  assert.ok(hooksOf("attestation.verified").some((e) => e.data.tx_hash === view.verify_tx_hash));
});

test("plaintext inputs and malformed requests are refused", async () => {
  const m = alpha.identity("credit").measurement;
  const post = (body: unknown) => api("POST", "/v1/workloads/credit/execute", TOKENS.api, body);
  assert.equal((await post({ agent_id: subject, input_payload: CREDIT_INPUT, enclave_measurement: m })).body.error, "invalid_input_payload");
  assert.equal((await post({ agent_id: subject, input_payload: JSON.stringify(CREDIT_INPUT), enclave_measurement: m })).body.error, "invalid_input_payload");
  const sealed = sealFor(alpha, "credit", subject, CREDIT_INPUT);
  assert.equal((await post({ agent_id: "nobody", input_payload: sealed, enclave_measurement: m })).body.error, "invalid_agent_id");
  assert.equal((await post({ agent_id: subject, input_payload: sealed })).body.error, "enclave_measurement_required");
  assert.equal((await post({ agent_id: subject, input_payload: sealed, enclave_measurement: "11".repeat(32) })).body.error, "measurement_not_registered");
  assert.equal((await api("POST", "/v1/workloads/nope/execute", TOKENS.api, { agent_id: subject })).status, 404);
  assert.equal((await api("GET", "/v1/executions/not-a-uuid", TOKENS.api)).status, 404);
  // Committed-only workloads need somewhere private to send the output.
  const arbReq = await api("POST", "/v1/workloads/arb/execute", TOKENS.api, {
    agent_id: subject,
    input_payload: sealed,
    enclave_measurement: alpha.identity("arb").measurement,
  });
  assert.equal(arbReq.body.error, "reply_key_required");
});

test("an input the enclave cannot open fails the execution without touching the chain", async () => {
  const before = (await db.query("SELECT count(*) AS n FROM attestation_submission"))[0]!.n;
  const exec = await api("POST", "/v1/workloads/credit/execute", TOKENS.api, {
    agent_id: subject,
    input_payload: sealFor(beta, "credit", subject, CREDIT_INPUT), // sealed to the wrong enclave
    enclave_measurement: alpha.identity("credit").measurement,
  });
  const view = await settle(exec.body.execution_id);
  assert.equal(view.status, "failed");
  assert.equal(view.failure_reason, "enclave:input_unreadable");
  assert.equal((await db.query("SELECT count(*) AS n FROM attestation_submission"))[0]!.n, before);
});

test("committed-only execution via input_ref returns only a sealed reply", async () => {
  const reply = generateX25519();
  const arbInput = {
    pair: "XLM/USDC",
    venues: [
      { venue: "soroswap", bid: 0.1242, ask: 0.1244, depth: 9_000 },
      { venue: "aquarius", bid: 0.1251, ask: 0.1253, depth: 6_000 },
    ],
    inventory: 4_000,
  };
  const stored = await api("POST", "/v1/workloads/arb/inputs", TOKENS.api, {
    enclave_measurement: beta.identity("arb").measurement,
    input_payload: sealFor(beta, "arb", subject, arbInput),
  });
  assert.equal(stored.status, 201);
  const exec = await api("POST", "/v1/workloads/arb/execute", TOKENS.api, {
    agent_id: subject,
    input_ref: stored.body.input_ref,
    reply_key: toHex(reply.publicKey),
  });
  const view = await settle(exec.body.execution_id);
  assert.equal(view.status, "attested");
  assert.equal(view.vendor, "sim-beta");
  assert.equal(view.output_disclosed, undefined);
  assert.equal(view.attestation_quote.outputDisclosed, null);
  assert.ok(view.sealed_reply.length > 80);
  const sub = await db.query("SELECT output_disclosed FROM attestation_submission WHERE nonce = $1", [
    fromHex(view.attestation_quote.nonce),
  ]);
  assert.equal(sub[0]!.output_disclosed, null);
});

test("relayed quotes: replay and forgery are rejected and recorded", async () => {
  const quote = JSON.parse(ids.quote!) as Quote;
  const replay = await api("POST", "/v1/workloads/credit/attestations", TOKENS.api, { quote });
  assert.equal(replay.body.verified, false);
  assert.equal(replay.body.rejection_reason, "NonceReplayed");
  assert.equal(replay.body.rejection_stage, "simulation");

  const forged = { ...quote, nonce: "ab".repeat(32), outputDisclosed: "00000352" };
  const res = await api("POST", "/v1/workloads/credit/attestations", TOKENS.api, { quote: forged });
  assert.equal(res.body.verified, false);
  assert.equal(res.body.rejection_reason, "InvalidIssuerSignature");
  assert.equal(res.body.rejection_stage, "relay");
  assert.equal((await api("POST", "/v1/workloads/credit/attestations", TOKENS.api, { quote: { nonce: 1 } })).status, 400);

  const rows = await db.query("SELECT rejection_reason FROM attestation_submission WHERE NOT verified");
  const reasons = rows.map((r) => r.rejection_reason);
  for (const r of ["MeasurementPending", "NonceReplayed", "InvalidIssuerSignature"]) assert.ok(reasons.includes(r), r);
  await webhooks.drain();
  assert.ok(hooksOf("attestation.rejected").some((e) => e.data.rejection_reason === "NonceReplayed"));
});

test("incident: revocation writes incident_log, fires webhooks, isolates the measurement", async () => {
  assert.equal((await api("DELETE", `/v1/workloads/credit/measurements/${ids["credit@alpha"]}`, TOKENS.api)).status, 401);
  const res = await api("DELETE", `/v1/workloads/credit/measurements/${ids["credit@alpha"]}`, TOKENS.pauser, {
    reason: "SGX CVE-2099-0001!",
    source: "cve_feed",
    description: "public break",
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.reason, "SGX_CVE_2099_0001");
  assert.match(res.body.revoke_tx_hash, /^[0-9a-f]{64}$/);
  await webhooks.drain();

  const incident = (await db.query("SELECT * FROM incident_log WHERE id = $1", [res.body.incident_id]))[0]!;
  assert.equal(incident.source, "cve_feed");
  assert.equal(incident.revoked, true);
  assert.ok(incident.revoked_at);
  assert.equal(incident.customer_comms_sent_at, null);
  assert.ok(hooksOf("incident.opened").some((e) => e.data.incident_id === res.body.incident_id));
  assert.ok(hooksOf("measurement.revoked").some((e) => e.data.tx_hash === res.body.revoke_tx_hash));

  // The relay stops routing to it, and the verifier rejects its quotes.
  const m = alpha.identity("credit").measurement;
  const sealed = sealFor(alpha, "credit", subject, CREDIT_INPUT);
  const routed = await api("POST", "/v1/workloads/credit/execute", TOKENS.api, { agent_id: subject, input_payload: sealed, enclave_measurement: m });
  assert.equal(routed.status, 409);
  assert.equal(routed.body.error, "measurement_revoked");
  const { quote } = alpha.execute({ workloadTag: "credit", subject, verifierId: VERIFIER_ID, networkPassphrase: Networks.TESTNET, sealedInput: sealed, replyKey: null });
  const direct = await api("POST", "/v1/workloads/credit/attestations", TOKENS.api, { quote });
  assert.equal(direct.body.rejection_reason, "MeasurementRevoked");
  assert.equal((await api("GET", "/v1/workloads/credit/enclaves", TOKENS.api)).body.enclaves.length, 1);
  assert.equal((await api("DELETE", `/v1/workloads/credit/measurements/${ids["credit@alpha"]}`, TOKENS.pauser)).status, 409);

  // The other issuer keeps working.
  const exec = await api("POST", "/v1/workloads/credit/execute", TOKENS.api, {
    agent_id: subject,
    input_payload: sealFor(beta, "credit", subject, CREDIT_INPUT),
    enclave_measurement: beta.identity("credit").measurement,
  });
  assert.equal((await settle(exec.body.execution_id)).status, "attested");

  const status = (await api("GET", "/v1/workloads/credit/status", TOKENS.api)).body;
  assert.equal(status.revocation_history.length, 1);
  assert.equal(status.revocation_history[0].reason, "SGX_CVE_2099_0001");
  assert.equal(status.uptime.trusted_measurements, 1);
  assert.ok(status.uptime.attestations_24h.verified >= 2);

  // Close with customer communications.
  assert.equal((await api("POST", `/v1/incidents/${res.body.incident_id}/close`, TOKENS.admin, { resolution: "x" })).status, 401);
  const closed = await api("POST", `/v1/incidents/${res.body.incident_id}/close`, TOKENS.pauser, {
    customer_comms_sent: true,
    resolution: "re-attested on sim-beta",
  });
  assert.equal(closed.status, 200);
  assert.ok(closed.body.closed_at && closed.body.customer_comms_sent_at);
  assert.equal((await api("POST", `/v1/incidents/${res.body.incident_id}/close`, TOKENS.pauser, { resolution: "again" })).status, 409);
  await webhooks.drain();
  assert.ok(hooksOf("incident.closed").some((e) => e.data.incident_id === res.body.incident_id));
});

test("monitor: an out-of-band on-chain revocation opens an incident", async () => {
  assert.equal(await service.monitorOnce(), 0);
  const m = beta.identity("arb").measurement;
  await chain.revokeMeasurement(Keypair.random(), m, "direct");
  assert.equal(await service.monitorOnce(), 1);
  assert.equal(await service.monitorOnce(), 0);
  await webhooks.drain();
  const incidents = (await api("GET", "/v1/incidents", TOKENS.pauser)).body.incidents;
  const found = incidents.find((i: any) => i.source === "chain_monitor");
  assert.ok(found && found.revoked === true);
  assert.ok(hooksOf("measurement.revoked").some((e) => e.data.measurement === m && e.data.tx_hash === null));
  assert.ok(hooksOf("incident.opened").some((e) => e.data.source === "chain_monitor"));
  const status = (await api("GET", "/v1/workloads/arb/status", TOKENS.api)).body;
  assert.equal(status.measurements.find((x: any) => x.vendor === "sim-beta").state, "revoked");
});

test("all five webhook event types were delivered with valid signatures", () => {
  const types = new Set(hooks.map((h) => h.event.type));
  assert.deepEqual([...types].sort(), ["attestation.rejected", "attestation.verified", "incident.closed", "incident.opened", "measurement.revoked"]);
  assert.ok(hooks.every((h) => h.valid));
});

test("webhook signatures: tampering, wrong secret and stale timestamps fail", () => {
  const body = '{"id":"1"}';
  const sig = signWebhook("x".repeat(32), body, 1_000);
  assert.ok(verifyWebhookSignature("x".repeat(32), body, sig, 300, 1_100));
  assert.equal(verifyWebhookSignature("x".repeat(32), '{"id":"2"}', sig, 300, 1_100), false);
  assert.equal(verifyWebhookSignature("y".repeat(32), body, sig, 300, 1_100), false);
  assert.equal(verifyWebhookSignature("x".repeat(32), body, sig, 300, 2_000), false);
  assert.equal(verifyWebhookSignature("x".repeat(32), body, undefined), false);
  assert.equal(verifyWebhookSignature("x".repeat(32), body, "t=1000,v1=zz"), false);
});

test("webhook delivery retries and records the outcome", async () => {
  let calls = 0;
  const flaky = createServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(++calls === 1 ? 500 : 204).end());
  });
  await new Promise<void>((r) => flaky.listen(4292, "127.0.0.1", r));
  await webhooks.registerEndpoint("http://127.0.0.1:4292/h", "z".repeat(32), ["incident.closed"]);
  const event = await webhooks.emit("incident.closed", { incident_id: "retry-test" });
  await webhooks.drain();
  await new Promise<void>((r) => flaky.close(() => r()));
  const row = (await db.query("SELECT d.* FROM relay_webhook_delivery d JOIN webhook_endpoint e ON e.id = d.endpoint_id WHERE d.event_id = $1 AND e.url LIKE '%4292%'", [event.id]))[0]!;
  assert.equal(row.attempts, 2);
  assert.equal(row.last_status, 204);
  assert.ok(row.delivered_at);
  await assert.rejects(webhooks.registerEndpoint("ftp://x/y", "z".repeat(32)));
  await assert.rejects(webhooks.registerEndpoint("http://127.0.0.1:4292/h", "short"));
});

test("adapter specs: simulators keep a sim- label, real vendors are refused unless they can verify", async () => {
  const adapters = adaptersFromSpec("sim-alpha=http://127.0.0.1:4210,sim-phala=http://127.0.0.1:4298,phala=https://app.example");
  assert.equal(adapters.get("sim-alpha")!.simulated, true);
  assert.ok(adapters.get("sim-phala") instanceof PhalaAdapter);
  assert.equal(adapters.get("sim-phala")!.simulated, true);
  assert.equal(adapters.get("phala")!.simulated, false);
  assert.equal((await adapters.get("sim-phala")!.health()).ok, false, "nothing listens there");
  assert.throws(() => adaptersFromSpec("phala=http://insecure.example"), /https/);
  assert.throws(() => adaptersFromSpec("phala=app.example"));
  assert.throws(() => adaptersFromSpec("acurast=127.0.0.1:4297"), /AcurastChainReader/);
  assert.throws(() => adaptersFromSpec("sim-acurast=nowhere"));
  assert.throws(() => adaptersFromSpec("sgx=http://x"));
  assert.throws(() => adaptersFromSpec("sim-a=http://x,sim-a=http://y"));
});

test("config refuses mainnet and weak tokens; chain helpers encode correctly", () => {
  const env = {
    UMBRA_API_TOKEN: "a".repeat(32),
    UMBRA_ADMIN_TOKEN: "b".repeat(32),
    UMBRA_PAUSER_TOKEN: "c".repeat(32),
    UMBRA_RELAY_SECRET: Keypair.random().secret(),
    UMBRA_VERIFIER_ID: VERIFIER_ID,
  };
  assert.equal(loadConfig(env).port, 4200);
  assert.throws(() => loadConfig({ ...env, UMBRA_NETWORK_PASSPHRASE: Networks.PUBLIC }), /testnet-only/);
  assert.throws(() => loadConfig({ ...env, UMBRA_API_TOKEN: "short" }));
  assert.throws(() => loadConfig({ ...env, UMBRA_VERIFIER_ID: "" }));

  assert.equal(toReasonSymbol("SGX CVE-2025-1234 (side channel)"), "SGX_CVE_2025_1234_side_channel");
  assert.equal(toReasonSymbol("!!!"), "unspecified");
  const quote = JSON.parse(ids.quote!) as Quote;
  const val = quoteToScVal(quote);
  assert.equal(val.type, "scvMap");
  if (val.type === "scvMap") {
    const keys = (val.map ?? []).map((e) => (e.key.type === "scvSymbol" ? e.key.sym.toString() : ""));
    assert.deepEqual(keys, [...keys].sort());
    assert.equal(keys.length, 7);
  }
});
