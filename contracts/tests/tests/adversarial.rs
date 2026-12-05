//! Adversarial scenarios from PRD §10: Sybil bidders, late reveals,
//! non-revealing bidders, a silent requester, hostage-taking by dispute,
//! double payment, arbiter overreach and missing authorisation.
use muster_common::{
    BidStatus, DisputeOutcome, DisputeStatus, Error, MilestoneStatus, Outcome, SplitMethod,
    TaskStatus,
};
use muster_tests::{
    assert_err, World, AUTO_SECS, BID_BOND, BID_WINDOW, DISPUTE_SECS, GRACE_SECS, REVEAL_SECS, UNIT,
};
use soroban_sdk::{testutils::Address as _, vec, Address};

#[test]
fn sybil_bidders_are_stopped_by_a_reputation_floor_and_pay_bonds_without_one() {
    let w = World::new();

    // Build one agent with real coalition history (score 20).
    let (a, id) = w.coalition();
    w.escrow.submit_milestone(&a.agents[0], &id, &0);
    w.escrow.confirm_milestone(&w.requester, &id, &0);
    let veteran = a.agents[0].clone();
    assert_eq!(w.bridge.score(&veteran), 20);

    // A task that opts into a reputation floor: fresh Sybil identities
    // cannot even commit, however many the operator creates.
    let gated = w.post(100 * UNIT, &[("main", 10_000)], Some(10));
    for _ in 0..5 {
        let sybil = w.agent(10);
        let c = w.commitment(&sybil, gated, 0, 10 * UNIT, 60, &w.hash(1));
        assert_err!(
            w.registry.try_commit_bid(&sybil, &gated, &Some(0), &c),
            Error::ReputationTooLow
        );
    }
    let bid = w.commit(&veteran, gated, 0, 60 * UNIT, 60);
    assert_eq!(w.registry.get_bid(&bid.bid_id).reputation_at_bid, 20);

    // Without a floor Sybils can commit, but every identity must lock a bond,
    // gets exactly one bid per subtask, learns nothing during the window
    // (prices stay sealed), and forfeits the bond unless it reveals.
    let open = w.post(100 * UNIT, &[("main", 10_000)], None);
    let honest = w.agent(10);
    let honest_bid = w.commit(&honest, open, 0, 70 * UNIT, 60);
    let mut sybils = std::vec::Vec::new();
    for i in 0..4 {
        let s = w.agent(1);
        let b = w.commit(&s, open, 0, (60 - i) * UNIT, 60);
        assert_eq!(w.balance(&s), UNIT - BID_BOND);
        assert_err!(
            w.registry.try_commit_bid(&s, &open, &Some(0), &b.salt),
            Error::DuplicateBid
        );
        sybils.push((s, b));
    }
    for v in w.registry.bids_for_task(&open).iter() {
        assert_eq!(v.price, None, "prices must stay sealed during the window");
    }
    w.close(open);
    w.reveal(&honest_bid);
    w.reveal(&sybils[0].1);
    w.end_reveal();
    let requester_before = w.balance(&w.requester);
    assert_eq!(w.registry.sweep_unrevealed(&open), 3);
    assert_eq!(w.balance(&w.requester) - requester_before, 3 * BID_BOND);
    assert_eq!(
        w.balance(&w.registry.address),
        BID_BOND,
        "only the gated task's live bond remains"
    );
}

