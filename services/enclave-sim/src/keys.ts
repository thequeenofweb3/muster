import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fromHex, toHex } from "@umbra/protocol";

/**
 * Load the simulator's issuer seed from `path`, creating it on first use.
 *
 * The seed is kept on disk so that a measurement registered on-chain stays
 * usable across restarts. In a real TEE the issuer key would be generated
 * inside the enclave and vouched for by hardware; here it is a plain file,
 * which is one of the reasons this is only a simulator.
 */
export function loadOrCreateIssuerSeed(path: string): Buffer {
  if (existsSync(path)) {
    return fromHex(readFileSync(path, "utf8").trim(), 32);
  }
  const seed = randomBytes(32);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${toHex(seed)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return seed;
}
