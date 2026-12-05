/**
 * The relay's database: the shared infra layer (PGlite by default, Postgres
 * when `databaseUrl` is set) opened with the relay's schema.
 */
import { openDb as openShared, splitStatements, type Db } from "@muster/infra/db";
import { SCHEMA_SQL } from "./schema.ts";

export type { Db, Row } from "@muster/infra/db";
export { hexOf, hexOrNull, isoOf, isoOrNull, splitStatements } from "@muster/infra/db";

export interface DbOptions {
  /** Connection string for a real Postgres server. Takes precedence. */
  databaseUrl?: string;
  /** Directory for the embedded PGlite database. Omit for an in-memory database. */
  pgliteDir?: string;
}

export function openDb(options: DbOptions): Promise<Db> {
  return openShared({ url: options.databaseUrl, dataDir: options.pgliteDir, schema: splitStatements(SCHEMA_SQL) });
}
