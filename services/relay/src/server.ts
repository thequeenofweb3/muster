import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { ApiError, type RelayService } from "./service.ts";
import { WEBHOOK_EVENTS, type WebhookDispatcher } from "./webhooks.ts";

export interface ApiTokens {
  /** Agent operators: execute workloads, read results and status. */
  api: string;
  /** Registry admin: create workloads, register measurements, manage webhooks. */
  admin: string;
  /** Pauser: revoke measurements and manage incidents. */
  pauser: string;
}

type Role = keyof ApiTokens;

function tokenEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function str(body: Record<string, unknown>, key: string): string {
  const v = body[key];
  if (typeof v !== "string" || v.length === 0) throw new ApiError(400, "invalid_request", `${key} is required`);
  return v;
}

export function buildServer(service: RelayService, webhooks: WebhookDispatcher, tokens: ApiTokens): FastifyInstance {
  const app = Fastify({ bodyLimit: 512 * 1024 });

  const requireRole =
    (...roles: Role[]) =>
    async (req: FastifyRequest): Promise<void> => {
      const header = req.headers.authorization ?? "";
      const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
      if (presented.length === 0 || !roles.some((role) => tokenEquals(presented, tokens[role]))) {
        throw new ApiError(401, "unauthorized", "missing or invalid bearer token for this endpoint");
      }
    };
  const anyRole = requireRole("api", "admin", "pauser");

  app.setErrorHandler((err: Error & { statusCode?: number }, _req: FastifyRequest, reply: FastifyReply) => {
    if (err instanceof ApiError) {
      return reply.status(err.status).send({ error: err.code, message: err.message });
    }
    if (typeof err.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 500) {
      return reply.status(err.statusCode).send({ error: "bad_request", message: err.message });
    }
    app.log.error(err);
    return reply.status(500).send({ error: "internal_error", message: "internal error" });
  });

  const body = (req: FastifyRequest): Record<string, unknown> => {
    if (typeof req.body !== "object" || req.body === null || Array.isArray(req.body)) {
      throw new ApiError(400, "invalid_request", "a JSON object body is required");
    }
    return req.body as Record<string, unknown>;
  };
  const optionalBody = (req: FastifyRequest): Record<string, unknown> =>
    req.body === undefined || req.body === null ? {} : body(req);
  type TagParams = { Params: { tag: string } };

  app.get("/health", async () => ({ ok: true, service: "umbra-relay" }));

  // ---- PRD §9 --------------------------------------------------------------

  app.post<TagParams>("/v1/workloads/:tag/execute", { preHandler: anyRole }, async (req, reply) => {
    const b = body(req);
    const result = await service.createExecution(req.params.tag, {
      agentId: b.agent_id,
      inputPayload: b.input_payload,
      inputRef: b.input_ref,
      enclaveMeasurement: b.enclave_measurement,
      replyKey: b.reply_key,
    });
    return reply.status(202).send(result);
  });

  app.get<{ Params: { id: string } }>("/v1/executions/:id", { preHandler: anyRole }, async (req) =>
    service.getExecution(req.params.id),
  );

  app.post<TagParams>("/v1/workloads/:tag/measurements", { preHandler: requireRole("admin") }, async (req, reply) => {
    const b = body(req);
    const result = await service.registerMeasurement(req.params.tag, {
      vendor: str(b, "vendor"),
      measurement: typeof b.measurement === "string" ? b.measurement : undefined,
      issuerKey: typeof b.issuer_key === "string" ? b.issuer_key : undefined,
    });
    return reply.status(201).send(result);
  });

  app.delete<{ Params: { tag: string; id: string } }>(
    "/v1/workloads/:tag/measurements/:id",
    { preHandler: requireRole("pauser") },
    async (req) => {
      const b = optionalBody(req);
      return service.revokeMeasurement(req.params.tag, req.params.id, {
        reason: typeof b.reason === "string" && b.reason.length > 0 ? b.reason : "unspecified",
        description: typeof b.description === "string" ? b.description : undefined,
        source: typeof b.source === "string" ? b.source : undefined,
      });
    },
  );

  app.get<TagParams>("/v1/workloads/:tag/status", { preHandler: anyRole }, async (req) =>
    service.workloadStatus(req.params.tag),
  );

  // ---- Supporting endpoints -----------------------------------------------

  app.post("/v1/workloads", { preHandler: requireRole("admin") }, async (req, reply) => {
    const b = body(req);
    const result = await service.registerWorkload({
      tag: str(b, "tag"),
      description: typeof b.description === "string" ? b.description : "",
      vendor: str(b, "vendor"),
      freshnessWindowS: Number(b.freshness_window_s),
      outputDisclosure: str(b, "output_disclosure") as "disclosed" | "committed_only",
    });
    return reply.status(201).send(result);
  });

  // ---- Admin proposals: calls a multisig admin account must sign ----------

  type IdParams = { Params: { id: string } };
  const validLedgers = (b: Record<string, unknown>): number | undefined => {
    if (b.valid_ledgers === undefined) return undefined;
    const n = Number(b.valid_ledgers);
    if (!Number.isSafeInteger(n) || n < 10 || n > 500_000) {
      throw new ApiError(400, "invalid_request", "valid_ledgers must be an integer between 10 and 500000");
    }
    return n;
  };

  app.post("/v1/admin/proposals", { preHandler: requireRole("admin") }, async (req, reply) => {
    const b = body(req);
    const action = str(b, "action");
    if (action === "register_workload") {
      return reply.status(201).send(
        await service.createProposal({
          action,
          validLedgers: validLedgers(b),
          workload: {
            tag: str(b, "tag"),
            description: typeof b.description === "string" ? b.description : "",
            vendor: str(b, "vendor"),
            freshnessWindowS: Number(b.freshness_window_s),
            outputDisclosure: str(b, "output_disclosure") as "disclosed" | "committed_only",
          },
        }),
      );
    }
    if (action === "register_measurement") {
      return reply.status(201).send(
        await service.createProposal({
          action,
          validLedgers: validLedgers(b),
          tag: str(b, "tag"),
          measurement: {
            vendor: str(b, "vendor"),
            measurement: typeof b.measurement === "string" ? b.measurement : undefined,
            issuerKey: typeof b.issuer_key === "string" ? b.issuer_key : undefined,
          },
        }),
      );
    }
    throw new ApiError(400, "invalid_request", "action must be register_workload or register_measurement");
  });

  app.get<IdParams>("/v1/admin/proposals/:id", { preHandler: requireRole("admin") }, async (req) =>
    service.getProposal(req.params.id),
  );

  app.post<IdParams>("/v1/admin/proposals/:id/signatures", { preHandler: requireRole("admin") }, async (req) => {
    const b = body(req);
    return service.addProposalSignature(req.params.id, {
      publicKey: str(b, "public_key"),
      signature: str(b, "signature"),
    });
  });

  app.post<IdParams>("/v1/admin/proposals/:id/submit", { preHandler: requireRole("admin") }, async (req) =>
    service.submitProposal(req.params.id),
  );

  app.get<TagParams>("/v1/workloads/:tag/enclaves", { preHandler: anyRole }, async (req) => ({
    enclaves: await service.listEnclaves(req.params.tag),
  }));

  app.post<TagParams>("/v1/workloads/:tag/inputs", { preHandler: anyRole }, async (req, reply) => {
    const b = body(req);
    const result = await service.storeSealedInput(req.params.tag, {
      measurement: str(b, "enclave_measurement"),
      sealed: str(b, "input_payload"),
    });
    return reply.status(201).send(result);
  });

  app.post<TagParams>("/v1/workloads/:tag/attestations", { preHandler: anyRole }, async (req) => {
    const outcome = await service.submitQuote(req.params.tag, body(req).quote);
    return {
      submission_id: outcome.submissionId,
      verified: outcome.verified,
      verify_tx_hash: outcome.txHash,
      rejection_reason: outcome.rejectionReason,
      rejection_stage: outcome.rejectionStage,
      expires_at: outcome.expiresAt,
    };
  });

  app.get("/v1/incidents", { preHandler: requireRole("admin", "pauser") }, async () => ({
    incidents: await service.listIncidents(),
  }));

  app.post<{ Params: { id: string } }>(
    "/v1/incidents/:id/close",
    { preHandler: requireRole("pauser") },
    async (req) => {
      const b = body(req);
      return service.closeIncident(req.params.id, {
        customerCommsSent: b.customer_comms_sent === true,
        resolution: str(b, "resolution"),
      });
    },
  );

  app.post("/v1/webhooks", { preHandler: requireRole("admin") }, async (req, reply) => {
    const b = body(req);
    const events = Array.isArray(b.events) ? b.events.map(String) : [...WEBHOOK_EVENTS];
    try {
      const id = await webhooks.registerEndpoint(str(b, "url"), str(b, "secret"), events);
      return await reply.status(201).send({ id, events });
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(400, "invalid_webhook", (err as Error).message);
    }
  });

  return app;
}
