import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { SIGNATURE_HEADER, verifyWebhookSignature, type WebhookEvent } from "@umbra/relay";
import { ROOT } from "./testnet.ts";

export interface ManagedProcess {
  name: string;
  child: ChildProcess;
  stop(): Promise<void>;
}

/** Start a Node child process and mirror its output with a prefix. */
export function startProcess(
  name: string,
  script: string,
  args: string[],
  env: Record<string, string>,
  quiet: boolean,
): ManagedProcess {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pipe = (stream: NodeJS.ReadableStream | null): void => {
    stream?.setEncoding("utf8").on("data", (chunk: string) => {
      if (quiet) return;
      for (const line of chunk.split("\n")) if (line.trim()) console.log(`    | ${line}`);
    });
  };
  pipe(child.stdout);
  pipe(child.stderr);
  return {
    name,
    child,
    stop: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
      }),
  };
}

export async function waitForHttp(url: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
      if (res.ok) return;
      last = `status ${res.status}`;
    } catch (err) {
      last = (err as Error).message;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for ${url}: ${last}`);
}

export interface ReceivedWebhook {
  event: WebhookEvent;
  signatureValid: boolean;
}

export interface WebhookReceiver {
  url: string;
  received: ReceivedWebhook[];
  /** Wait until an event matching `match` has arrived. */
  waitFor(type: string, match?: (e: WebhookEvent) => boolean, timeoutMs?: number): Promise<WebhookEvent>;
  close(): Promise<void>;
}

/** A local endpoint that records webhook deliveries and checks their HMAC. */
export async function startWebhookReceiver(port: number, secret: string): Promise<WebhookReceiver> {
  const received: ReceivedWebhook[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const header = req.headers[SIGNATURE_HEADER];
      const signatureValid = verifyWebhookSignature(secret, raw, Array.isArray(header) ? header[0] : header);
      try {
        received.push({ event: JSON.parse(raw) as WebhookEvent, signatureValid });
        res.writeHead(signatureValid ? 204 : 401).end();
      } catch {
        res.writeHead(400).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${port}/hooks`,
    received,
    async waitFor(type, match = () => true, timeoutMs = 60_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const hit = received.find((r) => r.event.type === type && match(r.event));
        if (hit) {
          if (!hit.signatureValid) throw new Error(`webhook ${type} arrived with an invalid signature`);
          return hit.event;
        }
        if (Date.now() > deadline) throw new Error(`timed out waiting for webhook ${type}`);
        await new Promise((r) => setTimeout(r, 250));
      }
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
