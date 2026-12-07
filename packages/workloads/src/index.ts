import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative, sep } from "node:path";
import { sha256, u32be } from "@umbra/protocol";
import * as arb from "./arb/workload.ts";
import * as credit from "./credit/workload.ts";
import * as reason from "./reason/workload.ts";
import { DEMO_ARB_PARAMS, DEMO_CREDIT_PARAMS, DEMO_REASON_PARAMS } from "./demo-params.ts";

export { arb, credit, reason, DEMO_ARB_PARAMS, DEMO_CREDIT_PARAMS, DEMO_REASON_PARAMS };

export type OutputDisclosure = "disclosed" | "committed_only";

export interface WorkloadDefinition {
  /** Soroban symbol used as the workload tag on-chain (max 32 chars, [a-zA-Z0-9_]). */
  tag: string;
  description: string;
  disclosure: OutputDisclosure;
  /** Freshness window registered on-chain for the testnet demo, in seconds. */
  freshnessWindowS: number;
  /** Directory whose files make up the measured code bundle. */
  bundleDir: string;
  demoParams: unknown;
  parseParams(value: unknown): unknown;
  run(params: unknown, input: unknown): Uint8Array;
}

const here = fileURLToPath(new URL(".", import.meta.url));

export const WORKLOADS: Record<string, WorkloadDefinition> = {
  credit: {
    tag: "credit",
    description: "Confidential credit score: private model weights, public score",
    disclosure: "disclosed",
    freshnessWindowS: 300,
    bundleDir: join(here, "credit"),
    demoParams: DEMO_CREDIT_PARAMS,
    parseParams: credit.parseParams,
    run: credit.run,
  },
  arb: {
    tag: "arb",
    description: "Confidential arbitrage signal: private strategy, output committed then revealed",
    disclosure: "committed_only",
    freshnessWindowS: 45,
    bundleDir: join(here, "arb"),
    demoParams: DEMO_ARB_PARAMS,
    parseParams: arb.parseParams,
    run: arb.run,
  },
  reason: {
    tag: "reason",
    description: "Muster reasoner: sealed ledger sample in, digest of the analysis artifact out",
    disclosure: "disclosed",
    // Long enough for an agent to attest, then commit a bid or submit a milestone.
    freshnessWindowS: 600,
    bundleDir: join(here, "reason"),
    demoParams: DEMO_REASON_PARAMS,
    parseParams: reason.parseParams,
    run: reason.run,
  },
};

export function getWorkload(tag: string): WorkloadDefinition {
  const w = WORKLOADS[tag];
  if (!w) throw new Error(`unknown workload: ${tag}`);
  return w;
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/**
 * Hash of a workload's code bundle: for every file under `dir`, in sorted
 * path order, `u32(len(path)) || path || sha256(content)`, all hashed together.
 */
export function bundleHash(dir: string): Buffer {
  const files = listFiles(dir)
    .map((f) => ({ path: relative(dir, f).split(sep).join("/"), full: f }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (files.length === 0) throw new Error(`empty workload bundle: ${dir}`);
  const parts: Buffer[] = [Buffer.from("umbra.bundle.v1", "ascii")];
  for (const f of files) {
    const path = Buffer.from(f.path, "utf8");
    parts.push(u32be(path.length), path, sha256(readFileSync(f.full)));
  }
  return sha256(...parts);
}

/** JSON with object keys sorted recursively, so equal values hash equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Commitment to the private parameters, folded into the measurement. */
export function paramsCommitment(params: unknown): Buffer {
  return sha256(Buffer.from("umbra.params.v1", "ascii"), Buffer.from(canonicalJson(params), "utf8"));
}
