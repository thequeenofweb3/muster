/**
 * High-level client: typed reads of contract state plus the two things a
 * participant does most, as one-liners. Requesters and bidding agents both
 * build on this.
 */
import { Keypair } from '@stellar/stellar-sdk';
import { Chain, type Call, type TxResult } from './chain.ts';
import { SaltStore, type SealedBid } from './commitment.ts';
import {
  calls,
  decodeAgentRecord,
  decodeAttestation,
  decodeBid,
  decodeCoalition,
  decodeDispute,
  decodeParam,
  decodeTask,
  type Calls,
} from './contracts.ts';
import type { AgentRecord, Attestation, Bid, Coalition, Deployment, Dispute, ParamValue, Task } from './types.ts';

export class Muster {
  readonly deployment: Deployment;
  readonly chain: Chain;
  readonly calls: Calls;

  constructor(deployment: Deployment, chain?: Chain) {
    this.deployment = deployment;
    this.chain = chain ?? new Chain({ rpcUrl: deployment.rpcUrl, networkPassphrase: deployment.networkPassphrase });
    this.calls = calls(deployment);
  }

  // ------------------------------------------------------------------ reads

  async getTask(taskId: bigint): Promise<Task> {
    return decodeTask(await this.chain.read(this.calls.getTask(taskId)));
  }

  async taskCount(): Promise<bigint> {
    return BigInt(await this.chain.read<bigint>(this.calls.taskCount()));
  }

  async bidsForTask(taskId: bigint): Promise<Bid[]> {
    return (await this.chain.read<any[]>(this.calls.bidsForTask(taskId))).map(decodeBid);
  }

  async getBid(bidId: bigint): Promise<Bid> {
    return decodeBid(await this.chain.read(this.calls.getBid(bidId)));
  }

  /**
   * The winners (bid ids by subtask) the task's committed selection rule
   * selects, computed by the BidRegistry contract itself.
   */
  async ruleWinners(taskId: bigint): Promise<bigint[]> {
    return (await this.chain.read<bigint[]>(this.calls.ruleWinners(taskId))).map(BigInt);
  }

  /** Current value of a contract parameter, and the queued change if any. */
  async getParam(contractId: string, key: string): Promise<ParamValue | null> {
    return decodeParam(await this.chain.read(this.calls.getParam(contractId, key)));
  }

  async pendingParam(contractId: string, key: string): Promise<{ value: ParamValue; eta: bigint } | null> {
    const raw = await this.chain.read<any>(this.calls.pendingParam(contractId, key));
    return raw == null ? null : { value: decodeParam(raw.value)!, eta: BigInt(raw.eta) };
  }

  async getCoalition(coalitionId: bigint): Promise<Coalition> {
    return decodeCoalition(await this.chain.read(this.calls.getCoalition(coalitionId)));
  }

  async getDispute(disputeId: bigint): Promise<Dispute> {
    return decodeDispute(await this.chain.read(this.calls.getDispute(disputeId)));
  }

  async score(agent: string): Promise<number> {
    return Number(await this.chain.read(this.calls.score(agent)));
  }

  async agentRecord(agent: string): Promise<AgentRecord> {
    return decodeAgentRecord(await this.chain.read(this.calls.agentRecord(agent)));
  }

  async attestationCount(): Promise<bigint> {
    return BigInt(await this.chain.read<bigint>(this.calls.attestationCount()));
  }

  /** The agent's `index`-th attestation (0-based). */
  async attestation(agent: string, index: number): Promise<Attestation | null> {
    const raw = await this.chain.read<any>(this.calls.attestation(agent, index));
    return raw == null ? null : decodeAttestation(raw);
  }

  /** The agent's Stellar 8004 validation summary as seen through the bridge. */
  async externalSummary(agent: string): Promise<{ count: bigint; averageResponse: number } | null> {
    const raw = await this.chain.read<any>(this.calls.externalSummary(agent));
    return raw == null ? null : { count: BigInt(raw.count), averageResponse: Number(raw.average_response) };
  }

  /** Balance of the deployment's bounty asset. */
  balance(holder: string): Promise<bigint> {
    return this.chain.balance(this.deployment.asset.contractId, holder);
  }

  // ----------------------------------------------------------------- writes

  send<T = unknown>(call: Call, signer: Keypair): Promise<TxResult<T>> {
    return this.chain.send<T>(call, signer);
  }

  /**
   * Seal a bid, persist its salt, then commit it. The salt is on disk before
   * the commitment is broadcast, so a crash between the two can never strand
   * a bond behind an unknown salt.
   */
  async commitBid(
    signer: Keypair,
    store: SaltStore,
    bid: { taskId: bigint; subtaskId: bigint; price: bigint; etaSecs: bigint },
  ): Promise<{ sealed: SealedBid; bidId: bigint; tx: TxResult<bigint> }> {
    const bidder = signer.publicKey();
    const sealed = store.seal({ registry: this.deployment.bidRegistry, bidder, ...bid });
    const tx = await this.send<bigint>(
      this.calls.commitBid(bidder, bid.taskId, bid.subtaskId, sealed.commitmentHex),
      signer,
    );
    const bidId = BigInt(tx.value);
    store.update(sealed.commitmentHex, { bidId: bidId.toString() });
    return { sealed: { ...sealed, bidId: bidId.toString() }, bidId, tx };
  }

  /** Open a previously sealed bid. Only valid inside the task's reveal window. */
  async revealBid(signer: Keypair, store: SaltStore, sealed: SealedBid): Promise<TxResult> {
    if (!sealed.bidId) throw new Error('sealed bid has no bid id: the commitment was never confirmed');
    const tx = await this.send(
      this.calls.revealBid(
        signer.publicKey(),
        BigInt(sealed.bidId),
        BigInt(sealed.price),
        BigInt(sealed.etaSecs),
        sealed.saltHex,
      ),
      signer,
    );
    store.update(sealed.commitmentHex, { revealed: true });
    return tx;
  }
}
