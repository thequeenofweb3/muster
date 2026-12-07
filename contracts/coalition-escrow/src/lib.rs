//! CoalitionEscrow: holds one task's bounty for the lifetime of its coalition
//! and pays each member the share that was committed when the escrow was
//! funded.
//!
//! Funds leave the escrow only through:
//!   * `confirm_milestone`  — the requester accepts a submitted milestone;
//!   * `auto_release`       — anyone, once the requester has been silent for
//!     the coalition's auto-release timeout;
//!   * `resolve_dispute` / `expire_dispute` — and then only the disputed
//!     member's share plus the dispute bond.
//!
//! There is no entrypoint that returns funded escrow to the requester on the
//! requester's say-so, and the pause flag is read by `fund` alone.
//!
//! Explicit consent. A split may commit a member to less than the price it
//! bid (`Flat`, `ShapleyPrecommit`). Such a member has agreed to nothing
//! yet, so the coalition is only `Forming` after `fund`: the deposit is held,
//! no milestone can be submitted, and every below-bid member must call
//! `accept_split` naming the exact amount. When the last one accepts the
//! coalition is formed and everything above applies. If a member calls
//! `decline_split`, or the acceptance window lapses and anyone calls
//! `abort_unformed`, the whole deposit returns to the requester and the task
//! is left `Awarded`, free to be funded again under another split. Neither
//! refund is the requester's to trigger at will: one needs a member's
//! signature, the other a member's silence past a deadline fixed at funding.
#![no_std]

use muster_common::{
    admin::{self, ParamValue, PendingParam},
    attested, bump_instance, get,
    interfaces::{ReputationBridgeClient, TaskBoardClient},
    put, split, Coalition, CoalitionStatus, Dispute, DisputeOutcome, DisputeStatus, Error, Member,
    MilestoneStatus, Outcome, SplitMethod, TaskStatus, BPS,
};
use soroban_sdk::{
    contract, contractevent, contractimpl, contracttype, symbol_short, token, Address, BytesN, Env,
    Symbol, Vec,
};

pub const TASK_BOARD: Symbol = symbol_short!("taskboard");
pub const BRIDGE: Symbol = symbol_short!("bridge");
pub const ARBITER: Symbol = symbol_short!("arbiter");
/// Seconds of requester silence after which a submitted milestone can be released by anyone.
pub const AUTO_SECS: Symbol = symbol_short!("auto_secs");
/// Seconds after which an unresolved dispute expires.
pub const DISPUTE_SECS: Symbol = symbol_short!("disp_secs");
/// Minimum dispute bond, in basis points of the disputed share.
pub const BOND_BPS: Symbol = symbol_short!("bond_bps");
/// Grace added to a member's bid ETA before non-delivery can be claimed.
pub const GRACE_SECS: Symbol = symbol_short!("grace");
/// Seconds a member committed to less than its bid has to accept the split.
pub const ACCEPT_SECS: Symbol = symbol_short!("acc_secs");

#[contracttype]
#[derive(Clone)]
enum DataKey {
    CoalitionCount,
    DisputeCount,
    Coalition(u64),
    Dispute(u64),
    /// task id -> coalition that is funded for it but still forming.
    Forming(u64),
}

#[contractevent]
pub struct CoalitionFunded {
    #[topic]
    pub coalition_id: u64,
    #[topic]
    pub task_id: u64,
    pub requester: Address,
    pub asset: Address,
    pub split_method: SplitMethod,
    pub funded_amount: i128,
    pub members: Vec<Member>,
    pub arbiter: Address,
    pub auto_release_secs: u64,
    pub dispute_expiry_secs: u64,
    pub status: CoalitionStatus,
    /// 0 when no member had to accept (the coalition formed at funding).
    pub accept_deadline: u64,
}

/// A member committed to less than its bid accepted that amount.
#[contractevent]
pub struct SplitAccepted {
    #[topic]
    pub coalition_id: u64,
    #[topic]
    pub subtask_id: u64,
    pub agent: Address,
    pub amount: i128,
    pub bid_price: i128,
    /// True when this was the last outstanding acceptance.
    pub formed: bool,
}

/// A forming coalition was unwound and the deposit returned to the requester.
#[contractevent]
pub struct CoalitionAborted {
    #[topic]
    pub coalition_id: u64,
    #[topic]
    pub task_id: u64,
    pub refunded: i128,
    /// The member that declined, or `None` if the acceptance window lapsed.
    pub declined_by: Option<Address>,
}

#[contractevent]
pub struct MilestoneSubmitted {
    #[topic]
    pub coalition_id: u64,
    #[topic]
    pub subtask_id: u64,
    pub agent: Address,
    pub evidence: Option<BytesN<32>>,
    pub auto_release_at: u64,
    /// True when accepted through `submit_attested` (ADR-0002).
    pub attested: bool,
}

