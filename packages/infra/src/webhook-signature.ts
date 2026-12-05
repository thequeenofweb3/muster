/**
 * The one webhook signature format for every service in this repository:
 *
 *   <prefix>-signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
 *
 * The timestamp travels inside the signed header, so a receiver needs one
 * header and the raw body. The Muster server used to send
 * `sha256=<hex HMAC(secret, "<t>.<body>")>` with the timestamp in a separate
 * header; `verifyLegacySignature` still accepts that for one release.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const DEFAULT_TOLERANCE_S = 300;

const mac = (secret: string, timestamp: number, body: string): Buffer =>
  createHmac("sha256", secret).update(`${timestamp}.${body}`).digest();

/** `t=<timestamp>,v1=<hex mac>` */
export function signWebhook(secret: string, body: string, timestamp: number): string {
  return `t=${timestamp},v1=${mac(secret, timestamp, body).toString("hex")}`;
}

/** Parse `t=...,v1=...`; null if malformed. */
export function parseSignatureHeader(header: string): { t: number; v1: string } | null {
  const parts = new Map(
    header.split(",").map((kv) => {
      const i = kv.indexOf("=");
      return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()] as const;
    }),
  );
  const t = Number(parts.get("t"));
  const v1 = parts.get("v1");
  if (!Number.isSafeInteger(t) || !v1 || !/^[0-9a-f]{64}$/.test(v1)) return null;
  return { t, v1 };
}

/** Verify a `t=...,v1=...` header against the raw request body. */
export function verifyWebhookSignature(
  secret: string,
  body: string,
  header: string | undefined,
  toleranceS = DEFAULT_TOLERANCE_S,
  now: number = Math.floor(Date.now() / 1000),
): boolean {
  if (!header) return false;
  const parsed = parseSignatureHeader(header);
  if (!parsed || Math.abs(now - parsed.t) > toleranceS) return false;
  return timingSafeEqual(mac(secret, parsed.t, body), Buffer.from(parsed.v1, "hex"));
}

/** The previous Muster format, `sha256=<hex mac>`, with the timestamp in its own header. */
export function signLegacy(secret: string, timestamp: number, body: string): string {
  return `sha256=${mac(secret, timestamp, body).toString("hex")}`;
}

/** Verify the previous Muster format. Accepted for one release, then removed. */
export function verifyLegacySignature(
  secret: string,
  timestamp: string | number,
  body: string,
  signature: string,
  toleranceS = DEFAULT_TOLERANCE_S,
  now: number = Date.now() / 1000,
): boolean {
  const t = Number(timestamp);
  if (!Number.isFinite(t) || Math.abs(now - t) > toleranceS) return false;
  const expected = Buffer.from(signLegacy(secret, t, body));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
