/**
 * Database access. The schema is ordinary Postgres SQL. By default it runs on
 * embedded PGlite (Postgres compiled to WASM, persisted to a local
 * directory); set `DATABASE_URL` to use a real Postgres server instead.
 */
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { SCHEMA } from './schema.ts';

export type Row = Record<string, any>;

export interface Queryable {
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  readonly kind: 'pglite' | 'postgres';
  /** Run `fn` in one transaction; rolls back if it throws. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface DbOptions {
  /** postgres:// URL. When absent, PGlite is used. */
  url?: string;
  /** PGlite data directory; omit for an in-memory database. */
  dataDir?: string;
}

export async function openDb(opts: DbOptions = {}): Promise<Db> {
  const db = opts.url ? await openPostgres(opts.url) : await openPglite(opts.dataDir);
  for (const statement of SCHEMA) await db.query(statement);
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
    kind: 'pglite',
    query: <T extends Row>(sql: string, params: unknown[] = []) =>
      serial(async () => (await lite.query<T>(sql, params)).rows),
    tx: <T>(fn: (q: Queryable) => Promise<T>) =>
      serial(() =>
        lite.transaction(async (t) =>
          fn({ query: async <R extends Row>(sql: string, params: unknown[] = []) => (await t.query<R>(sql, params)).rows }),
        ) as Promise<T>,
      ),
    close: () => lite.close(),
  };
}

async function openPostgres(url: string): Promise<Db> {
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  return {
    kind: 'postgres',
    query: async <T extends Row>(sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as T[],
    tx: async <T>(fn: (q: Queryable) => Promise<T>) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn({
          query: async <R extends Row>(sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows as R[],
        });
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}
