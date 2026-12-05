//! The opt-in fast path (CoalitionLifecycle).
use muster_common::{CoalitionStatus, Error, MilestoneStatus, SplitMethod, TaskStatus};
use muster_tests::{assert_err, World, AUTO_SECS, UNIT};
use soroban_sdk::{testutils::Ledger, vec};

#[test]
fn fast_path_forms_funds_and_settles_in_three_ledgers() {
    let w = World::new();
    let agents = [w.agent(0), w.agent(0), w.agent(0)];
    let members = vec![
        &w.e,
        (agents[0].clone(), 30 * UNIT, 3_000u32),
        (agents[1].clone(), 50 * UNIT, 5_000u32),
        (agents[2].clone(), 20 * UNIT, 2_000u32),
    ];
    let before = w.balance(&w.requester);
    let ledger0 = w.e.ledger().sequence();

    // Ledger N: one transaction posts, awards and funds.
    let id = w
        .lifecycle
        .fast_form_and_execute(&w.requester, &w.hash(8), &members, &w.asset);
    let c = w.escrow.get_coalition(&id);
    let task = w.board.get_task(&c.task_id);
    assert!(task.fast_path);
    assert_eq!(task.status, TaskStatus::Executing);
    assert_eq!(task.coalition_id, Some(id));
    assert_eq!(c.split_method, SplitMethod::ProportionalToBid);
    assert_eq!(c.funded_amount, 100 * UNIT);
    assert_eq!(w.escrow_balance(), 100 * UNIT);
    assert_eq!(before - w.balance(&w.requester), 100 * UNIT);

    // Ledger N+1: the members submit.
    w.e.ledger().with_mut(|l| {
        l.sequence_number += 1;
        l.timestamp += 5;
    });
    for (i, a) in agents.iter().enumerate() {
        w.escrow.submit_milestone(a, &id, &(i as u64));
    }
    // Ledger N+2: one transaction confirms everything and dissolves.
    w.e.ledger().with_mut(|l| {
        l.sequence_number += 1;
        l.timestamp += 5;
    });
    assert_eq!(w.lifecycle.fast_settle(&w.requester, &id), 3);
    assert_eq!(w.e.ledger().sequence() - ledger0, 2);

    assert_eq!(w.balance(&agents[0]), 30 * UNIT);
    assert_eq!(w.balance(&agents[1]), 50 * UNIT);
    assert_eq!(w.balance(&agents[2]), 20 * UNIT);
    assert_eq!(w.escrow_balance(), 0);
    assert_eq!(
        w.escrow.get_coalition(&id).status,
        CoalitionStatus::Dissolved
    );
    assert_eq!(w.board.get_task(&c.task_id).status, TaskStatus::Complete);
    for a in &agents {
        assert_eq!(w.bridge.score(a), 20);
    }
}

#[test]
fn fast_path_split_method_is_inferred_and_shares_are_validated() {
    let w = World::new();
    let (x, y) = (w.agent(0), w.agent(0));
    // Equal shares on unequal prices: flat.
    let flat = vec![
        &w.e,
        (x.clone(), 30 * UNIT, 5_000u32),
        (y.clone(), 10 * UNIT, 5_000u32),
    ];
    let id = w
        .lifecycle
        .fast_form_and_execute(&w.requester, &w.hash(1), &flat, &w.asset);
    let c = w.escrow.get_coalition(&id);
    assert_eq!(c.split_method, SplitMethod::Flat);
    assert_eq!(c.members.get_unchecked(0).amount, 20 * UNIT);

    // Anything else is an explicit precommitted split bound to the spec hash.
    let custom = vec![
        &w.e,
        (x.clone(), 30 * UNIT, 6_000u32),
        (y.clone(), 10 * UNIT, 4_000u32),
    ];
    let id = w
        .lifecycle
        .fast_form_and_execute(&w.requester, &w.hash(2), &custom, &w.asset);
    let c = w.escrow.get_coalition(&id);
    assert_eq!(c.split_method, SplitMethod::ShapleyPrecommit(w.hash(2)));
    assert_eq!(c.members.get_unchecked(0).amount, 24 * UNIT);
    assert_eq!(c.members.get_unchecked(1).amount, 16 * UNIT);

    let bad = vec![
        &w.e,
        (x.clone(), 30 * UNIT, 6_000u32),
        (y.clone(), 10 * UNIT, 3_999u32),
    ];
    assert_err!(
        w.lifecycle
            .try_fast_form_and_execute(&w.requester, &w.hash(3), &bad, &w.asset),
        Error::SharesNotTenThousand
    );
    let empty = vec![&w.e];
    assert_err!(
        w.lifecycle
            .try_fast_form_and_execute(&w.requester, &w.hash(3), &empty, &w.asset),
        Error::MembersMismatch
    );
    // Nobody but the lifecycle contract can mint pre-awarded tasks.
    assert_eq!(w.board.task_count(), 2);
}

#[test]
fn fast_coalitions_keep_every_escrow_safeguard() {
    let w = World::new();
    let (x, y) = (w.agent(0), w.agent(0));
    let members = vec![
        &w.e,
        (x.clone(), 30 * UNIT, 7_500u32),
        (y.clone(), 10 * UNIT, 2_500u32),
    ];
    let id = w
        .lifecycle
        .fast_form_and_execute(&w.requester, &w.hash(1), &members, &w.asset);

    // Settling before anyone delivered pays nobody and dissolves nothing.
    assert_eq!(w.lifecycle.fast_settle(&w.requester, &id), 0);
    assert_eq!(w.escrow_balance(), 40 * UNIT);
    // Only the requester can settle.
    assert_err!(w.lifecycle.try_fast_settle(&x, &id), Error::NotRequester);

    // Partial delivery settles partially; the requester going silent on the
    // rest still ends in auto-release.
    w.escrow.submit_milestone(&x, &id, &0);
    assert_eq!(w.lifecycle.fast_settle(&w.requester, &id), 1);
    assert_eq!(
        w.escrow.get_coalition(&id).status,
        CoalitionStatus::Executing
    );
    w.escrow.submit_milestone(&y, &id, &1);
    w.advance(AUTO_SECS);
    w.escrow.auto_release(&y, &id, &1);
    let c = w.escrow.get_coalition(&id);
    assert!(c.members.iter().all(|m| m.status == MilestoneStatus::Paid));
    assert_eq!(w.lifecycle.fast_settle(&w.requester, &id), 0);
    assert_eq!(
        w.escrow.get_coalition(&id).status,
        CoalitionStatus::Dissolved
    );
    assert_eq!((w.balance(&x), w.balance(&y)), (30 * UNIT, 10 * UNIT));
}
