// SPDX-License-Identifier: Apache-2.0
/**
 * The few Soroban RPC calls the live page needs, for the browser and for Node.
 * `@muster/sdk` is the full client; it reads files and Node sockets, so the
 * static page carries this small one instead. Testnet only: the network
 * passphrase is a constant, so nothing signed here is valid on mainnet.
 */
import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  rpc,
  scValToNative,
  SorobanDataBuilder,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';

export const PASSPHRASE = Networks.TESTNET;
export const FRIENDBOT = 'https://friendbot.stellar.org';
export const HORIZON = 'https://horizon-testnet.stellar.org';

const READ_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const TIMEOUT_SECS = 90;
/** Room for another member's delivery landing in the same ledger (see packages/sdk/src/chain.ts). */
const WRITE_HEADROOM_BYTES = 512;
const HEADROOM_FEE_STROOPS = 500_000n;

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface Tx<T = unknown> {
  hash: string;
  /** Ledger close time, unix seconds: the clock the contracts use. */
  closedAt: number;
  value: T;
}

export class ChainError extends Error {
  /** Contract error number, when a contract rejected the call. */
  readonly code: number | undefined;
  constructor(what: string, detail: string) {
    const m = /Error\(Contract, #(\d+)\)/.exec(detail);
    super(`${what}: ${m ? `the contract answered with error #${m[1]}` : detail.slice(0, 240)}`);
    this.name = 'ChainError';
    this.code = m ? Number(m[1]) : undefined;
  }
}

/** The transaction left no state behind and may succeed when built again. */
class Rebuild extends Error {}

export const arg = {
  addr: (a: string) => Address.fromString(a).toScVal(),
  u32: (n: number) => nativeToScVal(n, { type: 'u32' }),
  u64: (n: bigint) => nativeToScVal(n, { type: 'u64' }),
  i128: (n: bigint) => nativeToScVal(n, { type: 'i128' }),
  bytes: (b: Uint8Array) => nativeToScVal(b, { type: 'bytes' }),
  vec: (items: xdr.ScVal[]) => xdr.ScVal.scvVec(items),
};

async function retry<T>(what: string, fn: () => Promise<T>, attempts = 6): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      const msg = String((err as Error)?.message ?? err);
      if (!/timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|fetch|network|load failed|50\d|429/i.test(msg)) throw err;
      await sleep(Math.min(800 * 2 ** i, 6000));
    }
  }
  throw new ChainError(what, `Stellar testnet did not answer (${String((last as Error)?.message ?? last)})`);
}

export class Testnet {
  readonly server: rpc.Server;

  constructor(rpcUrl: string) {
    this.server = new rpc.Server(rpcUrl);
  }

