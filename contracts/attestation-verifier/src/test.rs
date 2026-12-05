extern crate std;

use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Ledger as _},
    Address, Bytes, BytesN, Env, Symbol,
};

use crate::{
    testutils::Issuer, AttestationQuote, AttestationStatus, AttestationVerifier,
    AttestationVerifierClient, Disclosure, Error, MAX_FUTURE_SKEW_S, PRODUCTION_TIMELOCK_S,
};

pub const T0: u64 = 1_800_000_000;
pub const WINDOW: u64 = 300;

pub struct Ctx {
    pub e: Env,
    pub id: Address,
    pub client: AttestationVerifierClient<'static>,
    pub admin: Address,
    pub pauser: Address,
    pub relay: Address,
    pub subject: Address,
}

pub fn credit() -> Symbol {
    symbol_short!("credit")
}

pub fn arb() -> Symbol {
    symbol_short!("arb")
}

pub fn setup_with_timelock(timelock_s: u64) -> Ctx {
    let e = Env::default();
    e.mock_all_auths();
    e.ledger().set_timestamp(T0);
    let admin = Address::generate(&e);
    let pauser = Address::generate(&e);
    let relay = Address::generate(&e);
    let subject = Address::generate(&e);
    let id = e.register(
        AttestationVerifier,
        (admin.clone(), pauser.clone(), timelock_s),
    );
    let client = AttestationVerifierClient::new(&e, &id);
    client.register_workload(&admin, &credit(), &WINDOW, &Disclosure::Disclosed);
    client.register_workload(&admin, &arb(), &60, &Disclosure::CommittedOnly);
    Ctx {
        e,
        id,
        client,
        admin,
        pauser,
        relay,
        subject,
    }
}

pub fn setup() -> Ctx {
    setup_with_timelock(PRODUCTION_TIMELOCK_S)
}

impl Ctx {
    pub fn now(&self) -> u64 {
        self.e.ledger().timestamp()
    }

    pub fn advance(&self, secs: u64) {
        self.e.ledger().set_timestamp(self.now() + secs);
    }

    /// Register `issuer` for `tag` and wait out the timelock.
    pub fn trust(&self, issuer: &Issuer, tag: &Symbol) {
        self.client.register_measurement(
            &self.admin,
            &issuer.measurement(&self.e),
            &issuer.public_key(&self.e),
            tag,
        );
        self.advance(self.client.config().timelock_s);
    }

    pub fn credit_quote(&self, issuer: &Issuer, nonce: u8, ts: u64) -> AttestationQuote {
        issuer.disclosed_quote(
            &self.e,
            &self.id,
            &credit(),
            &self.subject,
            [nonce; 32],
            ts,
            &720u32.to_be_bytes(),
        )
    }
}

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

#[test]
fn verifies_a_disclosed_quote_and_exposes_it() {
    let c = setup();
    let issuer = Issuer::new(1);
    c.trust(&issuer, &credit());

    let quote = c.credit_quote(&issuer, 1, c.now());
    let verified = c.client.verify(&c.relay, &credit(), &quote);

    assert_eq!(verified.workload_tag, credit());
    assert_eq!(verified.subject, c.subject);
    assert_eq!(verified.quote_ts, c.now());
    assert_eq!(verified.verified_ts, c.now());
    assert_eq!(verified.expires_at, c.now() + WINDOW);
    assert_eq!(
        verified.output_disclosed,
        Some(Bytes::from_slice(&c.e, &720u32.to_be_bytes()))
    );
    assert_eq!(
        c.client.latest(&credit(), &c.subject),
        Some(verified.clone())
    );
    assert_eq!(c.client.latest_valid(&credit(), &c.subject), verified);
    assert_eq!(
        c.client.status(&credit(), &c.subject),
        AttestationStatus::Valid
    );
}

