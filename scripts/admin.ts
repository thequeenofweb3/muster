/**
 * Admin calls for a multisig admin account: draft, review, sign, submit.
 *
 *   pnpm umbra:admin propose register-workload --tag credit --vendor sim-alpha --window 300 --disclosure disclosed
 *   pnpm umbra:admin propose register-measurement --tag credit --vendor sim-alpha
 *   pnpm umbra:admin show <id> [--save proposal.json]
 *   pnpm umbra:admin sign <id>                      # sign and send the signature to the relay
 *   pnpm umbra:admin sign --offline proposal.json   # sign on a machine with no network; prints the signature
 *   pnpm umbra:admin add-signature <id> signature.json
 *   pnpm umbra:admin submit <id>
 *
 * The relay (UMBRA_RELAY_URL, UMBRA_ADMIN_TOKEN) drafts the call, stores the
 * signatures and pays the fee. It never sees a signer's key: `sign` decodes
 * the proposal's authorization entry locally, prints the exact call it
 * commits to, and signs with UMBRA_SIGNER_SECRET (or, for the testnet demo
 * keys in .umbra/testnet.json, `--demo-signer 0|1|2`).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Keypair } from "@stellar/stellar-sdk";
import { inspectProposal, signProposal, type Proposal, type ProposalSignature } from "@umbra/relay";
import { adminSigners, loadDeployment } from "./lib/testnet.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    tag: { type: "string" },
    vendor: { type: "string" },
    window: { type: "string" },
    disclosure: { type: "string" },
    measurement: { type: "string" },
    "issuer-key": { type: "string" },
    "valid-ledgers": { type: "string" },
    save: { type: "string" },
    offline: { type: "string" },
    "demo-signer": { type: "string" },
  },
});
const [command, arg, extra] = positionals;
const relayUrl = (process.env.UMBRA_RELAY_URL ?? `http://127.0.0.1:${process.env.UMBRA_RELAY_PORT ?? "4200"}`).replace(/\/+$/, "");

async function relay<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = process.env.UMBRA_ADMIN_TOKEN;
  if (!token) throw new Error("UMBRA_ADMIN_TOKEN is not set");
  const res = await fetch(`${relayUrl}/v1/admin/proposals${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(300_000),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`${res.status} ${String(json.error ?? "error")}: ${String(json.message ?? "")}`);
  return json as T;
}

interface View {
  id: string;
  action: string;
  status: string;
  proposal: Proposal;
  signed_by: string[];
  tx_hash: string | null;
  weight?: number;
  threshold?: number;
  result: unknown;
}

function describe(proposal: Proposal): void {
  const call = inspectProposal(proposal);
  console.log(`contract    ${call.contractId}`);
  console.log(`call        ${call.method}(${call.args.map(String).join(", ")})`);
  console.log(`authorizer  ${call.authority}`);
  console.log(`expires     ledger ${call.expirationLedger}`);
  console.log(`payload     ${call.payloadHash.toString("hex")}`);
}

function print(view: View): void {
  console.log(`proposal    ${view.id} (${view.action}, ${view.status})`);
  describe(view.proposal);
  console.log(`signed by   ${view.signed_by.length === 0 ? "nobody yet" : view.signed_by.join(", ")}`);
  if (view.weight !== undefined) console.log(`weight      ${view.weight} of ${view.threshold} required`);
  if (view.tx_hash) console.log(`transaction ${view.tx_hash}`);
}

function signer(): Keypair {
  if (values["demo-signer"] !== undefined) {
    const kp = adminSigners(loadDeployment())[Number(values["demo-signer"])];
    if (!kp) throw new Error("--demo-signer must be 0, 1 or 2");
    return kp;
  }
  const secret = process.env.UMBRA_SIGNER_SECRET;
  if (!secret) throw new Error("set UMBRA_SIGNER_SECRET to your admin signer key (S...), or use --demo-signer on testnet");
  return Keypair.fromSecret(secret);
}

const need = (name: "tag" | "vendor" | "window" | "disclosure"): string => {
  const v = values[name];
  if (!v) throw new Error(`--${name} is required`);
  return v;
};

switch (command) {
  case "propose": {
    const common = { valid_ledgers: values["valid-ledgers"] ? Number(values["valid-ledgers"]) : undefined };
    if (arg === "register-workload") {
      print(
        await relay<View>("POST", "", {
          ...common,
          action: "register_workload",
          tag: need("tag"),
          vendor: need("vendor"),
          freshness_window_s: Number(need("window")),
          output_disclosure: need("disclosure"),
        }),
      );
    } else if (arg === "register-measurement") {
      print(
        await relay<View>("POST", "", {
          ...common,
          action: "register_measurement",
          tag: need("tag"),
          vendor: need("vendor"),
          measurement: values.measurement,
          issuer_key: values["issuer-key"],
        }),
      );
    } else {
      throw new Error("propose what? register-workload or register-measurement");
    }
    break;
  }
  case "show": {
    const view = await relay<View>("GET", `/${arg}`);
    print(view);
    if (values.save) writeFileSync(values.save, `${JSON.stringify(view.proposal, null, 2)}\n`);
    break;
  }
  case "sign": {
    if (values.offline) {
      const proposal = JSON.parse(readFileSync(values.offline, "utf8")) as Proposal;
      describe(proposal);
      console.log(JSON.stringify(signProposal(proposal, signer())));
      break;
    }
    const view = await relay<View>("GET", `/${arg}`);
    describe(view.proposal);
    const sig = signProposal(view.proposal, signer());
    print(await relay<View>("POST", `/${arg}/signatures`, { public_key: sig.publicKey, signature: sig.signature }));
    break;
  }
  case "add-signature": {
    const sig = JSON.parse(readFileSync(String(extra), "utf8")) as ProposalSignature;
    print(await relay<View>("POST", `/${arg}/signatures`, { public_key: sig.publicKey, signature: sig.signature }));
    break;
  }
  case "submit": {
    const view = await relay<View>("POST", `/${arg}/submit`);
    print(view);
    console.log(JSON.stringify(view.result, null, 2));
    break;
  }
  default:
    throw new Error("usage: pnpm umbra:admin <propose|show|sign|add-signature|submit> ... (see scripts/admin.ts)");
}
