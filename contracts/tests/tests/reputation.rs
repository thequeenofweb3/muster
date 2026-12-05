//! ReputationBridge: the native attestation log and the Stellar 8004 path.
use muster_common::{Error, Outcome};
use muster_tests::{
    assert_err,
    mock8004::{MockIdentity, MockIdentityClient, MockValidation, MockValidationClient},
    Options, World, UNIT,
};
use soroban_sdk::{testutils::Address as _, Address, Env, String};

#[test]
fn native_log_records_outcomes_and_scores() {
    let w = World::new();
    let (a, id) = w.coalition();
    assert_eq!(w.bridge.score(&a.agents[0]), 0);
    w.escrow.submit_milestone(&a.agents[0], &id, &0);
    w.escrow.confirm_milestone(&w.requester, &id, &0);

    let rec = w.bridge.agent_record(&a.agents[0]);
    assert_eq!(
        (rec.delivered, rec.disputed, rec.failed, rec.score),
        (1, 0, 0, 20)
    );
    assert_eq!(w.bridge.attestation_count(), 1);
    let att = w.bridge.attestation(&a.agents[0], &0).unwrap();
    assert_eq!(att.id, 1);
    assert_eq!(att.coalition_id, id);
    assert_eq!(w.bridge.attestation(&a.agents[0], &1), None);
    assert_eq!(att.agent, a.agents[0]);
    assert_eq!(att.outcome, Outcome::Delivered);
    assert_eq!(att.attestor, w.escrow.address);
    assert!(
        !att.external,
        "no 8004 registry configured: native log only"
    );
    assert_eq!(w.bridge.external_summary(&a.agents[0]), None);
}

#[test]
fn only_wired_attestors_can_attest_and_wiring_is_one_shot() {
    let w = World::new();
    let agent = w.agent(0);
    let outsider = Address::generate(&w.e);
    // An agent cannot attest for itself, nor can the admin or anyone else.
    assert_err!(
        w.bridge.try_attest(&agent, &1, &agent, &Outcome::Delivered),
        Error::NotAttestor
    );
    assert_err!(
        w.bridge
            .try_attest(&w.admin, &1, &agent, &Outcome::Delivered),
        Error::NotAttestor
    );
    assert_err!(
        w.bridge
            .try_attest(&outsider, &1, &agent, &Outcome::Delivered),
        Error::NotAttestor
    );
    assert_eq!(w.bridge.score(&agent), 0);
    assert!(w.bridge.is_attestor(&w.escrow.address));
    assert_err!(
        w.bridge
            .try_wire(&soroban_sdk::vec![&w.e, outsider.clone()]),
        Error::AlreadyWired
    );
    assert!(!w.bridge.is_attestor(&outsider));
}

#[test]
fn score_is_clamped_and_penalises_failures() {
    let w = World::new();
    let agent = w.agent(0);
    let escrow = w.escrow.address.clone();
    for i in 0..7u64 {
        w.bridge.attest(&escrow, &i, &agent, &Outcome::Delivered);
    }
    assert_eq!(w.bridge.score(&agent), 100);
    w.bridge.attest(&escrow, &8, &agent, &Outcome::Failed);
    w.bridge.attest(&escrow, &9, &agent, &Outcome::Failed);
    w.bridge.attest(&escrow, &10, &agent, &Outcome::Disputed);
    // 7*20 + 5 - 2*25 = 95
    assert_eq!(w.bridge.score(&agent), 95);
    let loser = w.agent(0);
    w.bridge.attest(&escrow, &11, &loser, &Outcome::Failed);
    assert_eq!(w.bridge.score(&loser), 0);
}

fn world_with_8004<'a>() -> (World<'a>, MockIdentityClient<'a>, MockValidationClient<'a>) {
    let e = Env::default();
    let identity = e.register(MockIdentity, ());
    let validation = e.register(MockValidation, (&identity,));
    let (i2, v2) = (identity.clone(), validation.clone());
    let w = World::with(e, move |_| Options {
        validation_registry: Some(v2),
        identity_registry: Some(i2),
    });
    let ic = MockIdentityClient::new(&w.e, &identity);
    let vc = MockValidationClient::new(&w.e, &validation);
    (w, ic, vc)
}