/// A milestone was paid, by requester confirmation or by auto-release.
#[contractevent]
pub struct MilestoneConfirmed {
    #[topic]
    pub coalition_id: u64,
    #[topic]
    pub subtask_id: u64,
    pub agent: Address,
    pub amount: i128,
    pub auto_released: bool,
}

#[contractevent]
pub struct MilestoneDisputed {
    #[topic]
    pub coalition_id: u64,
    #[topic]
    pub subtask_id: u64,
    pub dispute_id: u64,
    pub member: Address,
    pub raised_by: Address,
    pub bond: i128,
    pub expires_at: u64,
}

#[contractevent]
pub struct DisputeClosed {
    #[topic]
    pub coalition_id: u64,
    #[topic]
    pub subtask_id: u64,
    pub dispute_id: u64,
    pub status: DisputeStatus,
    pub member: Address,
    pub to_member: i128,
    pub to_requester: i128,
    pub milestone_status: MilestoneStatus,
}

#[contractevent]
pub struct CoalitionStatusChanged {
    #[topic]
    pub coalition_id: u64,
    pub status: CoalitionStatus,
}

#[contractevent]
pub struct CoalitionDissolved {
    #[topic]
    pub coalition_id: u64,
    #[topic]
    pub task_id: u64,
    pub released: i128,
    pub refunded: i128,
}

#[contract]
pub struct CoalitionEscrow;

fn load(e: &Env, coalition_id: u64) -> Result<Coalition, Error> {
    get(e, &DataKey::Coalition(coalition_id)).ok_or(Error::CoalitionNotFound)
}

fn save(e: &Env, c: &Coalition) {
    put(e, &DataKey::Coalition(c.id), c);
}

fn member_at(c: &Coalition, subtask_id: u64) -> Result<Member, Error> {
    if subtask_id > u32::MAX as u64 {
        return Err(Error::NotMember);
    }
    c.members.get(subtask_id as u32).ok_or(Error::NotMember)
}

fn next(e: &Env, key: &DataKey) -> u64 {
    let id: u64 = e.storage().instance().get(key).unwrap_or(0) + 1;
    e.storage().instance().set(key, &id);
    id
}

/// Best-effort reputation write. A failing or misconfigured bridge must never
/// be able to block a payout, so the result is deliberately ignored.
fn attest(e: &Env, coalition_id: u64, agent: &Address, outcome: Outcome, verified: bool) {
    if let Ok(bridge) = admin::addr(e, &BRIDGE) {
        let _ = ReputationBridgeClient::new(e, &bridge).try_attest_verified(
            &e.current_contract_address(),
            &coalition_id,
            agent,
            &outcome,
            &verified,
        );
    }
}

/// A delivery counts as attested when the coalition required attestation and
/// the member submitted (which, on such a coalition, only `submit_attested` allows).
fn verified_delivery(c: &Coalition, m: &Member, outcome: Outcome) -> bool {
    outcome == Outcome::Delivered && c.attestation.is_required() && m.submitted_at > 0
}

/// Milestones, disputes and dissolution exist only for a formed coalition.
fn require_formed(c: &Coalition) -> Result<(), Error> {
    match c.status {
        CoalitionStatus::Forming | CoalitionStatus::Aborted => Err(Error::CoalitionNotFormed),
        _ => Ok(()),
    }
}

/// Return the whole deposit of a coalition that never formed.
fn abort(e: &Env, c: &mut Coalition, declined_by: Option<Address>) -> Result<(), Error> {
    if c.status != CoalitionStatus::Forming {
        return Err(Error::NotForming);
    }
    if c.released != 0 || c.refunded != 0 {
        return Err(Error::AccountingMismatch);
    }
    c.status = CoalitionStatus::Aborted;
    c.refunded = c.funded_amount;
    save(e, c);
    e.storage()
        .persistent()
        .remove(&DataKey::Forming(c.task_id));
    token::Client::new(e, &c.asset).transfer(
        &e.current_contract_address(),
        &c.requester,
        &c.funded_amount,
    );
    CoalitionStatusChanged {
        coalition_id: c.id,
        status: c.status,
    }
    .publish(e);
    CoalitionAborted {
        coalition_id: c.id,
        task_id: c.task_id,
        refunded: c.funded_amount,
        declined_by,
    }
    .publish(e);
    Ok(())
}

fn is_settled(m: &Member) -> bool {
    matches!(m.status, MilestoneStatus::Paid | MilestoneStatus::Refunded)
}

