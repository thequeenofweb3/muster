//! The deterministic selection rules, as the BidRegistry enforces them at
//! `award`. `packages/engine/src/selection.ts` implements the same ordering
//! in bigint arithmetic; `contracts/tests/vectors/selection.json` pins the
//! two against each other.
//!
//! A candidate is a revealed bid on one subtask: `(bid_id, price, eta_secs,
//! reputation)`, where `reputation` is the bidder's ReputationBridge native
//! score (0..=100) that the registry read and stored when the bid was
//! committed.
//!
//! * `PriceOnly`: order by `price` ascending.
//! * `PriceReputationWeighted(w)`: order by effective price
//!   `price / (1 + (w/100) * reputation / 100)` ascending. With
//!   `divisor(r) = 10_000 + w * r` this is compared exactly, without
//!   division: `a` precedes `b` iff
//!   `a.price * divisor(b.reputation) < b.price * divisor(a.reputation)`.
//!   Equal effective prices fall to the lower raw `price`.
//! * Remaining ties (both rules): shorter `eta_secs`, then the numerically
//!   lower `bid_id`. Bid ids are unique per task, so the order is total and
//!   every subtask has exactly one winner.
use crate::{Error, SelectionRule};
use core::cmp::Ordering;

/// Scale of the divisor: `divisor = SCALE + weight_hundredths * reputation`.
pub const SCALE: i128 = 10_000;
/// Largest accepted weight, in hundredths (a weight of 100.00).
pub const MAX_WEIGHT: u32 = 10_000;
pub const MAX_REPUTATION: u32 = 100;
/// Largest bounty a task committed to the weighted rule may carry, chosen so
/// `price * divisor` can never overflow an i128.
pub const MAX_WEIGHTED_BOUNTY: i128 =
    i128::MAX / (SCALE + MAX_WEIGHT as i128 * MAX_REPUTATION as i128);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Candidate {
    pub bid_id: u64,
    pub price: i128,
    pub eta_secs: u64,
    pub reputation: u32,
}

/// Whether a task with this bounty may commit to `rule`.
pub fn validate(rule: &SelectionRule, bounty: i128) -> Result<(), Error> {
    match rule {
        SelectionRule::Manual | SelectionRule::PriceOnly => Ok(()),
        SelectionRule::PriceReputationWeighted(w) => {
            if *w > MAX_WEIGHT || bounty > MAX_WEIGHTED_BOUNTY {
                Err(Error::InvalidRule)
            } else {
                Ok(())
            }
        }
    }
}

fn divisor(weight: u32, reputation: u32) -> Result<i128, Error> {
    if reputation > MAX_REPUTATION {
        return Err(Error::InvalidRule);
    }
    Ok(SCALE + weight as i128 * reputation as i128)
}

/// Total order of two candidates under a deterministic rule: `Less` means
/// `a` is preferred. `Manual` has no order and is an error here.
pub fn compare(rule: &SelectionRule, a: &Candidate, b: &Candidate) -> Result<Ordering, Error> {
    let primary = match rule {
        SelectionRule::Manual => return Err(Error::InvalidRule),
        SelectionRule::PriceOnly => Ordering::Equal,
        SelectionRule::PriceReputationWeighted(w) => {
            let lhs = a
                .price
                .checked_mul(divisor(*w, b.reputation)?)
                .ok_or(Error::InvalidRule)?;
            let rhs = b
                .price
                .checked_mul(divisor(*w, a.reputation)?)
                .ok_or(Error::InvalidRule)?;
            lhs.cmp(&rhs)
        }
    };
    Ok(primary
        .then(a.price.cmp(&b.price))
        .then(a.eta_secs.cmp(&b.eta_secs))
        .then(a.bid_id.cmp(&b.bid_id)))
}

/// Fold step: keep the preferred of the best-so-far and `next`.
pub fn pick(
    rule: &SelectionRule,
    best: Option<Candidate>,
    next: Candidate,
) -> Result<Candidate, Error> {
    match best {
        Some(b) if compare(rule, &b, &next)? != Ordering::Greater => Ok(b),
        _ => Ok(next),
    }
}
