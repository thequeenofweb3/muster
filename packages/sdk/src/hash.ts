/** Content addressing shared by specs, artifacts and Shapley declarations. */
import { createHash } from 'node:crypto';

/** Deterministic JSON: object keys sorted, no whitespace, bigint as string. */
export function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (typeof v === 'bigint') return v.toString();
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.keys(v as object)
          .sort()
          .map((k) => [k, norm((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return JSON.stringify(norm(value));
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** sha256 of the canonical JSON of `value`, hex. */
export function hashJson(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}