/// Recompute the coalition status after a state change, mirror it onto the
/// task, and persist the coalition.
fn sync_status(e: &Env, c: &mut Coalition) -> Result<(), Error> {
    if c.status == CoalitionStatus::Dissolved {
        return Err(Error::AlreadyDissolved);
    }
    let status = if c.open_disputes > 0 {
        CoalitionStatus::Disputed
    } else if c.members.iter().all(|m| is_settled(&m)) {
        CoalitionStatus::Complete
    } else if c
        .members
        .iter()
        .all(|m| m.status == MilestoneStatus::Pending)
    {
        CoalitionStatus::Funded
    } else {
        CoalitionStatus::Executing
    };
    if status != c.status {
        c.status = status;
        let task_status = match status {
            CoalitionStatus::Disputed => TaskStatus::Disputed,
            CoalitionStatus::Complete => TaskStatus::Complete,
            _ => TaskStatus::Executing,
        };
        TaskBoardClient::new(e, &admin::addr(e, &TASK_BOARD)?)
            .set_exec_status(&c.task_id, &task_status);
        CoalitionStatusChanged {
            coalition_id: c.id,
            status,
        }
        .publish(e);
    }
    save(e, c);
    Ok(())
}

/// Pay a submitted milestone in full. The status flips to `Paid` before the
/// transfer, so a second attempt fails with `MilestoneNotSubmitted`.
fn pay(e: &Env, c: &mut Coalition, subtask_id: u64, auto_released: bool) -> Result<(), Error> {
    let mut m = member_at(c, subtask_id)?;
    if m.status != MilestoneStatus::Submitted {
        return Err(Error::MilestoneNotSubmitted);
    }
    m.status = MilestoneStatus::Paid;
    m.paid_amount = m.amount;
    c.released += m.amount;
    if c.released + c.refunded > c.funded_amount {
        return Err(Error::AccountingMismatch);
    }
    c.members.set(subtask_id as u32, m.clone());
    token::Client::new(e, &c.asset).transfer(&e.current_contract_address(), &m.agent, &m.amount);
    MilestoneConfirmed {
        coalition_id: c.id,
        subtask_id,
        agent: m.agent.clone(),
        amount: m.amount,
        auto_released,
    }
    .publish(e);
    attest(
        e,
        c.id,
        &m.agent,
        Outcome::Delivered,
        verified_delivery(c, &m, Outcome::Delivered),
    );
    sync_status(e, c)
}

/// Close a dispute, moving exactly `to_member + to_requester == share` out of
/// the escrow and the bond to `bond_to`.
#[allow(clippy::too_many_arguments)]
fn close_dispute(
    e: &Env,
    c: &mut Coalition,
    d: &mut Dispute,
    status: DisputeStatus,
    to_member: i128,
    to_requester: i128,
    milestone_status: MilestoneStatus,
    bond_to: &Address,
    outcome: Option<Outcome>,
) -> Result<(), Error> {
    let mut m = member_at(c, d.subtask_id)?;
    let moved = to_member + to_requester;
    // Either the whole disputed share is distributed, or (member-raised
    // dispute that expired) nothing is and the milestone is restored.
    if to_member < 0 || to_requester < 0 || (moved != m.amount && moved != 0) {
        return Err(Error::AccountingMismatch);
    }
    m.status = milestone_status;
    m.paid_amount = to_member;
    c.released += to_member;
    c.refunded += to_requester;
    if c.released + c.refunded > c.funded_amount {
        return Err(Error::AccountingMismatch);
    }
    c.members.set(d.subtask_id as u32, m.clone());
    c.open_disputes -= 1;
    d.status = status;
    d.resolved_at = e.ledger().timestamp();
    put(e, &DataKey::Dispute(d.id), d);

    let token = token::Client::new(e, &c.asset);
    let this = e.current_contract_address();
    if to_member > 0 {
        token.transfer(&this, &m.agent, &to_member);
    }
    if to_requester > 0 {
        token.transfer(&this, &c.requester, &to_requester);
    }
    if d.bond > 0 {
        token.transfer(&this, bond_to, &d.bond);
    }
    DisputeClosed {
        coalition_id: c.id,
        subtask_id: d.subtask_id,
        dispute_id: d.id,
        status,
        member: m.agent.clone(),
        to_member,
        to_requester,
        milestone_status,
    }
    .publish(e);
    if let Some(o) = outcome {
        attest(e, c.id, &m.agent, o, verified_delivery(c, &m, o));
    }
    sync_status(e, c)
}

