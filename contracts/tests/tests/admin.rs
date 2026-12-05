//! Shared conventions: timelocked parameters, roles, one-shot wiring.
use muster_common::{
    admin::{ParamValue, PendingParam},
    Error,
};
use muster_tests::{assert_err, World, AUTO_SECS, BID_BOND, TIMELOCK, UNIT};
use soroban_sdk::{symbol_short, testutils::Address as _, Address};

#[test]
fn parameter_changes_are_timelocked() {
    let w = World::new();
    let key = symbol_short!("auto_secs");
    assert_eq!(
        w.escrow.get_param(&key),
        Some(ParamValue::Num(AUTO_SECS as i128))
    );

    let eta = w.escrow.propose_param(&key, &ParamValue::Num(5));
    assert_eq!(eta, w.now() + TIMELOCK);
    assert_eq!(
        w.escrow.pending_param(&key),
        Some(PendingParam {
            value: ParamValue::Num(5),
            eta
        })
    );
    // Not yet in force, and cannot be applied early by anyone.
    assert_eq!(
        w.escrow.get_param(&key),
        Some(ParamValue::Num(AUTO_SECS as i128))
    );
    assert_err!(w.escrow.try_apply_param(&key), Error::TimelockNotElapsed);
    w.advance(TIMELOCK - 1);
    assert_err!(w.escrow.try_apply_param(&key), Error::TimelockNotElapsed);
    w.advance(1);
    assert_eq!(w.escrow.apply_param(&key), ParamValue::Num(5));
    assert_eq!(w.escrow.get_param(&key), Some(ParamValue::Num(5)));
    assert_err!(w.escrow.try_apply_param(&key), Error::NoPendingChange);
}

#[test]
fn a_parameter_change_never_alters_an_in_flight_coalition_or_task() {
    let w = World::new();
    let (a, id) = w.coalition();
    let task = w.post(100 * UNIT, &[("main", 10_000)], None);
    let new_arbiter = Address::generate(&w.e);

    w.escrow
        .propose_param(&symbol_short!("auto_secs"), &ParamValue::Num(1));
    w.escrow.propose_param(
        &symbol_short!("arbiter"),
        &ParamValue::Addr(new_arbiter.clone()),
    );
    w.board
        .propose_param(&symbol_short!("bid_bond"), &ParamValue::Num(99 * UNIT));
    w.advance(TIMELOCK);
    w.escrow.apply_param(&symbol_short!("auto_secs"));
    w.escrow.apply_param(&symbol_short!("arbiter"));
    w.board.apply_param(&symbol_short!("bid_bond"));

    // The coalition keeps the terms it was funded under.
    let c = w.escrow.get_coalition(&id);
    assert_eq!(c.auto_release_secs, AUTO_SECS);
    assert_eq!(c.arbiter, w.arbiter);
    w.escrow.submit_milestone(&a.agents[0], &id, &0);
    w.advance(AUTO_SECS - 1);
    assert_err!(
        w.escrow.try_auto_release(&a.agents[0], &id, &0),
        Error::TimeoutNotElapsed
    );
    // The already-posted task keeps its bond; new tasks get the new one.
    assert_eq!(w.board.get_task(&task).bid_bond, BID_BOND);
    let later = w.post(100 * UNIT, &[("main", 10_000)], None);
    assert_eq!(w.board.get_task(&later).bid_bond, 99 * UNIT);
}

