/**
 * Hardware evidence: what a real enclave publishes so that a third party can
 * check, off-chain, that its ed25519 issuer key is bound to attested hardware
 * running specific code. See docs/tee-adapters.md for who checks this, when,
 * and what remains trusted.
 *
 * Everything here is pure computation shared by the enclave app (which must
 * derive its own measurement) and by verifiers. The cryptographic check of a
 * TDX quote's signature chain is not here; it needs Intel collateral and
 * lives in the relay (`services/relay/src/adapters/tdx-verify.ts`).
 */
import { createHash } from "node:crypto";
import { fromHex, sha256, toHex, u32be } from "./bytes.ts";

export const TDX_REPORT_DATA_DOMAIN = Buffer.from("umbra.tdx.report-data.v1", "ascii");
export const TDX_MEASUREMENT_DOMAIN = Buffer.from("umbra.measurement.tdx.v1", "ascii");
export const ACURAST_MEASUREMENT_DOMAIN = Buffer.from("umbra.measurement.acurast.v1", "ascii");

/**
 * Where a dstack app's issuer key comes from.
 *  - `ephemeral`: generated in the confidential VM's memory at boot. Lost on
 *    restart, so every boot is a new measurement and a new registration.
 *  - `dstack-kms`: derived by the dstack key management service for the app.
 *    Stable across restarts, but released to any code the app's on-chain
 *    governance later whitelists, and known to the KMS.
 */
export type IssuerKeySource = "ephemeral" | "dstack-kms";
const KEY_SOURCE_BYTE: Record<IssuerKeySource, number> = { ephemeral: 0, "dstack-kms": 1 };

export interface TdxDstackEvidence {
  kind: "tdx-dstack";
  /** Hex Intel TDX quote whose 64-byte report data is `tdxReportData(...)`. */
  quote: string;
  /** The JSON event log the dstack guest agent returns with the quote. */
  eventLog: string;
  /** Hex, 32 bytes: commitment to the workload's private parameters. */
  paramsCommitment: string;
  issuerKeySource: IssuerKeySource;
}

/** Deployment id as returned by `_STD_.job.getId()` on an Acurast processor. */
export interface AcurastDeploymentId {
  origin: { kind: string; source: string };
  id: string;
}

export interface AcurastEvidence {
  kind: "acurast";
  deployment: AcurastDeploymentId;
  /** SS58 address of the processor (`_STD_.device.getAddress()`). */
  processor: string;
  /** IPFS hash of the deployment script as registered on the Acurast chain (`_STD_.scriptHash`). */
  scriptHash: string;
  /** Hex, 32 bytes: commitment to the workload's private parameters. */
  paramsCommitment: string;
}

export type HardwareEvidence = TdxDstackEvidence | AcurastEvidence;

export class EvidenceError extends Error {}

function tagBytes(workloadTag: string): Buffer {
  const tag = Buffer.from(workloadTag, "utf8");
  return Buffer.concat([u32be(tag.length), tag]);
}

// ---------------------------------------------------------------------------
// Intel TDX quotes as produced by dstack
// ---------------------------------------------------------------------------

export interface TdxRegisters {
  /** Hex, 48 bytes each. */
  mrtd: string;
  rtmr0: string;
  rtmr1: string;
  rtmr2: string;
  rtmr3: string;
  /** Hex, 64 bytes. */
  reportData: string;
}

const TDX_TEE_TYPE = 0x81;
const HEADER_LEN = 48;
const TD10_BODY_LEN = 584;

/**
 * Read the measurement registers out of a TDX quote (DCAP v4, or v5 with a
 * TD 1.0 / 1.5 body). This only parses; it does not verify any signature.
 */