#[contractimpl]
impl CoalitionEscrow {
    #[allow(clippy::too_many_arguments)]
    pub fn __constructor(
        e: Env,
        admin: Address,
        pauser: Address,
        timelock_delay_secs: u64,
        task_board: Address,
        reputation_bridge: Address,
        arbiter: Address,
        auto_release_secs: u64,
        dispute_expiry_secs: u64,
        dispute_bond_bps: u32,
        delivery_grace_secs: u64,
        accept_secs: u64,
    ) {
        assert!(
            auto_release_secs > 0
                && dispute_expiry_secs > 0
                && dispute_bond_bps <= BPS
                && accept_secs > 0,
            "invalid parameters"
        );
        admin::init(&e, &admin, &pauser, timelock_delay_secs);
        admin::set_param(&e, &TASK_BOARD, &ParamValue::Addr(task_board));
        admin::set_param(&e, &BRIDGE, &ParamValue::Addr(reputation_bridge));
        admin::set_param(&e, &ARBITER, &ParamValue::Addr(arbiter));
        admin::set_param(&e, &AUTO_SECS, &ParamValue::Num(auto_release_secs as i128));
        admin::set_param(
            &e,
            &DISPUTE_SECS,
            &ParamValue::Num(dispute_expiry_secs as i128),
        );
        admin::set_param(&e, &BOND_BPS, &ParamValue::Num(dispute_bond_bps as i128));
        admin::set_param(
            &e,
            &GRACE_SECS,
            &ParamValue::Num(delivery_grace_secs as i128),
        );
        admin::set_param(&e, &ACCEPT_SECS, &ParamValue::Num(accept_secs as i128));
    }

    /// Fund the coalition of an awarded task.
    ///
    /// `members` must list the task's award winners in subtask order, each
    /// with its share in basis points. The shares must sum to exactly 10,000
    /// and be consistent with `split_method`. The escrow pulls exactly the
    /// task's awarded amount (the sum of the accepted bids) from the
    /// requester; per-member amounts are fixed here and never change.
    ///
    /// If every member's amount is at least the price it bid, the coalition
    /// is formed immediately (`Funded`). Otherwise it is `Forming` until
    /// every member whose amount is below its bid has called `accept_split`;
    /// see the module documentation for the decline and timeout paths.
    pub fn fund(
        e: Env,
        requester: Address,
        task_id: u64,
        members: Vec<(Address, u32)>,
        split_method: SplitMethod,
    ) -> Result<u64, Error> {
        requester.require_auth();
        admin::require_not_paused(&e)?;
        let board = TaskBoardClient::new(&e, &admin::addr(&e, &TASK_BOARD)?);
        let task = board.get_task(&task_id);
        if task.requester != requester {
            return Err(Error::NotRequester);
        }
        if task.status != TaskStatus::Awarded {
            return Err(Error::WrongStatus);
        }
        if e.storage().persistent().has(&DataKey::Forming(task_id)) {
            return Err(Error::FormationPending);
        }
        if members.is_empty() || members.len() != task.awards.len() {
            return Err(Error::MembersMismatch);
        }

        let mut bps: Vec<u32> = Vec::new(&e);
        let mut prices: Vec<i128> = Vec::new(&e);
        let mut sum: u32 = 0;
        for (i, (agent, share)) in members.iter().enumerate() {
            let award = task.awards.get_unchecked(i as u32);
            if award.bidder != agent {
                return Err(Error::MembersMismatch);
            }
            if share == 0 || share > BPS {
                return Err(Error::SharesNotTenThousand);
            }
            sum += share;
            bps.push_back(share);
            prices.push_back(award.price);
        }
        if sum != BPS {
            return Err(Error::SharesNotTenThousand);
        }

        let total = task.awarded_amount;
        let amounts = match split_method {
            SplitMethod::Flat => {
                if bps != split::flat_bps(&e, members.len()) {
                    return Err(Error::SplitMismatch);
                }
                split::amounts_from_bps(&e, total, &bps)?
            }
            SplitMethod::ProportionalToBid => {
                if bps != split::proportional_bps(&e, &prices)? {
                    return Err(Error::SplitMismatch);
                }
                prices.clone()
            }
            SplitMethod::ShapleyPrecommit(_) => split::amounts_from_bps(&e, total, &bps)?,
        };
        let mut check: i128 = 0;
        for a in amounts.iter() {
            if a <= 0 {
                return Err(Error::SplitMismatch);
            }
            check += a;
        }
        if check != total || total <= 0 {
            return Err(Error::AccountingMismatch);
        }

        let now = e.ledger().timestamp();
        let grace = admin::num(&e, &GRACE_SECS) as u64;
        let mut roster: Vec<Member> = Vec::new(&e);
        let mut formed = true;
        for (i, (agent, share)) in members.iter().enumerate() {
            let award = task.awards.get_unchecked(i as u32);
            let amount = amounts.get_unchecked(i as u32);
            // A member is bound by its own bid: being committed that price
            // or more needs no further consent. Less does.
            let accepted = amount >= award.price;
            formed = formed && accepted;
            roster.push_back(Member {
                agent,
                subtask_id: i as u64,
                share_bps: share,
                amount,
                status: MilestoneStatus::Pending,
                deadline: now + award.eta_secs + grace,
                submitted_at: 0,
                evidence: None,
                paid_amount: 0,
                dispute_id: None,
                bid_price: award.price,
                accepted,
            });
        }

        let coalition = Coalition {
            id: next(&e, &DataKey::CoalitionCount),
            task_id,
            requester: requester.clone(),
            asset: task.bounty_asset.clone(),
            split_method: split_method.clone(),
            funded_amount: total,
            funded_at: now,
            released: 0,
            refunded: 0,
            status: if formed {
                CoalitionStatus::Funded
            } else {
                CoalitionStatus::Forming
            },
            members: roster.clone(),
            open_disputes: 0,
            arbiter: admin::addr(&e, &ARBITER)?,
            auto_release_secs: admin::num(&e, &AUTO_SECS) as u64,
            dispute_expiry_secs: admin::num(&e, &DISPUTE_SECS) as u64,
            dispute_bond_bps: admin::num(&e, &BOND_BPS) as u32,
            accept_deadline: if formed {
                0
            } else {
                now + admin::num(&e, &ACCEPT_SECS) as u64
            },
            formed_at: if formed { now } else { 0 },
            attestation: task.attestation.clone(),
        };
        token::Client::new(&e, &coalition.asset).transfer(
            &requester,
            e.current_contract_address(),
            &total,
        );
        save(&e, &coalition);
        bump_instance(&e);
        if formed {
            board.mark_funded(&task_id, &coalition.id);
        } else {
            // The task stays `Awarded` until the coalition forms; this entry
            // is what stops it being funded a second time meanwhile.
            put(&e, &DataKey::Forming(task_id), &coalition.id);
        }
        CoalitionFunded {
            coalition_id: coalition.id,
            task_id,
            requester,
            asset: coalition.asset.clone(),
            split_method,
            funded_amount: total,
            members: roster,
            arbiter: coalition.arbiter.clone(),
            auto_release_secs: coalition.auto_release_secs,
            dispute_expiry_secs: coalition.dispute_expiry_secs,
            status: coalition.status,
            accept_deadline: coalition.accept_deadline,
        }
        .publish(&e);
        Ok(coalition.id)
    }

