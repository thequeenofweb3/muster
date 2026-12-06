//! One named test per invariant in PRD §8.
use muster_common::{
    CoalitionStatus, DisputeOutcome, Error, MilestoneStatus, SplitMethod, TaskStatus,
};
use muster_tests::{assert_err, World, AUTO_SECS, BID_WINDOW, DISPUTE_SECS, REVEAL_SECS, UNIT};
use soroban_sdk::vec;

/// 1. No award without a closed bid window.
#[test]
fn invariant_1_no_award_without_closed_bid_window() {
    let w = World::new();
    let task = w.post(100 * UNIT, &[("main", 10_000)], None);
    let bidder = w.agent(10);
    let bid = w.commit(&bidder, task, 0, 50 * UNIT, 60);
    let ids = vec![&w.e, bid.bid_id];

    // Window still running: neither close nor award is possible.
    assert_err!(w.board.try_close_bidding(&task), Error::BidWindowOpen);
    assert_err!(
        w.board.try_award(&w.requester, &task, &ids),
        Error::BidWindowOpen
    );

    // Window elapsed but `close_bidding` not called: still no award.
    w.advance(BID_WINDOW);
    assert_err!(
        w.board.try_award(&w.requester, &task, &ids),
        Error::BidWindowOpen
    );

    // Closed, but the reveal window is still open: no award either, so a
    // requester cannot shut out bidders who have not yet revealed.
    w.board.close_bidding(&task);
    w.reveal(&bid);
    assert_err!(
        w.board.try_award(&w.requester, &task, &ids),
        Error::RevealWindowOpen
    );

    w.advance(REVEAL_SECS);
    w.board.award(&w.requester, &task, &ids);
    assert_eq!(w.board.get_task(&task).status, TaskStatus::Awarded);
}

/// 2. Bids cannot be revealed against a different commitment.
#[test]
fn invariant_2_reveal_must_match_commitment() {
    let w = World::new();
    let task = w.post(100 * UNIT, &[("main", 10_000)], None);
    let bidder = w.agent(10);
    let bid = w.commit(&bidder, task, 0, 50 * UNIT, 60);
    w.close(task);

    // A cheaper price, a different ETA, or a different salt all fail.
    assert_err!(
        w.registry
            .try_reveal_bid(&bidder, &bid.bid_id, &(40 * UNIT), &bid.eta, &bid.salt),
        Error::CommitmentMismatch
    );
    assert_err!(
        w.registry
            .try_reveal_bid(&bidder, &bid.bid_id, &bid.price, &61, &bid.salt),
        Error::CommitmentMismatch
    );
    assert_err!(
        w.registry
            .try_reveal_bid(&bidder, &bid.bid_id, &bid.price, &bid.eta, &w.hash(9)),
        Error::CommitmentMismatch
    );
    // Someone else cannot open it either.
    let other = w.agent(10);
    assert_err!(
        w.registry
            .try_reveal_bid(&other, &bid.bid_id, &bid.price, &bid.eta, &bid.salt),
        Error::NotBidder
    );

    w.reveal(&bid);
    let view = w.registry.get_bid(&bid.bid_id);
    assert_eq!(view.price, Some(50 * UNIT));
    // And it cannot be re-revealed with other terms afterwards.
    assert_err!(
        w.registry
            .try_reveal_bid(&bidder, &bid.bid_id, &bid.price, &bid.eta, &bid.salt),
        Error::BidAlreadyRevealed
    );
}

