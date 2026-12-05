import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ExecuteRequest } from "@umbra/protocol";
import { EnclaveError, type SimulatedEnclave } from "./enclave.ts";

const MAX_BODY = 256 * 1024;

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new EnclaveError("body_too_large", "request body too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new EnclaveError("invalid_json", "request body is not valid JSON");
  }
}

function parseExecuteRequest(body: unknown): ExecuteRequest {
  if (typeof body !== "object" || body === null) throw new EnclaveError("invalid_request", "body must be an object");
  const b = body as Record<string, unknown>;
  for (const key of ["workloadTag", "subject", "verifierId", "networkPassphrase", "sealedInput"]) {
    if (typeof b[key] !== "string" || b[key] === "") {
      throw new EnclaveError("invalid_request", `${key} is required`);
    }
  }
  if (b.replyKey !== null && b.replyKey !== undefined && typeof b.replyKey !== "string") {
    throw new EnclaveError("invalid_request", "replyKey must be a hex string or null");
  }
  return {
    workloadTag: b.workloadTag as string,
    subject: b.subject as string,
    verifierId: b.verifierId as string,
    networkPassphrase: b.networkPassphrase as string,
    sealedInput: b.sealedInput as string,
    replyKey: (b.replyKey as string | null | undefined) ?? null,
  };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "x-umbra-simulated": "true" });
  res.end(payload);
}

/** HTTP front for a simulated enclave. Every response is marked as simulated. */
export function createEnclaveServer(enclave: SimulatedEnclave, log: (msg: string) => void): Server {
  return createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://enclave");
        if (req.method === "GET" && url.pathname === "/health") {
          return send(res, 200, {
            ok: true,
            vendor: enclave.vendor,
            simulated: true,
            warning: "SIMULATED enclave: no confidentiality, no hardware attestation",
            workloads: enclave.workloadTags(),
          });
        }
        const identity = /^\/v1\/identity\/([A-Za-z0-9_]{1,32})$/.exec(url.pathname);
        if (req.method === "GET" && identity) {
          return send(res, 200, enclave.identity(identity[1] as string));
        }
        if (req.method === "POST" && url.pathname === "/v1/execute") {
          const request = parseExecuteRequest(await readJson(req));
          const result = enclave.execute(request);
          log(
            `executed workload=${request.workloadTag} subject=${request.subject} nonce=${result.quote.nonce.slice(0, 16)}`,
          );
          return send(res, 200, result);
        }
        return send(res, 404, { error: "not_found", simulated: true });
      } catch (err) {
        if (err instanceof EnclaveError) {
          log(`request rejected: ${err.code}`);
          return send(res, 400, { error: err.code, message: err.message, simulated: true });
        }
        log(`internal error: ${(err as Error).message}`);
        return send(res, 500, { error: "internal_error", simulated: true });
      }
    })();
  });
}