#[test]
fn late_reveal_is_rejected_and_the_bond_is_forfeited() {
    let w = World::new();
    let task = w.post(100 * UNIT, &[("main", 10_000)], None);
    let (punctual, late) = (w.agent(10), w.agent(10));
    let b1 = w.commit(&punctual, task, 0, 80 * UNIT, 60);
    let b2 = w.commit(&late, task, 0, 40 * UNIT, 60);

    // Too early: the window has not closed, revealing would leak the price.
    assert_err!(
        w.registry
            .try_reveal_bid(&late, &b2.bid_id, &b2.price, &b2.eta, &b2.salt),
        Error::RevealNotOpen
    );
    // A new commitment after the window is refused.
    w.close(task);
    let sniper = w.agent(10);
    let c = w.commitment(&sniper, task, 0, 39 * UNIT, 60, &w.hash(4));
    assert_err!(
        w.registry.try_commit_bid(&sniper, &task, &Some(0), &c),
        Error::BidWindowClosed
    );

    w.reveal(&b1);
    w.advance(REVEAL_SECS);
    // Too late: the cheaper bid can no longer be opened ...
    assert_err!(
        w.registry
            .try_reveal_bid(&late, &b2.bid_id, &b2.price, &b2.eta, &b2.salt),
        Error::RevealClosed
    );
    // ... cannot be awarded ...
    assert_err!(
        w.board
            .try_award(&w.requester, &task, &vec![&w.e, b2.bid_id]),
        Error::BidNotRevealed
    );
    // ... and its bond goes to the requester.
    let before = w.balance(&w.requester);
    assert_eq!(w.registry.sweep_unrevealed(&task), 1);
    assert_eq!(w.balance(&w.requester), before + BID_BOND);
    assert_eq!(w.registry.get_bid(&b2.bid_id).status, BidStatus::Void);
    assert_eq!(w.balance(&late), 10 * UNIT - BID_BOND);
    assert_eq!(w.balance(&punctual), 10 * UNIT);

    w.board.award(&w.requester, &task, &vec![&w.e, b1.bid_id]);
    assert_eq!(w.registry.get_bid(&b1.bid_id).status, BidStatus::Selected);
    // Sweeping twice forfeits nothing more.
    assert_eq!(w.registry.sweep_unrevealed(&task), 0);
}

#[test]
fn non_revealing_bidder_forfeits_but_cancelled_task_returns_bonds() {
    let w = World::new();
    let task = w.post(100 * UNIT, &[("main", 10_000)], None);
    let ghost = w.agent(10);
    w.commit(&ghost, task, 0, 10 * UNIT, 60);
    // Sweeping before the reveal window ends is not possible.
    w.close(task);
    assert_err!(
        w.registry.try_sweep_unrevealed(&task),
        Error::RevealWindowOpen
    );
    w.end_reveal();
    assert_eq!(w.registry.sweep_unrevealed(&task), 1);
    assert_eq!(w.balance(&ghost), 10 * UNIT - BID_BOND);
    assert_eq!(w.balance(&w.registry.address), 0);

    // If the requester cancels, bidders are made whole instead.
    let cancelled = w.post(100 * UNIT, &[("main", 10_000)], None);
    let bidder = w.agent(10);
    let b = w.commit(&bidder, cancelled, 0, 10 * UNIT, 60);
    w.board.cancel(&w.requester, &cancelled);
    assert_eq!(w.registry.sweep_unrevealed(&cancelled), 1);
    assert_eq!(w.balance(&bidder), 10 * UNIT);
    assert_eq!(w.registry.get_bid(&b.bid_id).bond_held, 0);
}

#[test]
fn copied_commitment_cannot_be_opened_by_the_copier() {
    let w = World::new();
    let task = w.post(100 * UNIT, &[("a", 5_000), ("b", 5_000)], None);
    let other_task = w.post(100 * UNIT, &[("a", 5_000), ("b", 5_000)], None);
    let (victim, copier) = (w.agent(10), w.agent(10));
    let original = w.commit(&victim, task, 0, 30 * UNIT, 60);
    let stolen = w.registry.get_bid(&original.bid_id).commitment;

    // The copier front-runs with the very same commitment bytes, on the same
    // subtask, on the other subtask, and on another task.
    let same = w.registry.commit_bid(&copier, &task, &Some(0), &stolen);
    let other_subtask = w.registry.commit_bid(&copier, &task, &Some(1), &stolen);
    let replay = w
        .registry
        .commit_bid(&copier, &other_task, &Some(0), &stolen);
    w.close(task);
    w.board.close_bidding(&other_task);

    // The victim reveals; the opening is now public.
    w.reveal(&original);
    // None of the copies opens with the victim's parameters: the preimage
    // binds the bidder, the task and the subtask.
    for id in [same, other_subtask, replay] {
        assert_err!(
            w.registry
                .try_reveal_bid(&copier, &id, &original.price, &original.eta, &original.salt),
            Error::CommitmentMismatch
        );
    }
    w.end_reveal();
    assert_eq!(w.registry.sweep_unrevealed(&task), 2);
    assert_eq!(w.registry.sweep_unrevealed(&other_task), 1);
    assert_eq!(w.balance(&copier), 10 * UNIT - 3 * BID_BOND);
}