/// 3. Escrow funds exactly the sum of committed shares.
#[test]
fn invariant_3_escrow_funds_exactly_the_committed_shares() {
    let w = World::new();
    let a = w.awarded_task([200 * UNIT, 500 * UNIT, 100 * UNIT]);
    let shapley = SplitMethod::ShapleyPrecommit(w.hash(7));

    // Shares that do not sum to 10,000 are rejected (under and over).
    assert_err!(
        w.escrow.try_fund(
            &w.requester,
            &a.task_id,
            &w.members(&a, [2_500, 6_250, 1_249]),
            &shapley
        ),
        Error::SharesNotTenThousand
    );
    assert_err!(
        w.escrow.try_fund(
            &w.requester,
            &a.task_id,
            &w.members(&a, [2_500, 6_250, 1_251]),
            &shapley
        ),
        Error::SharesNotTenThousand
    );
    // Shares inconsistent with the declared method are rejected.
    assert_err!(
        w.escrow.try_fund(
            &w.requester,
            &a.task_id,
            &w.members(&a, [2_500, 6_000, 1_500]),
            &SplitMethod::ProportionalToBid
        ),
        Error::SplitMismatch
    );
    assert_err!(
        w.escrow.try_fund(
            &w.requester,
            &a.task_id,
            &w.members(&a, [2_500, 6_250, 1_250]),
            &SplitMethod::Flat
        ),
        Error::SplitMismatch
    );
    // A requester who cannot cover the awarded amount cannot fund at all:
    // there is no partial funding.
    let balance = w.balance(&w.requester);
    w.token
        .transfer(&w.requester, &w.admin, &(balance - 799 * UNIT));
    assert!(w
        .escrow
        .try_fund(
            &w.requester,
            &a.task_id,
            &w.members(&a, [2_500, 6_250, 1_250]),
            &SplitMethod::ProportionalToBid
        )
        .is_err());
    assert_eq!(w.escrow_balance(), 0);
    w.token.transfer(&w.admin, &w.requester, &UNIT);

    // The valid funding moves exactly the task's awarded amount, and the
    // per-member amounts sum to exactly that.
    let before = w.balance(&w.requester);
    let id = w.fund_proportional(&a);
    let c = w.escrow.get_coalition(&id);
    let task = w.board.get_task(&a.task_id);
    assert_eq!(c.funded_amount, 800 * UNIT);
    assert_eq!(c.funded_amount, task.awarded_amount);
    assert_eq!(before - w.balance(&w.requester), 800 * UNIT);
    assert_eq!(w.escrow_balance(), 800 * UNIT);
    assert_eq!(
        c.members.iter().map(|m| m.amount).sum::<i128>(),
        c.funded_amount
    );
    assert_eq!(c.members.iter().map(|m| m.share_bps).sum::<u32>(), 10_000);
    // A task can be funded once.
    assert!(w
        .escrow
        .try_fund(
            &w.requester,
            &a.task_id,
            &w.members(&a, [2_500, 6_250, 1_250]),
            &SplitMethod::ProportionalToBid
        )
        .is_err());
}

/// 4. A member is paid at most once per subtask.
#[test]
fn invariant_4_member_paid_at_most_once() {
    let w = World::new();
    let (a, id) = w.coalition();
    let stranger = w.agent(0);

    w.escrow.submit_milestone(&a.agents[0], &id, &0);
    w.escrow.confirm_milestone(&w.requester, &id, &0);
    assert_eq!(w.balance(&a.agents[0]), 10 * UNIT + 200 * UNIT);

    // Every way of paying again fails and moves nothing.
    assert_err!(
        w.escrow.try_confirm_milestone(&w.requester, &id, &0),
        Error::MilestoneNotSubmitted
    );
    w.advance(AUTO_SECS * 2);
    assert_err!(
        w.escrow.try_auto_release(&stranger, &id, &0),
        Error::MilestoneNotSubmitted
    );
    assert_err!(
        w.escrow.try_submit_milestone(&a.agents[0], &id, &0),
        Error::MilestoneNotPending
    );
    assert_err!(
        w.escrow.try_dispute(&a.agents[0], &id, &0, &(50 * UNIT)),
        Error::DisputeNotAllowed
    );
    assert_eq!(w.balance(&a.agents[0]), 210 * UNIT);
    assert_eq!(w.escrow_balance(), 600 * UNIT);

    // Same for the auto-release path.
    w.escrow.submit_milestone(&a.agents[1], &id, &1);
    w.advance(AUTO_SECS);
    w.escrow.auto_release(&stranger, &id, &1);
    assert_err!(
        w.escrow.try_auto_release(&stranger, &id, &1),
        Error::MilestoneNotSubmitted
    );
    assert_err!(
        w.escrow.try_confirm_milestone(&w.requester, &id, &1),
        Error::MilestoneNotSubmitted
    );
    assert_eq!(w.balance(&a.agents[1]), 510 * UNIT);
    assert_eq!(w.escrow.get_coalition(&id).released, 700 * UNIT);
}

