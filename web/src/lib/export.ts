// SPDX-License-Identifier: Apache-2.0
/**
 * The `muster-run-export/v1` document the console reads. The server writes it
 * at `GET /v1/export` (packages/server/src/read-model.ts); the e2e runs save
 * one per scenario. Live mode polls the same endpoint, so a recorded run and
 * a live one go through exactly the same code.
 */

export const EXPORT_FORMAT = 'muster-run-export/v1';

/** Amounts are integer strings in the asset's smallest unit (7 decimals for MUSDC). */
export type Amount = string;

export interface Multisig {
  threshold: number;
  signers: string[];
}

export interface Deployment {
  network: string;
  networkPassphrase: string;
  taskBoard: string;
  bidRegistry: string;
  coalitionEscrow: string;
  coalitionLifecycle?: string;
  reputationBridge: string;
  verifier?: string;
  asset: { contractId: string; code: string; issuer?: string; decimals: number };
  admin?: string;
  pauser?: string;
  arbiter?: string;
  multisig?: { admin?: Multisig; arbiter?: Multisig; pauser?: Multisig } | null;
  stellar8004?: { identityRegistry?: string; reputationRegistry?: string; validationRegistry?: string } | null;
  startLedger?: number;
  params?: Record<string, number | string>;
}

export interface RequiredAttestation {
  workload_tag: string;
  verifier: string;
  simulated: boolean;
  scope: string;
}

export type TaskStatus = 'open' | 'bidding_closed' | 'awarded' | 'executing' | 'complete' | 'disputed' | 'cancelled';
export type BidStatus = 'committed' | 'revealed' | 'void' | 'selected' | 'rejected';

export interface Subtask {
  id: string;
  subtask_id: number;
  label: string;
  spec_hash: string;
  weight_bps: number;
}

export interface Bid {
  id: string;
  contract_bid_id: string;
  subtask_id: number;
  bidder_account: string;
  commitment_hash: string;
  revealed_price: Amount | null;
  revealed_eta_s: number | null;
  reputation_score_at_bid: number | null;
  attested: boolean;
  status: BidStatus;
  created_at: string;
}

export interface Task {
  indexed: boolean;
  id: string;
  contract_task_id: string;
  requester_account: string;
  spec_hash: string;
  spec_uri: string | null;
  bounty_amount: Amount;
  bounty_asset: string;
  bid_window_closes_at: string;
  reveal_window_closes_at: string;
  bid_bond: Amount;
  min_reputation_score: number | null;
  status: TaskStatus;
  awarded_amount: Amount | null;
  fast_path: boolean;
  selection: { rule: string; weight_hundredths: number | null; verified_on_chain: boolean };
  required_attestation: RequiredAttestation | null;
  created_at: string;
  updated_at: string;
  subtasks: Subtask[];
  bids: Bid[];
  award: { awarded: boolean; awarded_amount: Amount | null; winning_bid_ids: string[] } | null;
  coalition: { id: string; contract_escrow_id: string; status: string } | null;
}

export type CoalitionStatus = 'forming' | 'funded' | 'executing' | 'complete' | 'disputed' | 'dissolved' | 'aborted';
export type MilestoneStatus = 'pending' | 'submitted' | 'confirmed' | 'disputed' | 'paid' | 'refunded';
export type DisputeStatus = 'open' | 'resolved_for_member' | 'resolved_for_requester' | 'resolved_split' | 'expired';

export interface Member {
  agent_account: string;
  subtask_id: number;
  label: string;
  committed_share_bps: number;
  committed_amount: Amount;
  bid_price: Amount | null;
  accepted: boolean;
  paid_amount: Amount;
  milestone_status: MilestoneStatus;
  evidence_hash: string | null;
  attested: boolean;
  auto_release_at: string | null;
  paid_tx_hash: string | null;
}

export interface CoalitionDispute {
  id: string;
  contract_dispute_id: string;
  subtask_id: number;
  member_account: string;
  raised_by: string;
  reason: string | null;
  bond_amount: Amount;
  status: DisputeStatus;
  expires_at: string | null;
  opened_at: string;
  resolved_at: string | null;
}

