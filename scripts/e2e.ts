/**
 * End-to-end run against Stellar TESTNET.
 *
 *   pnpm umbra:e2e      full run (`pnpm e2e` runs it beside Muster's scenarios)
 *   pnpm umbra:drill          deploy + minimal setup + incident drill only
 *
 * Every run deploys fresh contracts with fresh throwaway accounts, starts two
 * SIMULATED enclave processes and the relay as child processes, and drives
 * everything through the relay's HTTP API and real testnet transactions.
 *
 * The enclaves are simulators: this run demonstrates the attestation,
 * verification, revocation and gating logic. It demonstrates nothing about
 * confidentiality.
 */
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { seal, sealContext, fromHex, toHex, type Quote } from "@umbra/protocol";
import {
  ChainRejection,
  Chain,
  SimulatedEnclaveAdapter,
  VERIFIER_ERRORS,
  VerifierClient,
  accountSigners,
  addr,
  bytes,
  i128,
  inspectProposal,
  prepareProposal,
  signProposal,
  proposalOperation,
  u32,
  type Proposal,
} from "@umbra/relay";
import { startMockDstack } from "@umbra/enclave-app";
import { arb, credit, WORKLOADS } from "@umbra/workloads";
import { RelayHttp, UmbraClient, generateX25519, openReply } from "./lib/client.ts";
import { HttpError } from "./lib/client.ts";
import { POOL_ERRORS, expectRejected, runIncidentDrill, type StepRecorder } from "./lib/drill.ts";
import { startProcess, startWebhookReceiver, waitForHttp, type ManagedProcess } from "./lib/procs.ts";
import {
  NETWORK_PASSPHRASE,
  PRODUCTION_TIMELOCK_S,
  RPC_URL,
  STATE_DIR,
  XLM,
  adminSigners,
  deploy,
  explorerTx,
  keypairs,
  pauserSigners,
} from "./lib/testnet.ts";

const { values: flags } = parseArgs({
  options: {
    "only-drill": { type: "boolean", default: false },
    verbose: { type: "boolean", default: false },
  },
});
const onlyDrill = flags["only-drill"];
const TIMELOCK_S = Number(process.env.UMBRA_TIMELOCK_S ?? "60");
const PORTS = { relay: 4200, alpha: 4210, beta: 4211, hooks: 4220, dstackApp: 4230, dstackMock: 4231, acurastMailbox: 4240 };
/** The official dstack simulator, if `pnpm umbra:dstack-sim:fetch` has put it there. */
const DSTACK_SIMULATOR_DIR = join(STATE_DIR, "dstack-simulator");
const SETTLEMENT_ERRORS: Record<number, string> = {
  1: "NoCommitment",
  2: "RevealMismatch",
  3: "AlreadyRevealed",
  4: "OutputTooLarge",
};

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

interface StepResult {
  name: string;
  ok: boolean;
  ms: number;
  notes: string[];
  txs: { label: string; hash: string }[];
  error?: string;
}
const results: StepResult[] = [];
let current: StepResult | null = null;

const rec: StepRecorder = {
  async step<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const result: StepResult = { name, ok: false, ms: 0, notes: [], txs: [] };
    results.push(result);
    current = result;
    const started = Date.now();
    console.log(`\n== ${name}`);
    try {
      const value = await fn();
      result.ok = true;
      return value;
    } catch (err) {
      result.error = (err as Error).message;
      console.log(`   FAIL: ${result.error}`);
      throw err;
    } finally {
      result.ms = Date.now() - started;
      if (result.ok) console.log(`   ok (${(result.ms / 1000).toFixed(1)}s)`);
      current = null;
    }
  },
  note(msg: string): void {
    current?.notes.push(msg);
    console.log(`   ${msg}`);
  },
  tx(label: string, hash: string): void {
    current?.txs.push({ label, hash });
    console.log(`   tx  ${label}: ${hash}`);
  },
  check(condition: boolean, message: string): void {
    if (!condition) throw new Error(`check failed: ${message}`);
    current?.notes.push(`checked: ${message}`);
    console.log(`   checked: ${message}`);
  },
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Demo inputs (the private side of each workload request)
// ---------------------------------------------------------------------------

const CREDIT_INPUT: credit.CreditInput = {
  monthlyIncome: 6_400,
  monthlyDebt: 900,
  utilizationPct: 18,
  onTimePayments: 71,
  latePayments: 1,
  accountAgeMonths: 96,
};
const ARB_INPUT: arb.ArbInput = {
  pair: "XLM/USDC",
  venues: [
    { venue: "soroswap", bid: 0.1242, ask: 0.1244, depth: 9_000 },
    { venue: "aquarius", bid: 0.1251, ask: 0.1253, depth: 6_000 },
    { venue: "sdex", bid: 0.1246, ask: 0.1248, depth: 20_000 },
  ],
  inventory: 4_000,
};

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

const procs: ManagedProcess[] = [];
const closers: (() => Promise<void>)[] = [];
let dstackGuestAgent = "";
let exitCode = 0;
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const runDir = join(STATE_DIR, "e2e", runId);
mkdirSync(runDir, { recursive: true });

