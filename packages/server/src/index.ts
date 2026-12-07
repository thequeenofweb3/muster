/** Assemble the indexer, the webhook dispatcher and the HTTP API into one service. */
import type { Server } from 'node:http';
import { Keypair, StellarToml } from '@stellar/stellar-sdk';
import { Muster, type Deployment } from '@muster/sdk';
import { buildRouter } from './api.ts';
import { Auth } from './auth.ts';
import { openDb, type Db } from './db.ts';
import { Indexer } from './indexer.ts';
import { Webhooks } from './webhooks.ts';

export * from './auth.ts';
export * from './db.ts';
export * from './indexer.ts';
export * from './projections.ts';
export * from './read-model.ts';
export * from './webhooks.ts';
export { buildRouter } from './api.ts';

export interface ServiceOptions {
  deployment: Deployment;
  port: number;
  host?: string;
  /** postgres:// URL; PGlite is used when absent. */
  databaseUrl?: string;
  /** PGlite data directory (in-memory when absent). */
  dataDir?: string;
  /** Secret key (S...) of the SEP-10 challenge-signing account. */
  authSecret: string;
  jwtSecret: string;
  /** SEP-10 home domain(s) tokens are issued for (default `muster.localhost`). */
  homeDomain?: string | string[];
  /** Public domain of this service; default `host:port`. */
  webAuthDomain?: string;
  /** Public URL of the SEP-10 endpoint; default `http://host:port/auth`. */
  webAuthEndpoint?: string;
  /** Account threshold a SEP-10 signature set must reach (default `med`). */
  sep10Threshold?: 'low' | 'med' | 'high';
  indexerPollMs?: number;
  /** Set false to serve the API without tailing the chain (tests). */
  runIndexer?: boolean;
  log?: (msg: string) => void;
}

export interface Service {
  url: string;
  db: Db;
  indexer: Indexer;
  webhooks: Webhooks;
  server: Server;
  close(): Promise<void>;
}

export async function startService(opts: ServiceOptions): Promise<Service> {
  const log = opts.log ?? ((m: string) => console.log(`[muster-api] ${m}`));
  const host = opts.host ?? '127.0.0.1';
  const db = await openDb({ url: opts.databaseUrl, dataDir: opts.dataDir });
  const muster = new Muster(opts.deployment);
  const webhooks = new Webhooks(db, log);
  const indexer = new Indexer({
    db,
    deployment: opts.deployment,
    pollMs: opts.indexerPollMs,
    onEvents: (events) => webhooks.enqueue(events),
    log,
  });
  const auth = new Auth({
    serverKey: Keypair.fromSecret(opts.authSecret),
    networkPassphrase: opts.deployment.networkPassphrase,
    homeDomains: [opts.homeDomain ?? 'muster.localhost'].flat(),
    webAuthDomain: opts.webAuthDomain ?? `${host}:${opts.port}`,
    webAuthEndpoint: opts.webAuthEndpoint ?? `http://${host}:${opts.port}/auth`,
    jwtSecret: opts.jwtSecret,
    threshold: opts.sep10Threshold,
    // The account's real signers and thresholds, straight from the ledger.
    loadSigners: (account) => muster.chain.accountSigners(account),
    loadClientDomainKey: async (domain) => {
      const toml = await StellarToml.Resolver.resolve(domain, { timeout: 10_000 });
      if (!toml.SIGNING_KEY) throw new Error('its stellar.toml has no SIGNING_KEY');
      return toml.SIGNING_KEY;
    },
  });
  const router = buildRouter({ db, deployment: opts.deployment, muster, auth, webhooks, indexer });
  const server = await router.listen(opts.port, host);
  if (opts.runIndexer !== false) indexer.start();
  webhooks.start();
  const url = `http://${host}:${opts.port}`;
  log(`listening on ${url} (${db.kind}, network ${opts.deployment.network})`);
  return {
    url,
    db,
    indexer,
    webhooks,
    server,
    async close() {
      await indexer.stop();
      await webhooks.stop();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await db.close();
    },
  };
}