/// 5. A dispute freezes only the disputed member's share.
#[test]
fn invariant_5_dispute_freezes_only_the_disputed_share() {
    let w = World::new();
    let (a, id) = w.coalition();
    let stranger = w.agent(0);
    for i in 0..3u64 {
        w.escrow.submit_milestone(&a.agents[i as usize], &id, &i);
    }
    // Requester disputes member 1 (the 500-token share).
    let dispute = w.escrow.dispute(&w.requester, &id, &1, &(50 * UNIT));
    assert_eq!(
        w.escrow.get_coalition(&id).status,
        CoalitionStatus::Disputed
    );
    assert_eq!(w.board.get_task(&a.task_id).status, TaskStatus::Disputed);

    // The disputed share cannot move ...
    assert_err!(
        w.escrow.try_confirm_milestone(&w.requester, &id, &1),
        Error::MilestoneNotSubmitted
    );
    w.advance(AUTO_SECS);
    assert_err!(
        w.escrow.try_auto_release(&stranger, &id, &1),
        Error::MilestoneNotSubmitted
    );

    // ... while the other two are paid through both paths, dispute still open.
    w.escrow.confirm_milestone(&w.requester, &id, &0);
    w.escrow.auto_release(&stranger, &id, &2);
    assert_eq!(w.balance(&a.agents[0]), 210 * UNIT);
    assert_eq!(w.balance(&a.agents[2]), 110 * UNIT);
    assert_eq!(w.balance(&a.agents[1]), 10 * UNIT);
    // Escrow holds exactly the frozen share plus the bond.
    assert_eq!(w.escrow_balance(), 500 * UNIT + 50 * UNIT);
    assert_eq!(w.escrow.get_dispute(&dispute).bond, 50 * UNIT);
    let c = w.escrow.get_coalition(&id);
    assert_eq!(c.members.get_unchecked(1).status, MilestoneStatus::Disputed);
    assert_eq!(c.open_disputes, 1);
}

/// 6. The requester cannot reclaim funded escrow arbitrarily.
#[test]
fn invariant_6_requester_cannot_reclaim_funded_escrow() {
    let w = World::new();
    let (a, id) = w.coalition();
    let after_fund = w.balance(&w.requester);

    // Cancelling the task is no longer possible ...
    assert_err!(
        w.board.try_cancel(&w.requester, &a.task_id),
        Error::WrongStatus
    );
    // ... nor is dissolving an unsettled coalition ...
    assert_err!(
        w.escrow.try_dissolve(&w.requester, &id),
        Error::UnpaidMembers
    );
    // ... nor claiming non-delivery before the member's deadline ...
    assert_err!(
        w.escrow.try_dispute(&w.requester, &id, &0, &(100 * UNIT)),
        Error::DisputeNotAllowed
    );
    // ... nor acting as arbiter, nor pulling tokens out of the escrow.
    w.escrow.submit_milestone(&a.agents[0], &id, &0);
    let d = w.escrow.dispute(&w.requester, &id, &0, &(20 * UNIT));
    assert_err!(
        w.escrow
            .try_resolve_dispute(&w.requester, &d, &DisputeOutcome::ForRequester),
        Error::NotArbiter
    );
    assert!(w
        .token
        .try_transfer_from(&w.requester, &w.escrow.address, &w.requester, &(100 * UNIT))
        .is_err());
    // The requester is down the bond and has recovered nothing.
    assert_eq!(w.balance(&w.requester), after_fund - 20 * UNIT);

    // A dispute the requester abandons ends up paying the member, and the
    // bond goes to the member too.
    w.advance(DISPUTE_SECS);
    w.escrow.expire_dispute(&d);
    assert_eq!(w.balance(&a.agents[0]), 10 * UNIT + 200 * UNIT + 20 * UNIT);
    assert_eq!(w.balance(&w.requester), after_fund - 20 * UNIT);
    assert_eq!(w.escrow.get_coalition(&id).refunded, 0);
}