    /// A member that was committed less than it bid accepts that amount.
    /// `amount` must equal the member's committed amount, so the signature
    /// covers the figure itself and not merely a coalition id. When the last
    /// outstanding member accepts, the coalition is formed: the task moves to
    /// `Executing` and every delivery deadline starts from this moment.
    pub fn accept_split(
        e: Env,
        agent: Address,
        coalition_id: u64,
        subtask_id: u64,
        amount: i128,
    ) -> Result<(), Error> {
        agent.require_auth();
        let mut c = load(&e, coalition_id)?;
        if c.status != CoalitionStatus::Forming {
            return Err(Error::NotForming);
        }
        let now = e.ledger().timestamp();
        if now >= c.accept_deadline {
            return Err(Error::AcceptWindowClosed);
        }
        let mut m = member_at(&c, subtask_id)?;
        if m.agent != agent {
            return Err(Error::NotMember);
        }
        if m.accepted {
            return Err(Error::AlreadyAccepted);
        }
        if amount != m.amount {
            return Err(Error::SplitMismatch);
        }
        m.accepted = true;
        c.members.set(subtask_id as u32, m.clone());
        let formed = c.members.iter().all(|x| x.accepted);
        if formed {
            let waited = now - c.funded_at;
            let mut roster = Vec::new(&e);
            for mut x in c.members.iter() {
                x.deadline += waited;
                roster.push_back(x);
            }
            c.members = roster;
            c.formed_at = now;
            c.status = CoalitionStatus::Funded;
            e.storage()
                .persistent()
                .remove(&DataKey::Forming(c.task_id));
            TaskBoardClient::new(&e, &admin::addr(&e, &TASK_BOARD)?).mark_funded(&c.task_id, &c.id);
        }
        save(&e, &c);
        SplitAccepted {
            coalition_id,
            subtask_id,
            agent,
            amount: m.amount,
            bid_price: m.bid_price,
            formed,
        }
        .publish(&e);
        if formed {
            CoalitionStatusChanged {
                coalition_id,
                status: c.status,
            }
            .publish(&e);
        }
        Ok(())
    }

