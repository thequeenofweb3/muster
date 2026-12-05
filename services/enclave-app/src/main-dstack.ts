/**
 * Entry point of the Umbra enclave app on dstack (Phala Cloud).
 *
 *   node services/enclave-app/src/main-dstack.ts
 *
 * Environment:
 *   UMBRA_ENCLAVE_PORT        HTTP port (default 4230)
 *   UMBRA_ENCLAVE_HOST        bind address (default 127.0.0.1; 0.0.0.0 inside a CVM)
 *   UMBRA_ISSUER_KEY_SOURCE   "ephemeral" (default) or "dstack-kms"
 *   UMBRA_PARAMS_DIR          directory with <tag>.json private parameters
 *   DSTACK_SIMULATOR_ENDPOINT set only when running against the dstack simulator
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DstackClient } from "@phala/dstack-sdk";
import type { IssuerKeySource } from "@umbra/protocol";
import { WORKLOADS } from "@umbra/workloads";
import { EnclaveApp } from "./core.ts";
import { DstackAttestation, dstackIssuerSigner } from "./dstack.ts";
import { createEnclaveAppServer } from "./server.ts";

const simulated = Boolean(process.env.DSTACK_SIMULATOR_ENDPOINT);
const source = (process.env.UMBRA_ISSUER_KEY_SOURCE ?? "ephemeral") as IssuerKeySource;
if (source !== "ephemeral" && source !== "dstack-kms") {
  throw new Error('UMBRA_ISSUER_KEY_SOURCE must be "ephemeral" or "dstack-kms"');
}
const port = Number(process.env.UMBRA_ENCLAVE_PORT ?? "4230");
const host = process.env.UMBRA_ENCLAVE_HOST ?? "127.0.0.1";
const log = (msg: string): void => {
  console.log(simulated ? `[DSTACK SIMULATOR sim-phala | no confidentiality] ${msg}` : `[enclave-app phala] ${msg}`);
};

const params: Record<string, unknown> = {};
const paramsDir = process.env.UMBRA_PARAMS_DIR;
for (const tag of Object.keys(WORKLOADS)) {
  const file = paramsDir ? join(resolve(paramsDir), `${tag}.json`) : null;
  if (file && existsSync(file)) params[tag] = JSON.parse(readFileSync(file, "utf8"));
  else log(`workload ${tag}: using the public demo parameters from the repository`);
}

// With no argument the SDK uses DSTACK_SIMULATOR_ENDPOINT, or the guest agent socket in a CVM.
const client = new DstackClient();
const app = await EnclaveApp.boot({
  provider: new DstackAttestation({ client, issuerKeySource: source, simulated }),
  signer: await dstackIssuerSigner(client, source),
  params,
});

const server = createEnclaveAppServer(app, log);
server.listen(port, host, () => {
  log(`listening on http://${host}:${port} (issuer key source: ${source})`);
  for (const tag of app.workloadTags()) {
    const id = app.identity(tag);
    log(`workload ${tag}: measurement ${id.measurement} issuer ${id.issuerKey}`);
  }
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
