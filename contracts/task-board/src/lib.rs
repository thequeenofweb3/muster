//! TaskBoard: task specs, bounties, bid windows and the task status machine.
//!
//! ```text
//!            close_bidding            award                fund (escrow)
//!   Open ───────────────▶ BiddingClosed ─────▶ Awarded ───────────────▶ Executing ⇄ Disputed
//!     │                        │                                            │
//!     └──── cancel ────────────┘──▶ Cancelled                               ▼
//!                                                                        Complete
//! ```
//!
//! TaskBoard never holds funds.
#![no_std]

use muster_common::{
    admin::{self, ParamValue, PendingParam},
    attested::AttestationVerifierClient,
    bump_instance, get,
    interfaces::BidRegistryClient,
    put, selection, AttestationRequirement, AttestationRule, Award, Error, SelectionRule, Subtask,
    Task, TaskStatus, BPS,
};
use soroban_sdk::{
    contract, contractevent, contractimpl, contracttype, symbol_short, Address, BytesN, Env,
    String, Symbol, Vec,
};

/// Seconds bidders have to reveal after the bid window closes.
pub const REVEAL_SECS: Symbol = symbol_short!("rev_secs");
/// Bond (in the task's bounty asset) locked with every bid commitment.
pub const BID_BOND: Symbol = symbol_short!("bid_bond");
/// Shortest bid window a task may be posted with.
pub const MIN_WINDOW: Symbol = symbol_short!("min_win");
pub const BID_REGISTRY: Symbol = symbol_short!("registry");
pub const ESCROW: Symbol = symbol_short!("escrow");
pub const LIFECYCLE: Symbol = symbol_short!("lifecycle");
/// Umbra `AttestationVerifier` that new attested tasks point at (ADR-0002).
/// Timelocked like every parameter; tasks snapshot it when posted.
pub const VERIFIER: Symbol = symbol_short!("verifier");

pub const MAX_SUBTASKS: u32 = 16;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Count,
    Task(u64),
}

#[contractevent]
pub struct TaskPosted {
    #[topic]
    pub task_id: u64,
    pub requester: Address,
    pub spec_hash: BytesN<32>,
    pub bounty: i128,
    pub bounty_asset: Address,
    pub bid_closes_at: u64,
    pub reveal_closes_at: u64,
    pub bid_bond: i128,
    pub min_reputation: Option<u32>,
    pub subtasks: Vec<Subtask>,
    pub fast_path: bool,
    pub selection: SelectionRule,
    pub attestation: AttestationRule,
}

#[contractevent]
pub struct BidWindowClosed {
    #[topic]
    pub task_id: u64,
    pub reveal_closes_at: u64,
}

#[contractevent]
pub struct TaskAwarded {
    #[topic]
    pub task_id: u64,
    pub awards: Vec<Award>,
    pub awarded_amount: i128,
}

#[contractevent]
pub struct TaskCancelled {
    #[topic]
    pub task_id: u64,
}

#[contractevent]
pub struct TaskStatusChanged {
    #[topic]
    pub task_id: u64,
    pub status: TaskStatus,
    pub coalition_id: Option<u64>,
}

#[contract]
pub struct TaskBoard;

fn load(e: &Env, task_id: u64) -> Result<Task, Error> {
    get(e, &DataKey::Task(task_id)).ok_or(Error::TaskNotFound)
}

fn next_id(e: &Env) -> u64 {
    let id: u64 = e.storage().instance().get(&DataKey::Count).unwrap_or(0) + 1;
    e.storage().instance().set(&DataKey::Count, &id);
    id
}

fn default_subtasks(e: &Env, spec_hash: &BytesN<32>) -> Vec<Subtask> {
    let mut v = Vec::new(e);
    v.push_back(Subtask {
        label: String::from_str(e, "main"),
        spec_hash: spec_hash.clone(),
        weight_bps: BPS,
    });
    v
}

