import { SCHEMA_SQL } from "./schema.ts";

export type Row = Record<string, unknown>;

/** Minimal query surface shared by `pg` and PGlite. */
export interface Db {
  readonly kind: "postgres" | "pglite";
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  close(): Promise<void>;
}

export interface DbOptions {
  /** Connection string for a real Postgres server. Takes precedence. */
  databaseUrl?: string;
  /** Directory for the embedded PGlite database. Omit for an in-memory database. */
  pgliteDir?: string;
}

export async function openDb(options: DbOptions): Promise<Db> {
  const db = options.databaseUrl
    ? await openPostgres(options.databaseUrl)
    : await openPglite(options.pgliteDir);
  await migrate(db);
  return db;
}

async function openPostgres(url: string): Promise<Db> {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: url });
  return {
    kind: "postgres",
    async query<T extends Row>(sql: string, params: unknown[] = []): Promise<T[]> {
      const res = await pool.query(sql, params);
      return res.rows as T[];
    },
    close: () => pool.end(),
  };
}

async function openPglite(dir?: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const lite = dir ? new PGlite(dir) : new PGlite();
  await lite.waitReady;
  return {
    kind: "pglite",
    async query<T extends Row>(sql: string, params: unknown[] = []): Promise<T[]> {
      const res = await lite.query(sql, params);
      return res.rows as T[];
    },
    close: () => lite.close(),
  };
}

async function migrate(db: Db): Promise<void> {
  // Statements are executed one at a time so the same code path works with
  // drivers that reject multi-statement prepared queries.
  for (const statement of splitStatements(SCHEMA_SQL)) {
    await db.query(statement);
  }
}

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

/** Normalise a timestamptz column to an ISO string. */
export function isoOf(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return new Date(value).toISOString();
  throw new Error("expected a timestamp value");
}

export function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : isoOf(value);
}