#[test]
fn invalid_or_unknown_parameters_are_rejected() {
    let w = World::new();
    assert_err!(
        w.escrow
            .try_propose_param(&symbol_short!("auto_secs"), &ParamValue::Num(0)),
        Error::InvalidParam
    );
    assert_err!(
        w.escrow
            .try_propose_param(&symbol_short!("bond_bps"), &ParamValue::Num(10_001)),
        Error::InvalidParam
    );
    assert_err!(
        w.escrow
            .try_propose_param(&symbol_short!("nonsense"), &ParamValue::Num(1)),
        Error::InvalidParam
    );
    // Wrong shape: a number for an address parameter and vice versa.
    assert_err!(
        w.escrow
            .try_propose_param(&symbol_short!("arbiter"), &ParamValue::Num(1)),
        Error::InvalidParam
    );
    assert_err!(
        w.escrow.try_propose_param(
            &symbol_short!("auto_secs"),
            &ParamValue::Addr(w.admin.clone())
        ),
        Error::InvalidParam
    );
    // Wired sibling addresses are immutable: they are not proposable at all.
    assert_err!(
        w.escrow.try_propose_param(
            &symbol_short!("taskboard"),
            &ParamValue::Addr(w.admin.clone())
        ),
        Error::InvalidParam
    );
    assert_err!(
        w.board
            .try_propose_param(&symbol_short!("escrow"), &ParamValue::Addr(w.admin.clone())),
        Error::InvalidParam
    );
    assert_err!(
        w.board
            .try_propose_param(&symbol_short!("rev_secs"), &ParamValue::Num(0)),
        Error::InvalidParam
    );
    assert_err!(
        w.registry
            .try_propose_param(&symbol_short!("max_bids"), &ParamValue::Num(0)),
        Error::InvalidParam
    );
    assert_err!(
        w.lifecycle
            .try_propose_param(&symbol_short!("max_mem"), &ParamValue::Num(17)),
        Error::InvalidParam
    );
    assert_err!(
        w.board.try_cancel_param(&symbol_short!("bid_bond")),
        Error::NoPendingChange
    );
}

#[test]
fn admin_handover_is_timelocked_and_cancellable() {
    let w = World::new();
    let key = symbol_short!("admin");
    let successor = Address::generate(&w.e);
    w.board
        .propose_param(&key, &ParamValue::Addr(successor.clone()));
    w.board.cancel_param(&key);
    assert_eq!(w.board.pending_param(&key), None);
    w.advance(TIMELOCK);
    assert_err!(w.board.try_apply_param(&key), Error::NoPendingChange);

    w.board
        .propose_param(&key, &ParamValue::Addr(successor.clone()));
    w.advance(TIMELOCK);
    w.board.apply_param(&key);
    assert_eq!(w.board.get_param(&key), Some(ParamValue::Addr(successor)));
}

#[test]
fn wiring_is_one_shot() {
    let w = World::new();
    let x = Address::generate(&w.e);
    assert_err!(w.board.try_wire(&x, &x, &x), Error::AlreadyWired);
}

#[test]
fn task_posting_validates_its_inputs() {
    let w = World::new();
    let h = w.hash(1);
    assert_err!(
        w.board
            .try_post_task(&w.requester, &h, &0, &w.asset, &300, &None),
        Error::InvalidBounty
    );
    assert_err!(
        w.board
            .try_post_task(&w.requester, &h, &UNIT, &w.asset, &59, &None),
        Error::InvalidWindow
    );
    for parts in [
        &[("a", 5_000u32), ("b", 4_999u32)][..],
        &[("a", 10_000), ("b", 0)],
        &[],
    ] {
        assert_err!(
            w.board.try_post_task_decomposed(
                &w.requester,
                &h,
                &UNIT,
                &w.asset,
                &300,
                &None,
                &w.subtasks(parts)
            ),
            Error::InvalidSubtasks
        );
    }
    let id = w
        .board
        .post_task(&w.requester, &h, &UNIT, &w.asset, &300, &Some(5));
    let t = w.board.get_task(&id);
    assert_eq!(t.subtasks.len(), 1);
    assert_eq!(t.min_reputation, Some(5));
    assert_eq!(
        t.reveal_closes_at - t.bid_closes_at,
        muster_tests::REVEAL_SECS
    );
    assert_err!(w.board.try_get_task(&(id + 1)), Error::TaskNotFound);
    // Only the requester cancels, and a cancelled task accepts no bids.
    let stranger = w.agent(10);
    assert_err!(w.board.try_cancel(&stranger, &id), Error::NotRequester);
    w.board.cancel(&w.requester, &id);
    assert_err!(
        w.registry.try_commit_bid(&stranger, &id, &None, &h),
        Error::BidWindowClosed
    );
}
