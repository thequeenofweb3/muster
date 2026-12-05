//! Example downstream integration for a committed-only workload: the on-chain
//! half of commit-then-reveal.
//!
//! A trading agent's signal is attested with only a salted commitment on
//! chain. When the operator is ready (after settlement), they reveal
//! `(salt, output)` here. The contract checks the reveal against the
//! commitment recorded by the `AttestationVerifier` and stores it, which
//! proves the signal was fixed at `committed_at` and was not changed after
//! the fact.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, Bytes, BytesN,
    Env, Symbol,
};
use verifier_interface::{AttestationStatus, AttestationVerifierClient};

#[cfg(test)]
mod test;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;
const TTL_THRESHOLD: u32 = TTL_EXTEND_TO - DAY_IN_LEDGERS;

/// Largest revealed output accepted, in bytes.
pub const MAX_OUTPUT_LEN: u32 = 512;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum SettlementError {
    /// No attestation has been verified for this subject.
    NoCommitment = 1,
    /// `(salt, output)` does not open the attested commitment.
    RevealMismatch = 2,
    AlreadyRevealed = 3,
    OutputTooLarge = 4,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RevealRecord {
    pub subject: Address,
    pub commitment: BytesN<32>,
    pub output: Bytes,
    pub measurement: BytesN<32>,
    /// Enclave timestamp of the quote that carried the commitment.
    pub committed_at: u64,
    pub revealed_at: u64,
    /// True if the attesting measurement had been revoked by reveal time.
    /// The reveal is still recorded, but consumers should treat the
    /// provenance of the signal as unproven.
    pub measurement_revoked: bool,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Verifier,
    WorkloadTag,
    Reveal(BytesN<32>),
}

#[contractevent]
pub struct SignalRevealed {
    #[topic]
    pub subject: Address,
    pub commitment: BytesN<32>,
    pub committed_at: u64,
    pub measurement_revoked: bool,
}

#[contract]
pub struct SignalSettlement;

#[contractimpl]
impl SignalSettlement {
    pub fn __constructor(e: Env, verifier: Address, workload_tag: Symbol) {
        e.storage().instance().set(&DataKey::Verifier, &verifier);
        e.storage()
            .instance()
            .set(&DataKey::WorkloadTag, &workload_tag);
    }

    /// Reveal the output behind the subject's latest attested commitment.
    pub fn reveal(
        e: Env,
        subject: Address,
        salt: BytesN<32>,
        output: Bytes,
    ) -> Result<RevealRecord, SettlementError> {
        subject.require_auth();
        if output.len() > MAX_OUTPUT_LEN {
            return Err(SettlementError::OutputTooLarge);
        }
        e.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        let verifier_id: Address = e.storage().instance().get(&DataKey::Verifier).unwrap();
        let tag: Symbol = e.storage().instance().get(&DataKey::WorkloadTag).unwrap();
        let verifier = AttestationVerifierClient::new(&e, &verifier_id);

        let att = verifier
            .latest(&tag, &subject)
            .ok_or(SettlementError::NoCommitment)?;
        let key = DataKey::Reveal(att.output_commitment.clone());
        if e.storage().persistent().has(&key) {
            return Err(SettlementError::AlreadyRevealed);
        }
        if !verifier.check_reveal(&tag, &subject, &salt, &output) {
            return Err(SettlementError::RevealMismatch);
        }
        let measurement_revoked = verifier.status(&tag, &subject) == AttestationStatus::Revoked;

        let record = RevealRecord {
            subject: subject.clone(),
            commitment: att.output_commitment.clone(),
            output,
            measurement: att.measurement,
            committed_at: att.quote_ts,
            revealed_at: e.ledger().timestamp(),
            measurement_revoked,
        };
        e.storage().persistent().set(&key, &record);
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        SignalRevealed {
            subject,
            commitment: att.output_commitment,
            committed_at: att.quote_ts,
            measurement_revoked,
        }
        .publish(&e);
        Ok(record)
    }

    pub fn revealed(e: Env, commitment: BytesN<32>) -> Option<RevealRecord> {
        e.storage().persistent().get(&DataKey::Reveal(commitment))
    }
}
