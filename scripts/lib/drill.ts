/**
 * Incident drill (PRD Phase 1 "done when", §10): simulate a publicly broken
 * enclave measurement and exercise the whole response path against testnet.
 *
 *  1. An operator reports the break; the pauser revokes the measurement
 *     through the relay. The relay opens an `incident_log` row, revokes
 *     on-chain (no timelock), and fires `incident.opened` and
 *     `measurement.revoked`.
 *  2. New attestations from the revoked measurement are rejected: refused by
 *     the relay's router, and rejected by the contract when submitted anyway.
 *  3. Attestations previously verified under it stop reading as valid, and a
 *     downstream contract refuses to act on them.
 *  4. The other issuer's measurement is unaffected: existing attestations
 *     stay valid, new ones verify, the downstream action still works.
 *  5. The incident is closed with customer communications recorded
 *     (`incident.closed`).
 *  6. A second revocation performed directly on-chain, behind the relay's
 *     back, is picked up by the relay's revocation monitor.
 */
import { spawn } from "node:child_process";
import type { Keypair } from "@stellar/stellar-sdk";
import {
  ChainRejection,
  addr,
  i128,
  type Chain,
  type DelegatedSigner,
  type SimulatedEnclaveAdapter,
  type VerifierClient,
} from "@umbra/relay";
import { seal, sealContext, fromHex } from "@umbra/protocol";
import { HttpError, type RelayHttp, type UmbraClient } from "./client.ts";
import type { WebhookReceiver } from "./procs.ts";
import { ROOT, RPC_URL, XLM } from "./testnet.ts";

export const POOL_ERRORS: Record<number, string> = {
  1: "NoAttestation",
  2: "AttestationExpired",
  3: "AttestationRevoked",
  4: "MalformedScore",
  5: "ScoreTooLow",
  6: "AttestationAlreadyUsed",
  7: "AmountAboveLimit",
  8: "InvalidAmount",
  9: "LoanOutstanding",
  10: "InsufficientLiquidity",
  11: "NothingToRepay",
  12: "VerifierFailure",
};

export interface StepRecorder {
  step<T>(name: string, fn: () => Promise<T>): Promise<T>;
  note(msg: string): void;
  tx(label: string, hash: string): void;
  check(condition: boolean, message: string): void;
}

export interface DrillContext {
  rec: StepRecorder;
  http: RelayHttp;
  tokens: { api: string; admin: string; pauser: string };
  client: UmbraClient;
  chain: Chain;
  verifier: VerifierClient;
  hooks: WebhookReceiver;
  creditPool: string;
  enclaves: { alpha: SimulatedEnclaveAdapter; beta: SimulatedEnclaveAdapter };
  /** Subject whose only credit attestation comes from the measurement to be revoked. */
  carol: Keypair;
  /** Subject attested by the surviving measurement. */
  bob: Keypair;
  /** The backup pauser signer, acting on its own, with some funded account paying the fee. */
  pauser: DelegatedSigner;
  creditInput: unknown;
}

interface MeasurementView {
  id: string;
  vendor: string;
  measurement: string;
  state: string;
}

async function measurementOf(ctx: DrillContext, tag: string, vendor: string): Promise<MeasurementView> {
  const status = await ctx.http.call<{ measurements: MeasurementView[] }>(
    "GET",
    `/v1/workloads/${tag}/status`,
    ctx.tokens.api,
  );
  const m = status.measurements.find((x) => x.vendor === vendor);
  if (!m) throw new Error(`no ${vendor} measurement for ${tag}`);
  return m;
}

/** Expect a contract call to be refused at preflight with a specific reason. */
export async function expectRejected(run: () => Promise<unknown>, reason: string): Promise<ChainRejection> {
  try {
    await run();
  } catch (err) {
    if (err instanceof ChainRejection && err.reason === reason) return err;
    throw new Error(`expected rejection ${reason}, got: ${(err as Error).message}`);
  }
  throw new Error(`expected rejection ${reason}, but the call succeeded`);
}

