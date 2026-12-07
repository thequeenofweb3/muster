//! Attested delivery (ADR-0002): on a coalition whose task required an
//! execution attestation, a milestone is accepted only through
//! `submit_attested`, with an attestation verified after the coalition formed
//! that commits to exactly the submitted evidence. Revocation never traps funds.

use muster_common::{AttestationRule, CoalitionStatus, Error, MilestoneStatus, SplitMethod};
use muster_tests::{
    assert_err,
    attest::{FRESHNESS, WORKLOAD},
    mock8004::{MockIdentity, MockIdentityClient, MockValidation, MockValidationClient},
    Options, World, AUTO_SECS, DISPUTE_SECS, GRACE_SECS, UNIT,
};
use soroban_sdk::{Env, String};

#[test]
fn the_requirement_is_snapshotted_onto_the_coalition() {
    let w = World::new();
    let a = w.attestor();
    let (_, id) = w.attested_coalition(&a);
    assert!(w.escrow.get_coalition(&id).attestation.is_required());
    let (_, plain) = w.coalition();
    assert_eq!(
        w.escrow.get_coalition(&plain).attestation,
        AttestationRule::NotRequired
    );
}

#[test]
fn on_an_attested_coalition_only_submit_attested_is_accepted() {
    let w = World::new();
    let a = w.attestor();
    let (m, id) = w.attested_coalition(&a);
    assert_err!(
        w.escrow.try_submit_milestone(&m.agents[0], &id, &0),
        Error::AttestationRequired
    );
    assert_err!(
        w.escrow
            .try_submit_with_evidence(&m.agents[0], &id, &0, &w.hash(9)),
        Error::AttestationRequired
    );
    // And the attested path does not exist for a plain coalition.
    let (p, plain) = w.coalition();
    assert_err!(
        w.escrow
            .try_submit_attested(&p.agents[0], &plain, &0, &w.hash(9)),
        Error::NotAttestedTask
    );
}

#[test]
fn the_attestation_must_be_fresh_for_this_job_and_match_the_evidence() {
    let w = World::new();
    let a = w.attestor();
    // Fund with an equal split, so member 1 (bid 500) is offered less and the
    // coalition waits in Forming until it accepts.
    let m = w.attested_award(&a);
    let id = w.escrow.fund(
        &w.requester,
        &m.task_id,
        &w.members(&m, [3_334, 3_333, 3_333]),
        &SplitMethod::Flat,
    );
    assert_eq!(w.escrow.get_coalition(&id).status, CoalitionStatus::Forming);
    let agent = &m.agents[1];

    // An attestation verified while the coalition was still forming is fresh,
    // but predates the job: not accepted.
    let early = a.attest(&w, agent, b"analysis v1");
    w.advance(1);
    w.accept_all(id);
    assert!(
        a.client.latest(&WORKLOAD, agent).unwrap().verified_ts
            < w.escrow.get_coalition(&id).formed_at
    );
    assert_err!(
        w.escrow.try_submit_attested(agent, &id, &1, &early),
        Error::AttestationMismatch
    );

    // A fresh attestation, but the evidence names different work.
    let work = a.attest(&w, agent, b"analysis v1");
    assert_err!(
        w.escrow.try_submit_attested(agent, &id, &1, &w.hash(42)),
        Error::AttestationMismatch
    );
    // A stale one, even if it matches.
    w.advance(FRESHNESS + 1);
    assert_err!(
        w.escrow.try_submit_attested(agent, &id, &1, &work),
        Error::AttestationRequired
    );

    // Re-attest the same work and it is accepted, with the commitment as evidence.
    let work = a.attest(&w, agent, b"analysis v1");
    w.escrow.submit_attested(agent, &id, &1, &work);
    let member = w.escrow.get_coalition(&id).members.get(1).unwrap();
    assert_eq!(member.status, MilestoneStatus::Submitted);
    assert_eq!(member.evidence, Some(work));
}

