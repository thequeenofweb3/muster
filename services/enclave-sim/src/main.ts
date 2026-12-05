import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { WORKLOADS } from "@umbra/workloads";
import { SimulatedEnclave } from "./enclave.ts";
import { loadOrCreateIssuerSeed } from "./keys.ts";
import { createEnclaveServer } from "./server.ts";

const { values } = parseArgs({
  options: {
    vendor: { type: "string", default: process.env.UMBRA_ENCLAVE_VENDOR ?? "sim-alpha" },
    port: { type: "string", default: process.env.UMBRA_ENCLAVE_PORT ?? "4210" },
    "state-dir": { type: "string", default: process.env.UMBRA_STATE_DIR ?? ".umbra" },
  },
});

const vendor = values.vendor;
const port = Number(values.port);
const stateDir = resolve(values["state-dir"]);
const log = (msg: string): void => {
  console.log(`[SIMULATED ENCLAVE ${vendor} | no confidentiality] ${msg}`);
};

// Optional operator-supplied parameters: <UMBRA_PARAMS_DIR>/<tag>.json
const params: Record<string, unknown> = {};
const paramsDir = process.env.UMBRA_PARAMS_DIR;
for (const tag of Object.keys(WORKLOADS)) {
  const file = paramsDir ? join(resolve(paramsDir), `${tag}.json`) : null;
  if (file && existsSync(file)) {
    params[tag] = JSON.parse(readFileSync(file, "utf8"));
    log(`workload ${tag}: parameters loaded from ${file}`);
  } else {
    log(`workload ${tag}: using the public demo parameters from the repository`);
  }
}

const enclave = new SimulatedEnclave({
  vendor,
  issuerSeed: loadOrCreateIssuerSeed(join(stateDir, `enclave-${vendor}.issuer-seed`)),
  params,
});

const server = createEnclaveServer(enclave, log);
server.listen(port, "127.0.0.1", () => {
  log(`listening on http://127.0.0.1:${port}`);
  log(`issuer key ${enclave.issuerKey}`);
  for (const tag of enclave.workloadTags()) {
    log(`workload ${tag}: measurement ${enclave.identity(tag).measurement}`);
  }
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