#[allow(clippy::too_many_arguments)]
fn create_task(
    e: &Env,
    requester: Address,
    spec_hash: BytesN<32>,
    bounty: i128,
    bounty_asset: Address,
    bid_window_secs: u64,
    min_reputation: Option<u32>,
    subtasks: Vec<Subtask>,
    rule: SelectionRule,
    attestation: AttestationRule,
) -> Result<u64, Error> {
    requester.require_auth();
    admin::require_not_paused(e)?;
    if bounty <= 0 {
        return Err(Error::InvalidBounty);
    }
    selection::validate(&rule, bounty)?;
    if bid_window_secs == 0 || (bid_window_secs as i128) < admin::num(e, &MIN_WINDOW) {
        return Err(Error::InvalidWindow);
    }
    if subtasks.is_empty() || subtasks.len() > MAX_SUBTASKS {
        return Err(Error::InvalidSubtasks);
    }
    let mut weight: u32 = 0;
    for s in subtasks.iter() {
        if s.weight_bps == 0 || s.weight_bps > BPS {
            return Err(Error::InvalidSubtasks);
        }
        weight += s.weight_bps;
    }
    if weight != BPS {
        return Err(Error::InvalidSubtasks);
    }

    let now = e.ledger().timestamp();
    let bid_closes_at = now + bid_window_secs;
    let task = Task {
        id: next_id(e),
        requester,
        spec_hash,
        bounty,
        bounty_asset,
        created_at: now,
        bid_closes_at,
        reveal_closes_at: bid_closes_at + admin::num(e, &REVEAL_SECS) as u64,
        bid_bond: admin::num(e, &BID_BOND),
        min_reputation,
        status: TaskStatus::Open,
        subtasks,
        awards: Vec::new(e),
        awarded_amount: 0,
        coalition_id: None,
        fast_path: false,
        selection: rule,
        attestation,
    };
    put(e, &DataKey::Task(task.id), &task);
    bump_instance(e);
    emit_posted(e, &task);
    Ok(task.id)
}

fn emit_posted(e: &Env, t: &Task) {
    TaskPosted {
        task_id: t.id,
        requester: t.requester.clone(),
        spec_hash: t.spec_hash.clone(),
        bounty: t.bounty,
        bounty_asset: t.bounty_asset.clone(),
        bid_closes_at: t.bid_closes_at,
        reveal_closes_at: t.reveal_closes_at,
        bid_bond: t.bid_bond,
        min_reputation: t.min_reputation,
        subtasks: t.subtasks.clone(),
        fast_path: t.fast_path,
        selection: t.selection,
        attestation: t.attestation.clone(),
    }
    .publish(e);
}

#[contractimpl]
impl TaskBoard {
    pub fn __constructor(
        e: Env,
        admin: Address,
        pauser: Address,
        timelock_delay_secs: u64,
        reveal_secs: u64,
        bid_bond: i128,
        min_bid_window_secs: u64,
    ) {
        assert!(reveal_secs > 0 && bid_bond >= 0, "invalid parameters");
        admin::init(&e, &admin, &pauser, timelock_delay_secs);
        admin::set_param(&e, &REVEAL_SECS, &ParamValue::Num(reveal_secs as i128));
        admin::set_param(&e, &BID_BOND, &ParamValue::Num(bid_bond));
        admin::set_param(
            &e,
            &MIN_WINDOW,
            &ParamValue::Num(min_bid_window_secs as i128),
        );
    }

    /// One-shot wiring of the sibling contracts (they are deployed after
    /// TaskBoard, so their addresses cannot be constructor arguments).
    pub fn wire(
        e: Env,
        bid_registry: Address,
        escrow: Address,
        lifecycle: Address,
    ) -> Result<(), Error> {
        admin::require_admin(&e)?;
        admin::mark_wired(&e)?;
        admin::set_param(&e, &BID_REGISTRY, &ParamValue::Addr(bid_registry));
        admin::set_param(&e, &ESCROW, &ParamValue::Addr(escrow));
        admin::set_param(&e, &LIFECYCLE, &ParamValue::Addr(lifecycle));
        Ok(())
    }

    // ------------------------------------------------------------ posting

    /// Post a single-piece task. Returns the task id. Its selection rule is
    /// `Manual` (unverified); use `post_task_ruled` to commit to a rule.
    pub fn post_task(
        e: Env,
        requester: Address,
        spec_hash: BytesN<32>,
        bounty: i128,
        bounty_asset: Address,
        bid_window_secs: u64,
        min_reputation: Option<u32>,
    ) -> Result<u64, Error> {
        let subtasks = default_subtasks(&e, &spec_hash);
        create_task(
            &e,
            requester,
            spec_hash,
            bounty,
            bounty_asset,
            bid_window_secs,
            min_reputation,
            subtasks,
            SelectionRule::Manual,
            AttestationRule::NotRequired,
        )
    }