export function parseTdxQuote(quoteHex: string): TdxRegisters {
  const q = fromHex(quoteHex);
  if (q.length < HEADER_LEN + TD10_BODY_LEN) throw new EvidenceError("quote is too short to be a TDX quote");
  const version = q.readUInt16LE(0);
  if (q.readUInt32LE(4) !== TDX_TEE_TYPE) throw new EvidenceError("quote is not an Intel TDX quote");
  let body: Buffer;
  if (version === 4) {
    body = q.subarray(HEADER_LEN, HEADER_LEN + TD10_BODY_LEN);
  } else if (version === 5) {
    // v5 prefixes the body with a u16 type (2 = TD 1.0, 3 = TD 1.5) and a u32 size.
    const type = q.readUInt16LE(HEADER_LEN);
    const size = q.readUInt32LE(HEADER_LEN + 2);
    if ((type !== 2 && type !== 3) || size < TD10_BODY_LEN || q.length < HEADER_LEN + 6 + size) {
      throw new EvidenceError("unsupported TDX v5 quote body");
    }
    body = q.subarray(HEADER_LEN + 6, HEADER_LEN + 6 + TD10_BODY_LEN);
  } else {
    throw new EvidenceError(`unsupported TDX quote version ${version}`);
  }
  // TD report layout: tee_tcb_svn 16, mrseam 48, mrsignerseam 48, seamattributes 8,
  // tdattributes 8, xfam 8, mrtd 48, mrconfigid 48, mrowner 48, mrownerconfig 48,
  // rtmr0..3 48 each, reportdata 64.
  const field = (offset: number, length: number): string => toHex(body.subarray(offset, offset + length));
  return {
    mrtd: field(136, 48),
    rtmr0: field(328, 48),
    rtmr1: field(376, 48),
    rtmr2: field(424, 48),
    rtmr3: field(472, 48),
    reportData: field(520, 64),
  };
}

interface DstackEvent {
  imr: number;
  event_type: number;
  digest: string;
  event: string;
  event_payload: string;
}

const sha384 = (...parts: Uint8Array[]): Buffer => {
  const h = createHash("sha384");
  for (const p of parts) h.update(p);
  return h.digest();
};

function parseEventLog(eventLog: string): DstackEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(eventLog);
  } catch {
    throw new EvidenceError("event log is not JSON");
  }
  if (!Array.isArray(parsed)) throw new EvidenceError("event log is not an array");
  return parsed.map((e: Record<string, unknown>) => {
    if (
      typeof e !== "object" || e === null || typeof e.imr !== "number" || typeof e.event_type !== "number" ||
      typeof e.digest !== "string" || typeof e.event !== "string" || typeof e.event_payload !== "string"
    ) {
      throw new EvidenceError("malformed event log entry");
    }
    return e as unknown as DstackEvent;
  });
}

/** Replay an event log into the four runtime measurement registers (hex). */
export function replayRtmrs(eventLog: string): [string, string, string, string] {
  const mrs: Buffer[] = [0, 1, 2, 3].map(() => Buffer.alloc(48));
  for (const e of parseEventLog(eventLog)) {
    if (e.imr < 0 || e.imr > 3) throw new EvidenceError("event log names an unknown register");
    const digest = Buffer.alloc(48);
    fromHex(e.digest).copy(digest);
    mrs[e.imr] = sha384(mrs[e.imr] as Buffer, digest);
  }
  return mrs.map((m) => toHex(m)) as [string, string, string, string];
}

/**
 * The payload of the single dstack application event `name` in RTMR3, after
 * checking that the event's digest really is the hash of its content
 * (`sha384(u32le(event_type) || ":" || name || ":" || payload)`).
 */
export function dstackAppEvent(eventLog: string, name: string): Buffer {
  const hits = parseEventLog(eventLog).filter((e) => e.imr === 3 && e.event === name);
  if (hits.length !== 1) throw new EvidenceError(`expected exactly one "${name}" event in RTMR3, found ${hits.length}`);
  const e = hits[0] as DstackEvent;
  const type = Buffer.alloc(4);
  type.writeUInt32LE(e.event_type);
  const payload = fromHex(e.event_payload);
  const expected = sha384(type, Buffer.from(":"), Buffer.from(e.event, "utf8"), Buffer.from(":"), payload);
  if (toHex(expected) !== e.digest.toLowerCase()) throw new EvidenceError(`"${name}" event digest does not match its payload`);
  return payload;
}

/** The 64 bytes a dstack-hosted Umbra enclave puts in its quote's report data. */
export function tdxReportData(
  issuerKeySource: IssuerKeySource,
  issuerKeyHex: string,
  encryptionKeyHex: string,
  workloadTag: string,
  paramsCommitmentHex: string,
): Buffer {
  return createHash("sha512")
    .update(TDX_REPORT_DATA_DOMAIN)
    .update(Buffer.from([KEY_SOURCE_BYTE[issuerKeySource]]))
    .update(fromHex(issuerKeyHex, 32))
    .update(fromHex(encryptionKeyHex, 32))
    .update(tagBytes(workloadTag))
    .update(fromHex(paramsCommitmentHex, 32))
    .digest();
}

