//! Explicit consent: a member committed to less than the price it bid must
//! accept on-chain before the coalition forms; a refusal or a lapsed
//! acceptance window returns the requester's deposit.
use muster_common::{
    admin::ParamValue, split, CoalitionStatus, DisputeOutcome, Error, MilestoneStatus, SplitMethod,
    TaskStatus,
};
use muster_tests::{assert_err, World, ACCEPT_SECS, AUTO_SECS, GRACE_SECS, TIMELOCK, UNIT};
use proptest::prelude::*;
use soroban_sdk::{vec, IntoVal, Symbol};

const FLAT: [u32; 3] = [3_334, 3_333, 3_333];

/// Bids 200 / 500 / 100 under a flat split commit 266.72 / 266.64 / 266.64:
/// only the second member is below its bid.
fn forming(w: &World) -> (muster_tests::Awarded, u64) {
    let a = w.awarded_task([200 * UNIT, 500 * UNIT, 100 * UNIT]);
    let id = w.escrow.fund(
        &w.requester,
        &a.task_id,
        &w.members(&a, FLAT),
        &SplitMethod::Flat,
    );
    (a, id)
}

#[test]
fn a_member_below_its_bid_must_accept_before_the_coalition_forms() {
    let w = World::new();
    let before = w.balance(&w.requester);
    let (a, id) = forming(&w);
    let c = w.escrow.get_coalition(&id);

    // The deposit is taken at once (invariant 3), but nothing has formed.
    assert_eq!(c.status, CoalitionStatus::Forming);
    assert_eq!(w.escrow_balance(), 800 * UNIT);
    assert_eq!(before - w.balance(&w.requester), 800 * UNIT);
    assert_eq!((c.accept_deadline, c.formed_at), (w.now() + ACCEPT_SECS, 0));
    let m: std::vec::Vec<_> = c.members.iter().collect();
    assert_eq!(
        m.iter().map(|x| x.bid_price).collect::<std::vec::Vec<_>>(),
        [200 * UNIT, 500 * UNIT, 100 * UNIT]
    );
    assert_eq!(
        m.iter().map(|x| x.accepted).collect::<std::vec::Vec<_>>(),
        [true, false, true]
    );
    assert!(m[1].amount < m[1].bid_price && m[0].amount >= m[0].bid_price);
    // The task is still only awarded, and cannot be funded a second time.
    assert_eq!(w.board.get_task(&a.task_id).status, TaskStatus::Awarded);
    assert_err!(
        w.escrow.try_fund(
            &w.requester,
            &a.task_id,
            &w.members(&a, FLAT),
            &SplitMethod::Flat
        ),
        Error::FormationPending
    );

    // No work, dispute or dissolution exists for an unformed coalition, so
    // no member can be made to perform under terms someone has not accepted.
    assert_err!(
        w.escrow.try_submit_milestone(&a.agents[0], &id, &0),
        Error::CoalitionNotFormed
    );
    w.advance(60 + GRACE_SECS + 1); // past every delivery deadline computed at funding
    assert_err!(
        w.escrow.try_dispute(&w.requester, &id, &0, &(100 * UNIT)),
        Error::CoalitionNotFormed
    );
    assert_err!(
        w.escrow.try_dissolve(&w.requester, &id),
        Error::CoalitionNotFormed
    );
    assert_err!(
        w.escrow.try_confirm_milestone(&w.requester, &id, &0),
        Error::MilestoneNotSubmitted
    );

    // Consent is the member's own, and names the amount.
    assert_err!(
        w.escrow
            .try_accept_split(&a.agents[0], &id, &1, &m[1].amount),
        Error::NotMember
    );
    assert_err!(
        w.escrow
            .try_accept_split(&w.requester, &id, &1, &m[1].amount),
        Error::NotMember
    );
    assert_err!(
        w.escrow
            .try_accept_split(&a.agents[1], &id, &1, &(500 * UNIT)),
        Error::SplitMismatch
    );
    assert_err!(
        w.escrow
            .try_accept_split(&a.agents[0], &id, &0, &m[0].amount),
        Error::AlreadyAccepted
    );
    assert_err!(
        w.escrow.try_decline_split(&a.agents[0], &id, &0),
        Error::AlreadyAccepted
    );

    let waited = w.now() - c.funded_at;
    w.escrow.accept_split(&a.agents[1], &id, &1, &m[1].amount);
    let formed = w.escrow.get_coalition(&id);
    assert_eq!(formed.status, CoalitionStatus::Funded);
    assert_eq!(formed.formed_at, w.now());
    assert!(formed.members.iter().all(|x| x.accepted));
    // Delivery clocks start at formation, not at funding.
    for (old, new) in c.members.iter().zip(formed.members.iter()) {
        assert_eq!(new.deadline, old.deadline + waited);
        assert_eq!(new.amount, old.amount);
    }
    let task = w.board.get_task(&a.task_id);
    assert_eq!(
        (task.status, task.coalition_id),
        (TaskStatus::Executing, Some(id))
    );
    assert_err!(
        w.escrow
            .try_accept_split(&a.agents[1], &id, &1, &m[1].amount),
        Error::NotForming
    );
    assert_err!(w.escrow.try_abort_unformed(&id), Error::NotForming);

    // From here the coalition is an ordinary one.
    assert_err!(
        w.escrow.try_dispute(&w.requester, &id, &0, &(100 * UNIT)),
        Error::DisputeNotAllowed
    );
    for (i, agent) in a.agents.iter().enumerate() {
        w.escrow.submit_milestone(agent, &id, &(i as u64));
        w.escrow.confirm_milestone(&w.requester, &id, &(i as u64));
        assert_eq!(w.balance(agent), 10 * UNIT + m[i].amount);
    }
    w.escrow.dissolve(&w.requester, &id);
    assert_eq!(w.escrow_balance(), 0);
}

