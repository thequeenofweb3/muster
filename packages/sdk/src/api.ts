/**
 * Client for the Muster reference API.
 *
 * The API never holds keys: every state-changing endpoint answers with
 * prepared, unsigned transaction XDR. `MusterApi.execute` signs that XDR
 * locally and submits it straight to Soroban RPC.
 */
import { Keypair, TransactionBuilder, WebAuth } from '@stellar/stellar-sdk';
import { isRetryableSubmitError, type Chain, type TxResult } from './chain.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    const msg = typeof body === 'object' && body !== null && 'error' in body ? String((body as { error: unknown }).error) : JSON.stringify(body);
    super(`Muster API ${status}: ${msg}`);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

export interface UnsignedTx {
  xdr: string;
  network_passphrase: string;
  [extra: string]: unknown;
}

/**
 * Who an API client acts as: an account and the keys that sign for it. For
 * an ordinary account that is one keypair; for an m-of-n account (a
 * multisig arbiter or admin) it is the account id plus enough signer keys
 * to reach its threshold.
 */
export interface ApiIdentity {
  account: string;
  signers: Keypair[];
}

export class MusterApi {
  readonly baseUrl: string;
  readonly identity: ApiIdentity | undefined;
  #token: string | undefined;
  #tokenExpires = 0;
  #sep10: { signingKey: string; endpoint: string } | undefined;

  constructor(baseUrl: string, identity?: Keypair | ApiIdentity) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.identity = identity instanceof Keypair ? { account: identity.publicKey(), signers: [identity] } : identity;
  }

  /** The first signing key (the only one, for an ordinary account). */
  get keypair(): Keypair | undefined {
    return this.identity?.signers[0];
  }

  get account(): string {
    if (!this.identity) throw new Error('this API client has no keypair');
    return this.identity.account;
  }

  /** SEP-10 discovery: the server's signing key and web auth endpoint, from its stellar.toml. */
  async #discover(): Promise<{ signingKey: string; endpoint: string }> {
    if (this.#sep10) return this.#sep10;
    const res = await fetch(`${this.baseUrl}/.well-known/stellar.toml`, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`the API serves no stellar.toml (HTTP ${res.status})`);
    const toml = await res.text();
    const field = (name: string) => new RegExp(`^${name}\\s*=\\s*"([^"]*)"`, 'm').exec(toml)?.[1];
    const signingKey = field('SIGNING_KEY');
    const endpoint = field('WEB_AUTH_ENDPOINT');
    if (!signingKey || !endpoint) throw new Error('the API\'s stellar.toml lacks SIGNING_KEY or WEB_AUTH_ENDPOINT');
    return (this.#sep10 = { signingKey, endpoint });
  }

  /**
   * SEP-10 handshake: discover the endpoint, fetch a challenge, check it,
   * sign it with every key of this identity, exchange it for a JWT.
   *
   * The check is the client's half of the specification and is what makes
   * signing safe: the challenge must be signed by the key the server
   * publishes, carry sequence number 0 (so it can never be a real
   * transaction), name this account, and be for the endpoint's own domain.
   */
  async authenticate(): Promise<string> {
    if (!this.identity) throw new Error('authentication needs a keypair');
    const { signingKey, endpoint } = await this.#discover();
    const url = new URL(endpoint);
    const challenge = await this.#raw<{ transaction: string; network_passphrase: string }>(
      'GET',
      `${url.pathname}?account=${this.identity.account}`,
      undefined,
      false,
      url.origin,
    );
    const tx = TransactionBuilder.fromXDR(challenge.transaction, challenge.network_passphrase);
    const first = 'operations' in tx ? tx.operations[0] : undefined;
    const homeDomain = first?.type === 'manageData' && first.name.endsWith(' auth') ? first.name.slice(0, -' auth'.length) : '';
    const read = WebAuth.readChallengeTx(challenge.transaction, signingKey, challenge.network_passphrase, homeDomain, url.host);
    if (read.clientAccountID !== this.identity.account) throw new Error('the challenge is for a different account');
    for (const signer of this.identity.signers) tx.sign(signer);
    const res = await this.#raw<{ token: string; expires_at: number }>('POST', url.pathname, { transaction: tx.toXDR() }, false, url.origin);
    this.#token = res.token;
    this.#tokenExpires = res.expires_at;
    return res.token;
  }

  async #raw<T>(method: string, path: string, body?: unknown, auth = false, origin = this.baseUrl): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (auth) {
      if (!this.#token || this.#tokenExpires - 30 < Date.now() / 1000) await this.authenticate();
      headers.authorization = `Bearer ${this.#token}`;
    }
    let lastErr: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetch(origin + path, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
          signal: AbortSignal.timeout(120_000),
        });
        const text = await res.text();
        const parsed = text ? JSON.parse(text) : undefined;
        if (!res.ok) throw new ApiError(res.status, parsed);
        return parsed as T;
      } catch (err) {
        if (err instanceof ApiError) throw err;
        lastErr = err;
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
    throw lastErr;
  }

  get<T = any>(path: string): Promise<T> {
    return this.#raw<T>('GET', path);
  }

  /** Authenticated POST. */
  post<T = any>(path: string, body: unknown = {}): Promise<T> {
    return this.#raw<T>('POST', path, body, true);
  }

  delete<T = any>(path: string): Promise<T> {
    return this.#raw<T>('DELETE', path, undefined, true);
  }

  /**
   * Call a state-changing endpoint, sign the unsigned XDR it returns with
   * this client's key, and submit it to the network through `chain`.
   */
  async execute<T = unknown>(chain: Chain, path: string, body: unknown = {}): Promise<{ tx: TxResult<T>; response: UnsignedTx }> {
    if (!this.identity) throw new Error('execute needs a keypair');
    let lastErr: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      // Ask for fresh XDR each attempt: see `Chain.send` for why a failed
      // submission is safe to rebuild.
      const response = await this.post<UnsignedTx>(path, body);
      try {
        // The source of the prepared transaction is this identity's account;
        // every key it was given signs (one, unless the account is m-of-n).
        const signed = this.identity.signers.reduce((xdr, signer) => chain.sign(xdr, signer), response.xdr);
        const tx = await chain.submit<T>(signed, path);
        return { tx, response };
      } catch (err) {
        lastErr = err;
        if (!isRetryableSubmitError(err)) throw err;
        await new Promise((r) => setTimeout(r, 1000 + Math.floor(Math.random() * 2500)));
      }
    }
    throw lastErr;
  }
}
