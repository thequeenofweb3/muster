import { tuneNetworking } from "@umbra/protocol";
import { startRelay } from "./app.ts";
import { loadConfig } from "./config.ts";

tuneNetworking();

const log = (msg: string): void => {
  console.log(`[relay] ${msg}`);
};

const app = await startRelay(loadConfig(), log);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void app.close().then(() => process.exit(0));
  });
}
