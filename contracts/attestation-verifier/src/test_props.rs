//! Property tests for the PRD §7 invariants.
//!
//! `state_machine_matches_model` drives the contract with random sequences of
//! register / revoke / advance-time / verify operations across three issuers
//! and compares every outcome with a small reference model. The remaining
//! properties target one invariant each over wide numeric ranges.
extern crate std;

use proptest::prelude::*;
use soroban_sdk::{symbol_short, testutils::Address as _, Address, BytesN};
use std::{collections::HashSet, vec::Vec};

use crate::{
    test::{credit, setup_with_timelock, Ctx, T0, WINDOW},
    testutils::Issuer,
    AttestationStatus, Error, MAX_FUTURE_SKEW_S,
};

const ISSUERS: usize = 3;
const TIMELOCK: u64 = 1_000;

#[derive(Clone, Debug)]
enum Op {
    Register(usize),
    Revoke(usize),
    Advance(u64),
    /// Verify a quote from `issuer` with `nonce`, whose timestamp is
    /// `now + offset` (negative = old quote, positive = clock ahead).
    Verify {
        issuer: usize,
        nonce: u8,
        offset: i64,
        subject: usize,
    },
}

fn op() -> impl Strategy<Value = Op> {
    prop_oneof![
        2 => (0..ISSUERS).prop_map(Op::Register),
        1 => (0..ISSUERS).prop_map(Op::Revoke),
        3 => prop_oneof![0u64..50, 0u64..(TIMELOCK * 2)].prop_map(Op::Advance),
        8 => (0..ISSUERS, 0u8..6, -(WINDOW as i64 + 100)..(MAX_FUTURE_SKEW_S as i64 + 100), 0usize..2)
            .prop_map(|(issuer, nonce, offset, subject)| Op::Verify { issuer, nonce, offset, subject }),
    ]
}

#[derive(Default, Clone)]
struct ModelIssuer {
    trusted_from: Option<u64>,
    revoked: bool,
}

#[derive(Default)]
struct Model {
    issuers: [ModelIssuer; ISSUERS],
    used: HashSet<(usize, u8)>,
    latest_ts: [Option<(u64, usize)>; 2],
}

impl Model {
    /// Mirrors the order of checks in `AttestationVerifier::verify`.
    fn expect(
        &self,
        now: u64,
        issuer: usize,
        nonce: u8,
        ts: u64,
        subject: usize,
    ) -> Result<(), Error> {
        let m = &self.issuers[issuer];
        let trusted_from = m.trusted_from.ok_or(Error::MeasurementNotFound)?;
        if m.revoked {
            return Err(Error::MeasurementRevoked);
        }
        if now < trusted_from {
            return Err(Error::MeasurementPending);
        }
        if ts > now + MAX_FUTURE_SKEW_S {
            return Err(Error::QuoteFromFuture);
        }
        if now > ts + WINDOW {
            return Err(Error::QuoteStale);
        }
        if self.used.contains(&(issuer, nonce)) {
            return Err(Error::NonceReplayed);
        }
        if let Some((prev, _)) = self.latest_ts[subject] {
            if ts < prev {
                return Err(Error::Superseded);
            }
        }
        Ok(())
    }
}

fn issuers() -> Vec<Issuer> {
    (0..ISSUERS as u8).map(|i| Issuer::new(i + 1)).collect()
}

