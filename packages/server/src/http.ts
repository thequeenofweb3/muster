/** A deliberately small HTTP layer over node:http: routing, JSON, errors. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export class HttpError extends Error {
  readonly status: number;
  readonly extra: Record<string, unknown>;
  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export interface Ctx {
  req: IncomingMessage;
  params: Record<string, string>;
  query: URLSearchParams;
  body: any;
}

export type Handler = (ctx: Ctx) => Promise<unknown> | unknown;

/** A non-JSON response (e.g. stellar.toml). Return one from a handler. */
export class RawResponse {
  readonly body: string;
  readonly contentType: string;
  constructor(body: string, contentType: string) {
    this.body = body;
    this.contentType = contentType;
  }
}

/** Sent on every response: the API is authenticated by bearer token, never by cookie. */
const CORS = { 'access-control-allow-origin': '*' };

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
}

const MAX_BODY = 1_000_000;

export class Router {
  #routes: Route[] = [];
  /** Maps thrown values that are not HttpErrors onto responses. */
  onError: (err: unknown) => HttpError | undefined = () => undefined;

  add(method: string, path: string, handler: Handler): void {
    const keys: string[] = [];
    const pattern = new RegExp(
      `^${path.replace(/\{(\w+)\}/g, (_m, k: string) => {
        keys.push(k);
        return '([^/]+)';
      })}/?$`,
    );
    this.#routes.push({ method, pattern, keys, handler });
  }

  get = (path: string, h: Handler) => this.add('GET', path, h);
  post = (path: string, h: Handler) => this.add('POST', path, h);
  delete = (path: string, h: Handler) => this.add('DELETE', path, h);

  async #body(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) throw new HttpError(413, 'request body too large');
      chunks.push(chunk as Buffer);
    }
    if (!size) return {};
    const text = Buffer.concat(chunks).toString('utf8');
    // SEP-10 clients may post the signed challenge as a form.
    if (/^application\/x-www-form-urlencoded\b/i.test(req.headers['content-type'] ?? '')) {
      return Object.fromEntries(new URLSearchParams(text));
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new HttpError(400, 'request body is not valid JSON');
    }
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    let status = 200;
    let payload: unknown;
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...CORS, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, DELETE' });
      res.end();
      return;
    }
    try {
      let matchedPath = false;
      let route: Route | undefined;
      let match: RegExpExecArray | null = null;
      for (const r of this.#routes) {
        const m = r.pattern.exec(url.pathname);
        if (!m) continue;
        matchedPath = true;
        if (r.method === req.method) {
          route = r;
          match = m;
          break;
        }
      }
      if (!route || !match) throw new HttpError(matchedPath ? 405 : 404, matchedPath ? 'method not allowed' : 'not found');
      const params = Object.fromEntries(route.keys.map((k, i) => [k, decodeURIComponent(match![i + 1]!)]));
      const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await this.#body(req);
      if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'request body must be a JSON object');
      payload = await route.handler({ req, params, query: url.searchParams, body });
      if (req.method === 'POST' && payload && (payload as any).__created) {
        status = 201;
        delete (payload as any).__created;
      }
    } catch (err) {
      const mapped = err instanceof HttpError ? err : this.onError(err);
      if (mapped) {
        status = mapped.status;
        payload = { error: mapped.message, ...mapped.extra };
      } else {
        status = 500;
        payload = { error: 'internal error' };
        console.error('[muster-api] unhandled error:', err);
      }
    }
    if (payload instanceof RawResponse) {
      res.writeHead(status, { ...CORS, 'content-type': payload.contentType });
      res.end(payload.body);
      return;
    }
    const text = JSON.stringify(payload ?? null, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    res.writeHead(status, { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(text);
  }

  listen(port: number, host: string): Promise<Server> {
    const server = createServer((req, res) => void this.handle(req, res));
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve(server));
    });
  }
}

// ------------------------------------------------------------- body parsing

export function reqString(body: any, key: string): string {
  const v = body[key];
  if (typeof v !== 'string' || v === '') throw new HttpError(400, `"${key}" is required and must be a string`);
  return v;
}

/** A non-negative integer amount given as a decimal string (or safe integer). */
export function reqAmount(body: any, key: string): bigint {
  const v = body[key];
  if ((typeof v === 'string' && /^\d{1,38}$/.test(v)) || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) {
    return BigInt(v);
  }
  throw new HttpError(400, `"${key}" is required and must be an integer amount in the asset's smallest unit, as a string`);
}

export function reqInt(body: any, key: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const raw = body[key];
  const v = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) {
    throw new HttpError(400, `"${key}" is required and must be an integer in [${min}, ${max}]`);
  }
  return v;
}

export function optHash(body: any, key: string): string | undefined {
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !/^[0-9a-fA-F]{64}$/.test(v)) throw new HttpError(400, `"${key}" must be 32 bytes of hex`);
  return v.toLowerCase();
}