#[test]
fn a_decline_returns_the_deposit_and_the_task_can_be_funded_on_terms_everyone_agreed() {
    let w = World::new();
    let before = w.balance(&w.requester);
    let (a, id) = forming(&w);
    w.escrow.decline_split(&a.agents[1], &id, &1);

    let c = w.escrow.get_coalition(&id);
    assert_eq!(c.status, CoalitionStatus::Aborted);
    assert_eq!(
        (c.released, c.refunded, c.funded_amount),
        (0, 800 * UNIT, 800 * UNIT)
    );
    assert_eq!(w.balance(&w.requester), before);
    assert_eq!(w.escrow_balance(), 0);
    // Declining a below-bid offer is not a failure to deliver: no attestation.
    assert_eq!(w.bridge.attestation_count(), 0);
    // An aborted coalition is inert.
    assert_err!(
        w.escrow
            .try_accept_split(&a.agents[1], &id, &1, &c.members.get_unchecked(1).amount),
        Error::NotForming
    );
    assert_err!(
        w.escrow.try_decline_split(&a.agents[1], &id, &1),
        Error::NotForming
    );
    assert_err!(w.escrow.try_abort_unformed(&id), Error::NotForming);
    assert_err!(
        w.escrow.try_submit_milestone(&a.agents[0], &id, &0),
        Error::CoalitionNotFormed
    );
    assert_err!(
        w.escrow.try_dissolve(&w.requester, &id),
        Error::CoalitionNotFormed
    );

    // The award stands; paying everyone its bid needs nobody's further consent.
    assert_eq!(w.board.get_task(&a.task_id).status, TaskStatus::Awarded);
    let id2 = w.fund_proportional(&a);
    let c2 = w.escrow.get_coalition(&id2);
    assert_eq!(
        (c2.status, c2.accept_deadline, c2.formed_at),
        (CoalitionStatus::Funded, 0, w.now())
    );
    assert_eq!(w.board.get_task(&a.task_id).coalition_id, Some(id2));
    for (i, agent) in a.agents.iter().enumerate() {
        w.escrow.submit_milestone(agent, &id2, &(i as u64));
        w.escrow.confirm_milestone(&w.requester, &id2, &(i as u64));
    }
    w.escrow.dissolve(&w.requester, &id2);
    assert_eq!(before - w.balance(&w.requester), 800 * UNIT);
    assert_eq!(w.escrow_balance(), 0);
}

