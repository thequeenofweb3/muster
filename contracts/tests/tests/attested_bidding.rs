//! Attested bidding (ADR-0002): a task may require a valid execution
//! attestation from every bidder, checked when the bid is committed.

use muster_common::{
    admin::ParamValue, AttestationRequirement, AttestationRule, Error, SelectionRule,
};
use muster_task_board::VERIFIER;
use muster_tests::attest::{FRESHNESS, OTHER_WORKLOAD, WORKLOAD};
use muster_tests::{World, BID_BOND, TIMELOCK, UNIT};
use soroban_sdk::{symbol_short, testutils::Address as _, vec, Address};

const ONE: &[(&str, u32)] = &[("main", 10_000)];

fn try_commit(w: &World, bidder: &Address, task_id: u64, price: i128) -> Result<u64, Error> {
    let salt = w.hash(price as u8);
    let c = w.commitment(bidder, task_id, 0, price, 60, &salt);
    match w.registry.try_commit_bid(bidder, &task_id, &Some(0), &c) {
        Ok(Ok(id)) => Ok(id),
        Err(Ok(err)) => Err(err),
        other => panic!("unexpected host failure: {other:?}"),
    }
}

#[test]
fn posting_needs_a_verifier_and_a_workload_it_knows() {
    let w = World::new();
    let no_verifier = w.board.try_post_task_attested(
        &w.requester,
        &w.hash(1),
        &(100 * UNIT),
        &w.asset,
        &300,
        &None,
        &vec![&w.e],
        &SelectionRule::PriceOnly,
        &WORKLOAD,
    );
    assert_eq!(no_verifier, Err(Ok(Error::NotWired)));

    let a = w.attestor();
    let unknown = w.board.try_post_task_attested(
        &w.requester,
        &w.hash(1),
        &(100 * UNIT),
        &w.asset,
        &300,
        &None,
        &vec![&w.e],
        &SelectionRule::PriceOnly,
        &symbol_short!("nope"),
    );
    assert_eq!(unknown, Err(Ok(Error::UnknownWorkload)));

    let task_id = w.post_attested(100 * UNIT, ONE, SelectionRule::PriceOnly, &WORKLOAD);
    assert_eq!(
        w.board.get_task(&task_id).attestation,
        AttestationRule::Required(AttestationRequirement {
            verifier: a.client.address.clone(),
            workload_tag: WORKLOAD
        })
    );
    // Plain tasks never carry a requirement.
    let plain = w.post(100 * UNIT, ONE, None);
    assert_eq!(
        w.board.get_task(&plain).attestation,
        AttestationRule::NotRequired
    );
}

#[test]
fn the_requirement_is_snapshotted_when_the_task_is_posted() {
    let w = World::new();
    let a = w.attestor();
    let before = w.post_attested(100 * UNIT, ONE, SelectionRule::PriceOnly, &WORKLOAD);

    let other = w.attestor(); // a second verifier, applied through the timelock
    assert_ne!(other.client.address, a.client.address);
    let after = w.post_attested(100 * UNIT, ONE, SelectionRule::PriceOnly, &WORKLOAD);

    assert_eq!(
        w.board
            .get_task(&before)
            .attestation
            .requirement()
            .unwrap()
            .verifier,
        a.client.address
    );
    assert_eq!(
        w.board
            .get_task(&after)
            .attestation
            .requirement()
            .unwrap()
            .verifier,
        other.client.address
    );
}

#[test]
fn the_verifier_parameter_is_timelocked_and_must_be_an_address() {
    let w = World::new();
    assert_eq!(
        w.board.try_propose_param(&VERIFIER, &ParamValue::Num(1)),
        Err(Ok(Error::InvalidParam))
    );
    w.board
        .propose_param(&VERIFIER, &ParamValue::Addr(Address::generate(&w.e)));
    assert!(
        w.board.try_apply_param(&VERIFIER).is_err(),
        "not before the timelock"
    );
    w.advance(TIMELOCK);
    w.board.apply_param(&VERIFIER);
}

#[test]
fn bidders_without_a_valid_attestation_are_refused_and_keep_their_bond() {
    let w = World::new();
    let a = w.attestor();
    let task_id = w.post_attested(100 * UNIT, ONE, SelectionRule::PriceOnly, &WORKLOAD);

    // Never attested.
    let none = w.agent(10);
    assert_eq!(
        try_commit(&w, &none, task_id, 50 * UNIT),
        Err(Error::AttestationRequired)
    );
    assert_eq!(w.balance(&none), 10 * UNIT);

    // Attested for a different workload.
    let wrong = w.agent(10);
    a.attest_as(&w, &a.other_issuer, &OTHER_WORKLOAD, &wrong, b"x");
    assert_eq!(
        try_commit(&w, &wrong, task_id, 50 * UNIT),
        Err(Error::AttestationRequired)
    );

    // Attested, then the quote went stale.
    let stale = w.agent(10);
    a.attest(&w, &stale, b"x");
    w.advance(FRESHNESS + 1);
    // The bid window (300 s) is shorter than the freshness window, so bid on a task posted now.
    let later = w.post_attested(100 * UNIT, ONE, SelectionRule::PriceOnly, &WORKLOAD);
    assert_eq!(
        try_commit(&w, &stale, later, 50 * UNIT),
        Err(Error::AttestationRequired)
    );
    assert_eq!(w.registry.bids_for_task(&later).len(), 0);

    assert_eq!(w.balance(&wrong), 10 * UNIT);
    assert_eq!(w.balance(&stale), 10 * UNIT);
    assert_eq!(w.registry.bids_for_task(&task_id).len(), 0);
}

