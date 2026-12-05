import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { parseExecuteRequest } from "@umbra/protocol";
import { EnclaveAppError, type EnclaveApp } from "./core.ts";

const MAX_BODY = 256 * 1024;

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new EnclaveAppError("body_too_large", "request body too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new EnclaveAppError("invalid_json", "request body is not valid JSON");
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * HTTP front of the enclave app, as exposed from a dstack confidential VM.
 * Same routes as the simulator in services/enclave-sim; identities carry
 * hardware evidence.
 */
export function createEnclaveAppServer(app: EnclaveApp, log: (msg: string) => void): Server {
  return createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://enclave");
        if (req.method === "GET" && url.pathname === "/health") {
          return send(res, 200, { ok: true, vendor: app.vendor, simulated: app.simulated, workloads: app.workloadTags() });
        }
        const identity = /^\/v1\/identity\/([A-Za-z0-9_]{1,32})$/.exec(url.pathname);
        if (req.method === "GET" && identity) return send(res, 200, app.identity(identity[1] as string));
        if (req.method === "POST" && url.pathname === "/v1/execute") {
          let request;
          try {
            request = parseExecuteRequest(await readJson(req));
          } catch (err) {
            if (err instanceof EnclaveAppError) throw err;
            throw new EnclaveAppError("invalid_request", (err as Error).message);
          }
          const result = await app.execute(request);
          log(`executed workload=${request.workloadTag} subject=${request.subject} nonce=${result.quote.nonce.slice(0, 16)}`);
          return send(res, 200, result);
        }
        return send(res, 404, { error: "not_found" });
      } catch (err) {
        if (err instanceof EnclaveAppError) {
          log(`request rejected: ${err.code}`);
          return send(res, 400, { error: err.code, message: err.message });
        }
        log(`internal error: ${(err as Error).message}`);
        return send(res, 500, { error: "internal_error" });
      }
    })();
  });
}
