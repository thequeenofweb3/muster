/**
 * The seam between the relay and whatever TEE actually runs the workload.
 *
 * Implementations in this repository:
 *  - `SimulatedEnclaveAdapter` (services/relay): talks to the simulator in
 *    services/enclave-sim. NOT a TEE. Provides no confidentiality.
 *  - `PhalaAdapter` (services/relay): talks to the Umbra enclave app running
 *    in a dstack confidential VM and verifies its TDX evidence. Exercised
 *    against the dstack simulator only.
 *  - `AcurastAdapter` (services/relay): exchanges messages with a deployment
 *    script on an Acurast processor. Exercised against a local mock of the
 *    processor runtime only.
 */
import { fromHex, sha256 } from "./bytes.ts";
import { verifyEd25519 } from "./quote.ts";
import type { Quote } from "./quote.ts";
import type { HardwareEvidence } from "./evidence.ts";

export const KEY_BINDING_DOMAIN = Buffer.from("umbra.enclave-key.v1", "ascii");
export const MEASUREMENT_DOMAIN = Buffer.from("umbra.measurement.v1", "ascii");

export interface EnclaveIdentity {
  /** Vendor label. Simulator vendors always start with "sim-". */
  vendor: string;
  /** True for anything that is not real attested hardware. */
  simulated: boolean;
  workloadTag: string;
  /** Hex, 32 bytes. Hash of the code bundle and parameter commitment. */
  measurement: string;
  /** Hex, 32 bytes. ed25519 key that signs quotes for this measurement. */
  issuerKey: string;
  /** Hex, 32 bytes. X25519 key that inputs are sealed to. */
  encryptionKey: string;
  /** Hex, 64 bytes. Issuer signature binding `encryptionKey` to `measurement`. */
  keyBindingSig: string;
  /**
   * What ties `issuerKey` to hardware. Absent for simulators, which have
   * nothing to show. Evidence is checked off-chain; see docs/tee-adapters.md.
   */
  evidence?: HardwareEvidence;
}

export interface ExecuteRequest {
  workloadTag: string;
  subject: string;
  verifierId: string;
  networkPassphrase: string;
  /** Sealed box (see seal.ts) addressed to the enclave's encryption key. */
  sealedInput: string;
  /** Hex X25519 key for the private reply. Required by committed-only workloads. */
  replyKey: string | null;
}

export interface ExecuteResult {
  vendor: string;
  simulated: boolean;
  quote: Quote;
  /** Sealed box addressed to `replyKey`, or null if there is nothing private to return. */
  sealedReply: string | null;
}

export interface AdapterHealth {
  ok: boolean;
  detail: string;
}

export interface TeeAdapter {
  readonly vendor: string;
  readonly simulated: boolean;
  /** Identity of the enclave instance that would run `workloadTag`. */
  identity(workloadTag: string): Promise<EnclaveIdentity>;
  execute(request: ExecuteRequest): Promise<ExecuteResult>;
  health(): Promise<AdapterHealth>;
  /** Release anything the adapter holds open (sockets, listeners). */
  close?(): Promise<void>;
}

/** Bytes the issuer signs to bind its encryption key to a measurement. */
export function keyBindingMessage(measurementHex: string, encryptionKeyHex: string): Buffer {
  return Buffer.concat([
    KEY_BINDING_DOMAIN,
    fromHex(measurementHex, 32),
    fromHex(encryptionKeyHex, 32),
  ]);
}

/**
 * Check that `identity.encryptionKey` is vouched for by the issuer key.
 * Callers must separately check that `(measurement, issuerKey)` is the pair
 * registered on-chain; this function only checks internal consistency.
 */
export function verifyKeyBinding(identity: EnclaveIdentity): boolean {
  return verifyEd25519(
    fromHex(identity.issuerKey, 32),
    keyBindingMessage(identity.measurement, identity.encryptionKey),
    fromHex(identity.keyBindingSig, 64),
  );
}

/**
 * measurement = sha256("umbra.measurement.v1" || u32(len(runtime)) || runtime
 *                      || bundle_hash || params_commitment)
 */
export function computeMeasurement(
  runtimeId: string,
  bundleHash: Uint8Array,
  paramsCommitment: Uint8Array,
): Buffer {
  const runtime = Buffer.from(runtimeId, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(runtime.length);
  return sha256(MEASUREMENT_DOMAIN, len, runtime, bundleHash, paramsCommitment);
}

/** Structural validation of an untrusted execute request. Throws on failure. */
export function parseExecuteRequest(body: unknown): ExecuteRequest {
  if (typeof body !== "object" || body === null) throw new Error("request must be an object");
  const b = body as Record<string, unknown>;
  for (const key of ["workloadTag", "subject", "verifierId", "networkPassphrase", "sealedInput"]) {
    if (typeof b[key] !== "string" || b[key] === "") throw new Error(`${key} is required`);
  }
  if (b.replyKey !== null && b.replyKey !== undefined && typeof b.replyKey !== "string") {
    throw new Error("replyKey must be a hex string or null");
  }
  return {
    workloadTag: b.workloadTag as string,
    subject: b.subject as string,
    verifierId: b.verifierId as string,
    networkPassphrase: b.networkPassphrase as string,
    sealedInput: b.sealedInput as string,
    replyKey: (b.replyKey as string | null | undefined) ?? null,
  };
}
