/**
 * Account authentication: SEP-10 (Stellar Web Authentication, v3.4.1)
 * challenge / response issuing a JWT.
 *
 * Challenge (`GET <WEB_AUTH_ENDPOINT>`): a transaction with sequence number
 * 0 (so it can never be submitted), 15-minute time bounds, signed by the
 * server's `SIGNING_KEY`, whose first operation is a ManageData named
 * `<home domain> auth` with the client account as source and a 48-byte
 * random nonce, followed by a `web_auth_domain` ManageData sourced by the
 * server, and, when the client asked to be attributed to a domain, a
 * `client_domain` ManageData sourced by that domain's own `SIGNING_KEY`.
 *
 * Token (`POST <WEB_AUTH_ENDPOINT>`): the server re-checks all of the above
 * and then the signatures, exactly as the specification prescribes:
 *
 *   - the client account exists: every signature other than the server's
 *     (and the client domain's) must belong to a signer of the account, and
 *     the signers' weights must reach the account's threshold. The account's
 *     actual signers and thresholds are read from the ledger, so multisig
 *     accounts and accounts whose master key has weight 0 work, and a key
 *     that is no longer a signer does not;
 *   - the client account does not exist: exactly one client signature, by
 *     the account's master key.
 *
 * The server's signing key authenticates challenges only; it never signs
 * anything that can move funds or touch the Muster contracts.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Keypair, MuxedAccount, StrKey, WebAuth } from '@stellar/stellar-sdk';
import type { AccountSigners } from '@muster/sdk';

/** Signers and thresholds of an account, or `null` if it does not exist. */
export type SignerLoader = (account: string) => Promise<AccountSigners | null>;
/** The `SIGNING_KEY` published in a domain's stellar.toml. */
export type ClientDomainLoader = (domain: string) => Promise<string>;

export interface AuthConfig {
  serverKey: Keypair;
  networkPassphrase: string;
  /** Home domains this server issues tokens for; the first is the default. */
  homeDomains: string[];
  /** Domain (host[:port]) of the service hosting the web auth endpoint. */
  webAuthDomain: string;
  /** Public URL of the web auth endpoint, published in stellar.toml. */
  webAuthEndpoint: string;
  jwtSecret: string;
  loadSigners: SignerLoader;
  /** Resolves a client domain to its signing key. Without it `client_domain` requests are refused. */
  loadClientDomainKey?: ClientDomainLoader;
  /**
   * Which of the account's thresholds the signatures must reach. SEP-10
   * leaves this to the server: medium is the authority to move funds,
   * which is what the transactions the API prepares need. Default `med`.
   */
  threshold?: 'low' | 'med' | 'high';
  /** Lifetime of an issued token, seconds. */
  tokenTtlSecs?: number;
}

/** Seconds a challenge stays valid: the 15 minutes the specification gives. */
export const CHALLENGE_TTL_SECS = 900;

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const DOMAIN = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/i;

/** A missing, malformed or expired bearer token (HTTP 401). */
export class AuthError extends Error {}
/** A challenge request or a signed challenge the server will not accept (HTTP 400). */
export class ChallengeError extends Error {}

export interface ChallengeRequest {
  account: string;
  memo?: string | null;
  home_domain?: string | null;
  client_domain?: string | null;
}

export interface TokenClaims {
  iss: string;
  /** `G...`, `G...:<memo>` or `M...`, as the specification defines it. */
  sub: string;
  iat: number;
  exp: number;
  /** Hash of the challenge transaction the token was issued for. */
  jti: string;
  home_domain: string;
  client_domain?: string;
}

/** The Stellar account (G...) a SEP-10 subject belongs to. */
export function accountOfSubject(sub: string): string {
  if (StrKey.isValidMed25519PublicKey(sub)) return MuxedAccount.fromAddress(sub, '0').baseAccount().accountId();
  const account = sub.split(':')[0]!;
  if (!StrKey.isValidEd25519PublicKey(account)) throw new AuthError('token has no valid subject');
  return account;
}

export class Auth {
  readonly #cfg: AuthConfig;
  /** Challenge hashes already exchanged for a token, until they expire. */
  readonly #used = new Map<string, number>();