#[test]
fn silence_past_the_acceptance_deadline_returns_the_deposit_to_the_requester() {
    let w = World::new();
    let before = w.balance(&w.requester);
    let (a, id) = forming(&w);
    let amount = w.escrow.get_coalition(&id).members.get_unchecked(1).amount;

    // The requester has no early exit: only a member can end the wait.
    w.advance(ACCEPT_SECS - 1);
    assert_err!(w.escrow.try_abort_unformed(&id), Error::AcceptWindowOpen);
    assert_eq!(w.escrow_balance(), 800 * UNIT);
    w.advance(1);
    // Past the deadline acceptance is closed; the only way on is the refund.
    assert_err!(
        w.escrow.try_accept_split(&a.agents[1], &id, &1, &amount),
        Error::AcceptWindowClosed
    );

    // Anyone can trigger it, with no key at all.
    w.e.set_auths(&[]);
    w.escrow.abort_unformed(&id);
    w.e.mock_all_auths();
    let c = w.escrow.get_coalition(&id);
    assert_eq!(
        (c.status, c.refunded),
        (CoalitionStatus::Aborted, 800 * UNIT)
    );
    assert_eq!(w.balance(&w.requester), before);
    assert_eq!(w.escrow_balance(), 0);
    for agent in &a.agents {
        assert_eq!(w.balance(agent), 10 * UNIT);
    }
    assert_eq!(w.board.get_task(&a.task_id).status, TaskStatus::Awarded);
    assert_err!(w.escrow.try_abort_unformed(&id), Error::NotForming);
}

#[test]
fn invariant_6_still_holds_once_formed_and_consent_cannot_be_forged() {
    let w = World::new();
    let (a, id) = forming(&w);
    let amount = w.escrow.get_coalition(&id).members.get_unchecked(1).amount;

    // Without the member's own signature there is no acceptance and no
    // decline, whoever submits the transaction.
    w.e.set_auths(&[]);
    assert!(w
        .escrow
        .try_accept_split(&a.agents[1], &id, &1, &amount)
        .is_err());
    assert!(w.escrow.try_decline_split(&a.agents[1], &id, &1).is_err());
    let forged = soroban_sdk::testutils::MockAuth {
        address: &w.requester,
        invoke: &soroban_sdk::testutils::MockAuthInvoke {
            contract: &w.escrow.address,
            fn_name: "accept_split",
            args: (&a.agents[1], id, 1u64, amount).into_val(&w.e),
            sub_invokes: &[],
        },
    };
    assert!(w
        .escrow
        .mock_auths(&[forged])
        .try_accept_split(&a.agents[1], &id, &1, &amount)
        .is_err());
    assert_eq!(w.escrow.get_coalition(&id).status, CoalitionStatus::Forming);

    w.e.mock_all_auths();
    w.escrow.accept_split(&a.agents[1], &id, &1, &amount);
    let after_fund = w.balance(&w.requester);
    // Formed: none of the consent-phase exits exists any more, however long
    // the requester waits, and a pause changes nothing about that.
    w.advance(10 * ACCEPT_SECS);
    assert_err!(w.escrow.try_abort_unformed(&id), Error::NotForming);
    assert_err!(
        w.escrow.try_decline_split(&a.agents[1], &id, &1),
        Error::NotForming
    );
    assert_err!(
        w.escrow.try_dissolve(&w.requester, &id),
        Error::UnpaidMembers
    );
    assert_eq!(w.balance(&w.requester), after_fund);
    assert_eq!(w.escrow_balance(), 800 * UNIT);

    // The accepted (below-bid) amount is exactly what the member is paid,
    // including through auto-release and an arbiter ruling.
    w.escrow.submit_milestone(&a.agents[1], &id, &1);
    w.advance(AUTO_SECS);
    w.escrow.auto_release(&a.agents[0], &id, &1);
    assert_eq!(w.balance(&a.agents[1]), 10 * UNIT + amount);
    w.escrow.submit_milestone(&a.agents[0], &id, &0);
    let d = w.escrow.dispute(&w.requester, &id, &0, &(100 * UNIT));
    w.escrow
        .resolve_dispute(&w.arbiter, &d, &DisputeOutcome::ForMember);
    let paid = w.escrow.get_coalition(&id).members.get_unchecked(0);
    assert_eq!(
        (paid.status, paid.paid_amount),
        (MilestoneStatus::Paid, paid.amount)
    );
}