    /// Post a task decomposed into named subtasks; one bid is awarded per
    /// subtask. Selection rule `Manual` (unverified), as with `post_task`.
    #[allow(clippy::too_many_arguments)]
    pub fn post_task_decomposed(
        e: Env,
        requester: Address,
        spec_hash: BytesN<32>,
        bounty: i128,
        bounty_asset: Address,
        bid_window_secs: u64,
        min_reputation: Option<u32>,
        subtasks: Vec<Subtask>,
    ) -> Result<u64, Error> {
        create_task(
            &e,
            requester,
            spec_hash,
            bounty,
            bounty_asset,
            bid_window_secs,
            min_reputation,
            subtasks,
            SelectionRule::Manual,
            AttestationRule::NotRequired,
        )
    }

    /// Post a task that commits to a selection rule. The rule is stored on
    /// the task and `award` fails with `RuleViolation` unless the winners it
    /// names are exactly the ones the rule selects from the revealed bids.
    /// `subtasks` may be empty for a single-piece task.
    #[allow(clippy::too_many_arguments)]
    pub fn post_task_ruled(
        e: Env,
        requester: Address,
        spec_hash: BytesN<32>,
        bounty: i128,
        bounty_asset: Address,
        bid_window_secs: u64,
        min_reputation: Option<u32>,
        subtasks: Vec<Subtask>,
        rule: SelectionRule,
    ) -> Result<u64, Error> {
        let subtasks = if subtasks.is_empty() {
            default_subtasks(&e, &spec_hash)
        } else {
            subtasks
        };
        create_task(
            &e,
            requester,
            spec_hash,
            bounty,
            bounty_asset,
            bid_window_secs,
            min_reputation,
            subtasks,
            rule,
            AttestationRule::NotRequired,
        )
    }

    /// Post a ruled task whose bidders and deliveries must carry a valid
    /// execution attestation for `workload_tag` (ADR-0002). The verifier is
    /// the TaskBoard's `verifier` parameter at posting time, snapshotted on the
    /// task. `NotWired` if no verifier is set, `UnknownWorkload` if the
    /// verifier does not know the workload.
    #[allow(clippy::too_many_arguments)]
    pub fn post_task_attested(
        e: Env,
        requester: Address,
        spec_hash: BytesN<32>,
        bounty: i128,
        bounty_asset: Address,
        bid_window_secs: u64,
        min_reputation: Option<u32>,
        subtasks: Vec<Subtask>,
        rule: SelectionRule,
        workload_tag: Symbol,
    ) -> Result<u64, Error> {
        let verifier = admin::addr(&e, &VERIFIER)?;
        if AttestationVerifierClient::new(&e, &verifier)
            .workload(&workload_tag)
            .is_none()
        {
            return Err(Error::UnknownWorkload);
        }
        let subtasks = if subtasks.is_empty() {
            default_subtasks(&e, &spec_hash)
        } else {
            subtasks
        };
        create_task(
            &e,
            requester,
            spec_hash,
            bounty,
            bounty_asset,
            bid_window_secs,
            min_reputation,
            subtasks,
            rule,
            AttestationRule::Required(AttestationRequirement {
                verifier,
                workload_tag,
            }),
        )
    }

