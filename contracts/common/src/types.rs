use soroban_sdk::{contracttype, Address, BytesN, String, Symbol, Vec};

// ---------------------------------------------------------------- TaskBoard

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TaskStatus {
    Open,
    BiddingClosed,
    Awarded,
    Executing,
    Complete,
    Disputed,
    Cancelled,
}

/// A named piece of a decomposed task. `weight_bps` is the slice of the
/// bounty reserved for the piece: a bid on it may not exceed
/// `bounty * weight_bps / 10_000`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Subtask {
    pub label: String,
    pub spec_hash: BytesN<32>,
    pub weight_bps: u32,
}

/// The selection rule a task commits to when it is posted. `award` is checked
/// against it by the BidRegistry; `Manual` is the only rule that is not
/// verified on-chain.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SelectionRule {
    /// The requester picks. NOT verified on-chain, by design.
    Manual,
    /// Lowest revealed price wins.
    PriceOnly,
    /// Lowest `price / (1 + weight * reputation / 100)` wins. The payload is
    /// `weight` in hundredths (100 = a weight of 1.00), at most 10,000.
    PriceReputationWeighted(u32),
}

/// One accepted bid, recorded on the task at award time.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Award {
    pub subtask_id: u64,
    pub bid_id: u64,
    pub bidder: Address,
    pub price: i128,
    pub eta_secs: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Task {
    pub id: u64,
    pub requester: Address,
    pub spec_hash: BytesN<32>,
    /// Budget ceiling announced when the task is posted.
    pub bounty: i128,
    pub bounty_asset: Address,
    pub created_at: u64,
    pub bid_closes_at: u64,
    pub reveal_closes_at: u64,
    /// Bond every bidder locks with its commitment (snapshot of the
    /// TaskBoard parameter at posting time).
    pub bid_bond: i128,
    pub min_reputation: Option<u32>,
    pub status: TaskStatus,
    pub subtasks: Vec<Subtask>,
    pub awards: Vec<Award>,
    /// Sum of the accepted bids: the amount the escrow must be funded with.
    pub awarded_amount: i128,
    pub coalition_id: Option<u64>,
    pub fast_path: bool,
    /// Rule committed at posting time; `award` must follow it.
    pub selection: SelectionRule,
    /// Execution attestation bidders and deliveries must carry (ADR-0002).
    pub attestation: AttestationRule,
}

/// An execution attestation a task requires (ADR-0002): the agent's latest
/// attestation for `workload_tag` in the Umbra `AttestationVerifier` at
/// `verifier` must be valid. Snapshotted when the task is posted.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttestationRequirement {
    pub verifier: Address,
    pub workload_tag: Symbol,
}

/// Whether a task (and the coalition funded from it) requires an execution
/// attestation. An enum rather than `Option<AttestationRequirement>`: Soroban's
/// test conversions cannot carry an optional custom struct.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AttestationRule {
    NotRequired,
    Required(AttestationRequirement),
}

impl AttestationRule {
    pub fn requirement(&self) -> Option<&AttestationRequirement> {
        match self {
            AttestationRule::Required(req) => Some(req),
            AttestationRule::NotRequired => None,
        }
    }

    pub fn is_required(&self) -> bool {
        matches!(self, AttestationRule::Required(_))
    }
}

