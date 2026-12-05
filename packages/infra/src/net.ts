import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";

/**
 * Node tries each resolved address for only 250 ms by default before moving
 * on. On a slow link that aborts every attempt and surfaces as "fetch failed".
 * Call once at process start.
 */
export function tuneNetworking(attemptTimeoutMs = Number(process.env.UMBRA_CONNECT_ATTEMPT_MS ?? "8000")): void {
  setDefaultAutoSelectFamilyAttemptTimeout(attemptTimeoutMs);
}

const TRANSIENT = /fetch failed|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|network|timed? ?out|\b50[234]\b/i;

export function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const cause = (err as { cause?: unknown }).cause;
  return TRANSIENT.test(err.message) || (cause instanceof Error && TRANSIENT.test(`${cause.message} ${(cause as { code?: string }).code ?? ""}`));
}

/** Retry an idempotent network call on transient failures, with backoff. */
export async function withRetry<T>(fn: () => Promise<T>, delaysMs: number[] = [1000, 2000, 4000, 8000, 15000]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const delay = delaysMs[attempt];
      if (delay === undefined || !isTransientNetworkError(err)) throw err;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}
