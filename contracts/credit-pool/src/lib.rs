//! Example downstream integration: a small lending pool that only lends
//! against a confidential credit score backed by a currently valid Umbra
//! attestation.
//!
//! The pool never trusts a score it is handed directly. It asks the
//! `AttestationVerifier` for the latest attestation of the borrower and
//! requires it to be `Valid` right now (fresh, measurement not revoked).
//!
//! This contract, not the verifier, holds funds. Its own limits bound the
//! damage a wrong attestation could cause (PRD §7 invariant 4, §10 "mainnet
//! caps"): a per-loan cap, one open loan per borrower, and each attestation
//! funding at most one loan.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, BytesN,
    Env, Symbol,
};
use verifier_interface::{AttestationVerifierClient, Error as VerifierError, VerifiedAttestation};

#[cfg(test)]
mod test;

/// Scores are on the familiar 300-850 scale.
pub const MAX_SCORE: u32 = 850;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;
const TTL_THRESHOLD: u32 = TTL_EXTEND_TO - DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum PoolError {
    NoAttestation = 1,
    AttestationExpired = 2,
    /// The measurement behind the borrower's score has been revoked.
    AttestationRevoked = 3,
    /// The disclosed output is not a 4-byte big-endian score in range.
    MalformedScore = 4,
    ScoreTooLow = 5,
    /// This attestation has already funded a loan.
    AttestationAlreadyUsed = 6,
    AmountAboveLimit = 7,
    InvalidAmount = 8,
    LoanOutstanding = 9,
    InsufficientLiquidity = 10,
    NothingToRepay = 11,
    VerifierFailure = 12,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolConfig {
    pub verifier: Address,
    pub workload_tag: Symbol,
    pub token: Address,
    pub min_score: u32,
    /// Hard cap on a single loan, reached only at `MAX_SCORE`.
    pub max_loan: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Loan {
    pub principal: i128,
    pub score: u32,
    /// Measurement that attested the score the loan was granted on.
    pub measurement: BytesN<32>,
    pub attestation_nonce: BytesN<32>,
    pub opened_at: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
    Loan(Address),
    UsedAttestation(BytesN<32>, BytesN<32>),
}

#[contractevent]
pub struct Borrowed {
    #[topic]
    pub borrower: Address,
    pub amount: i128,
    pub score: u32,
    pub measurement: BytesN<32>,
}

#[contractevent]
pub struct Repaid {
    #[topic]
    pub borrower: Address,
    pub amount: i128,
    pub remaining: i128,
}

#[contract]
pub struct CreditPool;

fn config(e: &Env) -> PoolConfig {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage().instance().get(&DataKey::Config).unwrap()
}

/// Decode a disclosed credit score: exactly 4 bytes, big-endian, 300..=850.
fn decode_score(att: &VerifiedAttestation) -> Result<u32, PoolError> {
    let bytes = att
        .output_disclosed
        .as_ref()
        .ok_or(PoolError::MalformedScore)?;
    if bytes.len() != 4 {
        return Err(PoolError::MalformedScore);
    }
    let mut buf = [0u8; 4];
    bytes.copy_into_slice(&mut buf);
    let score = u32::from_be_bytes(buf);
    if !(300..=MAX_SCORE).contains(&score) {
        return Err(PoolError::MalformedScore);
    }
    Ok(score)
}

#[contractimpl]
impl CreditPool {
    pub fn __constructor(
        e: Env,
        verifier: Address,
        workload_tag: Symbol,
        token: Address,
        min_score: u32,
        max_loan: i128,
    ) {
        e.storage().instance().set(
            &DataKey::Config,
            &PoolConfig {
                verifier,
                workload_tag,
                token,
                min_score,
                max_loan,
            },
        );
    }

    /// Add liquidity. Anyone may fund the pool; this example has no LP shares.
    pub fn deposit(e: Env, from: Address, amount: i128) -> Result<(), PoolError> {
        from.require_auth();
        if amount <= 0 {
            return Err(PoolError::InvalidAmount);
        }
        let cfg = config(&e);
        token::Client::new(&e, &cfg.token).transfer(&from, e.current_contract_address(), &amount);
        Ok(())
    }

    /// The largest loan a given score qualifies for: zero below `min_score`,
    /// then proportional to the score, reaching `max_loan` at `MAX_SCORE`.
    pub fn credit_limit(e: Env, score: u32) -> i128 {
        let cfg = config(&e);
        if score < cfg.min_score {
            return 0;
        }
        cfg.max_loan * i128::from(score.min(MAX_SCORE)) / i128::from(MAX_SCORE)
    }

    /// Borrow `amount`, gated on the borrower's verified credit score.
    pub fn borrow(e: Env, borrower: Address, amount: i128) -> Result<Loan, PoolError> {
        borrower.require_auth();
        if amount <= 0 {
            return Err(PoolError::InvalidAmount);
        }
        let cfg = config(&e);

        // The gate: a cross-contract call to the verifier, evaluated now.
        let verifier = AttestationVerifierClient::new(&e, &cfg.verifier);
        let att = match verifier.try_latest_valid(&cfg.workload_tag, &borrower) {
            Ok(Ok(att)) => att,
            Err(Ok(VerifierError::NoAttestation)) => return Err(PoolError::NoAttestation),
            Err(Ok(VerifierError::AttestationExpired)) => {
                return Err(PoolError::AttestationExpired)
            }
            Err(Ok(VerifierError::MeasurementRevoked)) => {
                return Err(PoolError::AttestationRevoked)
            }
            _ => return Err(PoolError::VerifierFailure),
        };

        let score = decode_score(&att)?;
        if score < cfg.min_score {
            return Err(PoolError::ScoreTooLow);
        }
        if amount > Self::credit_limit(e.clone(), score) {
            return Err(PoolError::AmountAboveLimit);
        }

        let loan_key = DataKey::Loan(borrower.clone());
        if e.storage().persistent().has(&loan_key) {
            return Err(PoolError::LoanOutstanding);
        }
        let used_key = DataKey::UsedAttestation(att.measurement.clone(), att.nonce.clone());
        if e.storage().persistent().has(&used_key) {
            return Err(PoolError::AttestationAlreadyUsed);
        }

        let token = token::Client::new(&e, &cfg.token);
        if token.balance(&e.current_contract_address()) < amount {
            return Err(PoolError::InsufficientLiquidity);
        }

        let loan = Loan {
            principal: amount,
            score,
            measurement: att.measurement.clone(),
            attestation_nonce: att.nonce.clone(),
            opened_at: e.ledger().timestamp(),
        };
        e.storage().persistent().set(&loan_key, &loan);
        e.storage()
            .persistent()
            .extend_ttl(&loan_key, TTL_THRESHOLD, TTL_EXTEND_TO);
        e.storage().persistent().set(&used_key, &true);
        e.storage()
            .persistent()
            .extend_ttl(&used_key, TTL_THRESHOLD, TTL_EXTEND_TO);

        token.transfer(&e.current_contract_address(), &borrower, &amount);
        Borrowed {
            borrower,
            amount,
            score,
            measurement: att.measurement,
        }
        .publish(&e);
        Ok(loan)
    }

    /// Repay up to the outstanding principal. Returns what is still owed.
    pub fn repay(e: Env, borrower: Address, amount: i128) -> Result<i128, PoolError> {
        borrower.require_auth();
        if amount <= 0 {
            return Err(PoolError::InvalidAmount);
        }
        let loan_key = DataKey::Loan(borrower.clone());
        let mut loan: Loan = e
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(PoolError::NothingToRepay)?;
        let paid = amount.min(loan.principal);
        let cfg = config(&e);
        token::Client::new(&e, &cfg.token).transfer(&borrower, e.current_contract_address(), &paid);
        loan.principal -= paid;
        if loan.principal == 0 {
            e.storage().persistent().remove(&loan_key);
        } else {
            e.storage().persistent().set(&loan_key, &loan);
        }
        Repaid {
            borrower,
            amount: paid,
            remaining: loan.principal,
        }
        .publish(&e);
        Ok(loan.principal)
    }

    pub fn loan(e: Env, borrower: Address) -> Option<Loan> {
        e.storage().persistent().get(&DataKey::Loan(borrower))
    }

    pub fn liquidity(e: Env) -> i128 {
        let cfg = config(&e);
        token::Client::new(&e, &cfg.token).balance(&e.current_contract_address())
    }

    pub fn config(e: Env) -> PoolConfig {
        config(&e)
    }
}