#[test]
fn verifies_a_committed_only_quote_and_checks_the_reveal() {
    let c = setup();
    let issuer = Issuer::new(2);
    c.trust(&issuer, &arb());

    let salt = [9u8; 32];
    let output = b"BUY XLM/USDC 1500 @ 0.1234";
    let quote = issuer.committed_quote(
        &c.e,
        &c.id,
        &arb(),
        &c.subject,
        [1; 32],
        c.now(),
        salt,
        output,
    );
    let verified = c.client.verify(&c.relay, &arb(), &quote);
    assert_eq!(verified.output_disclosed, None);

    let salt_b = BytesN::from_array(&c.e, &salt);
    let out_b = Bytes::from_slice(&c.e, output);
    assert!(c.client.check_reveal(&arb(), &c.subject, &salt_b, &out_b));
    // Wrong output, wrong salt, wrong subject.
    assert!(!c.client.check_reveal(
        &arb(),
        &c.subject,
        &salt_b,
        &Bytes::from_slice(&c.e, b"SELL XLM/USDC 1500 @ 0.1234")
    ));
    assert!(!c.client.check_reveal(
        &arb(),
        &c.subject,
        &BytesN::from_array(&c.e, &[8u8; 32]),
        &out_b
    ));
    assert!(!c
        .client
        .check_reveal(&arb(), &Address::generate(&c.e), &salt_b, &out_b));

    // The commitment stays checkable after the attestation has expired.
    c.advance(10_000);
    assert_eq!(
        c.client.status(&arb(), &c.subject),
        AttestationStatus::Expired
    );
    assert!(c.client.check_reveal(&arb(), &c.subject, &salt_b, &out_b));
}

// ---------------------------------------------------------------------------
// Invariant 1: no verification against a revoked measurement, ever
// ---------------------------------------------------------------------------

#[test]
fn inv1_revoked_measurement_never_verifies() {
    let c = setup();
    let issuer = Issuer::new(1);
    c.trust(&issuer, &credit());

    // Quote produced while the measurement was still trusted...
    let quote = c.credit_quote(&issuer, 1, c.now());
    // ...but revoked before the quote reaches the chain.
    c.client
        .revoke_measurement(&c.pauser, &issuer.measurement(&c.e), &symbol_short!("cve"));

    assert_eq!(
        c.client.try_verify(&c.relay, &credit(), &quote),
        Err(Ok(Error::MeasurementRevoked))
    );
    // Still rejected arbitrarily far in the future, with fresh quotes.
    c.advance(PRODUCTION_TIMELOCK_S * 10);
    let later = c.credit_quote(&issuer, 2, c.now());
    assert_eq!(
        c.client.try_verify(&c.relay, &credit(), &later),
        Err(Ok(Error::MeasurementRevoked))
    );
    assert_eq!(c.client.latest(&credit(), &c.subject), None);
}

#[test]
fn inv1_revoked_measurement_cannot_be_reregistered() {
    let c = setup();
    let issuer = Issuer::new(1);
    c.trust(&issuer, &credit());
    c.client
        .revoke_measurement(&c.pauser, &issuer.measurement(&c.e), &symbol_short!("cve"));

    assert_eq!(
        c.client.try_register_measurement(
            &c.admin,
            &issuer.measurement(&c.e),
            &issuer.public_key(&c.e),
            &credit()
        ),
        Err(Ok(Error::MeasurementExists))
    );
    // Not under another issuer key or workload either.
    assert_eq!(
        c.client.try_register_measurement(
            &c.admin,
            &issuer.measurement(&c.e),
            &Issuer::new(7).public_key(&c.e),
            &arb()
        ),
        Err(Ok(Error::MeasurementExists))
    );
    assert_eq!(
        c.client.try_revoke_measurement(
            &c.pauser,
            &issuer.measurement(&c.e),
            &symbol_short!("again")
        ),
        Err(Ok(Error::AlreadyRevoked))
    );
    let record = c.client.measurement(&issuer.measurement(&c.e)).unwrap();
    assert_eq!(record.revoke_reason, Some(symbol_short!("cve")));
}

#[test]
fn inv1_revocation_flips_status_of_already_verified_attestations() {
    let c = setup();
    let issuer = Issuer::new(1);
    c.trust(&issuer, &credit());
    let verified = c
        .client
        .verify(&c.relay, &credit(), &c.credit_quote(&issuer, 1, c.now()));

    c.client
        .revoke_measurement(&c.pauser, &issuer.measurement(&c.e), &symbol_short!("cve"));

    // The record itself is untouched...
    assert_eq!(c.client.latest(&credit(), &c.subject), Some(verified));
    // ...but it no longer reads as valid.
    assert_eq!(
        c.client.status(&credit(), &c.subject),
        AttestationStatus::Revoked
    );
    assert_eq!(
        c.client.try_latest_valid(&credit(), &c.subject),
        Err(Ok(Error::MeasurementRevoked))
    );
}