#[test]
fn reveal_validity_checks() {
    let w = World::new();
    let task = w.post(100 * UNIT, &[("a", 5_000), ("b", 5_000)], None);
    let (over, zero_eta) = (w.agent(10), w.agent(10));
    // Subtask "a" is capped at 50% of the bounty.
    let b_over = w.commit(&over, task, 0, 51 * UNIT, 60);
    let b_eta = w.commit(&zero_eta, task, 1, 10 * UNIT, 0);
    // Bidding on a subtask that does not exist, or with no subtask on a
    // decomposed task, is refused.
    let c = w.hash(1);
    assert_err!(
        w.registry.try_commit_bid(&over, &task, &Some(2), &c),
        Error::InvalidSubtask
    );
    assert_err!(
        w.registry.try_commit_bid(&over, &task, &None, &c),
        Error::InvalidSubtask
    );
    w.close(task);
    assert_err!(
        w.registry.try_reveal_bid(
            &over,
            &b_over.bid_id,
            &b_over.price,
            &b_over.eta,
            &b_over.salt
        ),
        Error::InvalidPrice
    );
    assert_err!(
        w.registry.try_reveal_bid(
            &zero_eta,
            &b_eta.bid_id,
            &b_eta.price,
            &b_eta.eta,
            &b_eta.salt
        ),
        Error::InvalidPrice
    );
}

#[test]
fn award_must_cover_every_subtask_exactly_once_with_this_tasks_bids() {
    let w = World::new();
    let task = w.post(100 * UNIT, &[("a", 5_000), ("b", 5_000)], None);
    let other = w.post(100 * UNIT, &[("main", 10_000)], None);
    let (x, y, z) = (w.agent(10), w.agent(10), w.agent(10));
    let a1 = w.commit(&x, task, 0, 30 * UNIT, 60);
    let a2 = w.commit(&y, task, 0, 20 * UNIT, 60);
    let b1 = w.commit(&z, task, 1, 40 * UNIT, 60);
    let foreign = w.commit(&z, other, 0, 40 * UNIT, 60);
    w.close(task);
    w.board.close_bidding(&other);
    for b in [&a1, &a2, &b1, &foreign] {
        w.reveal(b);
    }
    w.end_reveal();
    let stranger = w.agent(0);
    assert_err!(
        w.board
            .try_award(&stranger, &task, &vec![&w.e, a1.bid_id, b1.bid_id]),
        Error::NotRequester
    );
    assert_err!(
        w.board
            .try_award(&w.requester, &task, &vec![&w.e, a1.bid_id]),
        Error::SubtaskNotCovered
    );
    assert_err!(
        w.board
            .try_award(&w.requester, &task, &vec![&w.e, a1.bid_id, a2.bid_id]),
        Error::SubtaskNotCovered
    );
    assert_err!(
        w.board
            .try_award(&w.requester, &task, &vec![&w.e, a1.bid_id, foreign.bid_id]),
        Error::BidNotFound
    );
    w.board
        .award(&w.requester, &task, &vec![&w.e, b1.bid_id, a2.bid_id]);
    let t = w.board.get_task(&task);
    assert_eq!(t.awarded_amount, 60 * UNIT);
    assert_eq!(t.awards.get_unchecked(0).bidder, y);
    assert_eq!(w.registry.get_bid(&a1.bid_id).status, BidStatus::Rejected);
    // Awarding twice is impossible.
    assert_err!(
        w.board
            .try_award(&w.requester, &task, &vec![&w.e, a1.bid_id, b1.bid_id]),
        Error::WrongStatus
    );
}

