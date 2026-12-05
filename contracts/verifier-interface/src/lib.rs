//! Shared types, the cross-contract client and the canonical signed-message
//! encoding for the Umbra `AttestationVerifier`.
//!
//! Downstream contracts depend on this crate (not on the verifier contract
//! crate itself) so that the verifier's exported functions are not linked into
//! their own WASM.
#![no_std]

use soroban_sdk::{
    contractclient, contracterror, contracttype, xdr::ToXdr, Address, Bytes, BytesN, Env, Symbol,
    Vec,
};

/// Domain separator for the bytes an issuer signs. 20 ASCII bytes.
pub const QUOTE_DOMAIN: &[u8; 20] = b"umbra.attestation.v1";

/// Domain separator for committed-only output commitments. 19 ASCII bytes.
pub const COMMITMENT_DOMAIN: &[u8; 19] = b"umbra.commitment.v1";

/// The timelock the PRD specifies for production deployments: 48 hours.
pub const PRODUCTION_TIMELOCK_S: u64 = 48 * 60 * 60;

/// A quote whose timestamp is further than this ahead of the ledger close time
/// is rejected. Ledger close time lags wall-clock time by a few seconds, so a
/// correct enclave clock is routinely slightly "in the future" on-chain.
pub const MAX_FUTURE_SKEW_S: u64 = 60;

/// Upper bound for a workload's freshness window (24h). The PRD default is
/// minutes; this only prevents an obviously unsafe configuration.
pub const MAX_FRESHNESS_WINDOW_S: u64 = 24 * 60 * 60;

/// Upper bound on a disclosed output's size in bytes.
pub const MAX_DISCLOSED_OUTPUT_LEN: u32 = 256;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotAdmin = 1,
    NotPauser = 2,
    WorkloadNotFound = 3,
    WorkloadExists = 4,
    InvalidWindow = 5,
    /// A freshness window can be shortened but never lengthened in place.
    WindowExtension = 6,
    MeasurementExists = 7,
    MeasurementNotFound = 8,
    MeasurementRevoked = 9,
    /// The measurement is registered but its timelock has not elapsed yet.
    MeasurementPending = 10,
    IssuerRevoked = 11,
    /// The measurement is registered for a different workload tag.
    WorkloadMismatch = 12,
    QuoteStale = 13,
    QuoteFromFuture = 14,
    NonceReplayed = 15,
    /// Disclosed output present for a committed-only workload, or absent for
    /// a disclosed workload.
    DisclosureMismatch = 16,
    /// For a disclosed workload, `output_commitment != sha256(output_disclosed)`.
    CommitmentMismatch = 17,
    /// A newer quote for the same (workload, subject) has already been verified.
    Superseded = 18,
    AlreadyRevoked = 19,
    OutputTooLarge = 20,
    NoAttestation = 21,
    AttestationExpired = 22,
}

/// Whether a workload publishes its output or only a commitment to it.
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Disclosure {
    /// The output is public; `output_commitment == sha256(output_disclosed)`.
    Disclosed = 0,
    /// Only a salted commitment is published; the output is revealed later.
    CommittedOnly = 1,
}

/// Per-workload verification policy.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkloadConfig {
    pub freshness_window_s: u64,
    pub disclosure: Disclosure,
}

/// One entry of the multi-issuer registry.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MeasurementRecord {
    pub measurement: BytesN<32>,
    pub issuer_key: BytesN<32>,
    pub workload_tag: Symbol,
    pub registered_at: u64,
    /// Ledger timestamp from which quotes for this measurement are accepted
    /// (`registered_at + timelock_s`).
    pub trusted_from: u64,
    pub revoked_at: Option<u64>,
    pub revoke_reason: Option<Symbol>,
}

/// Attestation quote produced by the TEE coprocessor.
///
/// Deviation from the PRD sketch: `subject` is part of the quote. The PRD's
/// `latest(workload_tag, subject)` needs a subject, and it has to be covered by
/// the issuer signature or a relay could attach someone else's result to an
/// arbitrary address.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttestationQuote {
    pub measurement: BytesN<32>,
    pub issuer_sig: BytesN<64>,
    pub nonce: BytesN<32>,
    pub ts: u64,
    pub subject: Address,
    pub output_commitment: BytesN<32>,
    pub output_disclosed: Option<Bytes>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VerifiedAttestation {
    pub workload_tag: Symbol,
    pub subject: Address,
    pub measurement: BytesN<32>,
    pub nonce: BytesN<32>,
    /// The enclave's timestamp from the quote.
    pub quote_ts: u64,
    /// Ledger timestamp at which `verify` accepted the quote.
    pub verified_ts: u64,
    /// `quote_ts + freshness_window_s`. Anchored to quote generation, not to
    /// verification, so a relay cannot stretch validity by submitting late.
    pub expires_at: u64,
    pub output_commitment: BytesN<32>,
    pub output_disclosed: Option<Bytes>,
}