    /// Lifecycle fast path: create a task that is born `Awarded` to members
    /// who pre-agreed their prices off-chain. Skips the auction entirely.
    pub fn post_fast(
        e: Env,
        requester: Address,
        spec_hash: BytesN<32>,
        bounty_asset: Address,
        members: Vec<(Address, i128)>,
        eta_secs: u64,
    ) -> Result<u64, Error> {
        admin::addr(&e, &LIFECYCLE)?.require_auth();
        requester.require_auth();
        admin::require_not_paused(&e)?;
        let n = members.len();
        if n == 0 || n > MAX_SUBTASKS {
            return Err(Error::InvalidSubtasks);
        }
        let mut total: i128 = 0;
        for (_, price) in members.iter() {
            if price <= 0 {
                return Err(Error::InvalidPrice);
            }
            total = total.checked_add(price).ok_or(Error::InvalidBounty)?;
        }
        let mut subtasks = Vec::new(&e);
        let mut awards = Vec::new(&e);
        let mut used: u32 = 0;
        for (i, (agent, price)) in members.iter().enumerate() {
            let weight_bps = if i as u32 == n - 1 {
                BPS - used
            } else {
                (price.checked_mul(BPS as i128).ok_or(Error::InvalidBounty)? / total) as u32
            };
            used += weight_bps;
            subtasks.push_back(Subtask {
                label: String::from_str(&e, "fast"),
                spec_hash: spec_hash.clone(),
                weight_bps,
            });
            awards.push_back(Award {
                subtask_id: i as u64,
                bid_id: 0,
                bidder: agent,
                price,
                eta_secs,
            });
        }
        let now = e.ledger().timestamp();
        let task = Task {
            id: next_id(&e),
            requester,
            spec_hash,
            bounty: total,
            bounty_asset,
            created_at: now,
            bid_closes_at: now,
            reveal_closes_at: now,
            bid_bond: 0,
            min_reputation: None,
            status: TaskStatus::Awarded,
            subtasks,
            awards: awards.clone(),
            awarded_amount: total,
            coalition_id: None,
            fast_path: true,
            // Members were agreed off-chain: there is no auction to verify.
            selection: SelectionRule::Manual,
            attestation: AttestationRule::NotRequired,
        };
        put(&e, &DataKey::Task(task.id), &task);
        bump_instance(&e);
        emit_posted(&e, &task);
        TaskAwarded {
            task_id: task.id,
            awards,
            awarded_amount: total,
        }
        .publish(&e);
        Ok(task.id)
    }

    // ------------------------------------------------------- status machine

    /// Close the bid window. Permissionless, but only once the window has elapsed.
    pub fn close_bidding(e: Env, task_id: u64) -> Result<(), Error> {
        let mut task = load(&e, task_id)?;
        if task.status != TaskStatus::Open {
            return Err(Error::WrongStatus);
        }
        if e.ledger().timestamp() < task.bid_closes_at {
            return Err(Error::BidWindowOpen);
        }
        task.status = TaskStatus::BiddingClosed;
        put(&e, &DataKey::Task(task_id), &task);
        BidWindowClosed {
            task_id,
            reveal_closes_at: task.reveal_closes_at,
        }
        .publish(&e);
        Ok(())
    }

    /// Select one revealed bid per subtask. Requires bidding to have been
    /// closed and the reveal window to have elapsed, so no bidder can be
    /// excluded by awarding before it had the chance to reveal. Unless the
    /// task's committed rule is `Manual`, the BidRegistry recomputes the
    /// rule over the revealed bids and rejects any other choice.
    pub fn award(
        e: Env,
        requester: Address,
        task_id: u64,
        winning_bid_ids: Vec<u64>,
    ) -> Result<(), Error> {
        requester.require_auth();
        let mut task = load(&e, task_id)?;
        if task.requester != requester {
            return Err(Error::NotRequester);
        }
        if task.status == TaskStatus::Open {
            return Err(Error::BidWindowOpen);
        }
        if task.status != TaskStatus::BiddingClosed {
            return Err(Error::WrongStatus);
        }
        if e.ledger().timestamp() < task.reveal_closes_at {
            return Err(Error::RevealWindowOpen);
        }
        let registry = BidRegistryClient::new(&e, &admin::addr(&e, &BID_REGISTRY)?);
        let awards = registry.record_winners(
            &task_id,
            &winning_bid_ids,
            &task.subtasks.len(),
            &task.selection,
        );
        let mut total: i128 = 0;
        for a in awards.iter() {
            total = total.checked_add(a.price).ok_or(Error::AwardOverBounty)?;
        }
        if total <= 0 || total > task.bounty {
            return Err(Error::AwardOverBounty);
        }
        task.awards = awards.clone();
        task.awarded_amount = total;
        task.status = TaskStatus::Awarded;
        put(&e, &DataKey::Task(task_id), &task);
        TaskAwarded {
            task_id,
            awards,
            awarded_amount: total,
        }
        .publish(&e);
        Ok(())
    }

