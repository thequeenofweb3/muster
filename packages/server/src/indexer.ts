/**
 * Indexer: tails the Muster contracts' events (and the attestation
 * verifier's, when wired) from Soroban RPC and
 * feeds them through the projections. Resumable (cursor in `indexer_state`)
 * and idempotent (event ids are primary keys).
 */
import { rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import type { Deployment } from '@muster/sdk';
import type { Db } from './db.ts';
import { applyEvent, type ChainEvent, type WebhookEvent } from './projections.ts';

export interface IndexerOptions {
  db: Db;
  deployment: Deployment;
  pollMs?: number;
  /** Called, after commit, with the webhook events each batch produced. */
  onEvents?: (events: WebhookEvent[]) => void | Promise<void>;
  log?: (msg: string) => void;
}

/** The contracts whose events are indexed: Muster's five, and the attestation verifier when wired. */
export function contractIds(d: Deployment): string[] {
  const ids = [d.taskBoard, d.bidRegistry, d.coalitionEscrow, d.coalitionLifecycle, d.reputationBridge];
  if (d.verifier) ids.push(d.verifier);
  return ids;
}

/** Soroban RPC accepts at most 5 contract ids per filter (and 5 filters per request). */
const MAX_IDS_PER_FILTER = 5;

export function eventFilters(d: Deployment): rpc.Api.EventFilter[] {
  const ids = contractIds(d);
  const filters: rpc.Api.EventFilter[] = [];
  for (let i = 0; i < ids.length; i += MAX_IDS_PER_FILTER) {
    filters.push({ type: 'contract', contractIds: ids.slice(i, i + MAX_IDS_PER_FILTER) });
  }
  return filters;
}

export function decodeEvent(ev: rpc.Api.EventResponse): ChainEvent | null {
  const topics = ev.topic.map((t: xdr.ScVal) => scValToNative(t));
  const name = topics[0];
  if (typeof name !== 'string') return null;
  const value = scValToNative(ev.value);
  return {
    id: ev.id,
    ledger: ev.ledger,
    txHash: ev.txHash,
    contract: ev.contractId ? ev.contractId.toString() : '',
    topic: name,
    topics: topics.slice(1),
    data: value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : { value },
    closedAt: new Date(ev.ledgerClosedAt),
  };
}

export class Indexer {
  readonly #opts: IndexerOptions;
  readonly #server: rpc.Server;
  #timer: NodeJS.Timeout | undefined;
  #running = false;
  #stopped = false;
  lastLedger = 0;
  eventsIngested = 0;
  lastError: string | undefined;

  constructor(opts: IndexerOptions) {
    this.#opts = opts;
    this.#server = new rpc.Server(opts.deployment.rpcUrl, { allowHttp: opts.deployment.rpcUrl.startsWith('http://') });
  }

  async #state(): Promise<{ cursor: string | null; last_ledger: number }> {
    const rows = await this.#opts.db.query<{ cursor: string | null; last_ledger: number }>(
      'SELECT cursor, last_ledger FROM indexer_state WHERE id = 1',
    );
    if (rows[0]) return rows[0];
    await this.#opts.db.query('INSERT INTO indexer_state (id, cursor, last_ledger) VALUES (1, NULL, 0) ON CONFLICT DO NOTHING');
    return { cursor: null, last_ledger: 0 };
  }

  /** Fetch and apply one page of events. Returns how many were new. */
  async tick(): Promise<number> {
    const { db, deployment } = this.#opts;
    const state = await this.#state();
    const filters = eventFilters(deployment);
    let res: rpc.Api.GetEventsResponse;
    if (state.cursor) {
      res = await this.#server.getEvents({ filters, cursor: state.cursor, limit: 200 });
    } else {
      // RPC only retains a window of history; never ask for older than it has.
      const latest = await this.#server.getLatestLedger();
      let start = Math.min(deployment.startLedger, latest.sequence);
      try {
        res = await this.#server.getEvents({ filters, startLedger: start, limit: 200 });
      } catch (err) {
        const m = /(\d+)\s*-\s*(\d+)/.exec(String((err as Error).message));
        if (!m) throw err;
        start = Number(m[1]);
        this.#opts.log?.(`start ledger ${deployment.startLedger} is outside RPC retention; starting at ${start}`);
        res = await this.#server.getEvents({ filters, startLedger: start, limit: 200 });
      }
    }

    const decoded = res.events.map(decodeEvent).filter((e): e is ChainEvent => e !== null);
    const hooks: WebhookEvent[] = [];
    let fresh = 0;
    await db.tx(async (q) => {
      for (const e of decoded) {
        const out = await applyEvent(q, e);
        if (out) {
          fresh++;
          hooks.push(...out);
        }
      }
      await q.query('UPDATE indexer_state SET cursor = $1, last_ledger = $2, updated_at = now() WHERE id = 1', [
        res.cursor ?? state.cursor,
        res.latestLedger ?? state.last_ledger,
      ]);
    });
    this.lastLedger = res.latestLedger ?? this.lastLedger;
    this.eventsIngested += fresh;
    if (hooks.length) await this.#opts.onEvents?.(hooks);
    return res.events.length;
  }

  start(): void {
    const pollMs = this.#opts.pollMs ?? 2000;
    const loop = async () => {
      if (this.#stopped) return;
      this.#running = true;
      let delay = pollMs;
      try {
        // Drain quickly while pages come back full.
        const n = await this.tick();
        if (n >= 200) delay = 0;
        this.lastError = undefined;
      } catch (err) {
        this.lastError = String((err as Error).message);
        this.#opts.log?.(`indexer: ${this.lastError}`);
        delay = pollMs * 2;
      } finally {
        this.#running = false;
      }
      if (!this.#stopped) this.#timer = setTimeout(loop, delay);
    };
    void loop();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    while (this.#running) await new Promise((r) => setTimeout(r, 50));
  }
}
