//! Umbra `AttestationVerifier`.
//!
//! A pure verification primitive: it answers "was this attested by a trusted,
//! non-revoked measurement, and is it still fresh". It never holds or moves
//! funds (PRD §7 invariant 4) and has no token dependency at all.
//!
//! Trust is slow to grant and instant to remove (invariant 3):
//! `register_measurement` only takes effect after `timelock_s`, while
//! `revoke_measurement` and `revoke_issuer` take effect in the same ledger.
//!
//! The contract is not upgradeable: an upgrade path would be a way around the
//! registration timelock.
#![no_std]

use soroban_sdk::{
    contract, contractevent, contractimpl, contracttype, Address, Bytes, BytesN, Env, Symbol, Vec,
};
pub use verifier_interface::{
    disclosed_commitment, hidden_commitment, quote_message, AttestationQuote, AttestationStatus,
    Disclosure, Error, MeasurementRecord, VerifiedAttestation, VerifierConfig, WorkloadConfig,
    MAX_DISCLOSED_OUTPUT_LEN, MAX_FRESHNESS_WINDOW_S, MAX_FUTURE_SKEW_S, PRODUCTION_TIMELOCK_S,
};

#[cfg(any(test, feature = "testutils"))]
pub mod testutils;

#[cfg(test)]
mod test;

#[cfg(test)]
mod test_props;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;
const TTL_THRESHOLD: u32 = TTL_EXTEND_TO - DAY_IN_LEDGERS;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
    Workload(Symbol),
    Measurement(BytesN<32>),
    WorkloadMeasurements(Symbol),
    /// Value is the ledger timestamp of the issuer key's revocation.
    IssuerRevoked(BytesN<32>),
    /// `(measurement, nonce)` pairs that have verified once.
    Nonce(BytesN<32>, BytesN<32>),
    Latest(Symbol, Address),
}

#[contractevent]
pub struct WorkloadRegistered {
    #[topic]
    pub workload_tag: Symbol,
    pub freshness_window_s: u64,
    pub disclosure: Disclosure,
}

#[contractevent]
pub struct WindowShortened {
    #[topic]
    pub workload_tag: Symbol,
    pub freshness_window_s: u64,
}

#[contractevent]
pub struct MeasurementRegistered {
    #[topic]
    pub workload_tag: Symbol,
    pub measurement: BytesN<32>,
    pub issuer_key: BytesN<32>,
    pub trusted_from: u64,
}

#[contractevent]
pub struct MeasurementRevoked {
    #[topic]
    pub workload_tag: Symbol,
    pub measurement: BytesN<32>,
    pub reason: Symbol,
    pub revoked_at: u64,
}

#[contractevent]
pub struct IssuerRevoked {
    pub issuer_key: BytesN<32>,
    pub revoked_at: u64,
}

#[contractevent]
pub struct PauserChanged {
    pub pauser: Address,
}

#[contractevent]
pub struct AttestationVerified {
    #[topic]
    pub workload_tag: Symbol,
    #[topic]
    pub subject: Address,
    pub measurement: BytesN<32>,
    pub nonce: BytesN<32>,
    pub output_commitment: BytesN<32>,
    pub expires_at: u64,
}

#[contract]
pub struct AttestationVerifier;

fn config(e: &Env) -> VerifierConfig {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage().instance().get(&DataKey::Config).unwrap()
}

fn require_admin(e: &Env, admin: &Address) -> Result<(), Error> {
    if *admin != config(e).admin {
        return Err(Error::NotAdmin);
    }
    admin.require_auth();
    Ok(())
}

fn require_pauser(e: &Env, pauser: &Address) -> Result<(), Error> {
    if *pauser != config(e).pauser {
        return Err(Error::NotPauser);
    }
    pauser.require_auth();
    Ok(())
}