// -------------------------------------------------------------- BidRegistry

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BidStatus {
    Committed,
    Revealed,
    Void,
    Selected,
    Rejected,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BidView {
    pub bid_id: u64,
    pub task_id: u64,
    pub subtask_id: u64,
    pub bidder: Address,
    pub commitment: BytesN<32>,
    pub status: BidStatus,
    /// `None` until the bid is revealed.
    pub price: Option<i128>,
    pub eta_secs: Option<u64>,
    pub reputation_at_bid: u32,
    pub committed_at: u64,
    /// Bond still held by the registry for this bid (0 once returned or forfeited).
    pub bond_held: i128,
}

// ---------------------------------------------------------- CoalitionEscrow

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SplitMethod {
    /// Equal shares.
    Flat,
    /// Every member is paid exactly its accepted bid.
    ProportionalToBid,
    /// Shares computed off-chain from a declared characteristic function; the
    /// payload is the sha256 of that declaration so the split is auditable.
    ShapleyPrecommit(BytesN<32>),
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MilestoneStatus {
    Pending,
    Submitted,
    Disputed,
    Paid,
    Refunded,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Member {
    pub agent: Address,
    pub subtask_id: u64,
    pub share_bps: u32,
    /// Exact token amount committed to this member at funding.
    pub amount: i128,
    pub status: MilestoneStatus,
    /// After this timestamp an unsubmitted milestone can be disputed for non-delivery.
    pub deadline: u64,
    pub submitted_at: u64,
    pub evidence: Option<BytesN<32>>,
    /// What actually reached the member (differs from `amount` only after a
    /// split or requester-favouring dispute resolution).
    pub paid_amount: i128,
    pub dispute_id: Option<u64>,
    /// The price this member revealed in its accepted bid.
    pub bid_price: i128,
    /// True when `amount >= bid_price` (nothing to consent to), or once the
    /// member has called `accept_split` for a smaller amount.
    pub accepted: bool,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CoalitionStatus {
    Funded,
    Executing,
    Complete,
    Disputed,
    Dissolved,
    /// Funded, but at least one member was committed less than it bid and
    /// has not accepted yet. No work can be submitted in this state.
    Forming,
    /// Never formed: a member declined or the acceptance window lapsed, and
    /// the whole deposit went back to the requester.
    Aborted,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Coalition {
    pub id: u64,
    pub task_id: u64,
    pub requester: Address,
    pub asset: Address,
    pub split_method: SplitMethod,
    pub funded_amount: i128,
    pub funded_at: u64,
    /// Total paid out to members so far.
    pub released: i128,
    /// Total returned to the requester through resolved disputes.
    pub refunded: i128,
    pub status: CoalitionStatus,
    pub members: Vec<Member>,
    pub open_disputes: u32,
    // Parameters snapshotted at funding so later admin changes cannot alter
    // the terms of an in-flight coalition.
    pub arbiter: Address,
    pub auto_release_secs: u64,
    pub dispute_expiry_secs: u64,
    pub dispute_bond_bps: u32,
    /// Until when below-bid members may accept (0 if nobody had to).
    pub accept_deadline: u64,
    /// When the coalition formed (equals `funded_at` if nobody had to accept;
    /// 0 while forming or if it was aborted).
    pub formed_at: u64,
    /// The task's attestation requirement, snapshotted at funding. When set,
    /// milestones are accepted only through `submit_attested`.
    pub attestation: AttestationRule,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DisputeStatus {
    Open,
    ResolvedForMember,
    ResolvedForRequester,
    ResolvedSplit,
    Expired,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DisputeOutcome {
    ForMember,
    ForRequester,
    /// Basis points of the disputed share that go to the member; the rest
    /// returns to the requester.
    Split(u32),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Dispute {
    pub id: u64,
    pub coalition_id: u64,
    pub subtask_id: u64,
    pub member: Address,
    pub raised_by: Address,
    pub by_requester: bool,
    pub bond: i128,
    /// Milestone status before the dispute (restored on some expiry paths).
    pub prior_status: MilestoneStatus,
    pub status: DisputeStatus,
    pub opened_at: u64,
    pub expires_at: u64,
    pub resolved_at: u64,
}

// -------------------------------------------------------- ReputationBridge

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Outcome {
    Delivered,
    Disputed,
    Failed,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Attestation {
    pub id: u64,
    pub coalition_id: u64,
    pub agent: Address,
    pub outcome: Outcome,
    pub attestor: Address,
    pub ledger: u32,
    pub timestamp: u64,
    /// True when the attestation was also written to the external
    /// (Stellar 8004) Validation Registry.
    pub external: bool,
    /// True for a delivery accepted with an execution attestation (ADR-0002).
    pub verified: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentRecord {
    pub delivered: u32,
    pub disputed: u32,
    pub failed: u32,
    pub score: u32,
    pub last_ledger: u32,
    /// Deliveries accepted with an execution attestation. Not part of `score`.
    pub verified_delivered: u32,
}

/// Mirror of Stellar 8004's `ValidationSummary`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ValidationSummary {
    pub count: u64,
    pub average_response: u32,
}