  /** The public endpoint is several nodes, so a new account can be missing from one of them for a ledger or two. */
  async #account(address: string): Promise<Account> {
    for (let i = 0; ; i++) {
      try {
        return await retry('Reading the account', () => this.server.getAccount(address));
      } catch (err) {
        if (i >= 12 || !/not found/i.test(String((err as Error).message))) throw err;
        await sleep(1200);
      }
    }
  }

  async #submit<T>(tx: ReturnType<TransactionBuilder['build']>, what: string): Promise<Tx<T>> {
    let sent = await retry(what, () => this.server.sendTransaction(tx));
    for (let i = 0; sent.status === 'TRY_AGAIN_LATER' && i < 10; i++) {
      await sleep(1500);
      sent = await retry(what, () => this.server.sendTransaction(tx));
    }
    if (sent.status === 'ERROR') {
      const kind = String(sent.errorResult?.result.type ?? 'unknown');
      if (/BadSeq/i.test(kind)) throw new Rebuild(kind);
      throw new ChainError(what, `the network rejected the transaction (${kind})`);
    }
    if (sent.status === 'TRY_AGAIN_LATER') throw new ChainError(what, 'the network is busy');
    const deadline = Date.now() + (TIMEOUT_SECS + 20) * 1000;
    while (Date.now() < deadline) {
      const res = await retry(what, () => this.server.getTransaction(sent.hash));
      if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return {
          hash: sent.hash,
          closedAt: Number(res.createdAt),
          value: (res.returnValue ? scValToNative(res.returnValue) : undefined) as T,
        };
      }
      if (res.status === rpc.Api.GetTransactionStatus.FAILED) throw new Rebuild(`transaction ${sent.hash} failed`);
      await sleep(900);
    }
    throw new ChainError(what, `transaction ${sent.hash} was not included in time`);
  }

  async #rebuilding<T>(what: string, once: () => Promise<Tx<T>>): Promise<Tx<T>> {
    for (let i = 0; ; i++) {
      try {
        return await once();
      } catch (err) {
        if (!(err instanceof Rebuild)) throw err;
        if (i >= 3) throw new ChainError(what, err.message);
        await sleep(1500);
      }
    }
  }

  /** Classic operations in one transaction, signed by everyone whose account it touches. */
  classic(what: string, source: Keypair, ops: xdr.Operation[], cosigners: Keypair[] = []): Promise<Tx> {
    return this.#rebuilding(what, async () => {
      const b = new TransactionBuilder(await this.#account(source.publicKey()), {
        fee: String(Number(BASE_FEE) * 100),
        networkPassphrase: PASSPHRASE,
      });
      for (const op of ops) b.addOperation(op);
      const tx = b.setTimeout(TIMEOUT_SECS).build();
      tx.sign(source, ...cosigners);
      return this.#submit(tx, what);
    });
  }

  /** Simulate, sign as `signer` (also the source account), submit, and wait for the ledger. */
  invoke<T = unknown>(what: string, signer: Keypair, contract: string, method: string, args: xdr.ScVal[]): Promise<Tx<T>> {
    return this.#rebuilding(what, async () => {
      const tx = new TransactionBuilder(await this.#account(signer.publicKey()), { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
        .addOperation(Operation.invokeContractFunction({ contract, function: method, args }))
        .setTimeout(TIMEOUT_SECS)
        .build();
      const sim = await retry(what, () => this.server.simulateTransaction(tx));
      if (rpc.Api.isSimulationError(sim)) throw new ChainError(what, sim.error);
      const data = sim.transactionData.build();
      const r = data.resources;
      const ready = rpc
        .assembleTransaction(tx, sim)
        .setSorobanData(
          new SorobanDataBuilder(data)
            .setResources(Math.ceil(r.instructions * 1.2), r.diskReadBytes, r.writeBytes + WRITE_HEADROOM_BYTES)
            .setResourceFee((data.resourceFee + HEADROOM_FEE_STROOPS).toString())
            .build(),
        )
        .build();
      ready.sign(signer);
      return this.#submit<T>(ready, what);
    });
  }

  async read<T>(what: string, contract: string, method: string, args: xdr.ScVal[]): Promise<T> {
    const tx = new TransactionBuilder(new Account(READ_SOURCE, '0'), { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
      .addOperation(Operation.invokeContractFunction({ contract, function: method, args }))
      .setTimeout(30)
      .build();
    const sim = await retry(what, () => this.server.simulateTransaction(tx));
    if (rpc.Api.isSimulationError(sim)) throw new ChainError(what, sim.error);
    return scValToNative(sim.result!.retval) as T;
  }
}

/** Create and fund a testnet account. Friendbot answers 400 when the account already exists. */
export async function friendbot(address: string): Promise<void> {
  await retry('Opening a testnet account', async () => {
    const res = await fetch(`${FRIENDBOT}/?addr=${address}`);
    if (!res.ok && res.status !== 400) throw new Error(`network: friendbot answered ${res.status}`);
  });
}

/** Operations that open the agents' accounts and buy USDC with test XLM, for one transaction. */
export async function setupOperations(buyer: string, agents: string[], usdc: Asset, amount: string): Promise<xdr.Operation[]> {
  let path: Asset[] = [];
  try {
    const q = new URLSearchParams({
      source_assets: 'native',
      destination_asset_type: 'credit_alphanum4',
      destination_asset_code: usdc.getCode(),
      destination_asset_issuer: usdc.getIssuer()!,
      destination_amount: amount,
    });
    const body = (await (await fetch(`${HORIZON}/paths/strict-receive?${q}`)).json()) as {
      _embedded?: { records?: Array<{ path: Array<{ asset_type: string; asset_code?: string; asset_issuer?: string }> }> };
    };
    path = (body._embedded?.records?.[0]?.path ?? []).map((a) => (a.asset_type === 'native' ? Asset.native() : new Asset(a.asset_code!, a.asset_issuer!)));
  } catch {
    // The direct XLM/USDC market is the usual route; try it without a quote.
  }
  return [
    ...agents.map((destination) => Operation.createAccount({ destination, startingBalance: '10' })),
    Operation.changeTrust({ asset: usdc }),
    ...agents.map((source) => Operation.changeTrust({ asset: usdc, source })),
    Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: '5000', destination: buyer, destAsset: usdc, destAmount: amount, path }),
  ];
}
