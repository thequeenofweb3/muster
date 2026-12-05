//! Property tests: the invariants of PRD §8 under randomly generated inputs
//! and randomly ordered actions.
use muster_common::{split, CoalitionStatus, DisputeOutcome, Error, MilestoneStatus, SplitMethod};
use muster_tests::{assert_err, World, AUTO_SECS, DISPUTE_SECS, UNIT};
use proptest::prelude::*;
use soroban_sdk::{vec, Address, Env, Vec};

fn cfg() -> ProptestConfig {
    ProptestConfig {
        cases: 48,
        ..ProptestConfig::default()
    }
}

/// Three positive shares summing to exactly 10,000.
fn shares() -> impl Strategy<Value = [u32; 3]> {
    (1u32..9_998)
        .prop_flat_map(|a| (Just(a), 1u32..(9_999 - a)).prop_map(|(a, b)| [a, b, 10_000 - a - b]))
}

fn prices() -> impl Strategy<Value = [i128; 3]> {
    // Each within its subtask cap (30% / 50% / 20% of a 1,000-token bounty),
    // down to single stroops to exercise rounding.
    (1i128..=300 * UNIT, 1i128..=500 * UNIT, 1i128..=200 * UNIT).prop_map(|(a, b, c)| [a, b, c])
}

proptest! {
    #![proptest_config(cfg())]

    /// Split arithmetic never creates or destroys a stroop.
    #[test]
    fn split_helpers_conserve_value(total in 1i128..1_000_000 * UNIT, s in shares(), n in 1u32..=16) {
        let e = Env::default();
        let bps = vec![&e, s[0], s[1], s[2]];
        let amounts = split::amounts_from_bps(&e, total, &bps).unwrap();
        prop_assert_eq!(amounts.iter().sum::<i128>(), total);
        // No member deviates from its exact pro-rata share by a whole stroop,
        // except the last, which absorbs at most n-1 stroops of dust.
        for i in 0..2u32 {
            let exact = total * s[i as usize] as i128;
            prop_assert!(amounts.get_unchecked(i) * 10_000 <= exact);
            prop_assert!((amounts.get_unchecked(i) + 1) * 10_000 > exact);
        }
        let flat = split::flat_bps(&e, n);
        prop_assert_eq!(flat.iter().sum::<u32>(), 10_000);
        prop_assert!(flat.iter().max().unwrap() - flat.iter().min().unwrap() <= 1);
    }

    #[test]
    fn proportional_bps_sum_to_ten_thousand(p in prices()) {
        let e = Env::default();
        let bps = split::proportional_bps(&e, &vec![&e, p[0], p[1], p[2]]).unwrap();
        prop_assert_eq!(bps.iter().sum::<u32>(), 10_000);
    }

    /// Invariant 2 as a property: only the exact committed opening reveals.
    #[test]
    fn only_the_committed_opening_reveals(
        price in 1i128..=100 * UNIT, eta in 1u64..100_000, salt in any::<[u8; 32]>(),
        d_price in -5i128..=5, d_eta in -5i64..=5, flip in 0usize..32,
    ) {
        let w = World::new();
        let task = w.post(100 * UNIT, &[("main", 10_000)], None);
        let bidder = w.agent(10);
        let salt = soroban_sdk::BytesN::from_array(&w.e, &salt);
        let c = w.commitment(&bidder, task, 0, price, eta, &salt);
        let bid = w.registry.commit_bid(&bidder, &task, &None, &c);
        w.close(task);

        let p2 = price + d_price;
        let e2 = (eta as i64 + d_eta) as u64;
        if d_price != 0 || d_eta != 0 {
            prop_assert!(w.registry.try_reveal_bid(&bidder, &bid, &p2, &e2, &salt).is_err());
        }
        let mut other = salt.to_array();
        other[flip] ^= 1;
        let other = soroban_sdk::BytesN::from_array(&w.e, &other);
        assert_err!(w.registry.try_reveal_bid(&bidder, &bid, &price, &eta, &other), Error::CommitmentMismatch);
        w.registry.reveal_bid(&bidder, &bid, &price, &eta, &salt);
        prop_assert_eq!(w.registry.get_bid(&bid).price, Some(price));
        // Off-chain helper and on-chain view agree.
        prop_assert_eq!(w.registry.compute_commitment(&bidder, &task, &0, &price, &eta, &salt), c);
    }

    /// Invariant 3 as a property: for any prices, method and valid shares the
    /// escrow holds exactly the awarded amount and commits amounts that sum
    /// to it; invalid share sums never fund.
    #[test]
    fn funding_is_exact_for_any_split(p in prices(), s in shares(), method in 0u8..3, skew in 1u32..50) {
        let w = World::new();
        let a = w.awarded_task(p);
        let total: i128 = p.iter().sum();

        let bad = SplitMethod::ShapleyPrecommit(w.hash(1));
        let over = [s[0], s[1], s[2] + skew];
        assert_err!(w.escrow.try_fund(&w.requester, &a.task_id, &w.members(&a, over), &bad), Error::SharesNotTenThousand);
        prop_assert_eq!(w.escrow_balance(), 0);

        let pv = vec![&w.e, p[0], p[1], p[2]];
        let (bps, split_method): (Vec<u32>, SplitMethod) = match method {
            0 => (split::flat_bps(&w.e, 3), SplitMethod::Flat),
            1 => (split::proportional_bps(&w.e, &pv).unwrap(), SplitMethod::ProportionalToBid),
            _ => (vec![&w.e, s[0], s[1], s[2]], SplitMethod::ShapleyPrecommit(w.hash(9))),
        };
        let m = w.members(&a, [bps.get_unchecked(0), bps.get_unchecked(1), bps.get_unchecked(2)]);
        match w.escrow.try_fund(&w.requester, &a.task_id, &m, &split_method) {
            Ok(Ok(id)) => {
                let c = w.escrow.get_coalition(&id);
                prop_assert_eq!(c.funded_amount, total);
                prop_assert_eq!(w.escrow_balance(), total);
                prop_assert_eq!(c.members.iter().map(|m| m.amount).sum::<i128>(), total);
                prop_assert!(c.members.iter().all(|m| m.amount > 0));
                if method == 1 {
                    for (i, m) in c.members.iter().enumerate() {
                        prop_assert_eq!(m.amount, p[i]);
                    }
                }
            }
            // Tiny totals can round a member's amount (or a proportional
            // share) to zero; such a split is rejected rather than funded.
            Err(Ok(err)) => {
                prop_assert!(err == Error::SplitMismatch || err == Error::SharesNotTenThousand);
                prop_assert_eq!(w.escrow_balance(), 0);
            }
            other => prop_assert!(false, "unexpected result {:?}", other),
        }
    }

    /// Invariants 4, 5, 6 and 8 under an arbitrary interleaving of actions by
    /// every party: tokens are conserved at every step, nobody is paid more
    /// than their committed amount or twice, the escrow always holds exactly
    /// its outstanding liabilities, and the coalition can always be driven to
    /// a fully settled, dissolvable state.
    #[test]
    fn random_action_sequences_conserve_funds(
        s in shares(),
        actions in proptest::collection::vec((0u8..9, 0u64..3, 0u64..1_200), 1..40),
    ) {
        let w = World::new();
        let a = w.awarded_task([200 * UNIT, 500 * UNIT, 100 * UNIT]);
        let parties: std::vec::Vec<Address> = [
            a.agents.to_vec(),
            std::vec![w.requester.clone(), w.arbiter.clone(), w.escrow.address.clone()],
        ].concat();
        let supply = |w: &World| parties.iter().map(|p| w.balance(p)).sum::<i128>();
        let supply0 = supply(&w);

        let id = w.escrow.fund(&w.requester, &a.task_id, &w.members(&a, s), &SplitMethod::ShapleyPrecommit(w.hash(5)));
        // Arbitrary shares usually commit someone to less than it bid; the
        // consent phase has its own tests (tests/consent.rs). Form first.
        w.accept_all(id);
        let committed: std::vec::Vec<i128> = w.escrow.get_coalition(&id).members.iter().map(|m| m.amount).collect();
        let keeper = w.agent(0);
        let mut disputes: std::vec::Vec<u64> = std::vec![];

        for (kind, i, dt) in actions {
            let agent = &a.agents[i as usize];
            // Every action is allowed to fail; what matters is the state after.
            match kind {
                0 => { let _ = w.escrow.try_submit_milestone(agent, &id, &i); }
                1 => { let _ = w.escrow.try_confirm_milestone(&w.requester, &id, &i); }
                2 => { let _ = w.escrow.try_auto_release(&keeper, &id, &i); }
                3 => if let Ok(Ok(d)) = w.escrow.try_dispute(&w.requester, &id, &i, &(committed[i as usize] / 10 + 1)) { disputes.push(d); },
                4 => if let Ok(Ok(d)) = w.escrow.try_dispute(agent, &id, &i, &(committed[i as usize] / 10 + 1)) { disputes.push(d); },
                5 => if let Some(d) = disputes.last() {
                    let outcome = match dt % 3 { 0 => DisputeOutcome::ForMember, 1 => DisputeOutcome::ForRequester, _ => DisputeOutcome::Split(1 + (dt as u32 * 7) % 9_998) };
                    let _ = w.escrow.try_resolve_dispute(&w.arbiter, d, &outcome);
                },
                6 => if let Some(d) = disputes.get(i as usize % disputes.len().max(1)) { let _ = w.escrow.try_expire_dispute(d); },
                7 => { let _ = w.escrow.try_dissolve(&w.requester, &id); }
                _ => w.advance(dt),
            }

            let c = w.escrow.get_coalition(&id);
            // Conservation across all parties.
            prop_assert_eq!(supply(&w), supply0);
            // The escrow holds exactly what it still owes plus open bonds.
            let open_bonds: i128 = disputes.iter()
                .map(|d| w.escrow.get_dispute(d))
                .filter(|d| d.resolved_at == 0)
                .map(|d| d.bond).sum();
            prop_assert_eq!(w.escrow_balance(), c.funded_amount - c.released - c.refunded + open_bonds);
            prop_assert_eq!(c.open_disputes as usize, disputes.iter().filter(|d| w.escrow.get_dispute(d).resolved_at == 0).count());
            let mut released = 0;
            for (j, m) in c.members.iter().enumerate() {
                // Never more than the committed amount, and bookkeeping matches.
                prop_assert!(m.paid_amount <= committed[j]);
                prop_assert_eq!(m.amount, committed[j]);
                if m.status != MilestoneStatus::Paid { prop_assert_eq!(m.paid_amount, 0); }
                released += m.paid_amount;
            }
            prop_assert_eq!(released, c.released);
            if c.status == CoalitionStatus::Dissolved {
                prop_assert_eq!(c.released + c.refunded, c.funded_amount);
                prop_assert_eq!(c.open_disputes, 0);
            }
        }

        // Liveness: whatever happened, the honest path still settles
        // everything. Expire leftover disputes, deliver, auto-release.
        w.advance(DISPUTE_SECS);
        for d in &disputes { let _ = w.escrow.try_expire_dispute(d); }
        for i in 0..3u64 { let _ = w.escrow.try_submit_milestone(&a.agents[i as usize], &id, &i); }
        w.advance(AUTO_SECS);
        for i in 0..3u64 { let _ = w.escrow.try_auto_release(&keeper, &id, &i); }
        let c = w.escrow.get_coalition(&id);
        if c.status != CoalitionStatus::Dissolved { w.escrow.dissolve(&keeper, &id); }
        let c = w.escrow.get_coalition(&id);
        prop_assert_eq!(c.released + c.refunded, c.funded_amount);
        prop_assert_eq!(w.escrow_balance(), 0);
        prop_assert_eq!(supply(&w), supply0);
        // Whatever the agents did not receive went back to the requester
        // through a dispute; nothing else left the escrow.
        let paid: i128 = c.members.iter().map(|m| m.paid_amount).sum();
        prop_assert_eq!(paid + c.refunded, c.funded_amount);
        prop_assert!(c.refunded <= c.funded_amount);
    }
}
