/**
 * Fetch the official dstack simulator (Dstack-TEE/dstack release v0.5.3,
 * x86_64 Linux, static musl build) into `.umbra/dstack-simulator/`, for
 * `pnpm umbra:test:dstack-sim`.
 *
 *   pnpm umbra:dstack-sim:fetch
 *   UMBRA_DSTACK_SIMULATOR_TGZ=/path/to/tarball pnpm umbra:dstack-sim:fetch   # use a copy already on disk
 *
 * The simulator is a guest agent that serves a canned TDX quote. It is not a
 * TEE. The tarball is checked against the SHA-256 recorded when this script
 * was written (2026-10-07); that pins the file, it does not vouch for it.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tuneNetworking, withRetry } from "@umbra/protocol";
import { STATE_DIR } from "./lib/testnet.ts";

const NAME = "dstack-simulator-0.5.3-x86_64-linux-musl";
const URL = `https://github.com/Dstack-TEE/dstack/releases/download/v0.5.3/${NAME}.tgz`;
const SHA256 = "8fd595ca812494ef0464ce9307153bda78930736799366084e1ae16e9dd531db";
const target = join(STATE_DIR, "dstack-simulator");

if (process.platform !== "linux" || process.arch !== "x64") {
  throw new Error("this script fetches the x86_64 Linux build only; see the dstack releases for other platforms");
}
if (existsSync(join(target, "dstack-simulator"))) {
  console.log(`already present: ${target}`);
  process.exit(0);
}
tuneNetworking();
mkdirSync(STATE_DIR, { recursive: true });
const local = process.env.UMBRA_DSTACK_SIMULATOR_TGZ;
let tarball: Buffer;
if (local) {
  tarball = readFileSync(local);
} else {
  console.log(`downloading ${URL} ...`);
  tarball = await withRetry(async () => {
    const res = await fetch(URL, { signal: AbortSignal.timeout(900_000) });
    if (!res.ok) throw new Error(`download failed with status ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  });
}
const digest = createHash("sha256").update(tarball).digest("hex");
if (digest !== SHA256) throw new Error(`unexpected SHA-256 ${digest}; expected ${SHA256}`);

const staging = join(STATE_DIR, "dstack-simulator.staging");
rmSync(staging, { recursive: true, force: true });
mkdirSync(staging);
const file = join(staging, "simulator.tgz");
writeFileSync(file, tarball);
const tar = spawnSync("tar", ["xzf", file, "-C", staging, "--warning=no-unknown-keyword"], { stdio: "inherit" });
if (tar.status !== 0) throw new Error("tar failed");
renameSync(join(staging, NAME), target);
rmSync(staging, { recursive: true, force: true });
console.log(`dstack simulator ready in ${target}`);
