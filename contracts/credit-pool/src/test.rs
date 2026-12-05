extern crate std;

use attestation_verifier::{
    testutils::Issuer, AttestationVerifier, AttestationVerifierClient, Disclosure,
};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Ledger as _},
    token, Address, Env, Symbol,
};

use crate::{CreditPool, CreditPoolClient, PoolError};

const T0: u64 = 1_800_000_000;
const TIMELOCK: u64 = 48 * 60 * 60;
const WINDOW: u64 = 300;
/// 1,000 tokens at 7 decimals.
const MAX_LOAN: i128 = 1_000 * 10_000_000;

struct Ctx {
    e: Env,
    verifier_id: Address,
    verifier: AttestationVerifierClient<'static>,
    pool: CreditPoolClient<'static>,
    pool_id: Address,
    token: token::Client<'static>,
    admin: Address,
    pauser: Address,
    relay: Address,
    borrower: Address,
    alpha: Issuer,
    beta: Issuer,
    next_nonce: core::cell::Cell<u8>,
}

fn tag() -> Symbol {
    symbol_short!("credit")
}

fn setup() -> Ctx {
    let e = Env::default();
    e.mock_all_auths();
    e.ledger().set_timestamp(T0);
    let admin = Address::generate(&e);
    let pauser = Address::generate(&e);
    let relay = Address::generate(&e);
    let borrower = Address::generate(&e);
    let lp = Address::generate(&e);

    let verifier_id = e.register(
        AttestationVerifier,
        (admin.clone(), pauser.clone(), TIMELOCK),
    );
    let verifier = AttestationVerifierClient::new(&e, &verifier_id);
    verifier.register_workload(&admin, &tag(), &WINDOW, &Disclosure::Disclosed);

    let sac = e.register_stellar_asset_contract_v2(Address::generate(&e));
    let token = token::Client::new(&e, &sac.address());
    token::StellarAssetClient::new(&e, &sac.address()).mint(&lp, &(10 * MAX_LOAN));

    let pool_id = e.register(
        CreditPool,
        (verifier_id.clone(), tag(), sac.address(), 620u32, MAX_LOAN),
    );
    let pool = CreditPoolClient::new(&e, &pool_id);
    pool.deposit(&lp, &(5 * MAX_LOAN));

    let alpha = Issuer::new(1);
    let beta = Issuer::new(2);
    for issuer in [&alpha, &beta] {
        verifier.register_measurement(
            &admin,
            &issuer.measurement(&e),
            &issuer.public_key(&e),
            &tag(),
        );
    }
    e.ledger().set_timestamp(T0 + TIMELOCK);

    Ctx {
        e,
        verifier_id,
        verifier,
        pool,
        pool_id,
        token,
        admin,
        pauser,
        relay,
        borrower,
        alpha,
        beta,
        next_nonce: core::cell::Cell::new(1),
    }
}

impl Ctx {
    fn attest(&self, issuer: &Issuer, who: &Address, output: &[u8]) {
        let nonce = self.next_nonce.get();
        self.next_nonce.set(nonce + 1);
        let quote = issuer.disclosed_quote(
            &self.e,
            &self.verifier_id,
            &tag(),
            who,
            [nonce; 32],
            self.e.ledger().timestamp(),
            output,
        );
        self.verifier.verify(&self.relay, &tag(), &quote);
    }

    fn score(&self, issuer: &Issuer, who: &Address, score: u32) {
        self.attest(issuer, who, &score.to_be_bytes());
    }

    fn advance(&self, secs: u64) {
        self.e
            .ledger()
            .set_timestamp(self.e.ledger().timestamp() + secs);
    }
}

#[test]
fn lends_against_a_fresh_verified_score() {
    let c = setup();
    c.score(&c.alpha, &c.borrower, 740);

    let limit = c.pool.credit_limit(&740);
    assert_eq!(limit, MAX_LOAN * 740 / 850);
    let before = c.pool.liquidity();

    let loan = c.pool.borrow(&c.borrower, &limit);
    assert_eq!(loan.principal, limit);
    assert_eq!(loan.score, 740);
    assert_eq!(loan.measurement, c.alpha.measurement(&c.e));
    assert_eq!(c.token.balance(&c.borrower), limit);
    assert_eq!(c.pool.liquidity(), before - limit);

    assert_eq!(c.pool.repay(&c.borrower, &(limit / 2)), limit - limit / 2);
    assert_eq!(c.pool.repay(&c.borrower, &MAX_LOAN), 0);
    assert_eq!(c.pool.loan(&c.borrower), None);
    assert_eq!(c.pool.liquidity(), before);
}

