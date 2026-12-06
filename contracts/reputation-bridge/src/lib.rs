//! ReputationBridge: coalition-outcome attestations.
//!
//! Every attestation is written to a Muster-native log (always) and, when a
//! Stellar 8004 Validation Registry is configured *and* the agent has opted
//! in by filing a validation request naming this bridge as validator, it is
//! mirrored there as a validation response. The external write is strictly
//! best-effort: 8004 being unavailable, upgraded or simply not used by an
//! agent never fails an attestation, and so never blocks an escrow payout.
//!
//! Native score (0-100): `clamp(20*delivered + 5*disputed - 25*failed)`.
//! Deliberately simple and monotone in good outcomes; documented, not tuned.
#![no_std]

use muster_common::{
    admin::{self, ParamValue, PendingParam},
    bump_instance,
    commitment::validation_request_hash,
    get,
    interfaces::{IdentityRegistryClient, ValidationRegistryClient},
    put, AgentRecord, Attestation, Error, Outcome, ValidationSummary,
};
use soroban_sdk::{
    contract, contractevent, contractimpl, contracttype, symbol_short, Address, BytesN, Env,
    String, Symbol, Vec,
};

/// Stellar 8004 Validation Registry (optional).
pub const VALIDATION: Symbol = symbol_short!("val_reg");
/// Stellar 8004 Identity Registry (optional).
pub const IDENTITY: Symbol = symbol_short!("id_reg");

/// Responses written to 8004 (its scale is 0..=100).
const RESPONSE_DELIVERED: u32 = 100;
const RESPONSE_DISPUTED: u32 = 50;
const RESPONSE_FAILED: u32 = 0;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Count,
    /// (agent, n): the agent's n-th attestation, counted from 0. Keyed per
    /// agent rather than by a global id so that settling two unrelated
    /// coalitions in the same ledger never touches the same entry.
    Attestation(Address, u32),
    Agent(Address),
    Attestor(Address),
    /// agent account -> Stellar 8004 agent id
    AgentId(Address),
}

#[contractevent]
pub struct Attested {
    #[topic]
    pub agent: Address,
    #[topic]
    pub coalition_id: u64,
    pub attestation_id: u64,
    pub outcome: Outcome,
    pub attestor: Address,
    pub score: u32,
    pub external: bool,
    /// The delivery was accepted with an execution attestation (ADR-0002).
    pub verified: bool,
}

#[contractevent]
pub struct IdentityLinked {
    #[topic]
    pub agent: Address,
    pub agent_id: u32,
}

#[contract]
pub struct ReputationBridge;

fn compute_score(r: &AgentRecord) -> u32 {
    let raw = 20i64 * r.delivered as i64 + 5i64 * r.disputed as i64 - 25i64 * r.failed as i64;
    raw.clamp(0, 100) as u32
}

fn record(e: &Env, agent: &Address) -> AgentRecord {
    get(e, &DataKey::Agent(agent.clone())).unwrap_or(AgentRecord {
        delivered: 0,
        disputed: 0,
        failed: 0,
        score: 0,
        last_ledger: 0,
        verified_delivered: 0,
    })
}

/// Mirror an outcome into the 8004 Validation Registry. Returns whether the
/// external write happened.
fn write_external(
    e: &Env,
    coalition_id: u64,
    agent: &Address,
    outcome: Outcome,
    verified: bool,
) -> bool {
    let Ok(registry) = admin::addr(e, &VALIDATION) else {
        return false;
    };
    let this = e.current_contract_address();
    let client = ValidationRegistryClient::new(e, &registry);
    let request_hash = validation_request_hash(e, &this, coalition_id, agent);
    let (response, tag) = match outcome {
        Outcome::Delivered if verified => (RESPONSE_DELIVERED, "muster:delivered-attested"),
        Outcome::Delivered => (RESPONSE_DELIVERED, "muster:delivered"),
        Outcome::Disputed => (RESPONSE_DISPUTED, "muster:disputed"),
        Outcome::Failed => (RESPONSE_FAILED, "muster:failed"),
    };
    matches!(
        client.try_validation_response(
            &this,
            &request_hash,
            &response,
            &String::from_str(e, ""),
            &request_hash,
            &String::from_str(e, tag),
        ),
        Ok(Ok(()))
    )
}

#[contractimpl]
impl ReputationBridge {
    pub fn __constructor(
        e: Env,
        admin: Address,
        timelock_delay_secs: u64,
        validation_registry: Option<Address>,
        identity_registry: Option<Address>,
    ) {
        admin::init(&e, &admin, &admin, timelock_delay_secs);
        if let Some(v) = validation_registry {
            admin::set_param(&e, &VALIDATION, &ParamValue::Addr(v));
        }
        if let Some(i) = identity_registry {
            admin::set_param(&e, &IDENTITY, &ParamValue::Addr(i));
        }
    }

    /// One-shot: name the contracts allowed to attest (the CoalitionEscrow).
    pub fn wire(e: Env, attestors: Vec<Address>) -> Result<(), Error> {
        admin::require_admin(&e)?;
        admin::mark_wired(&e)?;
        for a in attestors.iter() {
            e.storage().instance().set(&DataKey::Attestor(a), &true);
        }
        Ok(())
    }

    /// Record a coalition outcome for `agent`. Only wired attestors may call.
    pub fn attest(
        e: Env,
        caller: Address,
        coalition_id: u64,
        agent: Address,
        outcome: Outcome,
    ) -> Result<(), Error> {
        Self::attest_verified(e, caller, coalition_id, agent, outcome, false)
    }