#[test]
fn inv1_revoked_issuer_key_stops_all_its_measurements() {
    let c = setup();
    let key_seed = [5u8; 32];
    let a = Issuer::from_seeds(key_seed, [10; 32]);
    let b = Issuer::from_seeds(key_seed, [11; 32]);
    let other = Issuer::new(3);
    for i in [&a, &b, &other] {
        c.client.register_measurement(
            &c.admin,
            &i.measurement(&c.e),
            &i.public_key(&c.e),
            &credit(),
        );
    }
    c.advance(PRODUCTION_TIMELOCK_S);
    c.client
        .verify(&c.relay, &credit(), &c.credit_quote(&a, 1, c.now()));

    c.client.revoke_issuer(&c.pauser, &a.public_key(&c.e));
    assert!(c.client.issuer_revoked(&a.public_key(&c.e)));
    assert_eq!(
        c.client.status(&credit(), &c.subject),
        AttestationStatus::Revoked
    );

    for (issuer, nonce) in [(&a, 2u8), (&b, 3u8)] {
        assert_eq!(
            c.client
                .try_verify(&c.relay, &credit(), &c.credit_quote(issuer, nonce, c.now())),
            Err(Ok(Error::IssuerRevoked))
        );
    }
    // A revoked key cannot be brought back with a new measurement.
    assert_eq!(
        c.client.try_register_measurement(
            &c.admin,
            &BytesN::from_array(&c.e, &[12; 32]),
            &a.public_key(&c.e),
            &credit()
        ),
        Err(Ok(Error::IssuerRevoked))
    );
    // An unrelated issuer is unaffected.
    c.client
        .verify(&c.relay, &credit(), &c.credit_quote(&other, 4, c.now()));
    assert_eq!(
        c.client.status(&credit(), &c.subject),
        AttestationStatus::Valid
    );
}

// ---------------------------------------------------------------------------
// Invariant 2: no replay
// ---------------------------------------------------------------------------

#[test]
fn inv2_same_quote_verifies_at_most_once() {
    let c = setup();
    let issuer = Issuer::new(1);
    c.trust(&issuer, &credit());

    let quote = c.credit_quote(&issuer, 1, c.now());
    c.client.verify(&c.relay, &credit(), &quote);
    assert_eq!(
        c.client.try_verify(&c.relay, &credit(), &quote),
        Err(Ok(Error::NonceReplayed))
    );
    // A different relay does not help.
    assert_eq!(
        c.client
            .try_verify(&Address::generate(&c.e), &credit(), &quote),
        Err(Ok(Error::NonceReplayed))
    );
}

#[test]
fn inv2_nonce_reuse_with_fresh_signature_is_still_a_replay() {
    let c = setup();
    let issuer = Issuer::new(1);
    c.trust(&issuer, &credit());

    c.client
        .verify(&c.relay, &credit(), &c.credit_quote(&issuer, 1, c.now()));
    c.advance(5);
    // Same (measurement, nonce), new ts, new subject, validly re-signed.
    let other_subject = Address::generate(&c.e);
    let reuse = issuer.disclosed_quote(
        &c.e,
        &c.id,
        &credit(),
        &other_subject,
        [1; 32],
        c.now(),
        &[0, 0, 2, 0],
    );
    assert_eq!(
        c.client.try_verify(&c.relay, &credit(), &reuse),
        Err(Ok(Error::NonceReplayed))
    );
}

#[test]
fn inv2_nonces_are_scoped_per_measurement() {
    let c = setup();
    let a = Issuer::new(1);
    let b = Issuer::new(2);
    for i in [&a, &b] {
        c.client.register_measurement(
            &c.admin,
            &i.measurement(&c.e),
            &i.public_key(&c.e),
            &credit(),
        );
    }
    c.advance(PRODUCTION_TIMELOCK_S);
    c.client
        .verify(&c.relay, &credit(), &c.credit_quote(&a, 1, c.now()));
    c.client
        .verify(&c.relay, &credit(), &c.credit_quote(&b, 1, c.now()));
}

// ---------------------------------------------------------------------------
// Invariant 3: trust is slow to grant, instant to remove
// ---------------------------------------------------------------------------

#[test]
fn inv3_measurement_is_untrusted_until_the_timelock_elapses() {
    let c = setup();
    let issuer = Issuer::new(1);
    let record = c.client.register_measurement(
        &c.admin,
        &issuer.measurement(&c.e),
        &issuer.public_key(&c.e),
        &credit(),
    );
    assert_eq!(record.registered_at, T0);
    assert_eq!(record.trusted_from, T0 + 48 * 60 * 60);

    for elapsed in [0, 1, 3600, PRODUCTION_TIMELOCK_S - 1] {
        c.e.ledger().set_timestamp(T0 + elapsed);
        assert_eq!(
            c.client
                .try_verify(&c.relay, &credit(), &c.credit_quote(&issuer, 1, c.now())),
            Err(Ok(Error::MeasurementPending)),
            "verified after only {elapsed}s"
        );
    }
    c.e.ledger().set_timestamp(T0 + PRODUCTION_TIMELOCK_S);
    c.client
        .verify(&c.relay, &credit(), &c.credit_quote(&issuer, 1, c.now()));
}