#[test]
fn a_revoked_measurement_or_issuer_key_stops_new_bids_at_once() {
    let w = World::new();
    let a = w.attestor();
    let task_id = w.post_attested(100 * UNIT, ONE, SelectionRule::PriceOnly, &WORKLOAD);
    let x = w.agent(10);
    let y = w.agent(10);
    a.attest(&w, &x, b"x");
    a.attest(&w, &y, b"y");

    a.revoke_issuer_key(&w);
    assert_eq!(
        try_commit(&w, &x, task_id, 50 * UNIT),
        Err(Error::AttestationRequired)
    );
    a.revoke(&w);
    assert_eq!(
        try_commit(&w, &y, task_id, 50 * UNIT),
        Err(Error::AttestationRequired)
    );
}

#[test]
fn a_valid_attestation_lets_a_bidder_commit_with_its_bond() {
    let w = World::new();
    let a = w.attestor();
    let task_id = w.post_attested(100 * UNIT, ONE, SelectionRule::PriceOnly, &WORKLOAD);
    let agent = w.agent(10);
    a.attest(&w, &agent, b"ready");
    let bid_id = try_commit(&w, &agent, task_id, 50 * UNIT).unwrap();
    assert_eq!(w.registry.get_bid(&bid_id).bond_held, BID_BOND);
    assert_eq!(w.balance(&agent), 10 * UNIT - BID_BOND);
}

#[test]
fn a_revocation_after_commit_does_not_void_the_bid() {
    // Only the commitment is gated; the delivery gate protects the money.
    let w = World::new();
    let a = w.attestor();
    let task_id = w.post_attested(100 * UNIT, ONE, SelectionRule::PriceOnly, &WORKLOAD);
    let agent = w.agent(10);
    a.attest(&w, &agent, b"ready");
    let bid = w.commit(&agent, task_id, 0, 40 * UNIT, 60);
    a.revoke(&w);
    w.close(task_id);
    w.reveal(&bid);
    w.end_reveal();
    w.board
        .award(&w.requester, &task_id, &vec![&w.e, bid.bid_id]);
    assert_eq!(
        w.board.get_task(&task_id).awards.get(0).unwrap().bidder,
        agent
    );
}

#[test]
fn five_attested_bids_land_in_one_ledger() {
    let w = World::new();
    let a = w.attestor();
    let task_id = w.post_attested(100 * UNIT, ONE, SelectionRule::PriceOnly, &WORKLOAD);
    let at = w.now();
    for i in 0..5u8 {
        let agent = w.agent(10);
        a.attest(&w, &agent, &[i]);
        try_commit(&w, &agent, task_id, (40 + i as i128) * UNIT).unwrap();
    }
    assert_eq!(w.now(), at, "no time passed between the bids");
    assert_eq!(w.registry.bids_for_task(&task_id).len(), 5);
}

/// Cost of the attestation gate in `commit_bid`, plain vs attested. Prints the
/// figures (recorded in docs/TESTING.md) and bounds them loosely so a large
/// regression fails here.
#[test]
fn commit_bid_cost_with_and_without_the_gate() {
    extern crate std;
    let w = World::new();
    let a = w.attestor();
    let plain = w.post(100 * UNIT, ONE, None);
    let attested = w.post_attested(100 * UNIT, ONE, SelectionRule::PriceOnly, &WORKLOAD);
    let x = w.agent(10);
    let y = w.agent(10);
    a.attest(&w, &y, b"ready");

    let measure = |bidder: &Address, task_id: u64| -> (u64, u64) {
        let mut budget = w.e.cost_estimate().budget();
        budget.reset_default();
        try_commit(&w, bidder, task_id, 50 * UNIT).unwrap();
        (budget.cpu_instruction_cost(), budget.memory_bytes_cost())
    };
    let (cpu_plain, mem_plain) = measure(&x, plain);
    let (cpu_att, mem_att) = measure(&y, attested);
    std::println!("commit_bid plain:    cpu {cpu_plain} insns, mem {mem_plain} bytes");
    std::println!(
        "commit_bid attested: cpu {cpu_att} insns, mem {mem_att} bytes (+{} insns)",
        cpu_att - cpu_plain
    );
    assert!(cpu_att > cpu_plain, "the gate makes a cross-contract call");
    assert!(
        cpu_att < 2 * cpu_plain + 5_000_000,
        "gate cost out of proportion: {cpu_att} vs {cpu_plain}"
    );
}