    /// `attest`, saying whether a delivery came with an execution attestation
    /// (ADR-0002). `verified` counts only for `Delivered` and never changes
    /// the score; it is recorded, counted and mirrored with its own 8004 tag.
    pub fn attest_verified(
        e: Env,
        caller: Address,
        coalition_id: u64,
        agent: Address,
        outcome: Outcome,
        verified: bool,
    ) -> Result<(), Error> {
        let verified = verified && outcome == Outcome::Delivered;
        caller.require_auth();
        if !e
            .storage()
            .instance()
            .get(&DataKey::Attestor(caller.clone()))
            .unwrap_or(false)
        {
            return Err(Error::NotAttestor);
        }
        let external = write_external(&e, coalition_id, &agent, outcome, verified);

        let mut r = record(&e, &agent);
        let index = r.delivered + r.disputed + r.failed;
        match outcome {
            Outcome::Delivered => r.delivered += 1,
            Outcome::Disputed => r.disputed += 1,
            Outcome::Failed => r.failed += 1,
        }
        if verified {
            r.verified_delivered += 1;
        }
        r.score = compute_score(&r);
        r.last_ledger = e.ledger().sequence();
        put(&e, &DataKey::Agent(agent.clone()), &r);

        let id: u64 = e.storage().instance().get(&DataKey::Count).unwrap_or(0) + 1;
        e.storage().instance().set(&DataKey::Count, &id);
        put(
            &e,
            &DataKey::Attestation(agent.clone(), index),
            &Attestation {
                id,
                coalition_id,
                agent: agent.clone(),
                outcome,
                attestor: caller.clone(),
                ledger: e.ledger().sequence(),
                timestamp: e.ledger().timestamp(),
                external,
                verified,
            },
        );
        bump_instance(&e);
        Attested {
            agent,
            coalition_id,
            attestation_id: id,
            outcome,
            attestor: caller,
            score: r.score,
            external,
            verified,
        }
        .publish(&e);
        Ok(())
    }

    /// Bind an account to its Stellar 8004 agent id (the account must own the
    /// agent NFT in the configured Identity Registry). Enables
    /// `external_summary`.
    pub fn link_identity(e: Env, agent: Address, agent_id: u32) -> Result<(), Error> {
        agent.require_auth();
        let identity = admin::addr(&e, &IDENTITY).map_err(|_| Error::NoExternalRegistry)?;
        let owner = IdentityRegistryClient::new(&e, &identity).find_owner(&agent_id);
        if owner != Some(agent.clone()) {
            return Err(Error::IdentityMismatch);
        }
        put(&e, &DataKey::AgentId(agent.clone()), &agent_id);
        IdentityLinked { agent, agent_id }.publish(&e);
        Ok(())
    }

    // ---------------------------------------------------------------- views

    /// Muster-native reputation score, 0-100. Unknown agents score 0.
    pub fn score(e: Env, agent: Address) -> u32 {
        record(&e, &agent).score
    }

    pub fn agent_record(e: Env, agent: Address) -> AgentRecord {
        record(&e, &agent)
    }

    /// The agent's `index`-th attestation (0-based; an agent has
    /// `delivered + disputed + failed` of them).
    pub fn attestation(e: Env, agent: Address, index: u32) -> Option<Attestation> {
        get(&e, &DataKey::Attestation(agent, index))
    }

    pub fn attestation_count(e: Env) -> u64 {
        e.storage().instance().get(&DataKey::Count).unwrap_or(0)
    }

    pub fn is_attestor(e: Env, addr: Address) -> bool {
        e.storage()
            .instance()
            .get(&DataKey::Attestor(addr))
            .unwrap_or(false)
    }

    /// The request hash an agent must use in its 8004 `validation_request`
    /// (with this bridge as validator) for the coalition's outcome to be
    /// mirrored into the Validation Registry.
    pub fn request_hash(e: Env, coalition_id: u64, agent: Address) -> BytesN<32> {
        validation_request_hash(&e, &e.current_contract_address(), coalition_id, &agent)
    }

    pub fn linked_agent_id(e: Env, agent: Address) -> Option<u32> {
        get(&e, &DataKey::AgentId(agent))
    }

    /// The agent's Stellar 8004 validation summary restricted to responses
    /// written by this bridge. `None` when 8004 is not configured or the
    /// agent has not linked an identity.
    pub fn external_summary(e: Env, agent: Address) -> Option<ValidationSummary> {
        let registry = admin::addr(&e, &VALIDATION).ok()?;
        let agent_id: u32 = get(&e, &DataKey::AgentId(agent))?;
        let mut validators = Vec::new(&e);
        validators.push_back(e.current_contract_address());
        match ValidationRegistryClient::new(&e, &registry).try_get_summary(
            &agent_id,
            &validators,
            &String::from_str(&e, ""),
        ) {
            Ok(Ok(s)) => Some(s),
            _ => None,
        }
    }

    // ------------------------------------------------------ admin / params

    pub fn propose_param(e: Env, key: Symbol, value: ParamValue) -> Result<u64, Error> {
        let ok = match (&key, &value) {
            (k, ParamValue::Addr(_)) if *k == VALIDATION || *k == IDENTITY => true,
            (k, _) => *k == admin::ADMIN || *k == admin::TL_DELAY,
        };
        if !ok {
            return Err(Error::InvalidParam);
        }
        admin::propose(&e, &key, &value)
    }

    pub fn apply_param(e: Env, key: Symbol) -> Result<ParamValue, Error> {
        admin::apply(&e, &key)
    }

    pub fn cancel_param(e: Env, key: Symbol) -> Result<(), Error> {
        admin::cancel(&e, &key)
    }

    pub fn get_param(e: Env, key: Symbol) -> Option<ParamValue> {
        admin::param(&e, &key)
    }

    pub fn pending_param(e: Env, key: Symbol) -> Option<PendingParam> {
        admin::pending(&e, &key)
    }
}
