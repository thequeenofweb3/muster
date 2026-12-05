extern crate std;

use attestation_verifier::{
    testutils::Issuer, AttestationVerifier, AttestationVerifierClient, Disclosure,
};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Ledger as _},
    Address, Bytes, BytesN, Env, Symbol,
};

use crate::{SettlementError, SignalSettlement, SignalSettlementClient};

const T0: u64 = 1_800_000_000;
const TIMELOCK: u64 = 48 * 60 * 60;
const SALT: [u8; 32] = [3; 32];
const SIGNAL: &[u8] = br#"{"pair":"XLM/USDC","side":"buy","size":"1500"}"#;

fn tag() -> Symbol {
    symbol_short!("arb")
}

struct Ctx {
    e: Env,
    verifier_id: Address,
    verifier: AttestationVerifierClient<'static>,
    settlement: SignalSettlementClient<'static>,
    pauser: Address,
    relay: Address,
    agent: Address,
    issuer: Issuer,
}

fn setup() -> Ctx {
    let e = Env::default();
    e.mock_all_auths();
    e.ledger().set_timestamp(T0);
    let admin = Address::generate(&e);
    let pauser = Address::generate(&e);
    let verifier_id = e.register(
        AttestationVerifier,
        (admin.clone(), pauser.clone(), TIMELOCK),
    );
    let verifier = AttestationVerifierClient::new(&e, &verifier_id);
    verifier.register_workload(&admin, &tag(), &45, &Disclosure::CommittedOnly);
    let issuer = Issuer::new(4);
    verifier.register_measurement(
        &admin,
        &issuer.measurement(&e),
        &issuer.public_key(&e),
        &tag(),
    );
    e.ledger().set_timestamp(T0 + TIMELOCK);

    let settlement_id = e.register(SignalSettlement, (verifier_id.clone(), tag()));
    Ctx {
        settlement: SignalSettlementClient::new(&e, &settlement_id),
        verifier_id,
        verifier,
        pauser,
        relay: Address::generate(&e),
        agent: Address::generate(&e),
        issuer,
        e,
    }
}

impl Ctx {
    fn commit(&self, nonce: u8, salt: [u8; 32], output: &[u8]) -> BytesN<32> {
        let quote = self.issuer.committed_quote(
            &self.e,
            &self.verifier_id,
            &tag(),
            &self.agent,
            [nonce; 32],
            self.e.ledger().timestamp(),
            salt,
            output,
        );
        self.verifier
            .verify(&self.relay, &tag(), &quote)
            .output_commitment
    }

    fn salt(&self) -> BytesN<32> {
        BytesN::from_array(&self.e, &SALT)
    }

    fn signal(&self) -> Bytes {
        Bytes::from_slice(&self.e, SIGNAL)
    }
}

#[test]
fn reveal_opens_the_attested_commitment() {
    let c = setup();
    let commitment = c.commit(1, SALT, SIGNAL);
    let committed_at = c.e.ledger().timestamp();

    // Reveal long after the attestation's freshness window has passed.
    c.e.ledger().set_timestamp(committed_at + 3_600);
    let record = c.settlement.reveal(&c.agent, &c.salt(), &c.signal());

    assert_eq!(record.commitment, commitment);
    assert_eq!(record.output, c.signal());
    assert_eq!(record.committed_at, committed_at);
    assert_eq!(record.revealed_at, committed_at + 3_600);
    assert!(!record.measurement_revoked);
    assert_eq!(c.settlement.revealed(&commitment), Some(record));
}

#[test]
fn a_different_output_or_salt_cannot_be_revealed() {
    let c = setup();
    let commitment = c.commit(1, SALT, SIGNAL);
    let changed = Bytes::from_slice(&c.e, br#"{"pair":"XLM/USDC","side":"sell","size":"1500"}"#);
    assert_eq!(
        c.settlement.try_reveal(&c.agent, &c.salt(), &changed),
        Err(Ok(SettlementError::RevealMismatch))
    );
    assert_eq!(
        c.settlement
            .try_reveal(&c.agent, &BytesN::from_array(&c.e, &[4; 32]), &c.signal()),
        Err(Ok(SettlementError::RevealMismatch))
    );
    assert_eq!(c.settlement.revealed(&commitment), None);
}

#[test]
fn reveal_needs_a_commitment_and_happens_once() {
    let c = setup();
    assert_eq!(
        c.settlement.try_reveal(&c.agent, &c.salt(), &c.signal()),
        Err(Ok(SettlementError::NoCommitment))
    );
    c.commit(1, SALT, SIGNAL);
    c.settlement.reveal(&c.agent, &c.salt(), &c.signal());
    assert_eq!(
        c.settlement.try_reveal(&c.agent, &c.salt(), &c.signal()),
        Err(Ok(SettlementError::AlreadyRevealed))
    );
    assert_eq!(
        c.settlement
            .try_reveal(&c.agent, &c.salt(), &Bytes::from_slice(&c.e, &[0u8; 513])),
        Err(Ok(SettlementError::OutputTooLarge))
    );
}

#[test]
fn reveal_flags_a_measurement_revoked_in_the_meantime() {
    let c = setup();
    c.commit(1, SALT, SIGNAL);
    c.verifier.revoke_measurement(
        &c.pauser,
        &c.issuer.measurement(&c.e),
        &symbol_short!("cve"),
    );
    let record = c.settlement.reveal(&c.agent, &c.salt(), &c.signal());
    assert!(record.measurement_revoked);
}

#[test]
fn reveal_requires_the_subject_to_authorize() {
    let c = setup();
    c.commit(1, SALT, SIGNAL);
    c.e.set_auths(&[]);
    assert!(c
        .settlement
        .try_reveal(&c.agent, &c.salt(), &c.signal())
        .is_err());
}