fn run(ops: &[Op]) -> Result<(), TestCaseError> {
    let c: Ctx = setup_with_timelock(TIMELOCK);
    let issuers = issuers();
    let subjects = [Address::generate(&c.e), Address::generate(&c.e)];
    let mut model = Model::default();
    let mut successes: HashSet<(usize, u8)> = HashSet::new();

    for op in ops {
        let now = c.now();
        match op.clone() {
            Op::Register(i) => {
                let res = c.client.try_register_measurement(
                    &c.admin,
                    &issuers[i].measurement(&c.e),
                    &issuers[i].public_key(&c.e),
                    &credit(),
                );
                if model.issuers[i].trusted_from.is_some() {
                    // Never re-registrable, revoked or not.
                    prop_assert_eq!(res.err(), Some(Ok(Error::MeasurementExists)));
                } else {
                    let record = res.unwrap().unwrap();
                    prop_assert_eq!(record.trusted_from, now + TIMELOCK);
                    model.issuers[i].trusted_from = Some(now + TIMELOCK);
                }
            }
            Op::Revoke(i) => {
                let res = c.client.try_revoke_measurement(
                    &c.pauser,
                    &issuers[i].measurement(&c.e),
                    &symbol_short!("drill"),
                );
                let registered = model.issuers[i].trusted_from.is_some();
                if !registered {
                    prop_assert_eq!(res, Err(Ok(Error::MeasurementNotFound)));
                } else if model.issuers[i].revoked {
                    prop_assert_eq!(res, Err(Ok(Error::AlreadyRevoked)));
                } else {
                    prop_assert_eq!(res, Ok(Ok(())));
                    model.issuers[i].revoked = true;
                }
            }
            Op::Advance(dt) => c.advance(dt),
            Op::Verify {
                issuer,
                nonce,
                offset,
                subject,
            } => {
                let ts = (now as i64 + offset) as u64;
                let quote = issuers[issuer].disclosed_quote(
                    &c.e,
                    &c.id,
                    &credit(),
                    &subjects[subject],
                    [nonce; 32],
                    ts,
                    &[nonce],
                );
                let expected = model.expect(now, issuer, nonce, ts, subject);
                let actual = c.client.try_verify(&c.relay, &credit(), &quote);
                match expected {
                    Ok(()) => {
                        let verified = actual.unwrap().unwrap();
                        prop_assert_eq!(verified.expires_at, ts + WINDOW);
                        // Invariant 2: a (measurement, nonce) pair succeeds at most once.
                        prop_assert!(successes.insert((issuer, nonce)));
                        model.used.insert((issuer, nonce));
                        model.latest_ts[subject] = Some((ts, issuer));
                    }
                    Err(err) => prop_assert_eq!(actual.err(), Some(Ok(err))),
                }
                // Invariant 1 and 3, stated directly rather than via the model.
                if model.issuers[issuer].revoked {
                    prop_assert!(expected.is_err());
                }
                if let Some(t) = model.issuers[issuer].trusted_from {
                    if now < t {
                        prop_assert!(expected.is_err());
                    }
                }
            }
        }

        // After every step, the read-side status agrees with the model.
        let now = c.now();
        for (s, subject) in subjects.iter().enumerate() {
            let status = c.client.status(&credit(), subject);
            let want = match model.latest_ts[s] {
                None => AttestationStatus::Missing,
                Some((_, issuer)) if model.issuers[issuer].revoked => AttestationStatus::Revoked,
                Some((ts, _)) if now > ts + WINDOW => AttestationStatus::Expired,
                Some(_) => AttestationStatus::Valid,
            };
            prop_assert_eq!(status, want);
        }
    }
    Ok(())
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 96, ..ProptestConfig::default() })]

    #[test]
    fn state_machine_matches_model(ops in proptest::collection::vec(op(), 1..40)) {
        run(&ops)?;
    }

    /// Invariant 3: for any timelock and any elapsed time, a measurement
    /// verifies if and only if the full timelock has elapsed.
    #[test]
    fn timelock_is_exact(timelock in 1u64..400_000, elapsed in 0u64..800_000) {
        let c = setup_with_timelock(timelock);
        let issuer = Issuer::new(1);
        c.client.register_measurement(
            &c.admin, &issuer.measurement(&c.e), &issuer.public_key(&c.e), &credit());
        c.advance(elapsed);
        let res = c.client.try_verify(&c.relay, &credit(), &c.credit_quote(&issuer, 1, c.now()));
        if elapsed >= timelock {
            prop_assert!(res.is_ok());
        } else {
            prop_assert_eq!(res.err(), Some(Ok(Error::MeasurementPending)));
        }
    }

    /// Freshness: a quote verifies iff `now - window <= ts <= now + skew`.
    #[test]
    fn freshness_window_is_exact(window in 1u64..86_400, offset in -100_000i64..100_000) {
        let c = setup_with_timelock(10);
        let tag = symbol_short!("w");
        c.client.register_workload(&c.admin, &tag, &window, &crate::Disclosure::Disclosed);
        let issuer = Issuer::new(1);
        c.trust(&issuer, &tag);
        c.advance(200_000);
        let now = c.now();
        let ts = (now as i64 + offset) as u64;
        let quote = issuer.disclosed_quote(&c.e, &c.id, &tag, &c.subject, [1; 32], ts, &[1]);
        let res = c.client.try_verify(&c.relay, &tag, &quote);
        if ts > now + MAX_FUTURE_SKEW_S {
            prop_assert_eq!(res.err(), Some(Ok(Error::QuoteFromFuture)));
        } else if now > ts + window {
            prop_assert_eq!(res.err(), Some(Ok(Error::QuoteStale)));
        } else {
            prop_assert_eq!(res.unwrap().unwrap().expires_at, ts + window);
        }
    }

    /// Invariant 1: once revoked, no quote verifies, whatever its timestamp,
    /// nonce, or how much later it is submitted.
    #[test]
    fn revoked_is_forever(
        nonce in any::<[u8; 32]>(),
        wait in 0u64..10_000_000,
        age in 0u64..WINDOW,
        revoke_while_pending in any::<bool>(),
    ) {
        let c = setup_with_timelock(TIMELOCK);
        let issuer = Issuer::new(1);
        c.client.register_measurement(
            &c.admin, &issuer.measurement(&c.e), &issuer.public_key(&c.e), &credit());
        if !revoke_while_pending {
            c.advance(TIMELOCK);
        }
        c.client.revoke_measurement(&c.pauser, &issuer.measurement(&c.e), &symbol_short!("cve"));
        c.advance(wait);
        let quote = issuer.disclosed_quote(
            &c.e, &c.id, &credit(), &c.subject, nonce, c.now() - age, &[1]);
        prop_assert_eq!(
            c.client.try_verify(&c.relay, &credit(), &quote).err(),
            Some(Ok(Error::MeasurementRevoked))
        );
    }

    /// Flipping any single bit of the signature, nonce, commitment or
    /// measurement of a valid quote never yields a verifying quote.
    #[test]
    fn single_bit_flips_never_verify(field in 0usize..4, byte in 0usize..32, bit in 0u8..8) {
        let c = setup_with_timelock(10);
        let issuer = Issuer::new(1);
        // A second registered measurement, so a flipped measurement that
        // happens to hit it would still have to fail on the signature.
        let other = Issuer::new(2);
        c.client.register_measurement(
            &c.admin, &other.measurement(&c.e), &other.public_key(&c.e), &credit());
        c.trust(&issuer, &credit());
        let mut quote = c.credit_quote(&issuer, 1, c.now());
        let flip = |b: &BytesN<32>| {
            let mut a = b.to_array();
            a[byte] ^= 1 << bit;
            BytesN::from_array(&c.e, &a)
        };
        match field {
            0 => {
                let mut s = quote.issuer_sig.to_array();
                s[byte * 2] ^= 1 << bit;
                quote.issuer_sig = BytesN::from_array(&c.e, &s);
            }
            1 => quote.nonce = flip(&quote.nonce),
            2 => quote.output_commitment = flip(&quote.output_commitment),
            _ => quote.measurement = flip(&quote.measurement),
        }
        prop_assert!(c.client.try_verify(&c.relay, &credit(), &quote).is_err());
        prop_assert_eq!(c.client.status(&credit(), &c.subject), AttestationStatus::Missing);
    }
}

#[test]
#[allow(clippy::assertions_on_constants)]
fn t0_is_far_enough_from_zero_for_negative_offsets() {
    assert!(T0 > 1_000_000);
}
