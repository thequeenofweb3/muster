//! Types, errors, access-control helpers and cross-contract interfaces shared
//! by every Muster contract.
#![no_std]

pub mod admin;
pub mod attested;
pub mod commitment;
pub mod errors;
pub mod interfaces;
pub mod selection;
pub mod split;
pub mod types;

pub use errors::Error;
pub use types::*;

/// Basis-point denominator: every committed split sums to exactly this.
pub const BPS: u32 = 10_000;

const DAY_IN_LEDGERS: u32 = 17_280;
pub const INSTANCE_TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
pub const INSTANCE_TTL_EXTEND: u32 = 60 * DAY_IN_LEDGERS;
pub const PERSISTENT_TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
pub const PERSISTENT_TTL_EXTEND: u32 = 120 * DAY_IN_LEDGERS;

/// Keep the contract instance (code + instance storage) alive.
pub fn bump_instance(e: &soroban_sdk::Env) {
    e.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND);
}

/// Write a persistent entry and extend its TTL.
pub fn put<K, V>(e: &soroban_sdk::Env, key: &K, value: &V)
where
    K: soroban_sdk::IntoVal<soroban_sdk::Env, soroban_sdk::Val>,
    V: soroban_sdk::IntoVal<soroban_sdk::Env, soroban_sdk::Val>,
{
    e.storage().persistent().set(key, value);
    e.storage()
        .persistent()
        .extend_ttl(key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND);
}

/// Read a persistent entry.
pub fn get<K, V>(e: &soroban_sdk::Env, key: &K) -> Option<V>
where
    K: soroban_sdk::IntoVal<soroban_sdk::Env, soroban_sdk::Val>,
    V: soroban_sdk::TryFromVal<soroban_sdk::Env, soroban_sdk::Val>,
{
    e.storage().persistent().get(key)
}