#[test]
fn silent_requester_cannot_hold_payout_hostage() {
    let w = World::new();
    let (a, id) = w.coalition();
    let keeper = w.agent(0);
    w.escrow.submit_milestone(&a.agents[1], &id, &1);

    // Not before the timeout ...
    w.advance(AUTO_SECS - 1);
    assert_err!(
        w.escrow.try_auto_release(&keeper, &id, &1),
        Error::TimeoutNotElapsed
    );
    // ... and never for a milestone that was not submitted.
    assert_err!(
        w.escrow.try_auto_release(&keeper, &id, &0),
        Error::MilestoneNotSubmitted
    );

    // After it, a third party with no role releases the payment.
    w.advance(1);
    w.escrow.auto_release(&keeper, &id, &1);
    assert_eq!(w.balance(&a.agents[1]), 510 * UNIT);
    assert_eq!(
        w.balance(&keeper),
        0,
        "the keeper gains nothing and needs nothing"
    );
    assert_eq!(w.bridge.agent_record(&a.agents[1]).delivered, 1);
}

#[test]
fn dispute_on_one_member_does_not_delay_the_others_and_arbiter_is_bounded() {
    let w = World::new();
    let (a, id) = w.coalition();
    for i in 0..3u64 {
        w.escrow.submit_milestone(&a.agents[i as usize], &id, &i);
    }
    let requester_before = w.balance(&w.requester);

    // Bond below the minimum (10% of the 500 share) is refused; outsiders
    // and other members cannot dispute someone else's milestone.
    assert_err!(
        w.escrow.try_dispute(&w.requester, &id, &1, &(49 * UNIT)),
        Error::BondTooLow
    );
    assert_err!(
        w.escrow.try_dispute(&a.agents[0], &id, &1, &(50 * UNIT)),
        Error::DisputeNotAllowed
    );
    assert_err!(
        w.escrow.try_dispute(&w.agent(100), &id, &1, &(50 * UNIT)),
        Error::DisputeNotAllowed
    );

    let d = w.escrow.dispute(&w.requester, &id, &1, &(50 * UNIT));
    // A second dispute on the same milestone cannot stack.
    assert_err!(
        w.escrow.try_dispute(&a.agents[1], &id, &1, &(50 * UNIT)),
        Error::DisputeNotAllowed
    );

    // Others are paid while the dispute is open.
    w.escrow.confirm_milestone(&w.requester, &id, &0);
    w.escrow.confirm_milestone(&w.requester, &id, &2);
    assert_eq!(w.balance(&a.agents[0]), 210 * UNIT);
    assert_eq!(w.balance(&a.agents[2]), 110 * UNIT);

    // Only the arbiter snapshotted at funding can rule, only once, and only
    // with a sane split.
    let impostor = Address::generate(&w.e);
    assert_err!(
        w.escrow
            .try_resolve_dispute(&impostor, &d, &DisputeOutcome::ForRequester),
        Error::NotArbiter
    );
    assert_err!(
        w.escrow
            .try_resolve_dispute(&w.arbiter, &d, &DisputeOutcome::Split(10_000)),
        Error::InvalidOutcome
    );
    assert_err!(
        w.escrow
            .try_resolve_dispute(&w.arbiter, &d, &DisputeOutcome::Split(0)),
        Error::InvalidOutcome
    );
    assert_err!(
        w.escrow
            .try_resolve_dispute(&w.arbiter, &(d + 1), &DisputeOutcome::ForMember),
        Error::DisputeNotFound
    );

    w.escrow
        .resolve_dispute(&w.arbiter, &d, &DisputeOutcome::ForRequester);
    assert_err!(
        w.escrow
            .try_resolve_dispute(&w.arbiter, &d, &DisputeOutcome::ForMember),
        Error::DisputeNotOpen
    );
    assert_err!(w.escrow.try_expire_dispute(&d), Error::DisputeNotOpen);

    // The ruling moved exactly the disputed share and the bond: the
    // requester got 500 back plus its own bond, the arbiter got nothing, the
    // paid members kept everything, the escrow is empty.
    assert_eq!(w.balance(&w.requester), requester_before + 500 * UNIT);
    assert_eq!(w.balance(&w.arbiter), 0);
    assert_eq!(w.balance(&a.agents[1]), 10 * UNIT);
    assert_eq!(w.escrow_balance(), 0);
    let c = w.escrow.get_coalition(&id);
    assert_eq!(c.members.get_unchecked(1).status, MilestoneStatus::Refunded);
    assert_eq!((c.released, c.refunded), (300 * UNIT, 500 * UNIT));
    assert_eq!(
        w.escrow.get_dispute(&d).status,
        DisputeStatus::ResolvedForRequester
    );
    assert_eq!(w.bridge.agent_record(&a.agents[1]).failed, 1);
    w.escrow.dissolve(&w.requester, &id);
    assert_eq!(w.board.get_task(&a.task_id).status, TaskStatus::Complete);
}