#[test]
fn refuses_without_an_attestation() {
    let c = setup();
    assert_eq!(
        c.pool.try_borrow(&c.borrower, &100),
        Err(Ok(PoolError::NoAttestation))
    );
    // Someone else's score does not count.
    c.score(&c.alpha, &Address::generate(&c.e), 800);
    assert_eq!(
        c.pool.try_borrow(&c.borrower, &100),
        Err(Ok(PoolError::NoAttestation))
    );
}

#[test]
fn refuses_an_expired_score() {
    let c = setup();
    c.score(&c.alpha, &c.borrower, 740);
    c.advance(WINDOW + 1);
    assert_eq!(
        c.pool.try_borrow(&c.borrower, &100),
        Err(Ok(PoolError::AttestationExpired))
    );
    assert_eq!(c.token.balance(&c.borrower), 0);
}

#[test]
fn refuses_a_score_from_a_revoked_measurement_until_reattested() {
    let c = setup();
    c.score(&c.alpha, &c.borrower, 740);
    c.verifier
        .revoke_measurement(&c.pauser, &c.alpha.measurement(&c.e), &symbol_short!("cve"));
    assert_eq!(
        c.pool.try_borrow(&c.borrower, &100),
        Err(Ok(PoolError::AttestationRevoked))
    );

    // The second issuer restores service without touching the pool.
    c.score(&c.beta, &c.borrower, 700);
    let loan = c.pool.borrow(&c.borrower, &100);
    assert_eq!(loan.measurement, c.beta.measurement(&c.e));
    assert_eq!(loan.score, 700);
}

#[test]
fn enforces_score_floor_and_limit() {
    let c = setup();
    c.score(&c.alpha, &c.borrower, 619);
    assert_eq!(c.pool.credit_limit(&619), 0);
    assert_eq!(
        c.pool.try_borrow(&c.borrower, &1),
        Err(Ok(PoolError::ScoreTooLow))
    );

    c.advance(1);
    c.score(&c.alpha, &c.borrower, 620);
    let limit = c.pool.credit_limit(&620);
    assert_eq!(
        c.pool.try_borrow(&c.borrower, &(limit + 1)),
        Err(Ok(PoolError::AmountAboveLimit))
    );
    assert_eq!(
        c.pool.try_borrow(&c.borrower, &0),
        Err(Ok(PoolError::InvalidAmount))
    );
    c.pool.borrow(&c.borrower, &limit);
    // The cap holds even at the best possible score.
    assert_eq!(c.pool.credit_limit(&850), MAX_LOAN);
    assert_eq!(c.pool.credit_limit(&9_999), MAX_LOAN);
}

#[test]
fn one_attestation_funds_at_most_one_loan() {
    let c = setup();
    c.score(&c.alpha, &c.borrower, 800);
    c.pool.borrow(&c.borrower, &1_000);
    assert_eq!(
        c.pool.try_borrow(&c.borrower, &1_000),
        Err(Ok(PoolError::LoanOutstanding))
    );
    c.pool.repay(&c.borrower, &1_000);
    // Same attestation, still fresh, loan repaid: it cannot be drawn again.
    assert_eq!(
        c.pool.try_borrow(&c.borrower, &1_000),
        Err(Ok(PoolError::AttestationAlreadyUsed))
    );
    // A new attestation can.
    c.advance(1);
    c.score(&c.alpha, &c.borrower, 800);
    c.pool.borrow(&c.borrower, &1_000);
}

#[test]
fn rejects_malformed_disclosed_outputs() {
    let c = setup();
    for bad in [
        &[1u8, 2, 3][..],
        &[0, 0, 0, 0, 0],
        &0u32.to_be_bytes(),
        &9_000u32.to_be_bytes(),
    ] {
        c.advance(1);
        c.attest(&c.alpha, &c.borrower, bad);
        assert_eq!(
            c.pool.try_borrow(&c.borrower, &1),
            Err(Ok(PoolError::MalformedScore))
        );
    }
}

#[test]
fn cannot_lend_more_than_it_holds_and_needs_borrower_auth() {
    let c = setup();
    c.score(&c.alpha, &c.borrower, 850);
    // Drain the pool down below the requested amount.
    let rich = Address::generate(&c.e);
    c.token
        .transfer(&c.pool_id, &rich, &(c.pool.liquidity() - 10));
    assert_eq!(
        c.pool.try_borrow(&c.borrower, &11),
        Err(Ok(PoolError::InsufficientLiquidity))
    );
    assert_eq!(
        c.pool.try_repay(&c.borrower, &1),
        Err(Ok(PoolError::NothingToRepay))
    );
    let _ = &c.admin;

    // Without auth, even a fully qualified borrower cannot be drawn on.
    c.e.set_auths(&[]);
    assert!(c.pool.try_borrow(&c.borrower, &5).is_err());
}
