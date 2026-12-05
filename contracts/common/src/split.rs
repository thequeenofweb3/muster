//! Deterministic split arithmetic. The TypeScript SDK mirrors these rules
//! exactly so a requester can compute the member list the escrow will accept.
use crate::{Error, BPS};
use soroban_sdk::{Env, Vec};

/// Equal shares; the remainder of `10_000 / n` goes one basis point each to
/// the earliest members.
pub fn flat_bps(e: &Env, n: u32) -> Vec<u32> {
    let mut out = Vec::new(e);
    if n == 0 {
        return out;
    }
    let base = BPS / n;
    let rem = BPS % n;
    for i in 0..n {
        out.push_back(if i < rem { base + 1 } else { base });
    }
    out
}

/// `floor(price_i * 10_000 / total)` each; the leftover basis points go to
/// the last member.
pub fn proportional_bps(e: &Env, prices: &Vec<i128>) -> Result<Vec<u32>, Error> {
    let mut total: i128 = 0;
    for p in prices.iter() {
        if p <= 0 {
            return Err(Error::InvalidPrice);
        }
        total = total.checked_add(p).ok_or(Error::InvalidPrice)?;
    }
    let mut out = Vec::new(e);
    let n = prices.len();
    let mut used: u32 = 0;
    for (i, p) in prices.iter().enumerate() {
        if i as u32 == n - 1 {
            out.push_back(BPS - used);
        } else {
            let b = (p.checked_mul(BPS as i128).ok_or(Error::InvalidPrice)? / total) as u32;
            used += b;
            out.push_back(b);
        }
    }
    Ok(out)
}

/// `floor(total * bps_i / 10_000)` each; the rounding dust goes to the last
/// member so the amounts always sum to exactly `total`.
pub fn amounts_from_bps(e: &Env, total: i128, bps: &Vec<u32>) -> Result<Vec<i128>, Error> {
    let mut out = Vec::new(e);
    let n = bps.len();
    let mut used: i128 = 0;
    for (i, b) in bps.iter().enumerate() {
        if i as u32 == n - 1 {
            out.push_back(total - used);
        } else {
            let a = total.checked_mul(b as i128).ok_or(Error::InvalidBounty)? / BPS as i128;
            used += a;
            out.push_back(a);
        }
    }
    Ok(out)
}