#[test]
fn arbiter_cannot_touch_undisputed_funds_or_rule_after_expiry() {
    let w = World::new();
    let (a, id) = w.coalition();
    let (b, id2) = w.coalition();
    w.escrow.submit_milestone(&a.agents[2], &id, &2);
    let d = w.escrow.dispute(&a.agents[2], &id, &2, &(10 * UNIT));
    let escrow_before = w.escrow_balance();
    assert_eq!(escrow_before, 1_600 * UNIT + 10 * UNIT);

    // There is no dispute on the other coalition or the other members, so the
    // arbiter has nothing to call for them.
    assert_err!(
        w.escrow
            .try_resolve_dispute(&w.arbiter, &(d + 1), &DisputeOutcome::ForRequester),
        Error::DisputeNotFound
    );
    assert_err!(
        w.escrow.try_confirm_milestone(&w.arbiter, &id2, &0),
        Error::NotRequester
    );
    let _ = b;

    // After expiry the arbiter can no longer rule; the deterministic expiry
    // outcome applies instead. A member-raised dispute restores the
    // milestone and the bond goes to the requester.
    w.advance(DISPUTE_SECS);
    assert_err!(
        w.escrow
            .try_resolve_dispute(&w.arbiter, &d, &DisputeOutcome::ForRequester),
        Error::DisputeExpired
    );
    let requester_before = w.balance(&w.requester);
    w.escrow.expire_dispute(&d);
    assert_eq!(w.balance(&w.requester), requester_before + 10 * UNIT);
    assert_eq!(w.escrow.get_dispute(&d).status, DisputeStatus::Expired);
    let m = w.escrow.get_coalition(&id).members.get_unchecked(2);
    assert_eq!(m.status, MilestoneStatus::Submitted);
    // The member is still paid in full via auto-release.
    w.escrow.auto_release(&a.agents[2], &id, &2);
    assert_eq!(w.balance(&a.agents[2]), 10 * UNIT - 10 * UNIT + 100 * UNIT);
    assert_eq!(w.escrow_balance(), 1_500 * UNIT);
}

#[test]
fn non_delivery_is_refundable_only_through_a_dispute_after_the_deadline() {
    let w = World::new();
    let (a, id) = w.coalition();
    let requester_before = w.balance(&w.requester);
    w.escrow.submit_milestone(&a.agents[0], &id, &0);
    w.escrow.confirm_milestone(&w.requester, &id, &0);

    // Member 1 never delivers. Before its deadline (eta 60s + grace) nothing
    // can be claimed.
    w.advance(60 + GRACE_SECS);
    assert_err!(
        w.escrow.try_dispute(&w.requester, &id, &1, &(50 * UNIT)),
        Error::DisputeNotAllowed
    );
    w.advance(1);
    let d = w.escrow.dispute(&w.requester, &id, &1, &(50 * UNIT));
    // The member can no longer sneak a submission in.
    assert_err!(
        w.escrow.try_submit_milestone(&a.agents[1], &id, &1),
        Error::MilestoneNotPending
    );
    assert_err!(w.escrow.try_expire_dispute(&d), Error::DisputeNotExpired);

    // Nobody rules. Non-delivery is evident on-chain, so on expiry the share
    // and the bond return to the requester.
    w.advance(DISPUTE_SECS);
    w.escrow.expire_dispute(&d);
    assert_eq!(w.balance(&w.requester), requester_before + 500 * UNIT);
    assert_eq!(w.balance(&a.agents[1]), 10 * UNIT);
    assert_eq!(w.bridge.agent_record(&a.agents[1]).failed, 1);
    assert_eq!(w.bridge.score(&a.agents[1]), 0);

    // Member 2 delivers late; late delivery is still payable.
    w.escrow.submit_milestone(&a.agents[2], &id, &2);
    w.escrow.confirm_milestone(&w.requester, &id, &2);
    w.escrow.dissolve(&w.requester, &id);
    assert_eq!(w.escrow_balance(), 0);
}