export interface Coalition {
  indexed: boolean;
  id: string;
  contract_escrow_id: string;
  task_id: string;
  contract_task_id: string;
  requester_account: string;
  bounty_asset: string;
  split_method: string;
  split_commitment: string | null;
  funded_amount: Amount;
  funded_at: string | null;
  funded_tx_hash: string | null;
  arbiter_account: string;
  auto_release_secs: number;
  dispute_expiry_secs: number;
  fast_path: boolean;
  status: CoalitionStatus;
  accept_deadline: string | null;
  formed_at: string | null;
  required_attestation: RequiredAttestation | null;
  members: Member[];
  disputes: CoalitionDispute[];
}

export interface Dispute extends CoalitionDispute {
  contract_escrow_id: string;
  contract_task_id: string;
  requester_account: string;
  raised_by_requester: boolean;
}

export interface AgentSummary {
  account: string;
  score: number;
  bids_committed: number;
  attested_bids: number;
  bids_won: number;
  coalitions_joined: number;
  paid_total: Amount;
  outcomes: { delivered: number; disputed: number; failed: number; verified_delivered: number };
  stellar_8004_agent_id: number | null;
}

export type MeasurementStatus = 'trusted' | 'pending_timelock' | 'revoked';

export interface Measurement {
  workload_tag: string;
  measurement: string;
  issuer_key: string;
  registered_at: string | null;
  trusted_from: string | null;
  tx_hash: string;
  explorer_url: string | null;
  revoked: { reason: unknown; revoked_at: string | null; tx_hash: string; explorer_url: string | null } | null;
  status: MeasurementStatus;
  issuer_revoked: boolean;
}

export interface Attestation {
  workload_tag: string;
  subject: string;
  measurement: string;
  output_commitment: string;
  expires_at: string | null;
  verified_at: string | null;
  tx_hash: string;
  explorer_url: string | null;
}

export interface VerifierRegistry {
  verifier: string | null;
  governance: { admin?: string; pauser?: string; multisig: Deployment['multisig'] };
  registration_timelock_s: number | null;
  simulated: true;
  scope: string;
  as_of: string;
  workloads: Array<{
    workload_tag: string;
    freshness_window_s: number;
    output_disclosure: string;
    registered_at: string | null;
    tx_hash: string;
    explorer_url: string | null;
  }>;
  measurements: Measurement[];
  attestations: Attestation[];
}

export interface ChainEvent {
  id: string;
  ledger: number;
  closed_at: string | null;
  tx_hash: string;
  explorer_url: string | null;
  contract: string;
  contract_role: string;
  event: string;
  phase: string;
  keys: unknown[];
  data: Record<string, unknown>;
}

export interface RunExport {
  format: typeof EXPORT_FORMAT;
  exported_at: string;
  network: string;
  network_passphrase: string;
  deployment: Deployment;
  indexer: { last_ledger: number | null };
  simulated_enclaves: boolean;
  attestation_scope: string;
  tasks: Task[];
  coalitions: Coalition[];
  disputes: Dispute[];
  agents: AgentSummary[];
  verifier: VerifierRegistry | null;
  events: ChainEvent[];
}

/** Checks the shape the console relies on; throws a sentence a person can act on. */
export function parseExport(value: unknown): RunExport {
  if (!value || typeof value !== 'object') throw new Error('The file is not a JSON object.');
  const v = value as Record<string, unknown>;
  if (v.format !== EXPORT_FORMAT) {
    throw new Error(`Expected a ${EXPORT_FORMAT} document (from GET /v1/export), got format ${JSON.stringify(v.format ?? null)}.`);
  }
  for (const key of ['tasks', 'coalitions', 'disputes', 'agents', 'events'] as const) {
    if (!Array.isArray(v[key])) throw new Error(`The export has no "${key}" list.`);
  }
  if (!v.deployment || typeof v.deployment !== 'object') throw new Error('The export has no deployment.');
  return value as RunExport;
}