  constructor(cfg: AuthConfig) {
    if (cfg.jwtSecret.length < 32) throw new Error('JWT secret must be at least 32 characters');
    if (cfg.homeDomains.length === 0) throw new Error('at least one home domain is required');
    for (const d of [...cfg.homeDomains, cfg.webAuthDomain]) {
      if (!DOMAIN.test(d)) throw new Error(`"${d}" is not a valid domain`);
    }
    this.#cfg = cfg;
  }

  get serverAccount(): string {
    return this.#cfg.serverKey.publicKey();
  }

  /** `iss` of issued tokens: the web auth endpoint, as a URI. */
  get issuer(): string {
    return this.#cfg.webAuthEndpoint;
  }

  /**
   * The stellar.toml (SEP-1) fields a SEP-10 client needs to find and trust
   * this server. Served at `/.well-known/stellar.toml`.
   */
  stellarToml(): string {
    const q = (s: string) => JSON.stringify(s);
    return [
      '# Muster reference API. Testnet only.',
      'VERSION = "2.7.0"',
      `NETWORK_PASSPHRASE = ${q(this.#cfg.networkPassphrase)}`,
      `SIGNING_KEY = ${q(this.serverAccount)}`,
      `WEB_AUTH_ENDPOINT = ${q(this.#cfg.webAuthEndpoint)}`,
      '',
    ].join('\n');
  }

