//! Minimal stand-ins for the Stellar 8004 Identity and Validation registries
//! (github.com/trionlabs/stellar-8004), reproducing the behaviour the
//! ReputationBridge depends on: a validation request is filed by the agent's
//! owner naming a validator, and only that validator may respond (0..=100).
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, Address, BytesN, Env, String, Vec,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum MockError {
    AgentNotFound = 1,
    NotOwner = 2,
    RequestAlreadyExists = 3,
    RequestNotFound = 4,
    NotDesignatedValidator = 5,
    InvalidResponse = 6,
}

#[contracttype]
#[derive(Clone)]
pub struct ValidationStatus {
    pub validator_address: Address,
    pub agent_id: u32,
    pub response: u32,
    pub tag: String,
    pub has_response: bool,
}

#[contracttype]
#[derive(Clone)]
pub struct Summary {
    pub count: u64,
    pub average_response: u32,
}

#[contracttype]
enum Key {
    Count,
    Owner(u32),
    Identity,
    Request(BytesN<32>),
    AgentRequests(u32),
}

#[contract]
pub struct MockIdentity;

#[contractimpl]
impl MockIdentity {
    pub fn register(e: Env, caller: Address) -> u32 {
        caller.require_auth();
        let id: u32 = e.storage().instance().get(&Key::Count).unwrap_or(0) + 1;
        e.storage().instance().set(&Key::Count, &id);
        e.storage().instance().set(&Key::Owner(id), &caller);
        id
    }

    pub fn find_owner(e: Env, agent_id: u32) -> Option<Address> {
        e.storage().instance().get(&Key::Owner(agent_id))
    }
}

#[contract]
pub struct MockValidation;

#[contractimpl]
impl MockValidation {
    pub fn __constructor(e: Env, identity: Address) {
        e.storage().instance().set(&Key::Identity, &identity);
    }

    pub fn validation_request(
        e: Env,
        caller: Address,
        validator_address: Address,
        agent_id: u32,
        _request_uri: String,
        request_hash: BytesN<32>,
    ) -> Result<(), MockError> {
        caller.require_auth();
        let identity: Address = e.storage().instance().get(&Key::Identity).unwrap();
        let owner = MockIdentityClient::new(&e, &identity)
            .find_owner(&agent_id)
            .ok_or(MockError::AgentNotFound)?;
        if owner != caller {
            return Err(MockError::NotOwner);
        }
        if e.storage()
            .persistent()
            .has(&Key::Request(request_hash.clone()))
        {
            return Err(MockError::RequestAlreadyExists);
        }
        e.storage().persistent().set(
            &Key::Request(request_hash.clone()),
            &ValidationStatus {
                validator_address,
                agent_id,
                response: 0,
                tag: String::from_str(&e, ""),
                has_response: false,
            },
        );
        let mut list: Vec<BytesN<32>> = e
            .storage()
            .persistent()
            .get(&Key::AgentRequests(agent_id))
            .unwrap_or(Vec::new(&e));
        list.push_back(request_hash);
        e.storage()
            .persistent()
            .set(&Key::AgentRequests(agent_id), &list);
        Ok(())
    }

    pub fn validation_response(
        e: Env,
        caller: Address,
        request_hash: BytesN<32>,
        response: u32,
        _response_uri: String,
        _response_hash: BytesN<32>,
        tag: String,
    ) -> Result<(), MockError> {
        caller.require_auth();
        if response > 100 {
            return Err(MockError::InvalidResponse);
        }
        let mut s: ValidationStatus = e
            .storage()
            .persistent()
            .get(&Key::Request(request_hash.clone()))
            .ok_or(MockError::RequestNotFound)?;
        if s.validator_address != caller {
            return Err(MockError::NotDesignatedValidator);
        }
        s.response = response;
        s.tag = tag;
        s.has_response = true;
        e.storage()
            .persistent()
            .set(&Key::Request(request_hash), &s);
        Ok(())
    }

    pub fn request_exists(e: Env, request_hash: BytesN<32>) -> bool {
        e.storage().persistent().has(&Key::Request(request_hash))
    }

    pub fn get_validation_status(e: Env, request_hash: BytesN<32>) -> Option<ValidationStatus> {
        e.storage().persistent().get(&Key::Request(request_hash))
    }

    pub fn get_summary(
        e: Env,
        agent_id: u32,
        validator_addresses: Vec<Address>,
        tag: String,
    ) -> Summary {
        let list: Vec<BytesN<32>> = e
            .storage()
            .persistent()
            .get(&Key::AgentRequests(agent_id))
            .unwrap_or(Vec::new(&e));
        let (mut total, mut count) = (0u64, 0u64);
        for h in list.iter() {
            let s: ValidationStatus = e.storage().persistent().get(&Key::Request(h)).unwrap();
            if !s.has_response {
                continue;
            }
            if !validator_addresses.is_empty()
                && !validator_addresses.contains(&s.validator_address)
            {
                continue;
            }
            if !tag.is_empty() && s.tag != tag {
                continue;
            }
            total += s.response as u64;
            count += 1;
        }
        Summary {
            count,
            average_response: total.checked_div(count).map_or(0, |avg| avg as u32),
        }
    }
}
