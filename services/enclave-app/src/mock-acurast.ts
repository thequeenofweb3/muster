/**
 * MOCK of the Acurast processor runtime, for local testing only.
 *
 * It provides a `_STD_` object with the members the deployment script uses,
 * in the shapes documented by Acurast, backed by an ordinary software key.
 * There is no phone, no hardware keystore and no Acurast chain behind it.
 *
 *   node services/enclave-app/src/mock-acurast.ts --mailbox http://127.0.0.1:4240
 */
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { ed25519PublicKey, signEd25519, toHex } from "@umbra/protocol";
import type { AcurastStd } from "./acurast.ts";

export function createMockStd(options: { seed?: Uint8Array; env?: Record<string, string> } = {}): AcurastStd {
  const seed = options.seed ?? randomBytes(32);
  const ed25519 = toHex(ed25519PublicKey(seed));
  return {
    job: {
      getId: () => ({ origin: { kind: "Acurast", source: "00".repeat(32) }, id: "0" }),
      // Only the ed25519 key is backed by a private key in this mock.
      getPublicKeys: () => ({ p256: "", secp256k1: "", ed25519 }),
    },
    signers: { ed25519: { sign: (payloadHex) => toHex(signEd25519(seed, Buffer.from(payloadHex, "hex"))) } },
    device: { getAddress: () => "mock-processor" },
    scriptHash: "ipfs://mock-umbra-enclave-app",
    env: { ...options.env, UMBRA_ACURAST_MOCK: "1" },
  };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { mailbox: { type: "string", default: "http://127.0.0.1:4240" } } });
  (globalThis as { _STD_?: AcurastStd })._STD_ = createMockStd({ env: { UMBRA_MAILBOX_URL: values.mailbox } });
  await import("./main-acurast.ts");
}