#[test]
fn attested_deliveries_pay_on_confirm_and_on_auto_release() {
    let w = World::new();
    let a = w.attestor();
    let (m, id) = w.attested_coalition(&a);
    for i in 0..3u64 {
        let agent = &m.agents[i as usize];
        let work = a.attest(&w, agent, &[i as u8; 4]);
        w.escrow.submit_attested(agent, &id, &i, &work);
    }
    w.escrow.confirm_milestone(&w.requester, &id, &0);
    w.escrow.confirm_milestone(&w.requester, &id, &1);
    w.advance(AUTO_SECS);
    w.escrow.auto_release(&w.requester, &id, &2);
    for i in 0..3 {
        assert_eq!(w.balance(&m.agents[i]), 10 * UNIT + m.prices[i]);
    }
    assert_eq!(
        w.escrow.get_coalition(&id).status,
        CoalitionStatus::Complete
    );
    assert_eq!(w.escrow_balance(), 0);
}

#[test]
fn revoked_before_delivery_the_requester_is_refunded_through_the_dispute_path() {
    let w = World::new();
    let a = w.attestor();
    let (m, id) = w.attested_coalition(&a);
    let requester_before = w.balance(&w.requester);
    a.revoke(&w);

    let agent = &m.agents[1];
    let work = a.attest_unchecked(&w, agent, b"late");
    assert!(work.is_none(), "a revoked measurement cannot attest at all");
    assert_err!(
        w.escrow.try_submit_attested(agent, &id, &1, &w.hash(1)),
        Error::AttestationRequired
    );

    // Non-delivery: dispute after the deadline, nobody rules, the share returns.
    w.advance(60 + GRACE_SECS + 1);
    let d = w.escrow.dispute(&w.requester, &id, &1, &(50 * UNIT));
    w.advance(DISPUTE_SECS);
    w.escrow.expire_dispute(&d);
    assert_eq!(w.balance(&w.requester), requester_before + 500 * UNIT);
    assert_eq!(w.bridge.agent_record(agent).failed, 1);
}

#[test]
fn revoked_after_a_valid_delivery_the_payout_still_happens() {
    let w = World::new();
    let a = w.attestor();
    let (m, id) = w.attested_coalition(&a);
    let agent = &m.agents[0];
    let work = a.attest(&w, agent, b"done");
    w.escrow.submit_attested(agent, &id, &0, &work);
    a.revoke(&w);
    w.advance(AUTO_SECS);
    w.escrow.auto_release(&w.requester, &id, &0);
    assert_eq!(w.balance(agent), 10 * UNIT + m.prices[0]);
}

#[test]
fn reputation_records_attested_deliveries_without_changing_the_score() {
    let w = World::new();
    let a = w.attestor();
    let (m, id) = w.attested_coalition(&a);
    let (p, plain) = w.coalition();

    let work = a.attest(&w, &m.agents[0], b"done");
    w.escrow.submit_attested(&m.agents[0], &id, &0, &work);
    w.escrow.confirm_milestone(&w.requester, &id, &0);
    w.escrow.submit_milestone(&p.agents[0], &plain, &0);
    w.escrow.confirm_milestone(&w.requester, &plain, &0);

    let attested = w.bridge.agent_record(&m.agents[0]);
    let unattested = w.bridge.agent_record(&p.agents[0]);
    assert_eq!((attested.delivered, attested.verified_delivered), (1, 1));
    assert_eq!(
        (unattested.delivered, unattested.verified_delivered),
        (1, 0)
    );
    assert_eq!(
        attested.score, unattested.score,
        "attestation earns no score boost"
    );
    assert!(w.bridge.attestation(&m.agents[0], &0).unwrap().verified);
    assert!(!w.bridge.attestation(&p.agents[0], &0).unwrap().verified);
}