  async challenge(req: ChallengeRequest): Promise<{ transaction: string; network_passphrase: string }> {
    const { account } = req;
    const muxed = StrKey.isValidMed25519PublicKey(account);
    if (!muxed && !StrKey.isValidEd25519PublicKey(account)) {
      throw new ChallengeError('"account" must be a Stellar account (G...) or a muxed account (M...)');
    }
    let memo: string | null = null;
    if (req.memo != null && req.memo !== '') {
      if (muxed) throw new ChallengeError('"memo" is only permitted with a G... account');
      if (!/^\d{1,20}$/.test(req.memo) || BigInt(req.memo) > 0xffff_ffff_ffff_ffffn) {
        throw new ChallengeError('"memo" must be an unsigned 64-bit integer');
      }
      memo = req.memo;
    }
    const homeDomain = req.home_domain || this.#cfg.homeDomains[0]!;
    if (!this.#cfg.homeDomains.includes(homeDomain)) {
      throw new ChallengeError(`this server does not issue tokens for home domain "${homeDomain}"`);
    }
    let clientDomain: string | null = null;
    let clientKey: string | null = null;
    if (req.client_domain) {
      if (!DOMAIN.test(req.client_domain)) throw new ChallengeError('"client_domain" is not a valid domain');
      if (!this.#cfg.loadClientDomainKey) throw new ChallengeError('this server does not support client domain verification');
      try {
        clientKey = await this.#cfg.loadClientDomainKey(req.client_domain);
      } catch (err) {
        throw new ChallengeError(`unable to fetch the SIGNING_KEY of client domain "${req.client_domain}": ${(err as Error).message}`);
      }
      if (!StrKey.isValidEd25519PublicKey(clientKey)) {
        throw new ChallengeError(`client domain "${req.client_domain}" does not publish a valid SIGNING_KEY`);
      }
      clientDomain = req.client_domain;
    }
    const transaction = WebAuth.buildChallengeTx(
      this.#cfg.serverKey,
      account,
      homeDomain,
      CHALLENGE_TTL_SECS,
      this.#cfg.networkPassphrase,
      this.#cfg.webAuthDomain,
      memo,
      clientDomain,
      clientKey,
    );
    return { transaction, network_passphrase: this.#cfg.networkPassphrase };
  }

  /** Verify a signed challenge and issue a JWT for the account that signed it. */
  async token(signedChallenge: string): Promise<{ token: string; expires_at: number; account: string; subject: string }> {
    const cfg = this.#cfg;
    const args = [this.serverAccount, cfg.networkPassphrase] as const;
    let read: ReturnType<typeof WebAuth.readChallengeTx>;
    try {
      // Structure, sequence number 0, time bounds, home domain, web auth
      // domain, nonce length and the server's own signature.
      read = WebAuth.readChallengeTx(signedChallenge, ...args, cfg.homeDomains, cfg.webAuthDomain);
    } catch (err) {
      throw new ChallengeError(`invalid challenge: ${(err as Error).message}`);
    }
    const subjectAccount = read.clientAccountID;
    const account = accountOfSubject(subjectAccount);

    // Whether the account exists decides which rule applies; a ledger that
    // cannot be read is an error, never a reason to fall back to the master key.
    const onLedger = await cfg.loadSigners(account);
    try {
      if (onLedger === null) {
        // Not created yet: exactly one client signature, by the master key.
        WebAuth.verifyChallengeTxSigners(signedChallenge, ...args, [account], cfg.homeDomains, cfg.webAuthDomain);
      } else {
        // A signer whose weight is 0 has no authority over the account.
        const signers = onLedger.signers.filter((s) => s.weight > 0).map((s) => ({ ...s, type: 'ed25519_public_key' }));
        // An account with a threshold of 0 still needs one real signature.
        const threshold = Math.max(onLedger.thresholds[cfg.threshold ?? 'med'], 1);
        if (signers.length === 0) throw new Error('the account has no signer that can sign');
        WebAuth.verifyChallengeTxThreshold(signedChallenge, ...args, threshold, signers, cfg.homeDomains, cfg.webAuthDomain);
      }
    } catch (err) {
      throw new ChallengeError(`invalid challenge: ${(err as Error).message}`);
    }

    const now = Math.floor(Date.now() / 1000);
    const jti = Buffer.from(read.tx.hash()).toString('hex');
    for (const [hash, until] of this.#used) if (until < now) this.#used.delete(hash);
    if (this.#used.has(jti)) throw new ChallengeError('invalid challenge: it has already been exchanged for a token');
    this.#used.set(jti, Number(read.tx.timeBounds?.maxTime ?? now + CHALLENGE_TTL_SECS));

    const clientDomainOp = read.tx.operations.find((op) => op.type === 'manageData' && op.name === 'client_domain');
    const clientDomain = clientDomainOp?.type === 'manageData' && clientDomainOp.value ? Buffer.from(clientDomainOp.value).toString('utf8') : undefined;
    const exp = now + (cfg.tokenTtlSecs ?? 3600);
    const claims: TokenClaims = {
      iss: this.issuer,
      sub: read.memo ? `${account}:${read.memo}` : subjectAccount,
      iat: now,
      exp,
      jti,
      home_domain: read.matchedHomeDomain,
      ...(clientDomain ? { client_domain: clientDomain } : {}),
    };
    const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payload = b64url(JSON.stringify(claims));
    return { token: `${header}.${payload}.${this.#mac(`${header}.${payload}`)}`, expires_at: exp, account, subject: claims.sub };
  }

  #mac(input: string): string {
    return createHmac('sha256', this.#cfg.jwtSecret).update(input).digest('base64url');
  }

  /** The verified claims of a bearer token, or throws. */
  claims(authorization: string | undefined): TokenClaims {
    const m = /^Bearer\s+([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(authorization ?? '');
    if (!m) throw new AuthError('missing or malformed bearer token');
    const [, header, payload, sig] = m as unknown as [string, string, string, string];
    const expected = Buffer.from(this.#mac(`${header}.${payload}`));
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw new AuthError('bad token signature');
    let claims: Partial<TokenClaims>;
    let head: { alg?: string };
    try {
      head = JSON.parse(Buffer.from(header, 'base64url').toString());
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    } catch {
      throw new AuthError('malformed token');
    }
    if (head.alg !== 'HS256') throw new AuthError('unsupported token algorithm');
    if (claims.iss !== this.issuer) throw new AuthError('token issued by another server');
    if (!claims.exp || claims.exp < Date.now() / 1000) throw new AuthError('token expired');
    if (!claims.sub) throw new AuthError('token has no subject');
    accountOfSubject(claims.sub);
    return claims as TokenClaims;
  }

  /** Returns the authenticated Stellar account (G...), or throws. */
  verify(authorization: string | undefined): string {
    return accountOfSubject(this.claims(authorization).sub);
  }
}