    /// Cancel a task. Only possible before award.
    pub fn cancel(e: Env, requester: Address, task_id: u64) -> Result<(), Error> {
        requester.require_auth();
        let mut task = load(&e, task_id)?;
        if task.requester != requester {
            return Err(Error::NotRequester);
        }
        if task.status != TaskStatus::Open && task.status != TaskStatus::BiddingClosed {
            return Err(Error::WrongStatus);
        }
        task.status = TaskStatus::Cancelled;
        put(&e, &DataKey::Task(task_id), &task);
        TaskCancelled { task_id }.publish(&e);
        Ok(())
    }

    /// Escrow only: the awarded task has been funded and execution starts.
    pub fn mark_funded(e: Env, task_id: u64, coalition_id: u64) -> Result<(), Error> {
        admin::addr(&e, &ESCROW)?.require_auth();
        let mut task = load(&e, task_id)?;
        if task.status != TaskStatus::Awarded {
            return Err(Error::WrongStatus);
        }
        task.status = TaskStatus::Executing;
        task.coalition_id = Some(coalition_id);
        put(&e, &DataKey::Task(task_id), &task);
        TaskStatusChanged {
            task_id,
            status: task.status,
            coalition_id: task.coalition_id,
        }
        .publish(&e);
        Ok(())
    }

    /// Escrow only: mirror the coalition's execution state onto the task.
    pub fn set_exec_status(e: Env, task_id: u64, status: TaskStatus) -> Result<(), Error> {
        admin::addr(&e, &ESCROW)?.require_auth();
        let mut task = load(&e, task_id)?;
        let from_ok = matches!(task.status, TaskStatus::Executing | TaskStatus::Disputed);
        let to_ok = matches!(
            status,
            TaskStatus::Executing | TaskStatus::Disputed | TaskStatus::Complete
        );
        if !from_ok || !to_ok {
            return Err(Error::WrongStatus);
        }
        if task.status != status {
            task.status = status;
            put(&e, &DataKey::Task(task_id), &task);
            TaskStatusChanged {
                task_id,
                status,
                coalition_id: task.coalition_id,
            }
            .publish(&e);
        }
        Ok(())
    }

    // ---------------------------------------------------------------- views

    pub fn get_task(e: Env, task_id: u64) -> Result<Task, Error> {
        load(&e, task_id)
    }

    pub fn task_count(e: Env) -> u64 {
        e.storage().instance().get(&DataKey::Count).unwrap_or(0)
    }

    // ------------------------------------------------- admin / pause / params

    /// Block new `post_task` calls. Never touches existing tasks or funds.
    pub fn pause(e: Env) -> Result<(), Error> {
        admin::set_paused(&e, true)
    }

    pub fn unpause(e: Env) -> Result<(), Error> {
        admin::set_paused(&e, false)
    }

    pub fn paused(e: Env) -> bool {
        admin::is_paused(&e)
    }

    /// Queue a timelocked parameter change (admin only).
    pub fn propose_param(e: Env, key: Symbol, value: ParamValue) -> Result<u64, Error> {
        let ok = match (&key, &value) {
            (k, ParamValue::Num(n)) if *k == REVEAL_SECS => *n > 0,
            (k, ParamValue::Num(n)) if *k == BID_BOND || *k == MIN_WINDOW => *n >= 0,
            (k, ParamValue::Addr(_)) if *k == VERIFIER => true,
            (k, _) => *k == admin::ADMIN || *k == admin::PAUSER || *k == admin::TL_DELAY,
        };
        if !ok {
            return Err(Error::InvalidParam);
        }
        admin::propose(&e, &key, &value)
    }

    /// Apply a queued change once its timelock has elapsed (permissionless).
    pub fn apply_param(e: Env, key: Symbol) -> Result<ParamValue, Error> {
        admin::apply(&e, &key)
    }

    pub fn cancel_param(e: Env, key: Symbol) -> Result<(), Error> {
        admin::cancel(&e, &key)
    }

    pub fn get_param(e: Env, key: Symbol) -> Option<ParamValue> {
        admin::param(&e, &key)
    }

    pub fn pending_param(e: Env, key: Symbol) -> Option<PendingParam> {
        admin::pending(&e, &key)
    }
}
