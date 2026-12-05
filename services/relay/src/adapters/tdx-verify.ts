/**
 * Cryptographic verification of an Intel TDX quote (DCAP), using Phala's
 * pure-JavaScript `@phala/dcap-qvl`.
 *
 * `verify` checks the quote's ECDSA signature, the quoting enclave report,
 * the PCK certificate chain up to Intel's SGX root CA (pinned inside the
 * library), certificate revocation lists, and the platform's TCB level
 * against Intel's signed TCB info. The collateral (TCB info, QE identity,
 * CRLs) is fetched from a PCCS; it is signed by Intel, so the PCCS is not
 * trusted for integrity, only for availability and freshness.
 */
import { createRequire } from "node:module";
import { EvidenceError, fromHex } from "@umbra/protocol";

// The library is CommonJS without an ESM entry point.
const dcap = createRequire(import.meta.url)("@phala/dcap-qvl") as typeof import("@phala/dcap-qvl");

export const DEFAULT_PCCS_URL: string = dcap.PHALA_PCCS_URL;
/** TCB statuses accepted unless configured otherwise: fully patched platforms only. */
export const DEFAULT_ACCEPTED_TCB = ["UpToDate"];

export interface TdxQuoteVerdict {
  /** Intel's assessment of the platform's patch level, e.g. "UpToDate" or "OutOfDate". */
  tcbStatus: string;
  /** Intel security advisories that apply to the platform at this TCB level. */
  advisoryIds: string[];
}

export interface TdxVerifyOptions {
  /** PCCS to fetch collateral from. Defaults to Phala's. */
  pccsUrl?: string;
  acceptedTcb?: string[];
  /** Verification time in unix seconds, and pre-fetched collateral. For tests with recorded quotes. */
  now?: number;
  collateral?: unknown;
}

/**
 * Verify a TDX quote's signature chain and TCB status. Throws `EvidenceError`
 * if the quote does not verify or the platform's TCB status is not accepted.
 * Debug-mode TDs are rejected by the library.
 */
export async function verifyTdxQuote(quoteHex: string, options: TdxVerifyOptions = {}): Promise<TdxQuoteVerdict> {
  const quote = fromHex(quoteHex);
  let report;
  try {
    const collateral = options.collateral ?? (await dcap.getCollateral(options.pccsUrl || DEFAULT_PCCS_URL, quote));
    report = dcap.verify(quote, collateral as Parameters<typeof dcap.verify>[1], options.now ?? Math.floor(Date.now() / 1000));
  } catch (err) {
    throw new EvidenceError(`TDX quote verification failed: ${(err as Error).message ?? String(err)}`);
  }
  if (report.report.type === "sgx") throw new EvidenceError("the quote is an SGX quote, not a TDX quote");
  const verdict = { tcbStatus: report.status, advisoryIds: [...report.advisory_ids] };
  const accepted = options.acceptedTcb ?? DEFAULT_ACCEPTED_TCB;
  if (!accepted.includes(verdict.tcbStatus)) {
    throw new EvidenceError(
      `TDX platform TCB status "${verdict.tcbStatus}" is not accepted (advisories: ${verdict.advisoryIds.join(", ") || "none"})`,
    );
  }
  return verdict;
}
