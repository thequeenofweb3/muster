import { Keypair } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { adaptersFromSpec } from "./adapters/index.ts";
import { Chain, VerifierClient } from "./chain.ts";
import type { RelayConfig } from "./config.ts";
import { openDb, type Db } from "./db.ts";
import { buildServer } from "./server.ts";
import { RelayService } from "./service.ts";
import { WebhookDispatcher } from "./webhooks.ts";

export interface RelayApp {
  server: FastifyInstance;
  service: RelayService;
  webhooks: WebhookDispatcher;
  db: Db;
  url: string;
  close(): Promise<void>;
}

/** Wire up and start a relay from configuration. */
export async function startRelay(config: RelayConfig, log: (msg: string) => void = console.log): Promise<RelayApp> {
  const db = await openDb({ databaseUrl: config.databaseUrl, pgliteDir: config.pgliteDir });
  const relay = Keypair.fromSecret(config.relaySecret);
  const chain = new Chain({ rpcUrl: config.rpcUrl, networkPassphrase: config.networkPassphrase });
  const verifier = new VerifierClient(chain, config.verifierId, relay.publicKey());
  const adapters = adaptersFromSpec(config.enclaves);
  const webhooks = new WebhookDispatcher(db, { log });
  if (config.webhookUrl && config.webhookSecret) {
    await webhooks.registerEndpoint(config.webhookUrl, config.webhookSecret);
  }

  const service = new RelayService({
    db,
    verifier,
    adapters,
    webhooks,
    keys: {
      relay,
      admin: config.adminSecret ? Keypair.fromSecret(config.adminSecret) : undefined,
      pauser: config.pauserSecret ? Keypair.fromSecret(config.pauserSecret) : undefined,
    },
    log,
  });

  const server = buildServer(service, webhooks, {
    api: config.apiToken,
    admin: config.adminToken,
    pauser: config.pauserToken,
  });
  await server.listen({ port: config.port, host: config.host });
  const url = `http://${config.host}:${config.port}`;

  log(`relay listening on ${url} (database: ${db.kind}, verifier: ${config.verifierId})`);
  for (const adapter of adapters.values()) {
    log(
      adapter.simulated
        ? `TEE adapter ${adapter.vendor}: SIMULATED, no confidentiality and no hardware attestation`
        : `TEE adapter ${adapter.vendor}: hardware evidence is verified before an identity is used; never run against real hardware`,
    );
  }
  const resumed = await service.resumePending();
  if (resumed > 0) log(`resumed ${resumed} pending execution(s)`);
  service.startMonitor(config.monitorIntervalMs);

  return {
    server,
    service,
    webhooks,
    db,
    url,
    async close(): Promise<void> {
      service.stopMonitor();
      await server.close();
      await service.idle();
      for (const adapter of adapters.values()) await adapter.close?.();
      await webhooks.drain();
      await db.close();
    },
  };
}