#[test]
fn inv3_revocation_takes_effect_in_the_same_ledger() {
    let c = setup();
    let issuer = Issuer::new(1);
    c.trust(&issuer, &credit());
    let quote = c.credit_quote(&issuer, 1, c.now());
    c.client
        .revoke_measurement(&c.pauser, &issuer.measurement(&c.e), &symbol_short!("cve"));
    // No time has passed since the revocation.
    let record = c.client.measurement(&issuer.measurement(&c.e)).unwrap();
    assert_eq!(record.revoked_at, Some(c.now()));
    assert_eq!(
        c.client.try_verify(&c.relay, &credit(), &quote),
        Err(Ok(Error::MeasurementRevoked))
    );
}

#[test]
fn inv3_pending_measurement_can_be_revoked_and_never_becomes_trusted() {
    let c = setup();
    let issuer = Issuer::new(1);
    c.client.register_measurement(
        &c.admin,
        &issuer.measurement(&c.e),
        &issuer.public_key(&c.e),
        &credit(),
    );
    c.client.revoke_measurement(
        &c.pauser,
        &issuer.measurement(&c.e),
        &symbol_short!("mistake"),
    );
    c.advance(PRODUCTION_TIMELOCK_S + 1);
    assert_eq!(
        c.client
            .try_verify(&c.relay, &credit(), &c.credit_quote(&issuer, 1, c.now())),
        Err(Ok(Error::MeasurementRevoked))
    );
}

#[test]
fn inv3_freshness_window_can_shrink_but_not_grow() {
    let c = setup();
    assert_eq!(
        c.client
            .try_shorten_window(&c.admin, &credit(), &(WINDOW + 1)),
        Err(Ok(Error::WindowExtension))
    );
    assert_eq!(
        c.client.try_shorten_window(&c.admin, &credit(), &0),
        Err(Ok(Error::InvalidWindow))
    );
    c.client.shorten_window(&c.admin, &credit(), &120);
    assert_eq!(
        c.client.workload(&credit()).unwrap().freshness_window_s,
        120
    );
    assert_eq!(
        c.client.try_shorten_window(&c.admin, &credit(), &WINDOW),
        Err(Ok(Error::WindowExtension))
    );
    // A workload cannot be re-created to reset its policy.
    assert_eq!(
        c.client
            .try_register_workload(&c.admin, &credit(), &3600, &Disclosure::CommittedOnly),
        Err(Ok(Error::WorkloadExists))
    );
}

#[test]
fn inv3_timelock_is_fixed_at_construction_and_readable() {
    let c = setup_with_timelock(30);
    assert_eq!(c.client.config().timelock_s, 30);
    let issuer = Issuer::new(1);
    c.client.register_measurement(
        &c.admin,
        &issuer.measurement(&c.e),
        &issuer.public_key(&c.e),
        &credit(),
    );
    c.advance(29);
    assert_eq!(
        c.client
            .try_verify(&c.relay, &credit(), &c.credit_quote(&issuer, 1, c.now())),
        Err(Ok(Error::MeasurementPending))
    );
    c.advance(1);
    c.client
        .verify(&c.relay, &credit(), &c.credit_quote(&issuer, 1, c.now()));
}

// ---------------------------------------------------------------------------
// Invariant 4: the verifier never holds or moves funds
// ---------------------------------------------------------------------------

#[test]
fn inv4_verify_authorizes_nothing_beyond_itself() {
    let c = setup();
    let issuer = Issuer::new(1);
    c.trust(&issuer, &credit());
    c.client
        .verify(&c.relay, &credit(), &c.credit_quote(&issuer, 1, c.now()));

    // The only authorization consumed is the relay's own `verify` call, with
    // no nested invocation (so no token transfer or any other contract call).
    let auths = c.e.auths();
    assert_eq!(auths.len(), 1);
    let (who, invocation) = &auths[0];
    assert_eq!(who, &c.relay);
    assert!(invocation.sub_invocations.is_empty());
}

// ---------------------------------------------------------------------------
// Invariant 5: multi-issuer from day one
// ---------------------------------------------------------------------------