#[test]
fn pause_never_blocks_acceptance_or_the_refund() {
    let w = World::new();
    // Both auctions first: running one takes longer than the acceptance window.
    let a = w.awarded_task([200 * UNIT, 500 * UNIT, 100 * UNIT]);
    let b = w.awarded_task([200 * UNIT, 500 * UNIT, 100 * UNIT]);
    let id = w.escrow.fund(
        &w.requester,
        &a.task_id,
        &w.members(&a, FLAT),
        &SplitMethod::Flat,
    );
    let id_b = w.escrow.fund(
        &w.requester,
        &b.task_id,
        &w.members(&b, FLAT),
        &SplitMethod::Flat,
    );
    w.escrow.pause();
    w.board.pause();
    let amount = w.escrow.get_coalition(&id).members.get_unchecked(1).amount;
    w.escrow.accept_split(&a.agents[1], &id, &1, &amount);
    assert_eq!(w.escrow.get_coalition(&id).status, CoalitionStatus::Funded);
    w.advance(ACCEPT_SECS);
    w.escrow.abort_unformed(&id_b);
    assert_eq!(
        w.escrow.get_coalition(&id_b).status,
        CoalitionStatus::Aborted
    );
    assert_eq!(w.escrow_balance(), 800 * UNIT);
}

#[test]
fn the_acceptance_window_is_a_timelocked_parameter_snapshotted_at_funding() {
    let w = World::new();
    let later = w.awarded_task([200 * UNIT, 500 * UNIT, 100 * UNIT]);
    let (_a, id) = forming(&w);
    let deadline = w.escrow.get_coalition(&id).accept_deadline;
    let key = Symbol::new(&w.e, "acc_secs");
    assert_eq!(
        w.escrow.get_param(&key),
        Some(ParamValue::Num(ACCEPT_SECS as i128))
    );
    assert_err!(
        w.escrow.try_propose_param(&key, &ParamValue::Num(0)),
        Error::InvalidParam
    );
    w.escrow.propose_param(&key, &ParamValue::Num(7));
    assert_err!(w.escrow.try_apply_param(&key), Error::TimelockNotElapsed);
    w.advance(TIMELOCK);
    w.escrow.apply_param(&key);
    // The coalition that was already forming keeps the deadline it was funded with...
    assert_eq!(w.escrow.get_coalition(&id).accept_deadline, deadline);
    // ...and one funded afterwards gets the new window.
    let id2 = w.escrow.fund(
        &w.requester,
        &later.task_id,
        &w.members(&later, FLAT),
        &SplitMethod::Flat,
    );
    assert_eq!(w.escrow.get_coalition(&id2).accept_deadline, w.now() + 7);
}

