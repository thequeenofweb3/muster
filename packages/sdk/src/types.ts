/** Plain-data views of the on-chain types (contracts/common/src/types.rs). */
import type { CommittedRule } from '@muster/engine';

export type { CommittedRule };

export type TaskStatus = 'open' | 'bidding_closed' | 'awarded' | 'executing' | 'complete' | 'disputed' | 'cancelled';
export type BidStatus = 'committed' | 'revealed' | 'void' | 'selected' | 'rejected';
export type MilestoneStatus = 'pending' | 'submitted' | 'disputed' | 'paid' | 'refunded';
export type CoalitionStatus = 'funded' | 'executing' | 'complete' | 'disputed' | 'dissolved' | 'forming' | 'aborted';
export type DisputeStatus = 'open' | 'resolved_for_member' | 'resolved_for_requester' | 'resolved_split' | 'expired';
export type Outcome = 'delivered' | 'disputed' | 'failed';
export type SplitMethodName = 'flat' | 'proportional_to_bid' | 'shapley_precommit';

export interface Subtask {
  label: string;
  specHash: string;
  weightBps: number;
}

export interface Award {
  subtaskId: bigint;
  bidId: bigint;
  bidder: string;
  price: bigint;
  etaSecs: bigint;
}

export interface Task {
  id: bigint;
  requester: string;
  specHash: string;
  bounty: bigint;
  bountyAsset: string;
  createdAt: bigint;
  bidClosesAt: bigint;
  revealClosesAt: bigint;
  bidBond: bigint;
  minReputation: number | null;
  status: TaskStatus;
  subtasks: Subtask[];
  awards: Award[];
  awardedAmount: bigint;
  coalitionId: bigint | null;
  fastPath: boolean;
  /** Selection rule committed at posting; every kind but `manual` is enforced by `award`. */
  selection: CommittedRule;
  /** Execution attestation every bidder must hold (ADR-0002); null for a plain task. */
  attestation: AttestationRequirement | null;
}

/**
 * An Umbra execution-attestation requirement: bidders and deliveries must be
 * backed by a valid attestation for `workloadTag` on `verifier`. Enclaves are
 * simulated today, so an attestation proves which registered code signed a
 * result, not hardware isolation.
 */
export interface AttestationRequirement {
  verifier: string;
  workloadTag: string;
}

/** Live state of an agent's latest execution attestation on the verifier. */
export type AttestationStatus = 'missing' | 'valid' | 'expired' | 'revoked';

export interface Bid {
  bidId: bigint;
  taskId: bigint;
  subtaskId: bigint;
  bidder: string;
  commitment: string;
  status: BidStatus;
  price: bigint | null;
  etaSecs: bigint | null;
  reputationAtBid: number;
  committedAt: bigint;
  bondHeld: bigint;
}

export interface Member {
  agent: string;
  subtaskId: bigint;
  shareBps: number;
  amount: bigint;
  status: MilestoneStatus;
  deadline: bigint;
  submittedAt: bigint;
  evidence: string | null;
  paidAmount: bigint;
  disputeId: bigint | null;
  /** The price the member revealed in its accepted bid. */
  bidPrice: bigint;
  /** False while a member committed to less than its bid has not accepted. */
  accepted: boolean;
}

export interface Coalition {
  id: bigint;
  taskId: bigint;
  requester: string;
  asset: string;
  splitMethod: SplitMethodName;
  /** Hex commitment carried by a `shapley_precommit` split. */
  splitCommitment: string | null;
  fundedAmount: bigint;
  fundedAt: bigint;
  released: bigint;
  refunded: bigint;
  status: CoalitionStatus;
  members: Member[];
  openDisputes: number;
  arbiter: string;
  autoReleaseSecs: bigint;
  disputeExpirySecs: bigint;
  disputeBondBps: number;
  /** Until when below-bid members may accept (0 if nobody had to). */
  acceptDeadline: bigint;
  /** When the coalition formed (0 while forming or if aborted). */
  formedAt: bigint;
  /** Snapshotted from the task at funding: members must submit with `submit_attested`. */
  attestation: AttestationRequirement | null;
}

export interface Dispute {
  id: bigint;
  coalitionId: bigint;
  subtaskId: bigint;
  member: string;
  raisedBy: string;
  byRequester: boolean;
  bond: bigint;
  priorStatus: MilestoneStatus;
  status: DisputeStatus;
  openedAt: bigint;
  expiresAt: bigint;
  resolvedAt: bigint;
}

export interface AgentRecord {
  delivered: number;
  disputed: number;
  failed: number;
  score: number;
  lastLedger: number;
  /** Deliveries accepted with an execution attestation. Never changes the score. */
  verifiedDelivered: number;
}

export interface Attestation {
  id: bigint;
  coalitionId: bigint;
  agent: string;
  outcome: Outcome;
  attestor: string;
  ledger: number;
  timestamp: bigint;
  external: boolean;
  /** The delivery came with an execution attestation. */
  verified: boolean;
}

export type DisputeOutcome = { kind: 'for_member' } | { kind: 'for_requester' } | { kind: 'split'; memberBps: number };

/** An m-of-n role: `threshold` of `signers` (each weight 1) must sign; the account's master key has weight 0. */
export interface RoleSigners {
  threshold: number;
  signers: string[];
}

/** A timelocked contract parameter value. */
export type ParamValue = { kind: 'num'; value: bigint } | { kind: 'addr'; value: string };

/** Contract ids and network of one Muster deployment. */
export interface Deployment {
  network: string;
  rpcUrl: string;
  networkPassphrase: string;
  friendbotUrl?: string;
  taskBoard: string;
  bidRegistry: string;
  coalitionEscrow: string;
  coalitionLifecycle: string;
  reputationBridge: string;
  /** Bounty asset contract (SAC) and its classic identity. */
  asset: { contractId: string; code: string; issuer: string; decimals: number };
  admin: string;
  pauser: string;
  arbiter: string;
  /** Account that uploaded and instantiated the contracts; holds no role. */
  deployer?: string;
  /** Signer sets of the roles that are classic multisig accounts. */
  multisig?: { admin?: RoleSigners; arbiter?: RoleSigners; pauser?: RoleSigners };
  /** Umbra AttestationVerifier the TaskBoard's `verifier` parameter points at, if wired. */
  verifier?: string;
  /**
   * The Umbra side of the deployment: the verifier (governed by the same
   * admin and pauser accounts), its registration timelock, the account that
   * submits quotes, the workloads registered at deployment and, if deployed,
   * Umbra's example contracts. Enclaves are simulated.
   */
  umbra?: {
    verifier: string;
    timelockS: number;
    demoTimelock: boolean;
    relay: string;
    workloads: string[];
    simulatedEnclaves: true;
    creditPool?: string;
    signalSettlement?: string;
    nativeToken?: string;
  };
  /** Stellar 8004 registries the bridge is wired to, if any. */
  stellar8004?: { identityRegistry: string; validationRegistry: string; reputationRegistry?: string };
  /** Ledger the contracts were deployed at: where an indexer starts. */
  startLedger: number;
  params: Record<string, number | string>;
  deployedAt: string;
  deployTxs?: Record<string, string>;
}