try {
  console.log("Umbra end-to-end run on Stellar testnet");
  console.log("NOTE: the enclaves in this run are SIMULATED processes with no confidentiality.");
  if (TIMELOCK_S < PRODUCTION_TIMELOCK_S) {
    console.log(`NOTE: demo registration timelock of ${TIMELOCK_S}s; production uses ${PRODUCTION_TIMELOCK_S}s (48h).`);
  }

  const deployment = await rec.step("deploy contracts to testnet", async () => {
    const d = await deploy({ timelockS: TIMELOCK_S, log: (m) => rec.note(m) });
    for (const [label, hash] of Object.entries(d.txs)) rec.tx(label, hash);
    return d;
  });
  const kp = keypairs(deployment);
  const admins = adminSigners(deployment);
  const pausers = pauserSigners(deployment);
  const { verifier: verifierId, creditPool, signalSettlement } = deployment.contracts;

  const chain = new Chain({ rpcUrl: RPC_URL, networkPassphrase: NETWORK_PASSPHRASE });
  // Transactions that are deliberately held back before submission need long time bounds.
  const patientChain = new Chain({ rpcUrl: RPC_URL, networkPassphrase: NETWORK_PASSPHRASE, txTimeoutS: 3_600 });
  const verifier = new VerifierClient(chain, verifierId, kp.aux.publicKey());

  /**
   * Contract error behind an on-chain failure. Taken from the failed
   * transaction's diagnostic events when the RPC returns them; otherwise
   * learned by simulating the identical call again.
   */
  const onChainReason = async (rejection: ChainRejection, resimulate: () => Promise<unknown>): Promise<string> => {
    if (rejection.code !== null) return `${rejection.reason} (from the failed transaction's diagnostic events)`;
    try {
      await resimulate();
    } catch (err) {
      if (err instanceof ChainRejection) return `${err.reason} (from re-simulating the same call)`;
      throw err;
    }
    return "unknown";
  };
  const tokens = {
    api: randomBytes(24).toString("hex"),
    admin: randomBytes(24).toString("hex"),
    pauser: randomBytes(24).toString("hex"),
  };
  const webhookSecret = randomBytes(24).toString("hex");
  const http = new RelayHttp(`http://127.0.0.1:${PORTS.relay}`);
  const client = new UmbraClient(http, tokens.api, verifier);
  const enclaves = {
    alpha: new SimulatedEnclaveAdapter("sim-alpha", `http://127.0.0.1:${PORTS.alpha}`),
    beta: new SimulatedEnclaveAdapter("sim-beta", `http://127.0.0.1:${PORTS.beta}`),
  };

  const hooks = await startWebhookReceiver(PORTS.hooks, webhookSecret);

  await rec.step("start two simulated enclaves and the relay (separate processes)", async () => {
    const quiet = !flags.verbose;
    for (const [vendor, port] of [
      ["sim-alpha", PORTS.alpha],
      ["sim-beta", PORTS.beta],
    ] as const) {
      procs.push(
        startProcess(
          vendor,
          "services/enclave-sim/src/main.ts",
          ["--vendor", vendor, "--port", String(port), "--state-dir", runDir],
          {},
          quiet,
        ),
      );
    }
    let partnerEnclaves = "";
    if (!onlyDrill) {
      // The Umbra enclave app on a dstack guest agent: the official simulator binary if present, else the in-repo mock.
      let endpoint: string;
      if (existsSync(join(DSTACK_SIMULATOR_DIR, "dstack-simulator"))) {
        for (const sock of ["dstack.sock", "tappd.sock", "external.sock", "guest.sock"]) rmSync(join(DSTACK_SIMULATOR_DIR, sock), { force: true });
        const child = spawn(join(DSTACK_SIMULATOR_DIR, "dstack-simulator"), [], { cwd: DSTACK_SIMULATOR_DIR, stdio: "ignore" });
        procs.push({
          name: "dstack-simulator",
          child,
          stop: () =>
            new Promise<void>((resolve) => {
              if (child.exitCode !== null) return resolve();
              child.once("exit", () => resolve());
              child.kill("SIGTERM");
            }),
        });
        endpoint = join(DSTACK_SIMULATOR_DIR, "dstack.sock");
        for (let i = 0; i < 100 && !existsSync(endpoint); i++) await sleep(100);
        dstackGuestAgent = "the official dstack simulator binary (v0.5.3)";
      } else {
        const mock = await startMockDstack(PORTS.dstackMock);
        closers.push(() => mock.close());
        endpoint = mock.endpoint;
        dstackGuestAgent = "the in-repo MOCK dstack guest agent (run `pnpm umbra:dstack-sim:fetch` to use the official simulator)";
      }
      rec.note(`sim-phala: Umbra enclave app on ${dstackGuestAgent}`);
      procs.push(
        startProcess(
          "sim-phala",
          "services/enclave-app/src/main-dstack.ts",
          [],
          { DSTACK_SIMULATOR_ENDPOINT: endpoint, UMBRA_ENCLAVE_PORT: String(PORTS.dstackApp) },
          quiet,
        ),
      );
      partnerEnclaves = `,sim-phala=http://127.0.0.1:${PORTS.dstackApp},sim-acurast=127.0.0.1:${PORTS.acurastMailbox}`;
    }
    procs.push(
      startProcess(
        "relay",
        "services/relay/src/main.ts",
        [],
        {
          UMBRA_RELAY_PORT: String(PORTS.relay),
          UMBRA_RPC_URL: RPC_URL,
          UMBRA_VERIFIER_ID: verifierId,
          UMBRA_RELAY_SECRET: kp.relay.secret(),
          // No admin key: the admin account is a 2-of-3 multisig whose signers sign proposals.
          UMBRA_ADMIN_SECRET: "",
          // One of the two pauser signers; either can revoke alone.
          UMBRA_PAUSER_SECRET: (pausers[0] as (typeof pausers)[number]).secret(),
          UMBRA_API_TOKEN: tokens.api,
          UMBRA_ADMIN_TOKEN: tokens.admin,
          UMBRA_PAUSER_TOKEN: tokens.pauser,
          UMBRA_ENCLAVES: `sim-alpha=http://127.0.0.1:${PORTS.alpha},sim-beta=http://127.0.0.1:${PORTS.beta}${partnerEnclaves}`,
          UMBRA_PGLITE_DIR: join(runDir, "pgdata"),
          UMBRA_MONITOR_INTERVAL_S: "6",
          UMBRA_WEBHOOK_URL: hooks.url,
          UMBRA_WEBHOOK_SECRET: webhookSecret,
          DATABASE_URL: process.env.DATABASE_URL ?? "",
        },
        quiet,
      ),
    );
    await waitForHttp(`http://127.0.0.1:${PORTS.alpha}/health`);
    await waitForHttp(`http://127.0.0.1:${PORTS.beta}/health`);
    // Embedded PGlite can take minutes to initialise on a heavily loaded machine.
    await waitForHttp(`http://127.0.0.1:${PORTS.relay}/health`, 900_000);
    if (!onlyDrill) {
      await waitForHttp(`http://127.0.0.1:${PORTS.dstackApp}/health`);
      // The Acurast deployment script under the MOCK processor runtime; it dials out to the relay's mailbox.
      procs.push(
        startProcess(
          "sim-acurast",
          "services/enclave-app/src/mock-acurast.ts",
          ["--mailbox", `http://127.0.0.1:${PORTS.acurastMailbox}`],
          {},
          quiet,
        ),
      );
      rec.note("sim-acurast: Acurast deployment script under the in-repo MOCK processor runtime");
    }
    for (const [name, adapter] of Object.entries(enclaves)) {
      const id = await adapter.identity("credit");
      rec.check(id.simulated === true && id.vendor.startsWith("sim-"), `${name} identifies itself as a simulator`);
    }
    const cfg = await verifier.config();
    rec.check(cfg.timelockS === TIMELOCK_S, `on-chain timelock_s is ${TIMELOCK_S}`);
  });

  // -------------------------------------------------------------------------
  // Registry setup and the timelock
  // -------------------------------------------------------------------------

  interface Registered {
    id: string;
    measurement: string;
    issuer_key: string;
    trusted_from: string;
    tx_hash: string;
  }
  interface ProposalView<R> {
    id: string;
    status: string;
    proposal: Proposal;
    tx_hash: string | null;
    result: R | null;
  }
  const propose = <R>(body: Record<string, unknown>): Promise<ProposalView<R>> =>
    http.call<ProposalView<R>>("POST", "/v1/admin/proposals", tokens.admin, { valid_ledgers: 720, ...body });
  /** One admin signer reviews a proposal (offline) and sends its signature to the relay. */
  const signAs = async (signer: (typeof admins)[number], p: ProposalView<unknown>): Promise<void> => {
    await http.call("POST", `/v1/admin/proposals/${p.id}/signatures`, tokens.admin, {
      public_key: signer.publicKey(),
      signature: signProposal(p.proposal, signer).signature,
    });
  };
  const submitProposal = <R>(p: ProposalView<R>): Promise<ProposalView<R>> =>
    http.call<ProposalView<R>>("POST", `/v1/admin/proposals/${p.id}/submit`, tokens.admin);
  /** The normal admin path: draft via the relay, two of the three signers sign, the relay submits. */
  const adminCall = async <R>(body: Record<string, unknown>): Promise<R> => {
    const p = await propose<R>(body);
    await signAs(admins[0] as (typeof admins)[number], p);
    await signAs(admins[2] as (typeof admins)[number], p);
    return (await submitProposal(p)).result as R;
  };

  const registered: Record<string, Registered> = {};
  const noteRegistered = (tag: string, vendor: string, r: Registered, how = ""): Registered => {
    registered[`${tag}@${vendor}`] = r;
    rec.tx(`register_measurement ${tag}@${vendor}${how}`, r.tx_hash);
    rec.note(`  measurement ${r.measurement} issuer ${r.issuer_key} trusted_from ${r.trusted_from}`);
    return r;
  };
  const register = async (tag: string, vendor: string): Promise<Registered> =>
    noteRegistered(tag, vendor, await adminCall<Registered>({ action: "register_measurement", tag, vendor }));

  await rec.step("register workloads (2-of-3 admin multisig; the relay holds no admin key)", async () => {
    const onChain = await accountSigners(chain, kp.admin.publicKey());
    rec.check(
      onChain.thresholds.medium === 2 && onChain.signers.length === 3 && onChain.signers.every((s) => s.weight === 1),
      "admin account on-chain: three signers of weight 1, threshold 2, own key weight 0",
    );
    rec.check((await verifier.config()).admin === kp.admin.publicKey(), "the verifier's admin is that account");
    try {
      await http.call("POST", "/v1/workloads", tokens.admin, {
        tag: "credit",
        vendor: "sim-alpha",
        freshness_window_s: WORKLOADS.credit!.freshnessWindowS,
        output_disclosure: "disclosed",
      });
      throw new Error("the relay registered a workload without an admin key");
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 501) throw err;
      rec.note("single-key endpoint refuses: 501 admin_key_not_configured");
    }
    for (const w of Object.values(WORKLOADS)) {
      const r = await adminCall<{ tx_hash: string }>({
        action: "register_workload",
        tag: w.tag,
        description: w.description,
        vendor: "sim-alpha",
        freshness_window_s: w.freshnessWindowS,
        output_disclosure: w.disclosure,
      });
      rec.tx(`register_workload ${w.tag} (${w.disclosure}, window ${w.freshnessWindowS}s)`, r.tx_hash);
    }
  });

  const first = await rec.step("multisig admin: register_measurement with 1 of 3 signatures is rejected, with 2 of 3 it succeeds", async () => {
    const p = await propose<Registered>({ action: "register_measurement", tag: "credit", vendor: "sim-alpha" });
    const call = inspectProposal(p.proposal);
    rec.note(`proposal ${p.id}: ${call.method}(${call.args.map(String).join(", ")}) expires at ledger ${call.expirationLedger}`);
    rec.note(`payload each signer signs: ${call.payloadHash.toString("hex")}`);
    const measurement = String(call.args[1]);
    const [s1, s2] = admins as [(typeof admins)[number], (typeof admins)[number], (typeof admins)[number]];
    const sig1 = signProposal(p.proposal, s1);
    const sig2 = signProposal(p.proposal, s2);

    // (a) Through the relay: one signature is not enough to submit.
    await signAs(s1, p);
    try {
      await submitProposal(p);
      throw new Error("the relay submitted a proposal carrying one signature");
    } catch (err) {
      if (!(err instanceof HttpError) || err.code !== "insufficient_signatures") throw err;
      rec.note(`relay refuses to submit: ${err.message}`);
    }

    // (b) Without the relay's check: the host itself rejects one signature at preflight.
    const hostRefusal = async (signatures: (typeof sig1)[]): Promise<string> => {
      try {
        await prepareProposal(chain, kp.aux, p.proposal, VERIFIER_ERRORS, signatures);
      } catch (err) {
        if (err instanceof ChainRejection && err.stage === "simulation" && err.reason === "HostError") return err.message;
        throw err;
      }
      throw new Error("the host accepted signatures below the admin threshold");
    };
    const oneSig = await hostRefusal([sig1]);
    // Testnet RPC stopped attaching diagnostic events to simulation errors
    // (seen 2026-12-05), so the weight detail is checked only when present.
    // The on-chain failure in (c) proves the threshold either way.
    const weightOk = !/signature weight/.test(oneSig) || /weight 1 is below its threshold 2/.test(oneSig);
    rec.check(/Auth/.test(oneSig) && weightOk, `preflight with one signature rejected by the host: ${oneSig}`);
    // A signature from the admin account's own key carries no weight either.
    const ownKey = await hostRefusal([signProposal(p.proposal, kp.admin)]);
    rec.check(/Auth/.test(ownKey), `preflight signed only by the admin account's own key (weight 0) rejected: ${ownKey}`);

    // (c) On-chain: a transaction carrying only one signature, with the footprint
    // of the two-signature simulation, so that it reaches a ledger and fails there.
    const underSigned = await chain.prepareOperation(
      kp.aux,
      await proposalOperation(p.proposal, [sig1]),
      VERIFIER_ERRORS,
      0n,
      await proposalOperation(p.proposal, [sig1, sig2]),
    );
    try {
      await chain.submit(underSigned);
      throw new Error("a register_measurement with one of three signatures was applied");
    } catch (err) {
      if (!(err instanceof ChainRejection) || err.txHash === null) throw err;
      rec.tx("register_measurement with 1 of 3 admin signatures FAILED on-chain", err.txHash);
      rec.check(err.stage === "on_chain", "rejected in a ledger, not only at preflight");
    }
    rec.check((await verifier.measurement(measurement)) === null, "nothing was registered");

    // (d) The second signer signs the same proposal; the relay submits it.
    await signAs(s2, p);
    const done = await submitProposal(p);
    rec.check(done.status === "submitted" && done.tx_hash !== null, "proposal submitted with two signatures");
    const r = noteRegistered("credit", "sim-alpha", done.result as Registered, " with 2 of 3 admin signatures");
    rec.check((await verifier.measurement(measurement))?.issuerKey === r.issuer_key, "the measurement is now in the registry");
    return r;
  });

  await rec.step("timelock: a freshly registered measurement is not trusted yet", async () => {
    const alice = kp.alice.publicKey();
    const enclave = await client.enclave("credit", "sim-alpha");
    rec.check(enclave.state === "pending_timelock", "relay reports the measurement as pending_timelock");
    const view = await client.wait(await client.execute("credit", alice, enclave, CREDIT_INPUT));
    rec.check(
      view.status === "failed" && view.failure_reason === "MeasurementPending",
      `execution before the timelock fails with MeasurementPending (got ${view.status}/${String(view.failure_reason)})`,
    );
    rec.check((await verifier.status("credit", alice)) === "missing", "nothing was recorded on-chain");
    await hooks.waitFor("attestation.rejected", (e) => e.data.rejection_reason === "MeasurementPending");
    rec.note(`measurement ${first.measurement.slice(0, 16)}... becomes trusted at ${first.trusted_from}`);
  });

  await rec.step("register the remaining measurements (two issuers per workload)", async () => {
    await register("credit", "sim-beta");
    await register("arb", "sim-alpha");
    await register("arb", "sim-beta");
    for (const tag of ["credit", "arb"]) {
      const onChain = await verifier.measurements(tag);
      rec.check(onChain.length === 2, `${tag}: two measurements registered on-chain`);
    }
    const issuers = new Set(Object.values(registered).map((r) => r.issuer_key));
    rec.check(issuers.size === 2, "two distinct issuer keys");
    rec.check(new Set(Object.values(registered).map((r) => r.measurement)).size === 4, "four distinct measurements");
  });

  if (!onlyDrill) {
    await rec.step("partner adapters: register credit@sim-phala (dstack) and arb@sim-acurast (mock runtime)", async () => {
      const phala = await register("credit", "sim-phala");
      // The mock processor announces itself to the mailbox shortly after it starts.
      let acurast: Registered | null = null;
      for (let attempt = 0; acurast === null; attempt++) {
        try {
          acurast = await register("arb", "sim-acurast");
        } catch (err) {
          if (!(err instanceof HttpError) || err.code !== "enclave_identity_unavailable" || attempt >= 30) throw err;
          await sleep(1_000);
        }
      }
      rec.check(new Set([phala.issuer_key, acurast.issuer_key, first.issuer_key]).size === 3, "each partner enclave has its own issuer key");
      const enclave = await client.enclave("credit", "sim-phala");
      rec.check(enclave.simulated === true, "the relay labels sim-phala as simulated");
    });
  }

  await rec.step(`wait out the ${TIMELOCK_S}s registration timelock`, async () => {
    const latest = Math.max(...Object.values(registered).map((r) => new Date(r.trusted_from).getTime() / 1000));
    for (;;) {
      const ledgerTime = await chain.ledgerTime();
      if (ledgerTime >= latest) break;
      await sleep(Math.min(10_000, (latest - ledgerTime) * 1000 + 1_000));
    }
    await sleep(6_000);
    rec.note("ledger close time has passed every trusted_from");
  });

  const alice = kp.alice.publicKey();
  const bob = kp.bob.publicKey();
  const carol = kp.carol.publicKey();
  const agent = kp.agent.publicKey();
  const aux = kp.aux.publicKey();
  const credit_ = (subject: string, vendor: string) => client.run("credit", subject, vendor, CREDIT_INPUT);

  if (!onlyDrill) {
    // -----------------------------------------------------------------------
    // Partner adapters, end to end on-chain. Neither runs on TEE hardware.
    // -----------------------------------------------------------------------
    await rec.step("partner adapters: quotes from sim-phala and sim-acurast verify on-chain", async () => {
      const lp = kp.lp.publicKey();
      const viaPhala = await client.run("credit", lp, "sim-phala", CREDIT_INPUT);
      rec.check(viaPhala.status === "attested", `credit@sim-phala attested (got ${viaPhala.status}/${String(viaPhala.failure_reason)})`);
      rec.check(viaPhala.simulated === true && viaPhala.vendor === "sim-phala", "labelled sim-phala, simulated");
      rec.tx(`verify credit@sim-phala for lp (enclave app on ${dstackGuestAgent})`, viaPhala.verify_tx_hash as string);
      rec.check(
        (await verifier.latest("credit", lp))?.measurement === registered["credit@sim-phala"]?.measurement,
        "on-chain record carries the TDX-derived measurement",
      );

      const replyKey = generateX25519();
      const viaAcurast = await client.run("arb", lp, "sim-acurast", ARB_INPUT, replyKey);
      rec.check(viaAcurast.status === "attested", `arb@sim-acurast attested (got ${viaAcurast.status}/${String(viaAcurast.failure_reason)})`);
      rec.check(viaAcurast.simulated === true && viaAcurast.vendor === "sim-acurast", "labelled sim-acurast, simulated");
      rec.tx("verify arb@sim-acurast for lp (deployment script under the MOCK processor runtime)", viaAcurast.verify_tx_hash as string);
      rec.check(openReply(replyKey, "arb", lp, viaAcurast).commitmentMatches, "sealed reply from the mock processor opens the attested commitment");
    });

    // -----------------------------------------------------------------------
    // Stale-quote setup: obtain an arb quote now, submit it once it is stale.
    // -----------------------------------------------------------------------
    const staleReplyKey = generateX25519();
    const staleSetup = await rec.step("stale quote, part 1: take an arb quote (45s window) and prepare its transaction", async () => {
      const identity = await enclaves.alpha.identity("arb");
      const { quote } = await enclaves.alpha.execute({
        workloadTag: "arb",
        subject: aux,
        verifierId,
        networkPassphrase: NETWORK_PASSPHRASE,
        sealedInput: seal(
          fromHex(identity.encryptionKey, 32),
          Buffer.from(JSON.stringify(ARB_INPUT), "utf8"),
          sealContext("input", "arb", aux),
        ),
        replyKey: toHex(staleReplyKey.publicKey),
      });
      // Preflight passes now, while the quote is fresh. The signed transaction is held back.
      const prepared = await patientChain.prepare(kp.carol, verifierId, "verify", verifier.verifyArgs(carol, "arb", quote));
      rec.note(`quote ts=${quote.ts}; simulation passed while fresh; holding the signed transaction`);
      return { quote, prepared };
    });

    // -----------------------------------------------------------------------
    // Workload 1: credit score, disclosed output, gated borrow
    // -----------------------------------------------------------------------
    const aliceRun = await rec.step("workload 1 (disclosed): confidential credit score for alice via sim-alpha", async () => {
      const view = await credit_(alice, "sim-alpha");
      rec.check(view.status === "attested", `execution attested (got ${view.status}/${String(view.failure_reason)})`);
      rec.check(view.simulated === true && view.vendor === "sim-alpha", "API response labels the vendor as simulated");
      rec.tx("verify credit@sim-alpha for alice", view.verify_tx_hash as string);
      const score = credit.decodeOutput(fromHex(view.output_disclosed as string));
      rec.note(`disclosed score: ${score} (expires ${view.expires_at})`);
      const onChain = await verifier.latest("credit", alice);
      rec.check(onChain?.outputDisclosed === view.output_disclosed, "on-chain record carries the same disclosed score");
      rec.check(onChain?.measurement === registered["credit@sim-alpha"]?.measurement, "attested by the sim-alpha measurement");
      rec.check((await verifier.status("credit", alice)) === "valid", "verifier status: valid");
      await hooks.waitFor("attestation.verified", (e) => e.data.tx_hash === view.verify_tx_hash);
      return { view, score };
    });

    await rec.step("downstream: credit pool lends only against the verified score", async () => {
      // No attestation, no loan.
      await expectRejected(
        () => chain.prepare(kp.bob, creditPool, "borrow", [addr(bob), i128(5n * XLM)], POOL_ERRORS),
        "NoAttestation",
      );
      rec.note("bob (no attestation): borrow rejected with NoAttestation");

      const limit = await chain.read<bigint>(alice, creditPool, "credit_limit", [u32(aliceRun.score)], POOL_ERRORS);
      rec.note(`credit limit for score ${aliceRun.score}: ${Number(limit) / 1e7} XLM`);
      await expectRejected(
        () => chain.prepare(kp.alice, creditPool, "borrow", [addr(alice), i128(limit + 1n)], POOL_ERRORS),
        "AmountAboveLimit",
      );
      const before = await chain.read<bigint>(alice, creditPool, "liquidity", []);
      const loan = await chain.invoke(kp.alice, creditPool, "borrow", [addr(alice), i128(20n * XLM)], POOL_ERRORS);
      rec.tx("credit_pool.borrow 20 XLM by alice (gated on verifier.latest_valid)", loan.txHash);
      const after = await chain.read<bigint>(alice, creditPool, "liquidity", []);
      rec.check(before - after === 20n * XLM, "pool liquidity decreased by exactly 20 XLM");
      // The same attestation cannot fund a second loan.
      const repay = await chain.invoke(kp.alice, creditPool, "repay", [addr(alice), i128(20n * XLM)], POOL_ERRORS);
      rec.tx("credit_pool.repay 20 XLM by alice", repay.txHash);
      await expectRejected(
        () => chain.prepare(kp.alice, creditPool, "borrow", [addr(alice), i128(1n * XLM)], POOL_ERRORS),
        "AttestationAlreadyUsed",
      );
      rec.note("second draw on the same attestation rejected with AttestationAlreadyUsed");
    });

    // -----------------------------------------------------------------------
    // Workload 2: arbitrage signal, committed-only output, later reveal
    // -----------------------------------------------------------------------
    await rec.step("workload 2 (committed-only): arbitrage signal for agent via sim-beta, then reveal", async () => {
      const replyKey = generateX25519();
      const view = await client.run("arb", agent, "sim-beta", ARB_INPUT, replyKey);
      rec.check(view.status === "attested", `execution attested (got ${view.status}/${String(view.failure_reason)})`);
      rec.tx("verify arb@sim-beta for agent", view.verify_tx_hash as string);
      rec.check(view.output_disclosed === undefined, "relay response contains no disclosed output");
      const onChain = await verifier.latest("arb", agent);
      rec.check(onChain !== null && onChain.outputDisclosed === null, "on-chain record holds only the commitment");
      rec.note(`commitment ${onChain?.outputCommitment}`);

      // Only the holder of the reply key can read the signal.
      const reply = openReply(replyKey, "arb", agent, view);
      rec.check(reply.commitmentMatches, "client-side: sealed reply opens the attested commitment");
      const signal = arb.decodeOutput(fromHex(reply.output));
      rec.note(`signal (known only to the operator until reveal): ${JSON.stringify(signal)}`);

      rec.check(await verifier.checkReveal("arb", agent, reply.salt, reply.output), "on-chain check_reveal accepts the true output");
      const forged = Buffer.from(JSON.stringify({ ...signal, size: "999999.0000000" }), "utf8").toString("hex");
      rec.check(!(await verifier.checkReveal("arb", agent, reply.salt, forged)), "on-chain check_reveal rejects an altered output");
      await expectRejected(
        () =>
          chain.prepare(
            kp.agent,
            signalSettlement,
            "reveal",
            [addr(agent), bytes(reply.salt, 32), bytes(forged)],
            SETTLEMENT_ERRORS,
          ),
        "RevealMismatch",
      );
      const reveal = await chain.invoke(
        kp.agent,
        signalSettlement,
        "reveal",
        [addr(agent), bytes(reply.salt, 32), bytes(reply.output)],
        SETTLEMENT_ERRORS,
      );
      rec.tx("signal_settlement.reveal by agent", reveal.txHash);
    });

    // -----------------------------------------------------------------------
    // Replay
    // -----------------------------------------------------------------------
    await rec.step("replay: a (measurement, nonce) pair verifies at most once", async () => {
      // (a) Preflight: resubmitting alice's already-verified quote through the relay.
      const again = await http.call<{ verified: boolean; rejection_reason: string; rejection_stage: string }>(
        "POST",
        "/v1/workloads/credit/attestations",
        tokens.api,
        { quote: aliceRun.view.attestation_quote },
      );
      rec.check(!again.verified && again.rejection_reason === "NonceReplayed", "relay resubmission rejected: NonceReplayed");
      rec.note(`resubmission rejected at ${again.rejection_stage}`);

      // (b) On-chain: two different accounts race the same fresh quote. Both
      // transactions pass simulation; exactly one can succeed in the ledger.
      const identity = await enclaves.beta.identity("credit");
      const { quote } = await enclaves.beta.execute({
        workloadTag: "credit",
        subject: aux,
        verifierId,
        networkPassphrase: NETWORK_PASSPHRASE,
        sealedInput: seal(
          fromHex(identity.encryptionKey, 32),
          Buffer.from(JSON.stringify(CREDIT_INPUT), "utf8"),
          sealContext("input", "credit", aux),
        ),
        replyKey: null,
      });
      const first = await chain.prepare(kp.lp, verifierId, "verify", verifier.verifyArgs(kp.lp.publicKey(), "credit", quote));
      const second = await chain.prepare(kp.aux, verifierId, "verify", verifier.verifyArgs(aux, "credit", quote));
      const outcomes = await Promise.allSettled([chain.submit(first), chain.submit(second)]);
      const ok = outcomes.filter((o) => o.status === "fulfilled");
      const failed = outcomes.filter((o): o is PromiseRejectedResult => o.status === "rejected");
      rec.check(ok.length === 1 && failed.length === 1, "exactly one of the two racing transactions succeeded");
      const success = (ok[0] as PromiseFulfilledResult<{ txHash: string }>).value;
      rec.tx("verify (racing submission that won)", success.txHash);
      const rejection = failed[0]?.reason as unknown;
      if (!(rejection instanceof ChainRejection) || rejection.txHash === null) throw rejection;
      rec.tx("verify replay FAILED on-chain", rejection.txHash);
      rec.check(rejection.stage === "on_chain", "the replay was rejected by the contract in a ledger, not just at preflight");
      const why = await onChainReason(rejection, () =>
        chain.prepare(kp.aux, verifierId, "verify", verifier.verifyArgs(aux, "credit", quote)),
      );
      rec.check(why.startsWith("NonceReplayed"), `failure reason: ${why}`);
    });

    // -----------------------------------------------------------------------
    // Stale quote
    // -----------------------------------------------------------------------
    await rec.step("stale quote, part 2: the held transaction is rejected once the window has passed", async () => {
      const staleAt = staleSetup.quote.ts + WORKLOADS.arb!.freshnessWindowS;
      for (;;) {
        const ledgerTime = await chain.ledgerTime();
        if (ledgerTime > staleAt + 2) break;
        rec.note(`waiting for the quote to go stale (${staleAt + 2 - ledgerTime}s of ledger time left)`);
        await sleep(Math.min(15_000, (staleAt + 3 - ledgerTime) * 1000));
      }
      // (a) Preflight via the relay.
      const viaRelay = await http.call<{ verified: boolean; rejection_reason: string }>(
        "POST",
        "/v1/workloads/arb/attestations",
        tokens.api,
        { quote: staleSetup.quote as Quote },
      );
      rec.check(!viaRelay.verified && viaRelay.rejection_reason === "QuoteStale", "relay submission rejected: QuoteStale");
      // (b) On-chain: the transaction prepared while fresh.
      try {
        await patientChain.submit(staleSetup.prepared);
        throw new Error("a stale quote verified on-chain");
      } catch (err) {
        if (!(err instanceof ChainRejection) || err.txHash === null) throw err;
        rec.tx("verify stale quote FAILED on-chain", err.txHash);
        const why = await onChainReason(err, () =>
          chain.prepare(kp.carol, verifierId, "verify", verifier.verifyArgs(carol, "arb", staleSetup.quote)),
        );
        rec.check(why.startsWith("QuoteStale"), `failure reason: ${why}`);
      }
      rec.check((await verifier.status("arb", aux)) === "missing", "nothing was recorded for the stale quote");
    });
  }

  // -------------------------------------------------------------------------
  // Second issuer per workload (Phase 2), which also sets up the drill
  // -------------------------------------------------------------------------
  await rec.step("multi-issuer: both workloads attested by two distinct measurements", async () => {
    const b = await credit_(bob, "sim-beta");
    rec.check(b.status === "attested", `credit@sim-beta for bob attested (got ${b.status}/${String(b.failure_reason)})`);
    rec.tx("verify credit@sim-beta for bob", b.verify_tx_hash as string);
    const c = await credit_(carol, "sim-alpha");
    rec.check(c.status === "attested", `credit@sim-alpha for carol attested (got ${c.status}/${String(c.failure_reason)})`);
    rec.tx("verify credit@sim-alpha for carol", c.verify_tx_hash as string);
    const a = await client.run("arb", agent, "sim-alpha", ARB_INPUT, generateX25519());
    rec.check(a.status === "attested", `arb@sim-alpha for agent attested (got ${a.status}/${String(a.failure_reason)})`);
    rec.tx("verify arb@sim-alpha for agent", a.verify_tx_hash as string);
    const creditMs = new Set([(await verifier.latest("credit", bob))?.measurement, (await verifier.latest("credit", carol))?.measurement]);
    rec.check(creditMs.size === 2, "credit: verified attestations from two distinct measurements are live on-chain");
    if (!onlyDrill) {
      rec.check(
        (await verifier.latest("arb", agent))?.measurement === registered["arb@sim-alpha"]?.measurement,
        "arb: latest attestation now comes from sim-alpha (earlier one came from sim-beta)",
      );
    }
  });

  // -------------------------------------------------------------------------
  // Incident drill
  // -------------------------------------------------------------------------
  await runIncidentDrill({
    rec,
    http,
    tokens,
    client,
    chain,
    verifier,
    hooks,
    creditPool,
    enclaves,
    carol: kp.carol,
    bob: kp.bob,
    pauser: { account: kp.pauser.publicKey(), signers: [pausers[1] as (typeof pausers)[number]], feePayer: kp.aux },
    creditInput: CREDIT_INPUT,
  });

  await rec.step("webhooks: all five event types delivered with valid HMAC signatures", async () => {
    const types = new Set(hooks.received.map((r) => r.event.type));
    for (const t of ["attestation.verified", "attestation.rejected", "measurement.revoked", "incident.opened", "incident.closed"]) {
      rec.check(types.has(t as never), `received ${t}`);
    }
    rec.check(hooks.received.every((r) => r.signatureValid), `all ${hooks.received.length} deliveries carried a valid signature`);
  });

  await rec.step("relay status endpoint", async () => {
    const status = await http.call<Record<string, unknown>>("GET", "/v1/workloads/credit/status", tokens.api);
    const ms = status.measurements as { vendor: string; state: string; simulated: boolean }[];
    rec.note(`credit measurements: ${ms.map((m) => `${m.vendor}=${m.state}`).join(", ")}`);
    rec.check(ms.every((m) => m.simulated === true), "every measurement is labelled simulated");
    rec.check((status.revocation_history as unknown[]).length === 1, "revocation history has one entry");
    rec.check(onlyDrill || ms.some((m) => m.vendor === "sim-phala"), "sim-phala is listed among the credit measurements");
    rec.note(`uptime: ${JSON.stringify(status.uptime)}`);
  });

  writeFileSync(
    join(STATE_DIR, "e2e-report.json"),
    `${JSON.stringify(
      {
        runId,
        network: "testnet",
        simulatedEnclaves: true,
        governance: {
          admin: { account: deployment.governance.admin.account, threshold: "2 of 3" },
          pauser: { account: deployment.governance.pauser.account, threshold: "1 of 2" },
        },
        timelockS: TIMELOCK_S,
        contracts: deployment.contracts,
        measurements: registered,
        steps: results,
      },
      null,
      2,
    )}\n`,
  );

  await hooks.close();
} catch (err) {
  exitCode = 1;
  console.error(`\nE2E FAILED: ${(err as Error).stack ?? String(err)}`);
} finally {
  for (const p of procs.reverse()) await p.stop();
  for (const close of closers) await close();
}

console.log("\n================ SUMMARY ================");
for (const r of results) {
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}`);
  for (const t of r.txs) console.log(`        ${t.label}\n          ${explorerTx(t.hash)}`);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} steps passed${exitCode ? " (run FAILED)" : ""}`);
console.log("Reminder: enclaves were SIMULATED. Nothing in this run is evidence of confidentiality.");
process.exit(exitCode);