#[test]
fn inv5_independent_issuers_coexist_and_fail_independently() {
    let c = setup();
    let alpha = Issuer::new(1);
    let beta = Issuer::new(2);
    let gamma = Issuer::new(3);
    for (issuer, tag) in [(&alpha, credit()), (&beta, credit()), (&gamma, arb())] {
        c.client.register_measurement(
            &c.admin,
            &issuer.measurement(&c.e),
            &issuer.public_key(&c.e),
            &tag,
        );
    }
    c.advance(PRODUCTION_TIMELOCK_S);
    assert_eq!(c.client.measurements(&credit()).len(), 2);
    assert_eq!(c.client.measurements(&arb()).len(), 1);

    let s1 = Address::generate(&c.e);
    let s2 = Address::generate(&c.e);
    let q = |issuer: &Issuer, subject: &Address, nonce: u8| {
        issuer.disclosed_quote(
            &c.e,
            &c.id,
            &credit(),
            subject,
            [nonce; 32],
            c.now(),
            &[0, 0, 2, 208],
        )
    };
    c.client.verify(&c.relay, &credit(), &q(&alpha, &s1, 1));
    c.client.verify(&c.relay, &credit(), &q(&beta, &s2, 1));

    // Break alpha.
    c.client
        .revoke_measurement(&c.pauser, &alpha.measurement(&c.e), &symbol_short!("cve"));

    assert_eq!(
        c.client.try_verify(&c.relay, &credit(), &q(&alpha, &s1, 2)),
        Err(Ok(Error::MeasurementRevoked))
    );
    // Beta's existing attestation and new attestations are unaffected.
    assert_eq!(c.client.status(&credit(), &s2), AttestationStatus::Valid);
    c.client.verify(&c.relay, &credit(), &q(&beta, &s2, 2));
    // The affected subject recovers by being re-attested by the healthy issuer.
    assert_eq!(c.client.status(&credit(), &s1), AttestationStatus::Revoked);
    c.client.verify(&c.relay, &credit(), &q(&beta, &s1, 3));
    assert_eq!(c.client.status(&credit(), &s1), AttestationStatus::Valid);
}

#[test]
fn inv5_measurement_is_bound_to_its_workload() {
    let c = setup();
    let issuer = Issuer::new(1);
    c.trust(&issuer, &credit());
    // A correctly signed quote for `arb` from a measurement registered for `credit`.
    let quote = issuer.committed_quote(
        &c.e,
        &c.id,
        &arb(),
        &c.subject,
        [1; 32],
        c.now(),
        [0; 32],
        b"x",
    );
    assert_eq!(
        c.client.try_verify(&c.relay, &arb(), &quote),
        Err(Ok(Error::WorkloadMismatch))
    );
}

// ---------------------------------------------------------------------------
// Freshness
// ---------------------------------------------------------------------------

#[test]
fn stale_and_future_quotes_are_rejected() {
    let c = setup();
    let issuer = Issuer::new(1);
    c.trust(&issuer, &credit());
    let now = c.now();

    assert_eq!(
        c.client.try_verify(
            &c.relay,
            &credit(),
            &c.credit_quote(&issuer, 1, now - WINDOW - 1)
        ),
        Err(Ok(Error::QuoteStale))
    );
    assert_eq!(
        c.client.try_verify(
            &c.relay,
            &credit(),
            &c.credit_quote(&issuer, 2, now + MAX_FUTURE_SKEW_S + 1)
        ),
        Err(Ok(Error::QuoteFromFuture))
    );
    // Boundaries are inclusive.
    let s2 = Address::generate(&c.e);
    let edge = issuer.disclosed_quote(&c.e, &c.id, &credit(), &s2, [3; 32], now - WINDOW, &[1]);
    assert_eq!(c.client.verify(&c.relay, &credit(), &edge).expires_at, now);
    c.client.verify(
        &c.relay,
        &credit(),
        &c.credit_quote(&issuer, 4, now + MAX_FUTURE_SKEW_S),
    );
}

#[test]
fn attestation_expires_relative_to_quote_time_not_verification_time() {
    let c = setup();
    let issuer = Issuer::new(1);
    c.trust(&issuer, &credit());
    let quote = c.credit_quote(&issuer, 1, c.now());
    c.advance(WINDOW - 10);
    let verified = c.client.verify(&c.relay, &credit(), &quote);
    assert_eq!(verified.expires_at, verified.quote_ts + WINDOW);
    assert_eq!(verified.expires_at, c.now() + 10);

    c.advance(10);
    assert_eq!(
        c.client.status(&credit(), &c.subject),
        AttestationStatus::Valid
    );
    c.advance(1);
    assert_eq!(
        c.client.status(&credit(), &c.subject),
        AttestationStatus::Expired
    );
    assert_eq!(
        c.client.try_latest_valid(&credit(), &c.subject),
        Err(Ok(Error::AttestationExpired))
    );
}