    /// A member that was committed less than it bid refuses. The coalition
    /// is aborted and the whole deposit returns to the requester at once.
    pub fn decline_split(
        e: Env,
        agent: Address,
        coalition_id: u64,
        subtask_id: u64,
    ) -> Result<(), Error> {
        agent.require_auth();
        let mut c = load(&e, coalition_id)?;
        if c.status != CoalitionStatus::Forming {
            return Err(Error::NotForming);
        }
        let m = member_at(&c, subtask_id)?;
        if m.agent != agent {
            return Err(Error::NotMember);
        }
        if m.accepted {
            return Err(Error::AlreadyAccepted);
        }
        abort(&e, &mut c, Some(agent))
    }

    /// Unwind a coalition that did not form before its acceptance deadline
    /// and return the deposit to the requester. Permissionless.
    pub fn abort_unformed(e: Env, coalition_id: u64) -> Result<(), Error> {
        let mut c = load(&e, coalition_id)?;
        if c.status != CoalitionStatus::Forming {
            return Err(Error::NotForming);
        }
        if e.ledger().timestamp() < c.accept_deadline {
            return Err(Error::AcceptWindowOpen);
        }
        abort(&e, &mut c, None)
    }

    /// A member marks its subtask complete. Starts the auto-release clock.
    pub fn submit_milestone(
        e: Env,
        agent: Address,
        coalition_id: u64,
        subtask_id: u64,
    ) -> Result<(), Error> {
        Self::submit(e, agent, coalition_id, subtask_id, None, false)
    }

    /// Same as `submit_milestone`, additionally recording a hash of the
    /// delivered work so the delivery is attributable on-chain.
    pub fn submit_with_evidence(
        e: Env,
        agent: Address,
        coalition_id: u64,
        subtask_id: u64,
        evidence: BytesN<32>,
    ) -> Result<(), Error> {
        Self::submit(e, agent, coalition_id, subtask_id, Some(evidence), false)
    }

    /// Submit a milestone of an attested coalition (ADR-0002). Accepted only
    /// when the member's latest execution attestation for the task's workload
    /// is valid now, was verified after the coalition formed, and commits to
    /// exactly `evidence`. On such a coalition this is the only way to submit.
    pub fn submit_attested(
        e: Env,
        agent: Address,
        coalition_id: u64,
        subtask_id: u64,
        evidence: BytesN<32>,
    ) -> Result<(), Error> {
        Self::submit(e, agent, coalition_id, subtask_id, Some(evidence), true)
    }

    /// The requester accepts a submitted milestone; the member's committed
    /// share is transferred immediately.
    pub fn confirm_milestone(
        e: Env,
        requester: Address,
        coalition_id: u64,
        subtask_id: u64,
    ) -> Result<(), Error> {
        requester.require_auth();
        let mut c = load(&e, coalition_id)?;
        if c.requester != requester {
            return Err(Error::NotRequester);
        }
        pay(&e, &mut c, subtask_id, false)
    }

    /// Pay a submitted milestone after the requester has been silent for the
    /// coalition's auto-release timeout. Anyone can trigger it.
    pub fn auto_release(
        e: Env,
        caller: Address,
        coalition_id: u64,
        subtask_id: u64,
    ) -> Result<(), Error> {
        caller.require_auth();
        let mut c = load(&e, coalition_id)?;
        let m = member_at(&c, subtask_id)?;
        if m.status != MilestoneStatus::Submitted {
            return Err(Error::MilestoneNotSubmitted);
        }
        if e.ledger().timestamp() < m.submitted_at + c.auto_release_secs {
            return Err(Error::TimeoutNotElapsed);
        }
        pay(&e, &mut c, subtask_id, true)
    }

    /// Open a bonded dispute on one member's milestone. Freezes that share
    /// only; every other member's confirm / auto-release path is untouched.
    ///
    /// * The requester may dispute a submitted milestone (quality), or a
    ///   milestone that is still pending after its delivery deadline
    ///   (non-delivery).
    /// * The member may dispute its own submitted milestone (non-payment).
    pub fn dispute(
        e: Env,
        caller: Address,
        coalition_id: u64,
        subtask_id: u64,
        bond: i128,
    ) -> Result<u64, Error> {
        caller.require_auth();
        let mut c = load(&e, coalition_id)?;
        if c.status == CoalitionStatus::Dissolved {
            return Err(Error::AlreadyDissolved);
        }
        require_formed(&c)?;
        let mut m = member_at(&c, subtask_id)?;
        let now = e.ledger().timestamp();
        let by_requester = caller == c.requester;
        let allowed = match m.status {
            MilestoneStatus::Submitted => by_requester || caller == m.agent,
            MilestoneStatus::Pending => by_requester && now > m.deadline,
            _ => false,
        };
        if !allowed {
            return Err(Error::DisputeNotAllowed);
        }
        let min_bond = (m.amount * c.dispute_bond_bps as i128 / BPS as i128).max(1);
        if bond < min_bond {
            return Err(Error::BondTooLow);
        }
        token::Client::new(&e, &c.asset).transfer(&caller, e.current_contract_address(), &bond);

        let d = Dispute {
            id: next(&e, &DataKey::DisputeCount),
            coalition_id,
            subtask_id,
            member: m.agent.clone(),
            raised_by: caller.clone(),
            by_requester,
            bond,
            prior_status: m.status,
            status: DisputeStatus::Open,
            opened_at: now,
            expires_at: now + c.dispute_expiry_secs,
            resolved_at: 0,
        };
        put(&e, &DataKey::Dispute(d.id), &d);
        m.status = MilestoneStatus::Disputed;
        m.dispute_id = Some(d.id);
        c.members.set(subtask_id as u32, m.clone());
        c.open_disputes += 1;
        MilestoneDisputed {
            coalition_id,
            subtask_id,
            dispute_id: d.id,
            member: m.agent,
            raised_by: caller,
            bond,
            expires_at: d.expires_at,
        }
        .publish(&e);
        sync_status(&e, &mut c)?;
        Ok(d.id)
    }