/** Run `scripts/revoke.ts` as an operator would and return the transaction hash it prints. */
function runRevokeScript(ctx: DrillContext, measurement: string, reason: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["scripts/revoke.ts", "--measurement", measurement, "--reason", reason], {
      cwd: ROOT,
      env: {
        ...process.env,
        UMBRA_PAUSER_SIGNER_SECRET: (ctx.pauser.signers[0] as Keypair).secret(),
        UMBRA_FEE_SECRET: ctx.pauser.feePayer.secret(),
        UMBRA_VERIFIER_ID: ctx.verifier.contractId,
        UMBRA_RPC_URL: RPC_URL,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => (out += c));
    child.stderr.setEncoding("utf8").on("data", (c: string) => (out += c));
    child.on("error", reject);
    child.on("exit", (code) => {
      const m = /tx ([0-9a-f]{64})/.exec(out);
      if (code === 0 && m) resolve(m[1] as string);
      else reject(new Error(`pnpm umbra:revoke failed (exit ${String(code)}): ${out.trim().slice(-400)}`));
    });
  });
}

export async function runIncidentDrill(ctx: DrillContext): Promise<void> {
  const { rec, http, tokens, client, verifier, hooks } = ctx;
  const carol = ctx.carol.publicKey();
  const bob = ctx.bob.publicKey();

  const broken = await measurementOf(ctx, "credit", "sim-alpha");
  const healthy = await measurementOf(ctx, "credit", "sim-beta");

  await rec.step("drill: baseline before the incident", async () => {
    rec.check((await verifier.status("credit", carol)) === "valid", "carol's alpha-attested score is valid");
    rec.check((await verifier.status("credit", bob)) === "valid", "bob's beta-attested score is valid");
    rec.check(broken.state === "trusted" && healthy.state === "trusted", "both credit measurements are trusted");
  });

  let incidentId = "";
  await rec.step("drill: revoke the broken measurement via the relay (pauser)", async () => {
    const started = Date.now();
    const res = await http.call<{
      incident_id: string;
      revoke_tx_hash: string;
      revoked_at: string;
      time_to_contain_ms: number;
    }>("DELETE", `/v1/workloads/credit/measurements/${broken.id}`, tokens.pauser, {
      reason: "sgx_cve_drill",
      source: "cve_feed_drill",
      description:
        "DRILL: public side-channel disclosure against the hardware generation behind sim-alpha's credit measurement",
    });
    incidentId = res.incident_id;
    rec.tx("revoke_measurement credit@sim-alpha", res.revoke_tx_hash);
    rec.note(`incident ${incidentId} opened; revocation on-chain ${Date.now() - started} ms after the request`);
    const record = await verifier.measurement(broken.measurement);
    rec.check(record?.revokedAt !== null && record?.revokeReason === "sgx_cve_drill", "registry shows the revocation and reason");
    await hooks.waitFor("incident.opened", (e) => e.data.incident_id === incidentId);
    await hooks.waitFor("measurement.revoked", (e) => e.data.incident_id === incidentId);
    rec.note("webhooks incident.opened and measurement.revoked delivered with valid HMAC");
  });

  await rec.step("drill: new attestations from the revoked measurement are rejected", async () => {
    // (a) The relay refuses to route new work to it.
    const identity = await ctx.enclaves.alpha.identity("credit");
    const sealed = seal(
      fromHex(identity.encryptionKey, 32),
      Buffer.from(JSON.stringify(ctx.creditInput), "utf8"),
      sealContext("input", "credit", carol),
    );
    try {
      await http.call("POST", "/v1/workloads/credit/execute", tokens.api, {
        agent_id: carol,
        input_payload: sealed,
        enclave_measurement: broken.measurement,
      });
      throw new Error("relay accepted an execution for a revoked measurement");
    } catch (err) {
      if (!(err instanceof HttpError) || err.code !== "measurement_revoked") throw err;
      rec.note("relay router: 409 measurement_revoked");
    }

    // (b) The simulated enclave keeps producing well-signed quotes (a broken
    // enclave would too). Submitted anyway, the contract rejects them.
    const { quote } = await ctx.enclaves.alpha.execute({
      workloadTag: "credit",
      subject: carol,
      verifierId: verifier.contractId,
      networkPassphrase: ctx.chain.networkPassphrase,
      sealedInput: sealed,
      replyKey: null,
    });
    const outcome = await http.call<{ verified: boolean; rejection_reason: string; rejection_stage: string }>(
      "POST",
      "/v1/workloads/credit/attestations",
      tokens.api,
      { quote },
    );
    rec.check(!outcome.verified && outcome.rejection_reason === "MeasurementRevoked", "contract rejects with MeasurementRevoked");
    rec.note(`verifier: ${outcome.rejection_reason} (at ${outcome.rejection_stage})`);
    await hooks.waitFor(
      "attestation.rejected",
      (e) => e.data.nonce === quote.nonce && e.data.rejection_reason === "MeasurementRevoked",
    );
  });

  await rec.step("drill: attestations verified under the revoked measurement stop being usable", async () => {
    rec.check((await verifier.status("credit", carol)) === "revoked", "carol's status is now revoked");
    rec.check((await verifier.latest("credit", carol)) !== null, "the historical record is still readable");
    await expectRejected(
      () =>
        ctx.chain.prepare(ctx.carol, ctx.creditPool, "borrow", [addr(carol), i128(5n * XLM)], POOL_ERRORS),
      "AttestationRevoked",
    );
    rec.note("credit pool refuses carol's borrow: AttestationRevoked");
  });

  await rec.step("drill: the other issuer's measurement is unaffected", async () => {
    rec.check((await verifier.status("credit", bob)) === "valid", "bob's existing attestation is still valid");
    const view = await client.run("credit", bob, "sim-beta", ctx.creditInput);
    rec.check(view.status === "attested" && !!view.verify_tx_hash, "a new sim-beta attestation verifies");
    rec.tx("verify credit@sim-beta (after revocation)", view.verify_tx_hash as string);
    const loan = await ctx.chain.invoke(ctx.bob, ctx.creditPool, "borrow", [addr(bob), i128(5n * XLM)], POOL_ERRORS);
    rec.tx("credit_pool.borrow by bob (after revocation)", loan.txHash);

    // Carol recovers by being re-scored on the healthy enclave.
    const again = await client.run("credit", carol, "sim-beta", ctx.creditInput);
    rec.check(again.status === "attested", "carol re-attested by sim-beta");
    rec.tx("verify credit@sim-beta for carol", again.verify_tx_hash as string);
    rec.check((await verifier.status("credit", carol)) === "valid", "carol's status is valid again");
  });

  await rec.step("drill: close the incident with customer communications recorded", async () => {
    const closed = await http.call<{ closed_at: string; customer_comms_sent_at: string }>(
      "POST",
      `/v1/incidents/${incidentId}/close`,
      tokens.pauser,
      {
        customer_comms_sent: true,
        resolution:
          "DRILL: measurement revoked; affected subjects re-attested on sim-beta; customers notified per docs/incident-response.md",
      },
    );
    rec.check(!!closed.closed_at && !!closed.customer_comms_sent_at, "closed_at and customer_comms_sent_at are set");
    await hooks.waitFor("incident.closed", (e) => e.data.incident_id === incidentId);
  });

  await rec.step("drill: a revocation made directly on-chain is caught by the relay monitor", async () => {
    const arbBeta = await measurementOf(ctx, "arb", "sim-beta");
    // The runbook's fallback command, run as documented: one pauser signer, no relay.
    const txHash = await runRevokeScript(ctx, arbBeta.measurement, "out_of_band_drill");
    rec.tx("revoke_measurement arb@sim-beta (`pnpm umbra:revoke`, signed by the backup pauser signer alone)", txHash);
    const event = await hooks.waitFor(
      "incident.opened",
      (e) => e.data.measurement === arbBeta.measurement && e.data.source === "chain_monitor",
      300_000,
    );
    await hooks.waitFor("measurement.revoked", (e) => e.data.measurement === arbBeta.measurement, 60_000);
    rec.note(`monitor opened incident ${String(event.data.incident_id)}`);
    const after = await measurementOf(ctx, "arb", "sim-beta");
    rec.check(after.state === "revoked", "relay status shows arb@sim-beta revoked");
  });

  await rec.step("drill: incident_log", async () => {
    const { incidents } = await http.call<{ incidents: Record<string, unknown>[] }>("GET", "/v1/incidents", tokens.pauser);
    rec.check(incidents.length === 2, "incident_log has two rows");
    for (const i of incidents) {
      rec.note(
        `incident ${String(i.id)} source=${String(i.source)} revoked=${String(i.revoked)} ` +
          `revoked_at=${String(i.revoked_at)} comms_sent_at=${String(i.customer_comms_sent_at)} closed_at=${String(i.closed_at)}`,
      );
    }
    const drill = incidents.find((i) => i.id === incidentId);
    rec.check(drill?.revoked === true && drill.customer_comms_sent_at !== null, "drill incident row is complete");
  });
}