#[test]
fn an_older_quote_cannot_replace_a_newer_one() {
    let c = setup();
    let issuer = Issuer::new(1);
    c.trust(&issuer, &credit());
    let old = c.credit_quote(&issuer, 1, c.now());
    c.advance(30);
    let new = c.credit_quote(&issuer, 2, c.now());
    c.client.verify(&c.relay, &credit(), &new);
    assert_eq!(
        c.client.try_verify(&c.relay, &credit(), &old),
        Err(Ok(Error::Superseded))
    );
}

// ---------------------------------------------------------------------------
// Signature binding
// ---------------------------------------------------------------------------

#[test]
fn tampering_with_any_signed_field_fails_verification() {
    let c = setup();
    let issuer = Issuer::new(1);
    c.trust(&issuer, &credit());
    let good = c.credit_quote(&issuer, 1, c.now());

    let mut subject = good.clone();
    subject.subject = Address::generate(&c.e);
    let mut ts = good.clone();
    ts.ts += 1;
    let mut nonce = good.clone();
    nonce.nonce = BytesN::from_array(&c.e, &[2; 32]);
    // A different output with a self-consistent commitment.
    let mut output = good.clone();
    let better = Bytes::from_slice(&c.e, &850u32.to_be_bytes());
    output.output_commitment = crate::disclosed_commitment(&c.e, &better);
    output.output_disclosed = Some(better);
    let mut sig = good.clone();
    sig.issuer_sig = BytesN::from_array(&c.e, &[7; 64]);

    for (name, quote) in [
        ("subject", subject),
        ("ts", ts),
        ("nonce", nonce),
        ("output", output),
        ("signature", sig),
    ] {
        assert!(
            c.client.try_verify(&c.relay, &credit(), &quote).is_err(),
            "tampered {name} verified"
        );
    }
    // The untouched quote still verifies afterwards: failures left no state.
    c.client.verify(&c.relay, &credit(), &good);
}

#[test]
fn signature_is_bound_to_workload_verifier_and_issuer() {
    let c = setup();
    let issuer = Issuer::new(1);
    let imposter = Issuer::from_seeds([42; 32], issuer.measurement);
    c.trust(&issuer, &credit());

    // Signed by a key that is not the registered issuer for this measurement.
    assert!(c
        .client
        .try_verify(&c.relay, &credit(), &c.credit_quote(&imposter, 1, c.now()))
        .is_err());

    // Signed for a different verifier deployment.
    let other_verifier = Address::generate(&c.e);
    let foreign = issuer.disclosed_quote(
        &c.e,
        &other_verifier,
        &credit(),
        &c.subject,
        [2; 32],
        c.now(),
        &[1],
    );
    assert!(c.client.try_verify(&c.relay, &credit(), &foreign).is_err());

    // Signed for a different workload tag: register a second disclosed
    // workload sharing the issuer, so only the tag binding can reject it.
    let score2 = symbol_short!("score2");
    c.client
        .register_workload(&c.admin, &score2, &WINDOW, &Disclosure::Disclosed);
    let twin = Issuer::from_seeds([1; 32], [77; 32]);
    c.trust(&twin, &score2);
    let mut cross =
        twin.disclosed_quote(&c.e, &c.id, &credit(), &c.subject, [3; 32], c.now(), &[1]);
    cross.measurement = twin.measurement(&c.e);
    assert!(c.client.try_verify(&c.relay, &score2, &cross).is_err());
}

// ---------------------------------------------------------------------------
// Disclosure policy
// ---------------------------------------------------------------------------