    /// The coalition's arbiter settles an open dispute. The arbiter can only
    /// direct the disputed member's share and the dispute bond; nothing else
    /// in the escrow is reachable from here.
    pub fn resolve_dispute(
        e: Env,
        arbiter: Address,
        dispute_id: u64,
        outcome: DisputeOutcome,
    ) -> Result<(), Error> {
        arbiter.require_auth();
        let mut d: Dispute =
            get(&e, &DataKey::Dispute(dispute_id)).ok_or(Error::DisputeNotFound)?;
        let mut c = load(&e, d.coalition_id)?;
        if c.arbiter != arbiter {
            return Err(Error::NotArbiter);
        }
        if d.status != DisputeStatus::Open {
            return Err(Error::DisputeNotOpen);
        }
        if e.ledger().timestamp() >= d.expires_at {
            return Err(Error::DisputeExpired);
        }
        let share = member_at(&c, d.subtask_id)?.amount;
        let (member, requester) = (d.member.clone(), c.requester.clone());
        match outcome {
            DisputeOutcome::ForMember => close_dispute(
                &e,
                &mut c,
                &mut d,
                DisputeStatus::ResolvedForMember,
                share,
                0,
                MilestoneStatus::Paid,
                &member,
                Some(Outcome::Delivered),
            ),
            DisputeOutcome::ForRequester => close_dispute(
                &e,
                &mut c,
                &mut d,
                DisputeStatus::ResolvedForRequester,
                0,
                share,
                MilestoneStatus::Refunded,
                &requester,
                Some(Outcome::Failed),
            ),
            DisputeOutcome::Split(member_bps) => {
                if member_bps == 0 || member_bps >= BPS {
                    return Err(Error::InvalidOutcome);
                }
                let to_member = share * member_bps as i128 / BPS as i128;
                let raised_by = d.raised_by.clone();
                close_dispute(
                    &e,
                    &mut c,
                    &mut d,
                    DisputeStatus::ResolvedSplit,
                    to_member,
                    share - to_member,
                    MilestoneStatus::Paid,
                    &raised_by,
                    Some(Outcome::Disputed),
                )
            }
        }
    }

    /// Close a dispute nobody resolved before its expiry. Permissionless.
    ///
    /// * Requester disputed a *submitted* milestone and did not get a ruling:
    ///   the member is paid its share and receives the requester's bond.
    /// * Requester disputed a milestone that was *never submitted* past its
    ///   deadline: non-delivery is evident on-chain, so the share and bond
    ///   return to the requester.
    /// * Member disputed its own milestone and did not get a ruling: the
    ///   milestone returns to `Submitted` (so auto-release still applies) and
    ///   the bond goes to the requester.
    pub fn expire_dispute(e: Env, dispute_id: u64) -> Result<(), Error> {
        let mut d: Dispute =
            get(&e, &DataKey::Dispute(dispute_id)).ok_or(Error::DisputeNotFound)?;
        if d.status != DisputeStatus::Open {
            return Err(Error::DisputeNotOpen);
        }
        if e.ledger().timestamp() < d.expires_at {
            return Err(Error::DisputeNotExpired);
        }
        let mut c = load(&e, d.coalition_id)?;
        let share = member_at(&c, d.subtask_id)?.amount;
        let (member, requester) = (d.member.clone(), c.requester.clone());
        match (d.by_requester, d.prior_status) {
            (true, MilestoneStatus::Submitted) => close_dispute(
                &e,
                &mut c,
                &mut d,
                DisputeStatus::Expired,
                share,
                0,
                MilestoneStatus::Paid,
                &member,
                Some(Outcome::Delivered),
            ),
            (true, _) => close_dispute(
                &e,
                &mut c,
                &mut d,
                DisputeStatus::Expired,
                0,
                share,
                MilestoneStatus::Refunded,
                &requester,
                Some(Outcome::Failed),
            ),
            (false, _) => close_dispute(
                &e,
                &mut c,
                &mut d,
                DisputeStatus::Expired,
                0,
                0,
                MilestoneStatus::Submitted,
                &requester,
                None,
            ),
        }
    }