/// Live status of the latest attestation for a (workload, subject) pair,
/// evaluated at read time.
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum AttestationStatus {
    Missing = 0,
    Valid = 1,
    Expired = 2,
    /// The measurement (or its issuer key) was revoked after verification.
    Revoked = 3,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VerifierConfig {
    pub admin: Address,
    pub pauser: Address,
    pub timelock_s: u64,
}

/// The exact bytes an issuer signs with ed25519 for a quote.
///
/// ```text
/// "umbra.attestation.v1"            20 bytes, ASCII
/// network_id                        32 bytes, sha256(network passphrase)
/// verifier                          ScVal XDR of the verifier contract address
/// workload_tag                      ScVal XDR of the symbol
/// subject                           ScVal XDR of the subject address
/// measurement                       32 bytes
/// nonce                             32 bytes
/// ts                                 8 bytes, big-endian u64 (unix seconds)
/// output_commitment                 32 bytes
/// disclosure                         1 byte: 0x01 if output_disclosed is present, else 0x00
/// ```
///
/// Every variable-length field is XDR-encoded and therefore self-delimiting,
/// so the concatenation is unambiguous.
pub fn quote_message(
    e: &Env,
    verifier: &Address,
    workload_tag: &Symbol,
    quote: &AttestationQuote,
) -> Bytes {
    let mut msg = Bytes::from_slice(e, QUOTE_DOMAIN);
    msg.append(&e.ledger().network_id().into());
    msg.append(&verifier.clone().to_xdr(e));
    msg.append(&workload_tag.clone().to_xdr(e));
    msg.append(&quote.subject.clone().to_xdr(e));
    msg.append(&quote.measurement.clone().into());
    msg.append(&quote.nonce.clone().into());
    msg.extend_from_array(&quote.ts.to_be_bytes());
    msg.append(&quote.output_commitment.clone().into());
    msg.push_back(if quote.output_disclosed.is_some() {
        1
    } else {
        0
    });
    msg
}

/// Commitment used by disclosed workloads: `sha256(output)`.
pub fn disclosed_commitment(e: &Env, output: &Bytes) -> BytesN<32> {
    e.crypto().sha256(output).into()
}

/// Commitment used by committed-only workloads:
/// `sha256("umbra.commitment.v1" || salt || output)`.
pub fn hidden_commitment(e: &Env, salt: &BytesN<32>, output: &Bytes) -> BytesN<32> {
    let mut pre = Bytes::from_slice(e, COMMITMENT_DOMAIN);
    pre.append(&salt.clone().into());
    pre.append(output);
    e.crypto().sha256(&pre).into()
}

/// Cross-contract interface of the `AttestationVerifier`.
#[contractclient(name = "AttestationVerifierClient")]
pub trait AttestationVerifierInterface {
    fn register_workload(
        e: Env,
        admin: Address,
        workload_tag: Symbol,
        freshness_window_s: u64,
        disclosure: Disclosure,
    ) -> Result<(), Error>;

    fn shorten_window(
        e: Env,
        admin: Address,
        workload_tag: Symbol,
        freshness_window_s: u64,
    ) -> Result<(), Error>;

    fn register_measurement(
        e: Env,
        admin: Address,
        measurement: BytesN<32>,
        issuer_key: BytesN<32>,
        workload_tag: Symbol,
    ) -> Result<MeasurementRecord, Error>;

    fn revoke_measurement(
        e: Env,
        pauser: Address,
        measurement: BytesN<32>,
        reason: Symbol,
    ) -> Result<(), Error>;

    fn revoke_issuer(e: Env, pauser: Address, issuer_key: BytesN<32>) -> Result<(), Error>;

    fn set_pauser(e: Env, admin: Address, new_pauser: Address) -> Result<(), Error>;

    fn verify(
        e: Env,
        relay: Address,
        workload_tag: Symbol,
        quote: AttestationQuote,
    ) -> Result<VerifiedAttestation, Error>;

    fn latest(e: Env, workload_tag: Symbol, subject: Address) -> Option<VerifiedAttestation>;

    fn status(e: Env, workload_tag: Symbol, subject: Address) -> AttestationStatus;

    fn latest_valid(
        e: Env,
        workload_tag: Symbol,
        subject: Address,
    ) -> Result<VerifiedAttestation, Error>;

    fn check_reveal(
        e: Env,
        workload_tag: Symbol,
        subject: Address,
        salt: BytesN<32>,
        output: Bytes,
    ) -> bool;

    fn measurement(e: Env, measurement: BytesN<32>) -> Option<MeasurementRecord>;

    fn measurements(e: Env, workload_tag: Symbol) -> Vec<BytesN<32>>;

    fn workload(e: Env, workload_tag: Symbol) -> Option<WorkloadConfig>;

    fn issuer_revoked(e: Env, issuer_key: BytesN<32>) -> bool;

    fn config(e: Env) -> VerifierConfig;
}
