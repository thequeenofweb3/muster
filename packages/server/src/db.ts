/**
 * The server's database: the shared infra layer (PGlite by default, Postgres
 * when `url` is set) opened with the server's schema.
 */
import { openDb as openShared, type Db } from '@muster/infra/db';
import { SCHEMA } from './schema.ts';

export type { Db, Queryable, Row } from '@muster/infra/db';

export interface DbOptions {
  /** postgres:// URL. When absent, PGlite is used. */
  url?: string;
  /** PGlite data directory; omit for an in-memory database. */
  dataDir?: string;
}

export function openDb(opts: DbOptions = {}): Promise<Db> {
  return openShared({ url: opts.url, dataDir: opts.dataDir, schema: SCHEMA, maxConnections: 5 });
}