#[test]
fn only_the_member_can_submit_and_only_the_requester_can_confirm() {
    let w = World::new();
    let (a, id) = w.coalition();
    assert_err!(
        w.escrow.try_submit_milestone(&a.agents[0], &id, &1),
        Error::NotMember
    );
    assert_err!(
        w.escrow.try_submit_milestone(&w.requester, &id, &0),
        Error::NotMember
    );
    assert_err!(
        w.escrow.try_submit_milestone(&a.agents[0], &id, &3),
        Error::NotMember
    );
    assert_err!(
        w.escrow.try_submit_milestone(&a.agents[0], &99, &0),
        Error::CoalitionNotFound
    );
    w.escrow
        .submit_with_evidence(&a.agents[0], &id, &0, &w.hash(42));
    assert_eq!(
        w.escrow
            .get_coalition(&id)
            .members
            .get_unchecked(0)
            .evidence,
        Some(w.hash(42))
    );
    assert_err!(
        w.escrow.try_confirm_milestone(&a.agents[0], &id, &0),
        Error::NotRequester
    );
    assert_err!(
        w.escrow.try_confirm_milestone(&w.requester, &id, &1),
        Error::MilestoneNotSubmitted
    );
}

#[test]
fn funding_must_name_exactly_the_award_winners() {
    let w = World::new();
    let a = w.awarded_task([200 * UNIT, 500 * UNIT, 100 * UNIT]);
    let crony = w.agent(0);
    let shapley = SplitMethod::ShapleyPrecommit(w.hash(7));
    // Swapping a winner for someone else, reordering, or dropping a member.
    let swapped = vec![
        &w.e,
        (a.agents[0].clone(), 2_500u32),
        (crony.clone(), 6_250u32),
        (a.agents[2].clone(), 1_250u32),
    ];
    assert_err!(
        w.escrow
            .try_fund(&w.requester, &a.task_id, &swapped, &shapley),
        Error::MembersMismatch
    );
    let reordered = vec![
        &w.e,
        (a.agents[1].clone(), 2_500u32),
        (a.agents[0].clone(), 6_250u32),
        (a.agents[2].clone(), 1_250u32),
    ];
    assert_err!(
        w.escrow
            .try_fund(&w.requester, &a.task_id, &reordered, &shapley),
        Error::MembersMismatch
    );
    let short = vec![
        &w.e,
        (a.agents[0].clone(), 5_000u32),
        (a.agents[1].clone(), 5_000u32),
    ];
    assert_err!(
        w.escrow
            .try_fund(&w.requester, &a.task_id, &short, &shapley),
        Error::MembersMismatch
    );
    // Somebody other than the requester cannot fund (and so choose the split).
    assert_err!(
        w.escrow.try_fund(
            &crony,
            &a.task_id,
            &w.members(&a, [2_500, 6_250, 1_250]),
            &shapley
        ),
        Error::NotRequester
    );
    // Unawarded tasks cannot be funded.
    let open = w.post(10 * UNIT, &[("main", 10_000)], None);
    assert_err!(
        w.escrow.try_fund(
            &w.requester,
            &open,
            &vec![&w.e, (crony, 10_000u32)],
            &SplitMethod::Flat
        ),
        Error::WrongStatus
    );
}