/// 7. Pausing cannot move funds, and does not stop in-flight settlement.
#[test]
fn invariant_7_pause_blocks_only_new_business() {
    let w = World::new();
    let (a, id) = w.coalition();
    let pending = w.awarded_task([100 * UNIT, 100 * UNIT, 100 * UNIT]);
    for i in 0..3u64 {
        w.escrow.submit_milestone(&a.agents[i as usize], &id, &i);
    }
    let d = w.escrow.dispute(&w.requester, &id, &2, &(10 * UNIT));

    let escrow_before = w.escrow_balance();
    w.board.pause();
    w.escrow.pause();
    assert!(w.board.paused() && w.escrow.paused());
    // Pausing itself moved nothing.
    assert_eq!(w.escrow_balance(), escrow_before);

    // New business is blocked ...
    assert_err!(
        w.board.try_post_task(
            &w.requester,
            &w.hash(1),
            &(10 * UNIT),
            &w.asset,
            &BID_WINDOW,
            &None
        ),
        Error::Paused
    );
    assert_err!(
        w.escrow.try_fund(
            &w.requester,
            &pending.task_id,
            &w.members(&pending, [3_334, 3_333, 3_333]),
            &SplitMethod::Flat
        ),
        Error::Paused
    );
    // ... and so is the fast path, which is built from the same two calls.
    let members = vec![&w.e, (a.agents[0].clone(), 10 * UNIT, 10_000u32)];
    assert!(w
        .lifecycle
        .try_fast_form_and_execute(&w.requester, &w.hash(3), &members, &w.asset)
        .is_err());

    // ... while confirmation, auto-release, dispute resolution and
    // dissolution of the in-flight coalition all continue.
    w.escrow.confirm_milestone(&w.requester, &id, &0);
    w.advance(AUTO_SECS);
    w.escrow.auto_release(&a.agents[1], &id, &1);
    w.escrow
        .resolve_dispute(&w.arbiter, &d, &DisputeOutcome::ForMember);
    w.escrow.dissolve(&w.requester, &id);
    assert_eq!(w.escrow_balance(), 0);
    assert_eq!(w.balance(&a.agents[2]), 10 * UNIT + 100 * UNIT + 10 * UNIT);

    // The pauser is not the admin and has no other power.
    w.board.unpause();
    w.escrow.unpause();
    w.fund_proportional(&pending);
}

