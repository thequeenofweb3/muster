/**
 * Argument encoders and result decoders for the five Muster contracts.
 *
 * `calls(deployment)` returns one builder per contract entrypoint. A builder
 * produces a `Call` (contract, method, encoded args) and nothing else, so the
 * same code serves the API (which turns calls into unsigned XDR) and the
 * agents (which sign and submit them).
 */
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import type { CommittedRule } from '@muster/engine';
import type { Call } from './chain.ts';
import { ERROR_NAMES } from './errors.ts';
import type { SplitMethod } from './split.ts';
import type {
  AgentRecord,
  Attestation,
  AttestationRequirement,
  AttestationStatus,
  Award,
  Bid,
  Coalition,
  Deployment,
  Dispute,
  DisputeOutcome,
  Member,
  ParamValue,
  SplitMethodName,
  Subtask,
  Task,
} from './types.ts';

// ------------------------------------------------------------------ encoding

type Hashish = Uint8Array | string;

const addr = (a: string) => Address.fromString(a).toScVal();
const u32 = (n: number) => nativeToScVal(n, { type: 'u32' });
const u64 = (n: bigint | number) => nativeToScVal(BigInt(n), { type: 'u64' });
const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });
const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const vec = (items: xdr.ScVal[]) => xdr.ScVal.scvVec(items);
const none = () => xdr.ScVal.scvVoid();

export function toBytes32(h: Hashish): Buffer {
  const b = typeof h === 'string' ? Buffer.from(h, 'hex') : Buffer.from(h);
  if (b.length !== 32) throw new Error(`expected 32 bytes, got ${b.length}`);
  return b;
}
const bytes32 = (h: Hashish) => xdr.ScVal.scvBytes(toBytes32(h));

/** A `#[contracttype]` struct: a map with symbol keys in sorted order. */
function struct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k]! })),
  );
}

/** A `#[contracttype]` enum variant: a vec of `[Symbol(variant), ...payload]`. */
const variant = (name: string, ...payload: xdr.ScVal[]) => vec([sym(name), ...payload]);

export interface SubtaskInput {
  label: string;
  specHash: Hashish;
  weightBps: number;
}

function encodeSplit(m: SplitMethod): xdr.ScVal {
  switch (m.kind) {
    case 'flat':
      return variant('Flat');
    case 'proportional_to_bid':
      return variant('ProportionalToBid');
    case 'shapley_precommit':
      return variant('ShapleyPrecommit', bytes32(m.commitment));
  }
}

export function encodeRule(r: CommittedRule): xdr.ScVal {
  switch (r.kind) {
    case 'manual':
      return variant('Manual');
    case 'price_only':
      return variant('PriceOnly');
    case 'price_reputation_weighted':
      return variant('PriceReputationWeighted', u32(r.weightHundredths));
  }
}

export function decodeRule(v: unknown): CommittedRule {
  const kind = enumName(v);
  if (kind === 'price_reputation_weighted') return { kind, weightHundredths: Number((v as unknown[])[1]) };
  if (kind === 'price_only' || kind === 'manual') return { kind };
  throw new Error(`unknown selection rule ${kind}`);
}

function encodeParam(v: ParamValue): xdr.ScVal {
  return v.kind === 'num' ? variant('Num', i128(v.value)) : variant('Addr', addr(v.value));
}

export function decodeParam(v: unknown): ParamValue | null {
  if (v == null) return null;
  const [kind, value] = v as [string, unknown];
  return kind === 'Num' ? { kind: 'num', value: BigInt(value as bigint) } : { kind: 'addr', value: String(value) };
}

function encodeOutcome(o: DisputeOutcome): xdr.ScVal {
  switch (o.kind) {
    case 'for_member':
      return variant('ForMember');
    case 'for_requester':
      return variant('ForRequester');
    case 'split':
      return variant('Split', u32(o.memberBps));
  }
}