#[test]
fn every_user_action_requires_the_actors_authorisation() {
    let w = World::new();
    let (a, id) = w.coalition();
    let task = w.post(100 * UNIT, &[("main", 10_000)], None);
    let bidder = w.agent(10);
    let bid = w.commit(&bidder, task, 0, 10 * UNIT, 60);
    w.escrow.submit_milestone(&a.agents[0], &id, &0);
    w.escrow.submit_milestone(&a.agents[1], &id, &1);
    let d = w.escrow.dispute(&w.requester, &id, &1, &(50 * UNIT));
    w.advance(BID_WINDOW);

    // Drop every mocked authorisation: nothing below may succeed.
    w.e.set_auths(&[]);
    let h = w.hash(1);
    assert!(w
        .board
        .try_post_task(&w.requester, &h, &UNIT, &w.asset, &BID_WINDOW, &None)
        .is_err());
    assert!(w
        .board
        .try_award(&w.requester, &task, &vec![&w.e, bid.bid_id])
        .is_err());
    assert!(w.board.try_cancel(&w.requester, &task).is_err());
    assert!(w.board.try_pause().is_err());
    assert!(w.board.try_mark_funded(&task, &1).is_err());
    assert!(w
        .board
        .try_set_exec_status(&a.task_id, &TaskStatus::Complete)
        .is_err());
    assert!(w
        .board
        .try_post_fast(
            &w.requester,
            &h,
            &w.asset,
            &vec![&w.e, (bidder.clone(), UNIT)],
            &60
        )
        .is_err());
    assert!(w
        .registry
        .try_commit_bid(&a.agents[0], &task, &Some(0), &h)
        .is_err());
    assert!(w
        .registry
        .try_reveal_bid(&bidder, &bid.bid_id, &bid.price, &bid.eta, &bid.salt)
        .is_err());
    assert!(w
        .registry
        .try_record_winners(
            &task,
            &vec![&w.e, bid.bid_id],
            &1,
            &muster_common::SelectionRule::Manual
        )
        .is_err());
    assert!(w
        .escrow
        .try_submit_milestone(&a.agents[2], &id, &2)
        .is_err());
    assert!(w
        .escrow
        .try_confirm_milestone(&w.requester, &id, &0)
        .is_err());
    assert!(w.escrow.try_auto_release(&bidder, &id, &0).is_err());
    assert!(w
        .escrow
        .try_dispute(&a.agents[0], &id, &0, &(20 * UNIT))
        .is_err());
    assert!(w
        .escrow
        .try_resolve_dispute(&w.arbiter, &d, &DisputeOutcome::ForMember)
        .is_err());
    assert!(w.escrow.try_dissolve(&w.requester, &id).is_err());
    assert!(w.escrow.try_pause().is_err());
    assert!(w
        .bridge
        .try_attest(&w.escrow.address, &id, &bidder, &Outcome::Delivered)
        .is_err());
    assert!(w
        .lifecycle
        .try_fast_form_and_execute(
            &w.requester,
            &h,
            &vec![&w.e, (bidder.clone(), UNIT, 10_000u32)],
            &w.asset
        )
        .is_err());
    assert!(w.lifecycle.try_fast_settle(&w.requester, &id).is_err());

    // The permissionless transitions are exactly the ones that need no key.
    w.board.close_bidding(&task);
}

#[test]
fn bid_ids_depend_only_on_task_subtask_and_bidder() {
    let w = World::new();
    let first = w.post(100 * UNIT, &[("a", 5_000), ("b", 5_000)], None);
    let second = w.post(100 * UNIT, &[("main", 10_000)], None);
    let (x, y) = (w.agent(10), w.agent(10));
    // Known before committing, and unaffected by who else bids or in what
    // order: nothing about an id comes from a counter other bidders move.
    let predicted = w.registry.bid_id(&first, &1, &x);
    let other = w.commit(&y, first, 1, 10 * UNIT, 60).bid_id;
    let elsewhere = w.commit(&x, second, 0, 10 * UNIT, 60).bid_id;
    let mine = w.commit(&x, first, 1, 10 * UNIT, 60).bid_id;
    assert_eq!(mine, predicted);
    assert_eq!(other, w.registry.bid_id(&first, &1, &y));
    assert_eq!(elsewhere, w.registry.bid_id(&second, &0, &x));
    // Distinct in every component.
    let mut all = std::vec![mine, other, elsewhere, w.registry.bid_id(&first, &0, &x)];
    all.sort();
    all.dedup();
    assert_eq!(all.len(), 4);
    assert_eq!(w.registry.get_bid(&mine).bidder, x);
    assert_eq!(w.registry.get_bid(&mine).task_id, first);
    assert_eq!(
        w.registry
            .bids_for_task(&first)
            .iter()
            .map(|b| b.bid_id)
            .collect::<std::vec::Vec<_>>(),
        std::vec![other, mine]
    );
    assert_err!(w.registry.try_get_bid(&0), Error::BidNotFound);
    assert_err!(w.registry.try_get_bid(&(mine ^ 1)), Error::BidNotFound);
}
