/** `pnpm server`: run the indexer + API from environment configuration. */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadDeployment } from '@muster/sdk';
import { startService } from './index.ts';

/** Minimal .env loader (KEY=VALUE lines); real environment variables win. */
function loadEnv(path = '.env'): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!.replace(/^["']|["']$/g, '');
  }
}

loadEnv();
const need = (key: string): string => {
  const v = process.env[key];
  if (!v) {
    console.error(`${key} is not set. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  return v;
};

const port = Number(process.env.PORT ?? 4310);
if (!(port >= 4300 && port <= 4399)) console.warn(`[muster-api] port ${port} is outside the project's 4300-4399 range`);

const service = await startService({
  deployment: loadDeployment(),
  port,
  host: process.env.HOST ?? '127.0.0.1',
  databaseUrl: process.env.DATABASE_URL || undefined,
  dataDir: process.env.DATABASE_URL ? undefined : resolve(process.env.PGLITE_DIR ?? '.muster/pgdata'),
  authSecret: need('MUSTER_AUTH_SECRET'),
  jwtSecret: need('MUSTER_JWT_SECRET'),
  homeDomain: process.env.MUSTER_HOME_DOMAIN?.split(',').map((s) => s.trim()).filter(Boolean),
  webAuthDomain: process.env.MUSTER_WEB_AUTH_DOMAIN || undefined,
  webAuthEndpoint: process.env.MUSTER_WEB_AUTH_ENDPOINT || undefined,
  sep10Threshold: (process.env.MUSTER_SEP10_THRESHOLD as 'low' | 'med' | 'high' | undefined) || undefined,
  indexerPollMs: Number(process.env.INDEXER_POLL_MS ?? 2000),
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    void service.close().then(() => process.exit(0));
  });
}
