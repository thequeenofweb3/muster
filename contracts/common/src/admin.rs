//! Access control shared by every Muster contract.
//!
//! * Every tunable (including the admin, the pauser and the timelock delay
//!   itself) is a named parameter. A change is `propose`d by the admin and can
//!   only be `apply`ed, by anyone, once the timelock delay has elapsed.
//! * The pauser can flip a single flag. Contracts consult it only in their
//!   "new business" entrypoints (`post_task`, `fund`); nothing that moves or
//!   releases already-escrowed funds ever reads it.
use crate::Error;
use soroban_sdk::{contracttype, symbol_short, Address, Env, Symbol};

pub const ADMIN: Symbol = symbol_short!("admin");
pub const PAUSER: Symbol = symbol_short!("pauser");
pub const TL_DELAY: Symbol = symbol_short!("tl_delay");

#[contracttype]
#[derive(Clone)]
pub enum CoreKey {
    Param(Symbol),
    Pending(Symbol),
    Paused,
    Wired,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ParamValue {
    Num(i128),
    Addr(Address),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingParam {
    pub value: ParamValue,
    /// Earliest ledger timestamp at which the change can be applied.
    pub eta: u64,
}

pub fn init(e: &Env, admin: &Address, pauser: &Address, timelock_delay_secs: u64) {
    set_param(e, &ADMIN, &ParamValue::Addr(admin.clone()));
    set_param(e, &PAUSER, &ParamValue::Addr(pauser.clone()));
    set_param(e, &TL_DELAY, &ParamValue::Num(timelock_delay_secs as i128));
}

/// Set a parameter directly. Only for constructors.
pub fn set_param(e: &Env, key: &Symbol, value: &ParamValue) {
    e.storage()
        .instance()
        .set(&CoreKey::Param(key.clone()), value);
}

pub fn param(e: &Env, key: &Symbol) -> Option<ParamValue> {
    e.storage().instance().get(&CoreKey::Param(key.clone()))
}

pub fn num(e: &Env, key: &Symbol) -> i128 {
    match param(e, key) {
        Some(ParamValue::Num(n)) => n,
        _ => 0,
    }
}

pub fn addr(e: &Env, key: &Symbol) -> Result<Address, Error> {
    match param(e, key) {
        Some(ParamValue::Addr(a)) => Ok(a),
        _ => Err(Error::NotWired),
    }
}

pub fn require_admin(e: &Env) -> Result<Address, Error> {
    let admin = addr(e, &ADMIN)?;
    admin.require_auth();
    Ok(admin)
}

/// True when `new` has the same shape as the parameter it would replace.
fn same_kind(old: &Option<ParamValue>, new: &ParamValue) -> bool {
    matches!(
        (old, new),
        (None, _)
            | (Some(ParamValue::Num(_)), ParamValue::Num(_))
            | (Some(ParamValue::Addr(_)), ParamValue::Addr(_))
    )
}

/// Queue a parameter change. Returns the timestamp it becomes applicable.
/// The caller (contract) is responsible for validating `key`/`value` first.
pub fn propose(e: &Env, key: &Symbol, value: &ParamValue) -> Result<u64, Error> {
    require_admin(e)?;
    if !same_kind(&param(e, key), value) {
        return Err(Error::InvalidParam);
    }
    if *key == TL_DELAY || *key == ADMIN || *key == PAUSER {
        match (key, value) {
            (k, ParamValue::Num(n)) if *k == TL_DELAY && *n >= 0 => {}
            (k, ParamValue::Addr(_)) if *k != TL_DELAY => {}
            _ => return Err(Error::InvalidParam),
        }
    }
    let eta = e.ledger().timestamp() + num(e, &TL_DELAY) as u64;
    e.storage().instance().set(
        &CoreKey::Pending(key.clone()),
        &PendingParam {
            value: value.clone(),
            eta,
        },
    );
    Ok(eta)
}

pub fn pending(e: &Env, key: &Symbol) -> Option<PendingParam> {
    e.storage().instance().get(&CoreKey::Pending(key.clone()))
}

/// Apply a queued change. Permissionless: the admin already authorised the
/// value when proposing it; the only remaining condition is elapsed time.
pub fn apply(e: &Env, key: &Symbol) -> Result<ParamValue, Error> {
    let p = pending(e, key).ok_or(Error::NoPendingChange)?;
    if e.ledger().timestamp() < p.eta {
        return Err(Error::TimelockNotElapsed);
    }
    set_param(e, key, &p.value);
    e.storage()
        .instance()
        .remove(&CoreKey::Pending(key.clone()));
    Ok(p.value)
}

pub fn cancel(e: &Env, key: &Symbol) -> Result<(), Error> {
    require_admin(e)?;
    if pending(e, key).is_none() {
        return Err(Error::NoPendingChange);
    }
    e.storage()
        .instance()
        .remove(&CoreKey::Pending(key.clone()));
    Ok(())
}

pub fn set_paused(e: &Env, paused: bool) -> Result<(), Error> {
    addr(e, &PAUSER)?.require_auth();
    e.storage().instance().set(&CoreKey::Paused, &paused);
    Ok(())
}

pub fn is_paused(e: &Env) -> bool {
    e.storage()
        .instance()
        .get(&CoreKey::Paused)
        .unwrap_or(false)
}

pub fn require_not_paused(e: &Env) -> Result<(), Error> {
    if is_paused(e) {
        Err(Error::Paused)
    } else {
        Ok(())
    }
}

/// One-shot guard for post-deploy wiring of sibling contract addresses.
pub fn mark_wired(e: &Env) -> Result<(), Error> {
    if e.storage().instance().has(&CoreKey::Wired) {
        return Err(Error::AlreadyWired);
    }
    e.storage().instance().set(&CoreKey::Wired, &true);
    Ok(())
}