#[test]
fn the_fast_path_is_subject_to_the_same_consent_rule() {
    let w = World::new();
    let (x, y) = (w.agent(0), w.agent(0));
    let before = w.balance(&w.requester);
    // Pre-agreed prices 30 and 10, but shares that pay x only 24.
    let members = vec![
        &w.e,
        (x.clone(), 30 * UNIT, 6_000u32),
        (y.clone(), 10 * UNIT, 4_000u32),
    ];
    let id = w
        .lifecycle
        .fast_form_and_execute(&w.requester, &w.hash(2), &members, &w.asset);
    let c = w.escrow.get_coalition(&id);
    assert_eq!(c.status, CoalitionStatus::Forming);
    assert_err!(
        w.escrow.try_submit_milestone(&y, &id, &1),
        Error::CoalitionNotFormed
    );
    assert_eq!(w.lifecycle.fast_settle(&w.requester, &id), 0);
    w.escrow.decline_split(&x, &id, &0);
    assert_eq!(w.balance(&w.requester), before);

    // Shares matching the prices form in the same transaction, as before.
    let members = vec![
        &w.e,
        (x.clone(), 30 * UNIT, 7_500u32),
        (y.clone(), 10 * UNIT, 2_500u32),
    ];
    let id = w
        .lifecycle
        .fast_form_and_execute(&w.requester, &w.hash(3), &members, &w.asset);
    assert_eq!(w.escrow.get_coalition(&id).status, CoalitionStatus::Funded);
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 20, failure_persistence: None, ..ProptestConfig::default() })]

    /// For any prices and any valid shares: a member needs to accept exactly
    /// when its amount is below its bid; the coalition is forming exactly
    /// when someone does; a proportional split never needs consent; and
    /// whichever way the consent phase ends, every token is accounted for.
    #[test]
    fn consent_is_required_exactly_for_members_below_their_bid(
        p in [1i128..=300, 1i128..=500, 1i128..=200],
        cut in (1u32..9_998, 1u32..9_998),
        method in 0u8..3,
        ending in 0u8..3,
    ) {
        let w = World::new();
        let p = [p[0] * UNIT, p[1] * UNIT, p[2] * UNIT];
        let a = w.awarded_task(p);
        let total: i128 = p.iter().sum();
        let before = w.balance(&w.requester);
        let (lo, hi) = (cut.0.min(cut.1), cut.0.max(cut.1) + 1);
        let pv = vec![&w.e, p[0], p[1], p[2]];
        let (bps, split_method) = match method {
            0 => (split::flat_bps(&w.e, 3), SplitMethod::Flat),
            1 => (split::proportional_bps(&w.e, &pv).unwrap(), SplitMethod::ProportionalToBid),
            _ => (vec![&w.e, lo, hi - lo, 10_000 - hi], SplitMethod::ShapleyPrecommit(w.hash(9))),
        };
        let m = w.members(&a, [bps.get_unchecked(0), bps.get_unchecked(1), bps.get_unchecked(2)]);
        let id = w.escrow.fund(&w.requester, &a.task_id, &m, &split_method);
        let c = w.escrow.get_coalition(&id);
        prop_assert_eq!(w.escrow_balance(), total);

        let mut below = std::vec![];
        for (i, x) in c.members.iter().enumerate() {
            prop_assert_eq!(x.bid_price, p[i]);
            prop_assert_eq!(x.accepted, x.amount >= x.bid_price);
            if !x.accepted { below.push(i); }
        }
        if method == 1 { prop_assert!(below.is_empty()); }
        if below.is_empty() {
            prop_assert_eq!(c.status, CoalitionStatus::Funded);
            prop_assert_eq!(c.accept_deadline, 0);
            assert_err!(w.escrow.try_abort_unformed(&id), Error::NotForming);
            return Ok(());
        }
        prop_assert_eq!(c.status, CoalitionStatus::Forming);
        // Amounts sum to the total, so if anyone is below its bid someone
        // else is above: a split can never short every member at once.
        prop_assert!(below.len() < 3);

        match ending {
            // Everyone accepts but the last, who then accepts too.
            0 => {
                for (n, i) in below.iter().enumerate() {
                    prop_assert_eq!(w.escrow.get_coalition(&id).status, CoalitionStatus::Forming);
                    let x = c.members.get_unchecked(*i as u32);
                    w.escrow.accept_split(&x.agent, &id, &(*i as u64), &x.amount);
                    prop_assert_eq!(w.escrow.get_coalition(&id).status == CoalitionStatus::Funded, n + 1 == below.len());
                }
                prop_assert_eq!(w.escrow_balance(), total);
                prop_assert_eq!(w.board.get_task(&a.task_id).status, TaskStatus::Executing);
            }
            // The last one declines instead, after the others accepted.
            1 => {
                for i in &below[..below.len() - 1] {
                    let x = c.members.get_unchecked(*i as u32);
                    w.escrow.accept_split(&x.agent, &id, &(*i as u64), &x.amount);
                }
                let last = *below.last().unwrap();
                w.escrow.decline_split(&c.members.get_unchecked(last as u32).agent, &id, &(last as u64));
                prop_assert_eq!(w.escrow_balance(), 0);
                prop_assert_eq!(w.balance(&w.requester), before);
            }
            // Nobody answers.
            _ => {
                assert_err!(w.escrow.try_abort_unformed(&id), Error::AcceptWindowOpen);
                w.advance(ACCEPT_SECS);
                w.escrow.abort_unformed(&id);
                prop_assert_eq!(w.escrow_balance(), 0);
                prop_assert_eq!(w.balance(&w.requester), before);
            }
        }
        let end = w.escrow.get_coalition(&id);
        prop_assert_eq!(end.funded_amount, total);
        prop_assert_eq!(end.released + end.refunded + w.escrow_balance(), total);
    }
}