    /// Mark a fully settled coalition dissolved. Fails while any dispute is
    /// open or any member is unsettled.
    pub fn dissolve(e: Env, caller: Address, coalition_id: u64) -> Result<(), Error> {
        caller.require_auth();
        let mut c = load(&e, coalition_id)?;
        if c.status == CoalitionStatus::Dissolved {
            return Err(Error::AlreadyDissolved);
        }
        require_formed(&c)?;
        if c.open_disputes > 0 {
            return Err(Error::OpenDisputes);
        }
        if !c.members.iter().all(|m| is_settled(&m)) {
            return Err(Error::UnpaidMembers);
        }
        if c.released + c.refunded != c.funded_amount {
            return Err(Error::AccountingMismatch);
        }
        c.status = CoalitionStatus::Dissolved;
        save(&e, &c);
        CoalitionDissolved {
            coalition_id,
            task_id: c.task_id,
            released: c.released,
            refunded: c.refunded,
        }
        .publish(&e);
        Ok(())
    }

    // ---------------------------------------------------------------- views

    pub fn get_coalition(e: Env, coalition_id: u64) -> Result<Coalition, Error> {
        load(&e, coalition_id)
    }

    pub fn get_dispute(e: Env, dispute_id: u64) -> Result<Dispute, Error> {
        get(&e, &DataKey::Dispute(dispute_id)).ok_or(Error::DisputeNotFound)
    }

    pub fn coalition_count(e: Env) -> u64 {
        e.storage()
            .instance()
            .get(&DataKey::CoalitionCount)
            .unwrap_or(0)
    }

    // ------------------------------------------------- admin / pause / params

    /// Block new `fund` calls. In-flight coalitions are unaffected.
    pub fn pause(e: Env) -> Result<(), Error> {
        admin::set_paused(&e, true)
    }

    pub fn unpause(e: Env) -> Result<(), Error> {
        admin::set_paused(&e, false)
    }

    pub fn paused(e: Env) -> bool {
        admin::is_paused(&e)
    }

    pub fn propose_param(e: Env, key: Symbol, value: ParamValue) -> Result<u64, Error> {
        let ok = match (&key, &value) {
            (k, ParamValue::Num(n))
                if *k == AUTO_SECS || *k == DISPUTE_SECS || *k == ACCEPT_SECS =>
            {
                *n > 0
            }
            (k, ParamValue::Num(n)) if *k == BOND_BPS => *n >= 0 && *n <= BPS as i128,
            (k, ParamValue::Num(n)) if *k == GRACE_SECS => *n >= 0,
            (k, _) => {
                *k == ARBITER || *k == admin::ADMIN || *k == admin::PAUSER || *k == admin::TL_DELAY
            }
        };
        if !ok {
            return Err(Error::InvalidParam);
        }
        admin::propose(&e, &key, &value)
    }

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

impl CoalitionEscrow {
    fn submit(
        e: Env,
        agent: Address,
        coalition_id: u64,
        subtask_id: u64,
        evidence: Option<BytesN<32>>,
        attested: bool,
    ) -> Result<(), Error> {
        agent.require_auth();
        let mut c = load(&e, coalition_id)?;
        require_formed(&c)?;
        match (c.attestation.is_required(), attested) {
            (true, false) => return Err(Error::AttestationRequired),
            (false, true) => return Err(Error::NotAttestedTask),
            _ => {}
        }
        let mut m = member_at(&c, subtask_id)?;
        if m.agent != agent {
            return Err(Error::NotMember);
        }
        if m.status != MilestoneStatus::Pending {
            return Err(Error::MilestoneNotPending);
        }
        if let Some(req) = c.attestation.requirement() {
            let att = attested::latest_valid(&e, req, &agent)?;
            if att.verified_ts < c.formed_at || !attested::binds(&att, evidence.as_ref()) {
                return Err(Error::AttestationMismatch);
            }
        }
        m.status = MilestoneStatus::Submitted;
        m.submitted_at = e.ledger().timestamp();
        m.evidence = evidence.clone();
        c.members.set(subtask_id as u32, m.clone());
        MilestoneSubmitted {
            coalition_id,
            subtask_id,
            agent,
            evidence,
            auto_release_at: m.submitted_at + c.auto_release_secs,
            attested,
        }
        .publish(&e);
        sync_status(&e, &mut c)
    }
}