export function calls(d: Deployment) {
  const on = (contractId: string) => (method: string, ...args: xdr.ScVal[]): Call => ({ contractId, method, args, errors: ERROR_NAMES });
  const board = on(d.taskBoard);
  const registry = on(d.bidRegistry);
  const escrow = on(d.coalitionEscrow);
  const lifecycle = on(d.coalitionLifecycle);
  const bridge = on(d.reputationBridge);

  return {
    // ---------------------------------------------------------- TaskBoard
    postTask: (p: {
      requester: string;
      specHash: Hashish;
      bounty: bigint;
      bidWindowSecs: number;
      minReputation?: number | null;
      /** Omit for a single-piece task. */
      subtasks?: SubtaskInput[];
      bountyAsset?: string;
      /**
       * Selection rule to commit to. Omitted or `manual`: the requester
       * picks and nothing is verified. Any other rule is enforced by `award`.
       */
      rule?: CommittedRule;
      /**
       * Require every bidder, and every delivery, to carry a valid execution
       * attestation for this Umbra workload (ADR-0002). Needs the TaskBoard's
       * `verifier` parameter to be set.
       */
      workloadTag?: string;
    }): Call => {
      const common = [
        addr(p.requester),
        bytes32(p.specHash),
        i128(p.bounty),
        addr(p.bountyAsset ?? d.asset.contractId),
        u64(p.bidWindowSecs),
        p.minReputation == null ? none() : u32(p.minReputation),
      ];
      const subtasks = vec(
        (p.subtasks ?? []).map((s) =>
          struct({ label: xdr.ScVal.scvString(s.label), spec_hash: bytes32(s.specHash), weight_bps: u32(s.weightBps) }),
        ),
      );
      if (p.workloadTag) {
        return board('post_task_attested', ...common, subtasks, encodeRule(p.rule ?? { kind: 'manual' }), sym(p.workloadTag));
      }
      if (p.rule && p.rule.kind !== 'manual') return board('post_task_ruled', ...common, subtasks, encodeRule(p.rule));
      if (!p.subtasks) return board('post_task', ...common);
      return board(
        'post_task_decomposed',
        ...common,
        vec(
          p.subtasks.map((s) =>
            struct({ label: xdr.ScVal.scvString(s.label), spec_hash: bytes32(s.specHash), weight_bps: u32(s.weightBps) }),
          ),
        ),
      );
    },
    closeBidding: (taskId: bigint) => board('close_bidding', u64(taskId)),
    award: (requester: string, taskId: bigint, winningBidIds: bigint[]) =>
      board('award', addr(requester), u64(taskId), vec(winningBidIds.map(u64))),
    cancel: (requester: string, taskId: bigint) => board('cancel', addr(requester), u64(taskId)),
    getTask: (taskId: bigint) => board('get_task', u64(taskId)),
    taskCount: () => board('task_count'),

    // -------------------------------------------------------- BidRegistry
    commitBid: (bidder: string, taskId: bigint, subtaskId: bigint | null, commitment: Hashish): Call => ({
      ...registry('commit_bid', addr(bidder), u64(taskId), subtaskId === null ? none() : u64(subtaskId), bytes32(commitment)),
      // Every commitment appends one 12-byte id to the task's bid list. This
      // leaves room for ~40 other bidders committing in the same ledger.
      writeHeadroomBytes: 512,
    }),
    /** The id a bid by `bidder` on this subtask has (known before committing). */
    bidId: (taskId: bigint, subtaskId: bigint, bidder: string) => registry('bid_id', u64(taskId), u64(subtaskId), addr(bidder)),
    revealBid: (bidder: string, bidId: bigint, price: bigint, etaSecs: bigint, salt: Hashish) =>
      registry('reveal_bid', addr(bidder), u64(bidId), i128(price), u64(etaSecs), bytes32(salt)),
    sweepUnrevealed: (taskId: bigint) => registry('sweep_unrevealed', u64(taskId)),
    bidsForTask: (taskId: bigint) => registry('bids_for_task', u64(taskId)),
    getBid: (bidId: bigint) => registry('get_bid', u64(bidId)),
    /** Winning bid ids (by subtask) the task's committed rule selects; fails for `manual` tasks. */
    ruleWinners: (taskId: bigint) => registry('rule_winners', u64(taskId)),
    computeCommitment: (bidder: string, taskId: bigint, subtaskId: bigint, price: bigint, etaSecs: bigint, salt: Hashish) =>
      registry('compute_commitment', addr(bidder), u64(taskId), u64(subtaskId), i128(price), u64(etaSecs), bytes32(salt)),

    // ---------------------------------------------------- CoalitionEscrow
    fund: (requester: string, taskId: bigint, members: Array<{ agent: string; shareBps: number }>, split: SplitMethod) =>
      escrow(
        'fund',
        addr(requester),
        u64(taskId),
        vec(members.map((m) => vec([addr(m.agent), u32(m.shareBps)]))),
        encodeSplit(split),
      ),
    /**
     * Submit a milestone. `attested: true` (an attested coalition) uses
     * `submit_attested`: the evidence must be bound by the member's latest
     * valid execution attestation, verified after the coalition formed.
     */
    submitMilestone: (agent: string, coalitionId: bigint, subtaskId: bigint, evidence?: Hashish, attested = false): Call => ({
      ...(attested
        ? escrow('submit_attested', addr(agent), u64(coalitionId), u64(subtaskId), bytes32(requireEvidence(evidence)))
        : evidence
        ? escrow('submit_with_evidence', addr(agent), u64(coalitionId), u64(subtaskId), bytes32(evidence))
        : escrow('submit_milestone', addr(agent), u64(coalitionId), u64(subtaskId))),
      // Members of one coalition may submit in the same ledger, each adding
      // an evidence hash to the shared coalition entry.
      writeHeadroomBytes: 256,
    }),
    /** A member committed to less than its bid accepts exactly `amount`. */
    acceptSplit: (agent: string, coalitionId: bigint, subtaskId: bigint, amount: bigint) =>
      escrow('accept_split', addr(agent), u64(coalitionId), u64(subtaskId), i128(amount)),
    declineSplit: (agent: string, coalitionId: bigint, subtaskId: bigint) =>
      escrow('decline_split', addr(agent), u64(coalitionId), u64(subtaskId)),
    /** Permissionless once the acceptance deadline has passed. */
    abortUnformed: (coalitionId: bigint) => escrow('abort_unformed', u64(coalitionId)),
    confirmMilestone: (requester: string, coalitionId: bigint, subtaskId: bigint) =>
      escrow('confirm_milestone', addr(requester), u64(coalitionId), u64(subtaskId)),
    autoRelease: (caller: string, coalitionId: bigint, subtaskId: bigint) =>
      escrow('auto_release', addr(caller), u64(coalitionId), u64(subtaskId)),
    dispute: (caller: string, coalitionId: bigint, subtaskId: bigint, bond: bigint) =>
      escrow('dispute', addr(caller), u64(coalitionId), u64(subtaskId), i128(bond)),
    resolveDispute: (arbiter: string, disputeId: bigint, outcome: DisputeOutcome) =>
      escrow('resolve_dispute', addr(arbiter), u64(disputeId), encodeOutcome(outcome)),
    expireDispute: (disputeId: bigint) => escrow('expire_dispute', u64(disputeId)),
    dissolve: (caller: string, coalitionId: bigint) => escrow('dissolve', addr(caller), u64(coalitionId)),
    getCoalition: (coalitionId: bigint) => escrow('get_coalition', u64(coalitionId)),
    getDispute: (disputeId: bigint) => escrow('get_dispute', u64(disputeId)),

    // ------------------------------------------------- CoalitionLifecycle
    fastFormAndExecute: (requester: string, specHash: Hashish, members: Array<{ agent: string; price: bigint; shareBps: number }>, bountyAsset?: string) =>
      lifecycle(
        'fast_form_and_execute',
        addr(requester),
        bytes32(specHash),
        vec(members.map((m) => vec([addr(m.agent), i128(m.price), u32(m.shareBps)]))),
        addr(bountyAsset ?? d.asset.contractId),
      ),
    fastSettle: (requester: string, coalitionId: bigint) => lifecycle('fast_settle', addr(requester), u64(coalitionId)),

    // --------------------------------------------------- ReputationBridge
    score: (agent: string) => bridge('score', addr(agent)),
    agentRecord: (agent: string) => bridge('agent_record', addr(agent)),
    attestation: (agent: string, index: number) => bridge('attestation', addr(agent), u32(index)),
    attestationCount: () => bridge('attestation_count'),
    requestHash: (coalitionId: bigint, agent: string) => bridge('request_hash', u64(coalitionId), addr(agent)),
    linkIdentity: (agent: string, agentId: number) => bridge('link_identity', addr(agent), u32(agentId)),
    linkedAgentId: (agent: string) => bridge('linked_agent_id', addr(agent)),
    externalSummary: (agent: string) => bridge('external_summary', addr(agent)),

    // --------------------------------------------------- timelocked parameters (any contract)
    /** Queue a change. Must be authorised by the contract's admin (see multisig.ts when that is an m-of-n account). */
    proposeParam: (contractId: string, key: string, value: ParamValue) => on(contractId)('propose_param', sym(key), encodeParam(value)),
    /** Permissionless once the timelock has elapsed. */
    applyParam: (contractId: string, key: string) => on(contractId)('apply_param', sym(key)),
    cancelParam: (contractId: string, key: string) => on(contractId)('cancel_param', sym(key)),
    getParam: (contractId: string, key: string) => on(contractId)('get_param', sym(key)),
    pendingParam: (contractId: string, key: string) => on(contractId)('pending_param', sym(key)),

    // --------------------------------------------------- pause (any of the two pausable contracts)
    pause: (contractId: string) => on(contractId)('pause'),
    unpause: (contractId: string) => on(contractId)('unpause'),
    paused: (contractId: string) => on(contractId)('paused'),
  };
}

