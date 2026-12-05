/**
 * Webhooks: HMAC-signed, at-least-once delivery of the six PRD §9 event types.
 *
 * Every delivery is a JSON POST carrying
 *   X-Muster-Event:      the event type
 *   X-Muster-Delivery:   delivery id (stable across retries: use it to dedupe)
 *   X-Muster-Timestamp:  unix seconds at signing time
 *   X-Muster-Signature:  sha256=<hex HMAC-SHA256(secret, `${timestamp}.${body}`)>
 * Failed deliveries are retried with exponential backoff, then marked failed.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Db } from './db.ts';
import { WEBHOOK_EVENT_TYPES, type WebhookEvent, type WebhookEventType } from './projections.ts';

export const MAX_ATTEMPTS = 6;

export function sign(secret: string, timestamp: number, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/** Receiver-side check, exported so integrators (and the tests) share one implementation. */
export function verifySignature(secret: string, timestamp: string | number, body: string, signature: string, toleranceSecs = 300): boolean {
  const t = Number(timestamp);
  if (!Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > toleranceSecs) return false;
  const expected = Buffer.from(sign(secret, t, body));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export class Webhooks {
  readonly #db: Db;
  readonly #log: (msg: string) => void;
  #timer: NodeJS.Timeout | undefined;
  #busy = false;
  #stopped = false;

  constructor(db: Db, log: (msg: string) => void = () => {}) {
    this.#db = db;
    this.#log = log;
  }

  async register(owner: string, url: string, events?: string[]): Promise<{ id: string; secret: string; events: string[] }> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('url is not a valid URL');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('url must be http(s)');
    const wanted = events?.length ? events : WEBHOOK_EVENT_TYPES;
    const unknown = wanted.filter((e) => !WEBHOOK_EVENT_TYPES.includes(e as WebhookEventType));
    if (unknown.length) throw new Error(`unknown event type(s): ${unknown.join(', ')}`);
    const id = randomUUID();
    const secret = `whsec_${randomBytes(24).toString('hex')}`;
    await this.#db.query('INSERT INTO webhook (id, owner_account, url, secret, events) VALUES ($1,$2,$3,$4,$5)', [
      id,
      owner,
      url,
      secret,
      wanted,
    ]);
    return { id, secret, events: [...wanted] };
  }

  list(owner: string) {
    return this.#db.query('SELECT id, url, events, active, created_at FROM webhook WHERE owner_account = $1 ORDER BY created_at', [owner]);
  }

  async remove(owner: string, id: string): Promise<boolean> {
    const rows = await this.#db.query('UPDATE webhook SET active = false WHERE id = $1 AND owner_account = $2 RETURNING id', [id, owner]);
    return rows.length > 0;
  }

  /** Queue deliveries of `events` to every active subscription that wants them. */
  async enqueue(events: WebhookEvent[]): Promise<void> {
    if (!events.length) return;
    const hooks = await this.#db.query<{ id: string; events: string[] }>('SELECT id, events FROM webhook WHERE active');
    for (const ev of events) {
      for (const h of hooks) {
        if (!h.events.includes(ev.type)) continue;
        await this.#db.query(
          `INSERT INTO webhook_delivery (id, webhook_id, event_type, payload, status) VALUES ($1,$2,$3,$4,'pending')`,
          [randomUUID(), h.id, ev.type, JSON.stringify(ev.payload)],
        );
      }
    }
    void this.flush();
  }

  /** Attempt every due delivery once. */
  async flush(): Promise<void> {
    if (this.#busy || this.#stopped) return;
    this.#busy = true;
    try {
      const due = await this.#db.query<{
        id: string;
        event_type: string;
        payload: unknown;
        attempts: number;
        url: string;
        secret: string;
      }>(
        `SELECT d.id, d.event_type, d.payload, d.attempts, w.url, w.secret
         FROM webhook_delivery d JOIN webhook w ON w.id = d.webhook_id
         WHERE d.status = 'pending' AND d.next_attempt_at <= now() ORDER BY d.created_at LIMIT 50`,
      );
      for (const d of due) {
        const body = JSON.stringify({ id: d.id, type: d.event_type, data: d.payload });
        const timestamp = Math.floor(Date.now() / 1000);
        let error: string | undefined;
        try {
          const res = await fetch(d.url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'user-agent': 'muster-webhooks/1',
              'x-muster-event': d.event_type,
              'x-muster-delivery': d.id,
              'x-muster-timestamp': String(timestamp),
              'x-muster-signature': sign(d.secret, timestamp, body),
            },
            body,
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) error = `HTTP ${res.status}`;
        } catch (err) {
          error = String((err as Error).message);
        }
        const attempts = d.attempts + 1;
        if (!error) {
          await this.#db.query(`UPDATE webhook_delivery SET status = 'delivered', attempts = $2, delivered_at = now(), last_error = NULL WHERE id = $1`, [d.id, attempts]);
        } else if (attempts >= MAX_ATTEMPTS) {
          await this.#db.query(`UPDATE webhook_delivery SET status = 'failed', attempts = $2, last_error = $3 WHERE id = $1`, [d.id, attempts, error]);
          this.#log(`webhook delivery ${d.id} failed permanently: ${error}`);
        } else {
          const backoffSecs = Math.min(2 ** attempts, 300);
          await this.#db.query(
            `UPDATE webhook_delivery SET attempts = $2, last_error = $3, next_attempt_at = now() + ($4 || ' seconds')::interval WHERE id = $1`,
            [d.id, attempts, error, String(backoffSecs)],
          );
        }
      }
    } finally {
      this.#busy = false;
    }
  }

  start(intervalMs = 2000): void {
    this.#timer = setInterval(() => void this.flush().catch((e) => this.#log(`webhooks: ${e.message}`)), intervalMs);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    while (this.#busy) await new Promise((r) => setTimeout(r, 50));
  }
}