/// 8. Dissolution requires zero open disputes and zero unpaid members.
#[test]
fn invariant_8_dissolve_requires_full_settlement() {
    let w = World::new();
    let (a, id) = w.coalition();
    assert_err!(
        w.escrow.try_dissolve(&w.requester, &id),
        Error::UnpaidMembers
    );

    w.escrow.submit_milestone(&a.agents[0], &id, &0);
    w.escrow.submit_milestone(&a.agents[1], &id, &1);
    w.escrow.confirm_milestone(&w.requester, &id, &0);
    w.escrow.confirm_milestone(&w.requester, &id, &1);
    // One member still pending.
    assert_err!(
        w.escrow.try_dissolve(&w.requester, &id),
        Error::UnpaidMembers
    );

    w.escrow.submit_milestone(&a.agents[2], &id, &2);
    let d = w.escrow.dispute(&a.agents[2], &id, &2, &(10 * UNIT));
    // Everyone else is paid but a dispute is open.
    assert_err!(
        w.escrow.try_dissolve(&w.requester, &id),
        Error::OpenDisputes
    );

    w.escrow
        .resolve_dispute(&w.arbiter, &d, &DisputeOutcome::Split(4_000));
    assert_eq!(
        w.escrow.get_coalition(&id).status,
        CoalitionStatus::Complete
    );
    assert_eq!(w.board.get_task(&a.task_id).status, TaskStatus::Complete);
    w.escrow.dissolve(&a.agents[1], &id);

    let c = w.escrow.get_coalition(&id);
    assert_eq!(c.status, CoalitionStatus::Dissolved);
    assert_eq!(c.released, 200 * UNIT + 500 * UNIT + 40 * UNIT);
    assert_eq!(c.refunded, 60 * UNIT);
    assert_eq!(c.released + c.refunded, c.funded_amount);
    assert_eq!(w.escrow_balance(), 0);
    assert_err!(
        w.escrow.try_dissolve(&w.requester, &id),
        Error::AlreadyDissolved
    );
}

/// 6, on an attested coalition (ADR-0002): revoking the code the members ran
/// gives the requester no way around the escrow either.
#[test]
fn invariant_6_holds_on_attested_coalitions() {
    let w = World::new();
    let a = w.attestor();
    let (m, id) = w.attested_coalition(&a);
    let after_fund = w.balance(&w.requester);
    let work = a.attest(&w, &m.agents[0], b"done");
    w.escrow.submit_attested(&m.agents[0], &id, &0, &work);
    a.revoke(&w);
    a.revoke_issuer_key(&w);

    assert_err!(
        w.escrow.try_dissolve(&w.requester, &id),
        Error::UnpaidMembers
    );
    assert_err!(
        w.escrow.try_dispute(&w.requester, &id, &1, &(100 * UNIT)),
        Error::DisputeNotAllowed
    );
    // The valid submission stands and auto-releases.
    w.advance(AUTO_SECS);
    w.escrow.auto_release(&m.agents[0], &id, &0);
    assert_eq!(w.balance(&m.agents[0]), 10 * UNIT + m.prices[0]);
    assert_eq!(w.balance(&w.requester), after_fund);
    assert_eq!(w.escrow.get_coalition(&id).refunded, 0);
}

/// 7, on an attested coalition: with the escrow paused and the members'
/// measurement revoked, in-flight settlement still completes, because no
/// settlement path reads the verifier.
#[test]
fn invariant_7_holds_on_attested_coalitions() {
    let w = World::new();
    let a = w.attestor();
    let (m, id) = w.attested_coalition(&a);
    for i in 0..3u64 {
        let agent = &m.agents[i as usize];
        let work = a.attest(&w, agent, &[i as u8]);
        w.escrow.submit_attested(agent, &id, &i, &work);
    }
    let d = w.escrow.dispute(&w.requester, &id, &2, &(10 * UNIT));
    w.board.pause();
    w.escrow.pause();
    a.revoke(&w);

    w.escrow.confirm_milestone(&w.requester, &id, &0);
    w.advance(AUTO_SECS);
    w.escrow.auto_release(&m.agents[1], &id, &1);
    w.escrow
        .resolve_dispute(&w.arbiter, &d, &DisputeOutcome::ForMember);
    w.escrow.dissolve(&w.requester, &id);
    assert_eq!(w.escrow_balance(), 0);
    for i in 0..2 {
        assert_eq!(w.balance(&m.agents[i]), 10 * UNIT + m.prices[i]);
    }
    assert_eq!(w.balance(&m.agents[2]), 10 * UNIT + m.prices[2] + 10 * UNIT);
}