#[test]
fn attested_deliveries_are_mirrored_into_8004_with_their_own_tag() {
    let e = Env::default();
    let identity = e.register(MockIdentity, ());
    let validation = e.register(MockValidation, (&identity,));
    let (i2, v2) = (identity.clone(), validation.clone());
    let w = World::with(e, move |_| Options {
        validation_registry: Some(v2),
        identity_registry: Some(i2),
    });
    let identity = MockIdentityClient::new(&w.e, &identity);
    let validation = MockValidationClient::new(&w.e, &validation);
    let a = w.attestor();
    let (m, id) = w.attested_coalition(&a);
    let agent = &m.agents[0];

    let agent_id = identity.register(agent);
    w.bridge.link_identity(agent, &agent_id);
    let request_hash = w.bridge.request_hash(&id, agent);
    validation.validation_request(
        agent,
        &w.bridge.address,
        &agent_id,
        &String::from_str(&w.e, "muster://coalition"),
        &request_hash,
    );

    let work = a.attest(&w, agent, b"done");
    w.escrow.submit_attested(agent, &id, &0, &work);
    w.escrow.confirm_milestone(&w.requester, &id, &0);
    let status = validation.get_validation_status(&request_hash).unwrap();
    assert_eq!(status.response, 100);
    assert_eq!(
        status.tag,
        String::from_str(&w.e, "muster:delivered-attested")
    );
}

/// Cost of the delivery gate, plain submit vs `submit_attested` (figures in
/// docs/TESTING.md).
#[test]
fn submit_cost_with_and_without_the_gate() {
    extern crate std;
    let w = World::new();
    let a = w.attestor();
    let (p, plain) = w.coalition();
    let (m, id) = w.attested_coalition(&a);
    let work = a.attest(&w, &m.agents[0], b"done");

    let mut budget = w.e.cost_estimate().budget();
    budget.reset_default();
    w.escrow
        .submit_with_evidence(&p.agents[0], &plain, &0, &work);
    let (cpu_plain, mem_plain) = (budget.cpu_instruction_cost(), budget.memory_bytes_cost());
    budget.reset_default();
    w.escrow.submit_attested(&m.agents[0], &id, &0, &work);
    let (cpu_att, mem_att) = (budget.cpu_instruction_cost(), budget.memory_bytes_cost());
    std::println!("submit_with_evidence: cpu {cpu_plain} insns, mem {mem_plain} bytes");
    std::println!(
        "submit_attested:      cpu {cpu_att} insns, mem {mem_att} bytes (+{} insns)",
        cpu_att - cpu_plain
    );
    assert!(cpu_att > cpu_plain);
    assert!(cpu_att < 2 * cpu_plain + 5_000_000);
}

/// A disclosed-output workload may disclose the 32-byte digest of a larger
/// artifact; that digest is then accepted as the evidence, so the evidence
/// stays the artifact's content hash. Anything else disclosed is not.
#[test]
fn a_disclosed_artifact_digest_is_accepted_as_evidence() {
    let w = World::new();
    let a = w.attestor();
    let (m, id) = w.attested_coalition(&a);
    let artifact_hash = w.hash(77);

    // A 31-byte prefix of the digest does not bind it.
    let agent = &m.agents[0];
    a.attest(&w, agent, &artifact_hash.to_array()[..31]);
    assert_err!(
        w.escrow.try_submit_attested(agent, &id, &0, &artifact_hash),
        Error::AttestationMismatch
    );
    // A different digest does not either.
    a.attest(&w, agent, &w.hash(78).to_array());
    assert_err!(
        w.escrow.try_submit_attested(agent, &id, &0, &artifact_hash),
        Error::AttestationMismatch
    );
    // The digest itself does, as does its commitment.
    let commitment = a.attest(&w, agent, &artifact_hash.to_array());
    w.escrow.submit_attested(agent, &id, &0, &artifact_hash);
    let other = &m.agents[1];
    let c2 = a.attest(&w, other, &artifact_hash.to_array());
    assert_eq!(c2, commitment);
    w.escrow.submit_attested(other, &id, &1, &c2);
}
