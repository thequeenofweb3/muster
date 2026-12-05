import type { TeeAdapter } from "@umbra/protocol";
import { AcurastAdapter } from "./acurast.ts";
import { PhalaAdapter } from "./phala.ts";
import { SimulatedEnclaveAdapter } from "./simulated.ts";

export { AcurastAdapter, type AcurastAdapterOptions, type AcurastChainReader } from "./acurast.ts";
export { PhalaAdapter, type PhalaAdapterOptions, type PhalaAttestation } from "./phala.ts";
export { AdapterError, SimulatedEnclaveAdapter } from "./simulated.ts";
export { DEFAULT_ACCEPTED_TCB, DEFAULT_PCCS_URL, verifyTdxQuote, type TdxQuoteVerdict } from "./tdx-verify.ts";

function listenAddress(vendor: string, target: string): { host: string; port: number } {
  const m = /^(.+):(\d+)$/.exec(target);
  const port = Number(m?.[2]);
  if (!m || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${vendor} spec must be ${vendor}=<listen host>:<port> (the mailbox the deployment polls)`);
  }
  return { host: m[1] as string, port };
}

/**
 * Build adapters from a spec such as
 * `sim-alpha=http://127.0.0.1:4210,sim-beta=http://127.0.0.1:4211`.
 *
 * | Entry | Adapter |
 * |---|---|
 * | `phala=<https url of the enclave app>` | Phala Cloud / dstack on real TDX; quotes verified (`UMBRA_PHALA_*`) |
 * | `sim-phala=<url of the enclave app>` | the same app on the dstack SIMULATOR; quotes cannot verify |
 * | `sim-acurast=<listen host>:<port>` | mailbox for the MOCK Acurast runtime |
 * | `acurast=...` | refused: no Acurast chain reader is implemented |
 * | `sim-<other>=<url>` | the SIMULATED enclave in services/enclave-sim |
 *
 * Anything that is not real attested hardware carries a `sim-` label and
 * reports `simulated: true`; nothing else may use that prefix.
 */
export function adaptersFromSpec(spec: string, env: NodeJS.ProcessEnv = process.env): Map<string, TeeAdapter> {
  const adapters = new Map<string, TeeAdapter>();
  for (const part of spec.split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq <= 0) throw new Error(`invalid enclave spec entry: ${part}`);
    const vendor = part.slice(0, eq);
    const target = part.slice(eq + 1);
    if (adapters.has(vendor)) throw new Error(`duplicate enclave vendor: ${vendor}`);
    if (vendor === "phala" || vendor === "sim-phala") {
      if (!/^https?:\/\//.test(target)) throw new Error(`${vendor} spec must be ${vendor}=<url of the Umbra enclave app>`);
      if (vendor === "phala" && !target.startsWith("https://")) {
        throw new Error("phala=<url> must be an https URL");
      }
      adapters.set(
        vendor,
        new PhalaAdapter({
          appUrl: target,
          mode: vendor === "phala" ? "hardware" : "simulator",
          pccsUrl: env.UMBRA_PHALA_PCCS_URL || undefined,
          acceptedTcb: env.UMBRA_PHALA_ACCEPTED_TCB
            ? env.UMBRA_PHALA_ACCEPTED_TCB.split("|").map((s) => s.trim()).filter(Boolean)
            : undefined,
        }),
      );
    } else if (vendor === "acurast" || vendor === "sim-acurast") {
      adapters.set(
        vendor,
        new AcurastAdapter({ listen: listenAddress(vendor, target), mode: vendor === "acurast" ? "hardware" : "simulator" }),
      );
    } else if (vendor.startsWith("sim-")) {
      adapters.set(vendor, new SimulatedEnclaveAdapter(vendor, target));
    } else {
      throw new Error(`unknown enclave vendor "${vendor}": expected sim-*, phala or acurast`);
    }
  }
  return adapters;
}