#[test]
fn disclosure_mode_is_enforced() {
    let c = setup();
    let credit_issuer = Issuer::new(1);
    let arb_issuer = Issuer::new(2);
    c.client.register_measurement(
        &c.admin,
        &credit_issuer.measurement(&c.e),
        &credit_issuer.public_key(&c.e),
        &credit(),
    );
    c.trust(&arb_issuer, &arb());

    // Committed-only quote for a disclosed workload.
    let hidden = credit_issuer.committed_quote(
        &c.e,
        &c.id,
        &credit(),
        &c.subject,
        [1; 32],
        c.now(),
        [0; 32],
        b"x",
    );
    assert_eq!(
        c.client.try_verify(&c.relay, &credit(), &hidden),
        Err(Ok(Error::DisclosureMismatch))
    );
    // Disclosed quote for a committed-only workload would leak the output.
    let leaked =
        arb_issuer.disclosed_quote(&c.e, &c.id, &arb(), &c.subject, [2; 32], c.now(), b"BUY");
    assert_eq!(
        c.client.try_verify(&c.relay, &arb(), &leaked),
        Err(Ok(Error::DisclosureMismatch))
    );
    // Disclosed output that does not match its commitment.
    let mut mismatched = c.credit_quote(&credit_issuer, 3, c.now());
    mismatched.output_disclosed = Some(Bytes::from_slice(&c.e, &850u32.to_be_bytes()));
    credit_issuer.sign(&c.e, &c.id, &credit(), &mut mismatched);
    assert_eq!(
        c.client.try_verify(&c.relay, &credit(), &mismatched),
        Err(Ok(Error::CommitmentMismatch))
    );
    // Oversized disclosed output.
    let big = credit_issuer.disclosed_quote(
        &c.e,
        &c.id,
        &credit(),
        &c.subject,
        [4; 32],
        c.now(),
        &[0u8; 257],
    );
    assert_eq!(
        c.client.try_verify(&c.relay, &credit(), &big),
        Err(Ok(Error::OutputTooLarge))
    );
}

// ---------------------------------------------------------------------------
// Access control
// ---------------------------------------------------------------------------

#[test]
fn roles_are_enforced_by_address() {
    let c = setup();
    let issuer = Issuer::new(1);
    let stranger = Address::generate(&c.e);

    assert_eq!(
        c.client.try_register_measurement(
            &stranger,
            &issuer.measurement(&c.e),
            &issuer.public_key(&c.e),
            &credit()
        ),
        Err(Ok(Error::NotAdmin))
    );
    // The pauser cannot grant trust.
    assert_eq!(
        c.client.try_register_measurement(
            &c.pauser,
            &issuer.measurement(&c.e),
            &issuer.public_key(&c.e),
            &credit()
        ),
        Err(Ok(Error::NotAdmin))
    );
    assert_eq!(
        c.client
            .try_register_workload(&stranger, &symbol_short!("x"), &60, &Disclosure::Disclosed),
        Err(Ok(Error::NotAdmin))
    );
    assert_eq!(
        c.client.try_shorten_window(&stranger, &credit(), &10),
        Err(Ok(Error::NotAdmin))
    );
    c.trust(&issuer, &credit());
    // The admin is not the pauser.
    assert_eq!(
        c.client
            .try_revoke_measurement(&c.admin, &issuer.measurement(&c.e), &symbol_short!("x")),
        Err(Ok(Error::NotPauser))
    );
    assert_eq!(
        c.client
            .try_revoke_issuer(&stranger, &issuer.public_key(&c.e)),
        Err(Ok(Error::NotPauser))
    );
    assert_eq!(
        c.client.try_set_pauser(&stranger, &stranger),
        Err(Ok(Error::NotAdmin))
    );

    let new_pauser = Address::generate(&c.e);
    c.client.set_pauser(&c.admin, &new_pauser);
    assert_eq!(
        c.client
            .try_revoke_measurement(&c.pauser, &issuer.measurement(&c.e), &symbol_short!("x")),
        Err(Ok(Error::NotPauser))
    );
    c.client
        .revoke_measurement(&new_pauser, &issuer.measurement(&c.e), &symbol_short!("x"));
}

#[test]
fn privileged_calls_require_a_signature_not_just_the_right_address() {
    let e = Env::default();
    e.ledger().set_timestamp(T0);
    let admin = Address::generate(&e);
    let pauser = Address::generate(&e);
    let id = e.register(AttestationVerifier, (admin.clone(), pauser.clone(), 30u64));
    let client = AttestationVerifierClient::new(&e, &id);
    let issuer = Issuer::new(1);

    // No auths mocked: naming the admin/pauser address is not enough.
    assert!(client
        .try_register_workload(&admin, &credit(), &60, &Disclosure::Disclosed)
        .is_err());
    assert!(client
        .try_register_measurement(
            &admin,
            &issuer.measurement(&e),
            &issuer.public_key(&e),
            &credit()
        )
        .is_err());
    assert!(client
        .try_revoke_measurement(&pauser, &issuer.measurement(&e), &symbol_short!("x"))
        .is_err());
    assert!(client
        .try_revoke_issuer(&pauser, &issuer.public_key(&e))
        .is_err());
    assert!(client.try_set_pauser(&admin, &admin).is_err());
}