fn get_persistent<V: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(
    e: &Env,
    key: &DataKey,
) -> Option<V> {
    let value = e.storage().persistent().get(key);
    if value.is_some() {
        e.storage()
            .persistent()
            .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    value
}

fn set_persistent<V: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(
    e: &Env,
    key: &DataKey,
    value: &V,
) {
    e.storage().persistent().set(key, value);
    e.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn issuer_is_revoked(e: &Env, issuer_key: &BytesN<32>) -> bool {
    get_persistent::<u64>(e, &DataKey::IssuerRevoked(issuer_key.clone())).is_some()
}

#[contractimpl]
impl AttestationVerifier {
    /// `timelock_s` is the delay between `register_measurement` and the
    /// measurement becoming trusted. Production deployments use
    /// [`PRODUCTION_TIMELOCK_S`] (48h). It is a constructor argument so that a
    /// testnet demo can use a short delay; it cannot be changed afterwards, and
    /// anyone can read the deployed value through [`Self::config`].
    pub fn __constructor(e: Env, admin: Address, pauser: Address, timelock_s: u64) {
        e.storage().instance().set(
            &DataKey::Config,
            &VerifierConfig {
                admin,
                pauser,
                timelock_s,
            },
        );
    }

    /// Create a workload with its freshness window and disclosure mode.
    /// Not timelocked: a workload without a trusted measurement verifies
    /// nothing, and measurements are timelocked.
    pub fn register_workload(
        e: Env,
        admin: Address,
        workload_tag: Symbol,
        freshness_window_s: u64,
        disclosure: Disclosure,
    ) -> Result<(), Error> {
        require_admin(&e, &admin)?;
        if freshness_window_s == 0 || freshness_window_s > MAX_FRESHNESS_WINDOW_S {
            return Err(Error::InvalidWindow);
        }
        let key = DataKey::Workload(workload_tag.clone());
        if e.storage().persistent().has(&key) {
            return Err(Error::WorkloadExists);
        }
        set_persistent(
            &e,
            &key,
            &WorkloadConfig {
                freshness_window_s,
                disclosure,
            },
        );
        WorkloadRegistered {
            workload_tag,
            freshness_window_s,
            disclosure,
        }
        .publish(&e);
        Ok(())
    }

    /// Shorten a workload's freshness window. Lengthening it would extend trust
    /// without a timelock, so it is rejected; use a new workload tag instead.
    pub fn shorten_window(
        e: Env,
        admin: Address,
        workload_tag: Symbol,
        freshness_window_s: u64,
    ) -> Result<(), Error> {
        require_admin(&e, &admin)?;
        let key = DataKey::Workload(workload_tag.clone());
        let mut cfg: WorkloadConfig = get_persistent(&e, &key).ok_or(Error::WorkloadNotFound)?;
        if freshness_window_s == 0 {
            return Err(Error::InvalidWindow);
        }
        if freshness_window_s > cfg.freshness_window_s {
            return Err(Error::WindowExtension);
        }
        cfg.freshness_window_s = freshness_window_s;
        set_persistent(&e, &key, &cfg);
        WindowShortened {
            workload_tag,
            freshness_window_s,
        }
        .publish(&e);
        Ok(())
    }

    /// Register a trusted enclave measurement and its issuer's ed25519
    /// verification key. Admin-gated. The measurement becomes trusted only
    /// once `timelock_s` has elapsed.
    ///
    /// A measurement can be registered exactly once: a revoked measurement
    /// can never be re-registered.
    pub fn register_measurement(
        e: Env,
        admin: Address,
        measurement: BytesN<32>,
        issuer_key: BytesN<32>,
        workload_tag: Symbol,
    ) -> Result<MeasurementRecord, Error> {
        require_admin(&e, &admin)?;
        if !e
            .storage()
            .persistent()
            .has(&DataKey::Workload(workload_tag.clone()))
        {
            return Err(Error::WorkloadNotFound);
        }
        let key = DataKey::Measurement(measurement.clone());
        if e.storage().persistent().has(&key) {
            return Err(Error::MeasurementExists);
        }
        if issuer_is_revoked(&e, &issuer_key) {
            return Err(Error::IssuerRevoked);
        }
        let now = e.ledger().timestamp();
        let record = MeasurementRecord {
            measurement: measurement.clone(),
            issuer_key: issuer_key.clone(),
            workload_tag: workload_tag.clone(),
            registered_at: now,
            trusted_from: now.saturating_add(config(&e).timelock_s),
            revoked_at: None,
            revoke_reason: None,
        };
        set_persistent(&e, &key, &record);

        let list_key = DataKey::WorkloadMeasurements(workload_tag.clone());
        let mut list: Vec<BytesN<32>> = get_persistent(&e, &list_key).unwrap_or(Vec::new(&e));
        list.push_back(measurement.clone());
        set_persistent(&e, &list_key, &list);

        MeasurementRegistered {
            workload_tag,
            measurement,
            issuer_key,
            trusted_from: record.trusted_from,
        }
        .publish(&e);
        Ok(record)
    }

    /// Revoke a measurement immediately. No timelock: this is a "stop".
    /// Works on pending measurements too, which cancels them for good.
    pub fn revoke_measurement(
        e: Env,
        pauser: Address,
        measurement: BytesN<32>,
        reason: Symbol,
    ) -> Result<(), Error> {
        require_pauser(&e, &pauser)?;
        let key = DataKey::Measurement(measurement.clone());
        let mut record: MeasurementRecord =
            get_persistent(&e, &key).ok_or(Error::MeasurementNotFound)?;
        if record.revoked_at.is_some() {
            return Err(Error::AlreadyRevoked);
        }
        let now = e.ledger().timestamp();
        record.revoked_at = Some(now);
        record.revoke_reason = Some(reason.clone());
        set_persistent(&e, &key, &record);
        MeasurementRevoked {
            workload_tag: record.workload_tag,
            measurement,
            reason,
            revoked_at: now,
        }
        .publish(&e);
        Ok(())
    }

    /// Revoke an issuer key immediately. Every measurement registered with
    /// this key stops verifying, and the key cannot be registered again.
    pub fn revoke_issuer(e: Env, pauser: Address, issuer_key: BytesN<32>) -> Result<(), Error> {
        require_pauser(&e, &pauser)?;
        if issuer_is_revoked(&e, &issuer_key) {
            return Err(Error::AlreadyRevoked);
        }
        let now = e.ledger().timestamp();
        set_persistent(&e, &DataKey::IssuerRevoked(issuer_key.clone()), &now);
        IssuerRevoked {
            issuer_key,
            revoked_at: now,
        }
        .publish(&e);
        Ok(())
    }

    /// Replace the pauser. The pauser role can only remove trust, so this is
    /// not timelocked.
    pub fn set_pauser(e: Env, admin: Address, new_pauser: Address) -> Result<(), Error> {
        require_admin(&e, &admin)?;
        let mut cfg = config(&e);
        cfg.pauser = new_pauser.clone();
        e.storage().instance().set(&DataKey::Config, &cfg);
        PauserChanged { pauser: new_pauser }.publish(&e);
        Ok(())
    }

    /// Verify an attestation quote. All checks run against ledger state at
    /// verification time, not at quote-generation time (invariant 1).
    ///
    /// `relay` only pays for and authorizes the submission; it is not a
    /// trusted party. The issuer signature is what carries trust, so anyone
    /// may relay a quote.
    ///
    /// An invalid issuer signature aborts the transaction with a host crypto
    /// error rather than a contract error code: `ed25519_verify` traps.
    pub fn verify(
        e: Env,
        relay: Address,
        workload_tag: Symbol,
        quote: AttestationQuote,
    ) -> Result<VerifiedAttestation, Error> {
        relay.require_auth();

        let workload: WorkloadConfig = get_persistent(&e, &DataKey::Workload(workload_tag.clone()))
            .ok_or(Error::WorkloadNotFound)?;
        let record: MeasurementRecord =
            get_persistent(&e, &DataKey::Measurement(quote.measurement.clone()))
                .ok_or(Error::MeasurementNotFound)?;

        if record.workload_tag != workload_tag {
            return Err(Error::WorkloadMismatch);
        }
        if record.revoked_at.is_some() {
            return Err(Error::MeasurementRevoked);
        }
        if issuer_is_revoked(&e, &record.issuer_key) {
            return Err(Error::IssuerRevoked);
        }
        let now = e.ledger().timestamp();
        if now < record.trusted_from {
            return Err(Error::MeasurementPending);
        }

        if quote.ts > now.saturating_add(MAX_FUTURE_SKEW_S) {
            return Err(Error::QuoteFromFuture);
        }
        let expires_at = quote.ts.saturating_add(workload.freshness_window_s);
        if now > expires_at {
            return Err(Error::QuoteStale);
        }

        match (&workload.disclosure, &quote.output_disclosed) {
            (Disclosure::Disclosed, Some(output)) => {
                if output.len() > MAX_DISCLOSED_OUTPUT_LEN {
                    return Err(Error::OutputTooLarge);
                }
                if disclosed_commitment(&e, output) != quote.output_commitment {
                    return Err(Error::CommitmentMismatch);
                }
            }
            (Disclosure::CommittedOnly, None) => {}
            _ => return Err(Error::DisclosureMismatch),
        }

        let nonce_key = DataKey::Nonce(quote.measurement.clone(), quote.nonce.clone());
        if e.storage().persistent().has(&nonce_key) {
            return Err(Error::NonceReplayed);
        }

        let latest_key = DataKey::Latest(workload_tag.clone(), quote.subject.clone());
        if let Some(prev) = get_persistent::<VerifiedAttestation>(&e, &latest_key) {
            if quote.ts < prev.quote_ts {
                return Err(Error::Superseded);
            }
        }

        let message = quote_message(&e, &e.current_contract_address(), &workload_tag, &quote);
        e.crypto()
            .ed25519_verify(&record.issuer_key, &message, &quote.issuer_sig);

        // Nonce markers live in persistent storage: an archived entry is
        // restored rather than silently treated as absent, so "at most once"
        // does not depend on TTL arithmetic.
        set_persistent(&e, &nonce_key, &true);

        let verified = VerifiedAttestation {
            workload_tag: workload_tag.clone(),
            subject: quote.subject.clone(),
            measurement: quote.measurement.clone(),
            nonce: quote.nonce.clone(),
            quote_ts: quote.ts,
            verified_ts: now,
            expires_at,
            output_commitment: quote.output_commitment.clone(),
            output_disclosed: quote.output_disclosed.clone(),
        };
        set_persistent(&e, &latest_key, &verified);

        AttestationVerified {
            workload_tag,
            subject: quote.subject,
            measurement: quote.measurement,
            nonce: quote.nonce,
            output_commitment: quote.output_commitment,
            expires_at,
        }
        .publish(&e);
        Ok(verified)
    }

    /// The latest verified attestation for `(workload_tag, subject)`, exactly
    /// as recorded. This does not re-check expiry or revocation; gate on
    /// [`Self::status`] or [`Self::latest_valid`] instead.
    pub fn latest(e: Env, workload_tag: Symbol, subject: Address) -> Option<VerifiedAttestation> {
        get_persistent(&e, &DataKey::Latest(workload_tag, subject))
    }

    /// Status of the latest attestation, evaluated now: expiry and revocation
    /// (of the measurement or its issuer key) are re-checked at read time.
    pub fn status(e: Env, workload_tag: Symbol, subject: Address) -> AttestationStatus {
        let Some(att) =
            get_persistent::<VerifiedAttestation>(&e, &DataKey::Latest(workload_tag, subject))
        else {
            return AttestationStatus::Missing;
        };
        let record: MeasurementRecord =
            get_persistent(&e, &DataKey::Measurement(att.measurement.clone())).unwrap();
        if record.revoked_at.is_some() || issuer_is_revoked(&e, &record.issuer_key) {
            return AttestationStatus::Revoked;
        }
        if e.ledger().timestamp() > att.expires_at {
            return AttestationStatus::Expired;
        }
        AttestationStatus::Valid
    }

    /// The latest attestation if and only if its status is `Valid`.
    pub fn latest_valid(
        e: Env,
        workload_tag: Symbol,
        subject: Address,
    ) -> Result<VerifiedAttestation, Error> {
        match Self::status(e.clone(), workload_tag.clone(), subject.clone()) {
            AttestationStatus::Missing => Err(Error::NoAttestation),
            AttestationStatus::Revoked => Err(Error::MeasurementRevoked),
            AttestationStatus::Expired => Err(Error::AttestationExpired),
            AttestationStatus::Valid => Ok(Self::latest(e, workload_tag, subject).unwrap()),
        }
    }

    /// Check a revealed `(salt, output)` against the commitment of the latest
    /// attestation for a committed-only workload. Pure read; works after the
    /// attestation has expired, because the commitment stays fixed.
    pub fn check_reveal(
        e: Env,
        workload_tag: Symbol,
        subject: Address,
        salt: BytesN<32>,
        output: Bytes,
    ) -> bool {
        match Self::latest(e.clone(), workload_tag, subject) {
            Some(att) => {
                att.output_disclosed.is_none()
                    && att.output_commitment == hidden_commitment(&e, &salt, &output)
            }
            None => false,
        }
    }

    pub fn measurement(e: Env, measurement: BytesN<32>) -> Option<MeasurementRecord> {
        get_persistent(&e, &DataKey::Measurement(measurement))
    }

    /// Every measurement ever registered for a workload, including pending
    /// and revoked ones.
    pub fn measurements(e: Env, workload_tag: Symbol) -> Vec<BytesN<32>> {
        get_persistent(&e, &DataKey::WorkloadMeasurements(workload_tag)).unwrap_or(Vec::new(&e))
    }

    pub fn workload(e: Env, workload_tag: Symbol) -> Option<WorkloadConfig> {
        get_persistent(&e, &DataKey::Workload(workload_tag))
    }

    pub fn issuer_revoked(e: Env, issuer_key: BytesN<32>) -> bool {
        issuer_is_revoked(&e, &issuer_key)
    }

    pub fn config(e: Env) -> VerifierConfig {
        config(&e)
    }
}