export type Calls = ReturnType<typeof calls>;

function requireEvidence(e: Hashish | undefined): Hashish {
  if (e === undefined) throw new Error('an attested submission needs evidence');
  return e;
}

/**
 * Read calls on an Umbra AttestationVerifier. Simulated enclaves today: a
 * `valid` status proves which registered code signed the agent's latest
 * result, not that it ran in hardware isolation.
 */
export function verifierCalls(verifierId: string) {
  const v = (method: string, ...args: xdr.ScVal[]): Call => ({ contractId: verifierId, method, args, errors: {} });
  return {
    status: (workloadTag: string, agent: string) => v('status', sym(workloadTag), addr(agent)),
    latest: (workloadTag: string, agent: string) => v('latest', sym(workloadTag), addr(agent)),
    workload: (workloadTag: string) => v('workload', sym(workloadTag)),
    /** The registry record of an enclave measurement (issuer key, workload, revocation). */
    measurement: (measurementHex: string) => v('measurement', bytes32(measurementHex)),
  };
}

// ------------------------------------------------------------------ decoding
//
// `scValToNative` turns contract structs into objects keyed by the Rust field
// names, unit enum variants into `['Variant']`, u64/i128 into bigint, bytes
// into Buffer and addresses into strings. The functions below reshape that
// into the camelCase views in types.ts.