#[test]
fn unknown_workloads_and_measurements_are_rejected() {
    let c = setup();
    let issuer = Issuer::new(1);
    assert_eq!(
        c.client.try_register_measurement(
            &c.admin,
            &issuer.measurement(&c.e),
            &issuer.public_key(&c.e),
            &symbol_short!("nope")
        ),
        Err(Ok(Error::WorkloadNotFound))
    );
    assert_eq!(
        c.client
            .try_verify(&c.relay, &credit(), &c.credit_quote(&issuer, 1, c.now())),
        Err(Ok(Error::MeasurementNotFound))
    );
    assert_eq!(
        c.client
            .try_revoke_measurement(&c.pauser, &issuer.measurement(&c.e), &symbol_short!("x")),
        Err(Ok(Error::MeasurementNotFound))
    );
    assert_eq!(
        c.client
            .try_register_workload(&c.admin, &symbol_short!("w"), &0, &Disclosure::Disclosed),
        Err(Ok(Error::InvalidWindow))
    );
    assert_eq!(
        c.client.try_register_workload(
            &c.admin,
            &symbol_short!("w"),
            &(24 * 60 * 60 + 1),
            &Disclosure::Disclosed
        ),
        Err(Ok(Error::InvalidWindow))
    );
    assert_eq!(
        c.client.status(&credit(), &c.subject),
        AttestationStatus::Missing
    );
    assert_eq!(
        c.client.try_latest_valid(&credit(), &c.subject),
        Err(Ok(Error::NoAttestation))
    );
}

// ---------------------------------------------------------------------------
// Signed-message encoding
// ---------------------------------------------------------------------------

/// The same vector is asserted by `packages/protocol/src/protocol.test.ts`, so
/// the Rust and TypeScript encoders cannot drift apart unnoticed.
#[test]
fn signed_message_matches_the_cross_language_vector() {
    use soroban_sdk::testutils::Ledger as _;
    let e = Env::default();
    // sha256("Test SDF Network ; September 2015")
    let network_id: [u8; 32] = [
        0xce, 0xe0, 0x30, 0x2d, 0x59, 0x84, 0x4d, 0x32, 0xbd, 0xca, 0x91, 0x5c, 0x82, 0x03, 0xdd,
        0x44, 0xb3, 0x3f, 0xbb, 0x7e, 0xdc, 0x19, 0x05, 0x1e, 0xa3, 0x7a, 0xbe, 0xdf, 0x28, 0xec,
        0xd4, 0x72,
    ];
    e.ledger().with_mut(|l| l.network_id = network_id);

    let verifier = Address::from_str(
        &e,
        "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526",
    );
    let subject = Address::from_str(
        &e,
        "GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA",
    );
    let quote = AttestationQuote {
        measurement: BytesN::from_array(&e, &[3; 32]),
        issuer_sig: BytesN::from_array(&e, &[0; 64]),
        nonce: BytesN::from_array(&e, &[4; 32]),
        ts: 1_800_000_000,
        subject,
        output_commitment: BytesN::from_array(&e, &[5; 32]),
        output_disclosed: Some(Bytes::from_slice(&e, &720u32.to_be_bytes())),
    };
    let msg = crate::quote_message(&e, &verifier, &credit(), &quote);

    let mut expected = std::vec::Vec::new();
    expected.extend_from_slice(b"umbra.attestation.v1");
    expected.extend_from_slice(&network_id);
    expected.extend_from_slice(&[0, 0, 0, 0x12, 0, 0, 0, 1]);
    expected.extend_from_slice(&[1; 32]);
    expected.extend_from_slice(&[0, 0, 0, 0x0f, 0, 0, 0, 6]);
    expected.extend_from_slice(b"credit\0\0");
    expected.extend_from_slice(&[0, 0, 0, 0x12, 0, 0, 0, 0, 0, 0, 0, 0]);
    expected.extend_from_slice(&[2; 32]);
    expected.extend_from_slice(&[3; 32]);
    expected.extend_from_slice(&[4; 32]);
    expected.extend_from_slice(&[0, 0, 0, 0, 0x6b, 0x49, 0xd2, 0x00]);
    expected.extend_from_slice(&[5; 32]);
    expected.push(1);

    let mut actual = std::vec![0u8; msg.len() as usize];
    msg.copy_into_slice(&mut actual);
    assert_eq!(actual, expected);
}
