//! The sealed-bid commitment.
//!
//! ```text
//! commitment = sha256(
//!     "muster:bid:v1"                      13 bytes, domain separator
//!  || XDR(ScVal::Address(bid_registry))    binds deployment (and so network)
//!  || task_id      u64 big-endian
//!  || subtask_id   u64 big-endian
//!  || XDR(ScVal::Address(bidder))          binds the bidder
//!  || price        i128 big-endian
//!  || eta_secs     u64 big-endian
//!  || salt         32 bytes
//! )
//! ```
//!
//! Binding the bidder and the task means a commitment copied from another
//! bidder (or replayed on another task / subtask / deployment) can never be
//! opened by the copier: the registry recomputes the hash with the *caller's*
//! address and the bid's own task and subtask.
use soroban_sdk::{xdr::ToXdr, Address, Bytes, BytesN, Env};

pub const DOMAIN: &[u8] = b"muster:bid:v1";

#[allow(clippy::too_many_arguments)]
pub fn bid_commitment(
    e: &Env,
    registry: &Address,
    task_id: u64,
    subtask_id: u64,
    bidder: &Address,
    price: i128,
    eta_secs: u64,
    salt: &BytesN<32>,
) -> BytesN<32> {
    let mut b = Bytes::from_slice(e, DOMAIN);
    b.append(&registry.clone().to_xdr(e));
    b.extend_from_array(&task_id.to_be_bytes());
    b.extend_from_array(&subtask_id.to_be_bytes());
    b.append(&bidder.clone().to_xdr(e));
    b.extend_from_array(&price.to_be_bytes());
    b.extend_from_array(&eta_secs.to_be_bytes());
    b.extend_from_array(&salt.to_array());
    e.crypto().sha256(&b).to_bytes()
}

/// Request hash used when mirroring an attestation into Stellar 8004's
/// Validation Registry: the agent files a `validation_request` naming the
/// ReputationBridge as validator with this hash; the bridge answers it.
pub fn validation_request_hash(
    e: &Env,
    bridge: &Address,
    coalition_id: u64,
    agent: &Address,
) -> BytesN<32> {
    let mut b = Bytes::from_slice(e, b"muster:8004:v1");
    b.append(&bridge.clone().to_xdr(e));
    b.extend_from_array(&coalition_id.to_be_bytes());
    b.append(&agent.clone().to_xdr(e));
    e.crypto().sha256(&b).to_bytes()
}