type Raw = Record<string, any>;

const hex = (b: unknown): string => Buffer.from(b as Uint8Array).toString('hex');

/** `Open` -> `open`, `BiddingClosed` -> `bidding_closed`. */
export function enumName(v: unknown): string {
  const name = Array.isArray(v) ? String(v[0]) : String(v);
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

export function decodeSubtask(r: Raw): Subtask {
  return { label: String(r.label), specHash: hex(r.spec_hash), weightBps: Number(r.weight_bps) };
}

export function decodeAward(r: Raw): Award {
  return { subtaskId: BigInt(r.subtask_id), bidId: BigInt(r.bid_id), bidder: r.bidder, price: BigInt(r.price), etaSecs: BigInt(r.eta_secs) };
}

export function decodeTask(r: Raw): Task {
  return {
    id: BigInt(r.id),
    requester: r.requester,
    specHash: hex(r.spec_hash),
    bounty: BigInt(r.bounty),
    bountyAsset: r.bounty_asset,
    createdAt: BigInt(r.created_at),
    bidClosesAt: BigInt(r.bid_closes_at),
    revealClosesAt: BigInt(r.reveal_closes_at),
    bidBond: BigInt(r.bid_bond),
    minReputation: r.min_reputation == null ? null : Number(r.min_reputation),
    status: enumName(r.status) as Task['status'],
    subtasks: (r.subtasks as Raw[]).map(decodeSubtask),
    awards: (r.awards as Raw[]).map(decodeAward),
    awardedAmount: BigInt(r.awarded_amount),
    coalitionId: r.coalition_id == null ? null : BigInt(r.coalition_id),
    fastPath: Boolean(r.fast_path),
    selection: decodeRule(r.selection),
    attestation: decodeAttestationRule(r.attestation),
  };
}

/** `AttestationRule`: `['NotRequired']` or `['Required', { verifier, workload_tag }]`. Absent on old deployments. */
export function decodeAttestationRule(v: unknown): AttestationRequirement | null {
  if (!Array.isArray(v) || v[0] !== 'Required') return null;
  const req = v[1] as Raw;
  return { verifier: String(req.verifier), workloadTag: String(req.workload_tag) };
}

/** The verifier's `AttestationStatus` (a u32-backed enum). */
export function decodeAttestationStatus(v: unknown): AttestationStatus {
  const names: AttestationStatus[] = ['missing', 'valid', 'expired', 'revoked'];
  const n = typeof v === 'number' || typeof v === 'bigint' ? Number(v) : NaN;
  const name = names[n] ?? (Array.isArray(v) ? (enumName(v) as AttestationStatus) : undefined);
  if (!name || !names.includes(name)) throw new Error(`unknown attestation status ${String(v)}`);
  return name;
}

export function decodeBid(r: Raw): Bid {
  return {
    bidId: BigInt(r.bid_id),
    taskId: BigInt(r.task_id),
    subtaskId: BigInt(r.subtask_id),
    bidder: r.bidder,
    commitment: hex(r.commitment),
    status: enumName(r.status) as Bid['status'],
    price: r.price == null ? null : BigInt(r.price),
    etaSecs: r.eta_secs == null ? null : BigInt(r.eta_secs),
    reputationAtBid: Number(r.reputation_at_bid),
    committedAt: BigInt(r.committed_at),
    bondHeld: BigInt(r.bond_held),
  };
}

export function decodeMember(r: Raw): Member {
  return {
    agent: r.agent,
    subtaskId: BigInt(r.subtask_id),
    shareBps: Number(r.share_bps),
    amount: BigInt(r.amount),
    status: enumName(r.status) as Member['status'],
    deadline: BigInt(r.deadline),
    submittedAt: BigInt(r.submitted_at),
    evidence: r.evidence == null ? null : hex(r.evidence),
    paidAmount: BigInt(r.paid_amount),
    disputeId: r.dispute_id == null ? null : BigInt(r.dispute_id),
    bidPrice: BigInt(r.bid_price),
    accepted: Boolean(r.accepted),
  };
}

export function decodeSplitMethod(v: unknown): { method: SplitMethodName; commitment: string | null } {
  const method = enumName(v) as SplitMethodName;
  const payload = Array.isArray(v) ? v[1] : undefined;
  return { method, commitment: payload ? hex(payload) : null };
}

export function decodeCoalition(r: Raw): Coalition {
  const split = decodeSplitMethod(r.split_method);
  return {
    id: BigInt(r.id),
    taskId: BigInt(r.task_id),
    requester: r.requester,
    asset: r.asset,
    splitMethod: split.method,
    splitCommitment: split.commitment,
    fundedAmount: BigInt(r.funded_amount),
    fundedAt: BigInt(r.funded_at),
    released: BigInt(r.released),
    refunded: BigInt(r.refunded),
    status: enumName(r.status) as Coalition['status'],
    members: (r.members as Raw[]).map(decodeMember),
    openDisputes: Number(r.open_disputes),
    arbiter: r.arbiter,
    autoReleaseSecs: BigInt(r.auto_release_secs),
    disputeExpirySecs: BigInt(r.dispute_expiry_secs),
    disputeBondBps: Number(r.dispute_bond_bps),
    acceptDeadline: BigInt(r.accept_deadline),
    formedAt: BigInt(r.formed_at),
    attestation: decodeAttestationRule(r.attestation),
  };
}

export function decodeDispute(r: Raw): Dispute {
  return {
    id: BigInt(r.id),
    coalitionId: BigInt(r.coalition_id),
    subtaskId: BigInt(r.subtask_id),
    member: r.member,
    raisedBy: r.raised_by,
    byRequester: Boolean(r.by_requester),
    bond: BigInt(r.bond),
    priorStatus: enumName(r.prior_status) as Dispute['priorStatus'],
    status: enumName(r.status) as Dispute['status'],
    openedAt: BigInt(r.opened_at),
    expiresAt: BigInt(r.expires_at),
    resolvedAt: BigInt(r.resolved_at),
  };
}

export function decodeAgentRecord(r: Raw): AgentRecord {
  return {
    delivered: Number(r.delivered),
    disputed: Number(r.disputed),
    failed: Number(r.failed),
    score: Number(r.score),
    lastLedger: Number(r.last_ledger),
    verifiedDelivered: Number(r.verified_delivered ?? 0),
  };
}

export function decodeAttestation(r: Raw): Attestation {
  return {
    id: BigInt(r.id),
    coalitionId: BigInt(r.coalition_id),
    agent: r.agent,
    outcome: enumName(r.outcome) as Attestation['outcome'],
    attestor: r.attestor,
    ledger: Number(r.ledger),
    timestamp: BigInt(r.timestamp),
    external: Boolean(r.external),
    verified: Boolean(r.verified),
  };
}