/**
 * Umbra measurement of a workload on a dstack confidential VM:
 *
 *   sha256("umbra.measurement.tdx.v1" || mrtd || rtmr0 || rtmr1 || rtmr2
 *          || compose_hash || key_source || issuer_key
 *          || u32(len(tag)) || tag || params_commitment)
 *
 * MRTD and RTMR0-2 identify the virtual firmware, kernel and OS image as
 * booted with this VM shape. `compose_hash` (taken from the RTMR3 event log)
 * identifies the application. RTMR3 itself is not hashed in, because it also
 * covers the per-instance id. The issuer key is part of the measurement
 * because the registry maps a measurement to exactly one issuer key.
 */
export function tdxMeasurement(
  registers: TdxRegisters,
  composeHash: Uint8Array,
  issuerKeySource: IssuerKeySource,
  issuerKeyHex: string,
  workloadTag: string,
  paramsCommitmentHex: string,
): Buffer {
  if (composeHash.length !== 32) throw new EvidenceError("compose hash must be 32 bytes");
  return sha256(
    TDX_MEASUREMENT_DOMAIN,
    fromHex(registers.mrtd, 48),
    fromHex(registers.rtmr0, 48),
    fromHex(registers.rtmr1, 48),
    fromHex(registers.rtmr2, 48),
    composeHash,
    Buffer.from([KEY_SOURCE_BYTE[issuerKeySource]]),
    fromHex(issuerKeyHex, 32),
    tagBytes(workloadTag),
    fromHex(paramsCommitmentHex, 32),
  );
}

export interface TdxEvidenceCheck {
  registers: TdxRegisters;
  /** Hex, 32 bytes. */
  composeHash: string;
  /** Hex dstack app id from the event log. */
  appId: string;
  /** Hex, 32 bytes: the measurement the evidence supports. */
  measurement: string;
}

/**
 * Check everything about TDX evidence that needs no Intel collateral: the
 * report data binds the keys, the event log replays to the quoted registers,
 * and the registers and compose hash give `expected.measurement`.
 *
 * On its own this proves nothing: a quote is only worth something once its
 * signature chain has been verified against Intel's root (`verifyTdxQuote` in
 * the relay). Call both.
 */
export function checkTdxEvidence(
  expected: { workloadTag: string; measurement: string; issuerKey: string; encryptionKey: string },
  evidence: TdxDstackEvidence,
): TdxEvidenceCheck {
  const registers = parseTdxQuote(evidence.quote);
  const reportData = tdxReportData(
    evidence.issuerKeySource,
    expected.issuerKey,
    expected.encryptionKey,
    expected.workloadTag,
    evidence.paramsCommitment,
  );
  if (toHex(reportData) !== registers.reportData) {
    throw new EvidenceError("the quote's report data does not bind this issuer key, encryption key and workload");
  }
  const replayed = replayRtmrs(evidence.eventLog);
  const quoted = [registers.rtmr0, registers.rtmr1, registers.rtmr2, registers.rtmr3];
  replayed.forEach((mr, i) => {
    if (mr !== quoted[i]) throw new EvidenceError(`the event log does not replay to the quoted RTMR${i}`);
  });
  const composeHash = dstackAppEvent(evidence.eventLog, "compose-hash");
  const measurement = toHex(
    tdxMeasurement(registers, composeHash, evidence.issuerKeySource, expected.issuerKey, expected.workloadTag, evidence.paramsCommitment),
  );
  if (measurement !== expected.measurement.toLowerCase()) {
    throw new EvidenceError("the evidence does not support the claimed measurement");
  }
  return { registers, composeHash: toHex(composeHash), appId: toHex(dstackAppEvent(evidence.eventLog, "app-id")), measurement };
}

// ---------------------------------------------------------------------------
// Acurast processors
// ---------------------------------------------------------------------------

/**
 * Umbra measurement of a workload in an Acurast deployment on one processor:
 *
 *   sha256("umbra.measurement.acurast.v1" || u32(len) || script_hash
 *          || u32(len) || origin_kind || u32(len) || origin_source || u32(len) || job_id
 *          || u32(len) || processor || issuer_key
 *          || u32(len(tag)) || tag || params_commitment)
 */
export function acurastMeasurement(
  evidence: Pick<AcurastEvidence, "deployment" | "processor" | "scriptHash">,
  issuerKeyHex: string,
  workloadTag: string,
  paramsCommitmentHex: string,
): Buffer {
  const str = (s: string): Buffer => tagBytes(s);
  return sha256(
    ACURAST_MEASUREMENT_DOMAIN,
    str(evidence.scriptHash),
    str(evidence.deployment.origin.kind),
    str(evidence.deployment.origin.source),
    str(evidence.deployment.id),
    str(evidence.processor),
    fromHex(issuerKeyHex, 32),
    tagBytes(workloadTag),
    fromHex(paramsCommitmentHex, 32),
  );
}
