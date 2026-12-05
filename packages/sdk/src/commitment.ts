/**
 * Sealed-bid commitments (see contracts/common/src/commitment.rs).
 *
 *   commitment = sha256(
 *       "muster:bid:v1"
 *    || XDR(ScVal::Address(bid_registry))
 *    || task_id      u64 big-endian
 *    || subtask_id   u64 big-endian
 *    || XDR(ScVal::Address(bidder))
 *    || price        i128 big-endian (two's complement)
 *    || eta_secs     u64 big-endian
 *    || salt         32 bytes
 *   )
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Address } from '@stellar/stellar-sdk';

const DOMAIN = Buffer.from('muster:bid:v1');

function u64be(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt.asUintN(64, n));
  return b;
}

function i128be(n: bigint): Buffer {
  const u = BigInt.asUintN(128, n);
  const b = Buffer.alloc(16);
  b.writeBigUInt64BE(u >> 64n, 0);
  b.writeBigUInt64BE(u & 0xffff_ffff_ffff_ffffn, 8);
  return b;
}

function addressXdr(address: string): Buffer {
  return Buffer.from(Address.fromString(address).toScVal().toXDR());
}

export interface BidTerms {
  /** BidRegistry contract id (C...). */
  registry: string;
  taskId: bigint;
  subtaskId: bigint;
  /** Bidder account (G...) or contract (C...). */
  bidder: string;
  price: bigint;
  etaSecs: bigint;
  salt: Uint8Array;
}

export function bidCommitment(t: BidTerms): Buffer {
  if (t.salt.length !== 32) throw new Error('salt must be 32 bytes');
  return createHash('sha256')
    .update(DOMAIN)
    .update(addressXdr(t.registry))
    .update(u64be(t.taskId))
    .update(u64be(t.subtaskId))
    .update(addressXdr(t.bidder))
    .update(i128be(t.price))
    .update(u64be(t.etaSecs))
    .update(t.salt)
    .digest();
}

/** A fresh 32-byte salt from the OS CSPRNG. */
export function newSalt(): Buffer {
  return randomBytes(32);
}

/** Request hash for mirroring a coalition outcome into Stellar 8004. */
export function validationRequestHash(bridge: string, coalitionId: bigint, agent: string): Buffer {
  return createHash('sha256')
    .update(Buffer.from('muster:8004:v1'))
    .update(addressXdr(bridge))
    .update(u64be(coalitionId))
    .update(addressXdr(agent))
    .digest();
}

export interface SealedBid {
  taskId: string;
  subtaskId: string;
  bidder: string;
  price: string;
  etaSecs: string;
  saltHex: string;
  commitmentHex: string;
  /** Set once the commit transaction is confirmed. */
  bidId?: string;
  revealed?: boolean;
}

/**
 * Durable salt storage for a bidding agent.
 *
 * Losing a salt means losing the bond (the bid can never be revealed), so the
 * sealed bid is written to disk *before* the commitment is submitted, and
 * every write is an atomic rename. The file holds bid secrets: keep it
 * private to the agent.
 */
export class SaltStore {
  readonly path: string;
  #bids: SealedBid[] = [];

  constructor(path: string) {
    this.path = path;
    if (existsSync(path)) this.#bids = JSON.parse(readFileSync(path, 'utf8')) as SealedBid[];
  }

  #flush(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.#bids, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  /** Create and persist a sealed bid with a fresh salt. */
  seal(terms: Omit<BidTerms, 'salt'>): SealedBid {
    const salt = newSalt();
    const sealed: SealedBid = {
      taskId: terms.taskId.toString(),
      subtaskId: terms.subtaskId.toString(),
      bidder: terms.bidder,
      price: terms.price.toString(),
      etaSecs: terms.etaSecs.toString(),
      saltHex: salt.toString('hex'),
      commitmentHex: bidCommitment({ ...terms, salt }).toString('hex'),
    };
    this.#bids.push(sealed);
    this.#flush();
    return sealed;
  }

  update(commitmentHex: string, patch: Partial<Pick<SealedBid, 'bidId' | 'revealed'>>): void {
    const bid = this.#bids.find((b) => b.commitmentHex === commitmentHex);
    if (!bid) throw new Error(`unknown sealed bid ${commitmentHex}`);
    Object.assign(bid, patch);
    this.#flush();
  }

  forTask(taskId: bigint | string): SealedBid[] {
    return this.#bids.filter((b) => b.taskId === taskId.toString());
  }

  all(): SealedBid[] {
    return [...this.#bids];
  }
}
