import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Db } from "./db.ts";

export const WEBHOOK_EVENTS = [
  "attestation.verified",
  "attestation.rejected",
  "measurement.revoked",
  "incident.opened",
  "incident.closed",
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENTS)[number];

export interface WebhookEvent {
  id: string;
  type: WebhookEventType;
  created_at: string;
  data: Record<string, unknown>;
}

export const SIGNATURE_HEADER = "x-umbra-signature";

/** `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>` */
export function signWebhook(secret: string, body: string, timestamp: number): string {
  const mac = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

/** Verify a signature header against the raw request body. */
export function verifyWebhookSignature(
  secret: string,
  body: string,
  header: string | undefined,
  toleranceS = 300,
  now: number = Math.floor(Date.now() / 1000),
): boolean {
  if (!header) return false;
  const parts = new Map(
    header.split(",").map((kv) => {
      const i = kv.indexOf("=");
      return [kv.slice(0, i), kv.slice(i + 1)] as const;
    }),
  );
  const t = Number(parts.get("t"));
  const v1 = parts.get("v1");
  if (!Number.isSafeInteger(t) || !v1 || !/^[0-9a-f]{64}$/.test(v1)) return false;
  if (Math.abs(now - t) > toleranceS) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest();
  return timingSafeEqual(expected, Buffer.from(v1, "hex"));
}

interface Endpoint {
  id: string;
  url: string;
  secret: string;
  events: string[];
}

export interface WebhookDispatcherOptions {
  retryDelaysMs?: number[];
  timeoutMs?: number;
  log?: (msg: string) => void;
}

/** Persists and delivers HMAC-signed webhook events with bounded retries. */
export class WebhookDispatcher {
  private readonly db: Db;
  private readonly retryDelaysMs: number[];
  private readonly timeoutMs: number;
  private readonly log: (msg: string) => void;
  private readonly inFlight = new Set<Promise<void>>();

  constructor(db: Db, options: WebhookDispatcherOptions = {}) {
    this.db = db;
    this.retryDelaysMs = options.retryDelaysMs ?? [500, 2_000, 8_000];
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.log = options.log ?? (() => undefined);
  }

  async registerEndpoint(url: string, secret: string, events: readonly string[] = WEBHOOK_EVENTS): Promise<string> {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("webhook url must be http(s)");
    if (secret.length < 16) throw new Error("webhook secret must be at least 16 characters");
    for (const e of events) {
      if (!(WEBHOOK_EVENTS as readonly string[]).includes(e)) throw new Error(`unknown webhook event: ${e}`);
    }
    const rows = await this.db.query<{ id: string }>(
      `INSERT INTO webhook_endpoint (id, url, secret, events) VALUES ($1, $2, $3, $4)
       ON CONFLICT (url) DO UPDATE SET secret = EXCLUDED.secret, events = EXCLUDED.events
       RETURNING id`,
      [randomUUID(), url, secret, [...events]],
    );
    return (rows[0] as { id: string }).id;
  }

  /** Queue `type` for every subscribed endpoint. Delivery happens in the background. */
  async emit(type: WebhookEventType, data: Record<string, unknown>): Promise<WebhookEvent> {
    const event: WebhookEvent = { id: randomUUID(), type, created_at: new Date().toISOString(), data };
    const endpoints = await this.db.query<Endpoint & Record<string, unknown>>(
      "SELECT id, url, secret, events FROM webhook_endpoint",
    );
    for (const endpoint of endpoints) {
      if (!endpoint.events.includes(type)) continue;
      const deliveryId = randomUUID();
      await this.db.query(
        `INSERT INTO relay_webhook_delivery (id, endpoint_id, event_id, event_type, payload)
         VALUES ($1, $2, $3, $4, $5)`,
        [deliveryId, endpoint.id, event.id, type, JSON.stringify(event)],
      );
      const task = this.deliver(deliveryId, endpoint, event).finally(() => this.inFlight.delete(task));
      this.inFlight.add(task);
    }
    return event;
  }

  /** Wait for every delivery started so far to finish (success or exhausted retries). */
  async drain(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  private async deliver(deliveryId: string, endpoint: Endpoint, event: WebhookEvent): Promise<void> {
    const body = JSON.stringify(event);
    for (let attempt = 0; attempt <= this.retryDelaysMs.length; attempt++) {
      let status: number | null = null;
      let error: string | null = null;
      try {
        const res = await fetch(endpoint.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-umbra-event": event.type,
            "x-umbra-delivery": deliveryId,
            [SIGNATURE_HEADER]: signWebhook(endpoint.secret, body, Math.floor(Date.now() / 1000)),
          },
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        status = res.status;
        if (!res.ok) error = `endpoint returned ${res.status}`;
      } catch (err) {
        error = (err as Error).message;
      }
      const ok = error === null;
      await this.db.query(
        `UPDATE relay_webhook_delivery
            SET attempts = attempts + 1, last_status = $2, last_error = $3,
                delivered_at = CASE WHEN $4 THEN now() ELSE delivered_at END
          WHERE id = $1`,
        [deliveryId, status, error, ok],
      );
      if (ok) return;
      const delay = this.retryDelaysMs[attempt];
      if (delay === undefined) {
        this.log(`webhook ${event.type} to ${endpoint.url} failed permanently: ${error}`);
        return;
      }
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}