#[test]
fn attestations_are_mirrored_into_8004_for_agents_that_opted_in() {
    let (w, identity, validation) = world_with_8004();
    let (a, id) = w.coalition();
    let (opted_in, opted_out) = (a.agents[0].clone(), a.agents[1].clone());

    // The agent registers an 8004 identity, links it, and files a validation
    // request naming the bridge as validator with the bridge's request hash.
    let agent_id = identity.register(&opted_in);
    w.bridge.link_identity(&opted_in, &agent_id);
    assert_eq!(w.bridge.linked_agent_id(&opted_in), Some(agent_id));
    let request_hash = w.bridge.request_hash(&id, &opted_in);
    validation.validation_request(
        &opted_in,
        &w.bridge.address,
        &agent_id,
        &String::from_str(&w.e, "muster://coalition"),
        &request_hash,
    );

    w.escrow.submit_milestone(&opted_in, &id, &0);
    w.escrow.submit_milestone(&opted_out, &id, &1);
    w.escrow.confirm_milestone(&w.requester, &id, &0);
    w.escrow.confirm_milestone(&w.requester, &id, &1);

    // Opted-in agent: native log + 8004 response of 100.
    assert!(w.bridge.attestation(&opted_in, &0).unwrap().external);
    let status = validation.get_validation_status(&request_hash).unwrap();
    assert!(status.has_response);
    assert_eq!(status.response, 100);
    assert_eq!(status.tag, String::from_str(&w.e, "muster:delivered"));
    let summary = w.bridge.external_summary(&opted_in).unwrap();
    assert_eq!((summary.count, summary.average_response), (1, 100));

    // Agent without an 8004 request: the payout and the native attestation
    // are unaffected, the external flag is simply false.
    assert_eq!(w.balance(&opted_out), 10 * UNIT + 500 * UNIT);
    let att = w.bridge.attestation(&opted_out, &0).unwrap();
    assert_eq!(att.agent, opted_out);
    assert!(!att.external);
    assert_eq!(w.bridge.score(&opted_out), 20);
    assert_eq!(w.bridge.external_summary(&opted_out), None);
}

#[test]
fn identity_link_requires_ownership_of_the_8004_agent() {
    let (w, identity, _) = world_with_8004();
    let (owner, thief) = (w.agent(0), w.agent(0));
    let agent_id = identity.register(&owner);
    assert_err!(
        w.bridge.try_link_identity(&thief, &agent_id),
        Error::IdentityMismatch
    );
    assert_err!(
        w.bridge.try_link_identity(&owner, &(agent_id + 1)),
        Error::IdentityMismatch
    );
    w.bridge.link_identity(&owner, &agent_id);

    // Without a configured registry linking is refused outright.
    let plain = World::new();
    let someone = plain.agent(0);
    assert_err!(
        plain.bridge.try_link_identity(&someone, &1),
        Error::NoExternalRegistry
    );
}

#[test]
fn a_broken_external_registry_never_blocks_a_payout() {
    // Point the bridge at an address that is not a contract at all.
    let e = Env::default();
    let dead = Address::generate(&e);
    let d2 = dead.clone();
    let w = World::with(e, move |_| Options {
        validation_registry: Some(d2),
        identity_registry: None,
    });
    let (a, id) = w.coalition();
    w.escrow.submit_milestone(&a.agents[0], &id, &0);
    w.escrow.confirm_milestone(&w.requester, &id, &0);
    assert_eq!(w.balance(&a.agents[0]), 210 * UNIT);
    let att = w.bridge.attestation(&a.agents[0], &0).unwrap();
    assert!(!att.external);
    assert_eq!(w.bridge.score(&a.agents[0]), 20);
}
