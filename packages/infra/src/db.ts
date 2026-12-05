/**
 * Database access shared by the Muster server and the Umbra relay. The SQL is
 * ordinary Postgres. By default it runs on embedded PGlite (Postgres compiled
 * to WASM, in memory or persisted to a directory); give a `postgres://` URL to
 * use a real server instead.
 */
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

export type Row = Record<string, any>;

export interface Queryable {
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  readonly kind: "pglite" | "postgres";
  /** Run `fn` in one transaction; rolls back if it throws. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface OpenDbOptions {
  /** postgres:// URL. When absent, PGlite is used. */
  url?: string;
  /** PGlite data directory; omit for an in-memory database. */
  dataDir?: string;
  /** Statements run in order on every open. Write them idempotently (`IF NOT EXISTS`). */
  schema?: readonly string[];
  /** Connection pool size for Postgres. Default 10 (the `pg` default). */
  maxConnections?: number;
}

export async function openDb(opts: OpenDbOptions = {}): Promise<Db> {
  const db = opts.url ? openPostgres(opts.url, opts.maxConnections ?? 10) : await openPglite(opts.dataDir);
  // One statement at a time, so the same path works with drivers that reject
  // multi-statement prepared queries.
  for (const statement of opts.schema ?? []) await db.query(statement);
  return db;
}

async function openPglite(dataDir?: string): Promise<Db> {
  const lite = await PGlite.create(dataDir);
  // PGlite is single-connection: serialise transactions against plain queries.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };
  return {
    kind: "pglite",
    query: <T extends Row>(sql: string, params: unknown[] = []) =>
      serial(async () => (await lite.query<T>(sql, params)).rows),
    tx: <T>(fn: (q: Queryable) => Promise<T>) =>
      serial(
        () =>
          lite.transaction(async (t) =>
            fn({ query: async <R extends Row>(sql: string, params: unknown[] = []) => (await t.query<R>(sql, params)).rows }),
          ) as Promise<T>,
      ),
    close: () => lite.close(),
  };
}

function openPostgres(url: string, max: number): Db {
  const pool = new pg.Pool({ connectionString: url, max });
  return {
    kind: "postgres",
    query: async <T extends Row>(sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as T[],
    tx: async <T>(fn: (q: Queryable) => Promise<T>) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn({
          query: async <R extends Row>(sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows as R[],
        });
        await client.query("COMMIT");
        return out;
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/** Split a SQL script into statements, dropping `--` comments. No `;` inside literals. */
export function splitStatements(sql: string): string[] {
  return sql
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Normalise a bytea column (Buffer from pg, Uint8Array from PGlite) to hex. */
export function hexOf(value: unknown): string {
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  throw new Error("expected a bytea value");
}

export function hexOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : hexOf(value);
}

/** Normalise a timestamptz column (Date from both drivers, or a string) to an ISO string. */
export function isoOf(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return new Date(value).toISOString();
  throw new Error("expected a timestamp value");
}

export function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : isoOf(value);
}
