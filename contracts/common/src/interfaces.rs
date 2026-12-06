//! Cross-contract interfaces. Each trait generates a client the other Muster
//! contracts use; only the functions that are actually called across
//! contracts are listed.
use crate::types::*;
use soroban_sdk::{contractclient, Address, BytesN, Env, String, Vec};

#[contractclient(name = "TaskBoardClient")]
pub trait TaskBoardApi {
    fn get_task(e: Env, task_id: u64) -> Task;
    /// Escrow only: an awarded task has been funded.
    fn mark_funded(e: Env, task_id: u64, coalition_id: u64);
    /// Escrow only: move between `Executing`, `Disputed` and `Complete`.
    fn set_exec_status(e: Env, task_id: u64, status: TaskStatus);
    /// Lifecycle only: create a task that is born `Awarded` to pre-agreed members.
    fn post_fast(
        e: Env,
        requester: Address,
        spec_hash: BytesN<32>,
        bounty_asset: Address,
        members: Vec<(Address, i128)>,
        eta_secs: u64,
    ) -> u64;
}

#[contractclient(name = "BidRegistryClient")]
pub trait BidRegistryApi {
    /// TaskBoard only: validate and record the winning bids of a task.
    fn record_winners(
        e: Env,
        task_id: u64,
        bid_ids: Vec<u64>,
        subtask_count: u32,
        rule: SelectionRule,
    ) -> Vec<Award>;
}

#[contractclient(name = "CoalitionEscrowClient")]
pub trait CoalitionEscrowApi {
    fn fund(
        e: Env,
        requester: Address,
        task_id: u64,
        members: Vec<(Address, u32)>,
        split_method: SplitMethod,
    ) -> u64;
    fn confirm_milestone(e: Env, requester: Address, coalition_id: u64, subtask_id: u64);
    fn dissolve(e: Env, caller: Address, coalition_id: u64);
    fn get_coalition(e: Env, coalition_id: u64) -> Coalition;
}

#[contractclient(name = "ReputationBridgeClient")]
pub trait ReputationBridgeApi {
    fn attest(e: Env, caller: Address, coalition_id: u64, agent: Address, outcome: Outcome);
    fn attest_verified(
        e: Env,
        caller: Address,
        coalition_id: u64,
        agent: Address,
        outcome: Outcome,
        verified: bool,
    );
    fn score(e: Env, agent: Address) -> u32;
}

/// The subset of Stellar 8004's Validation Registry the bridge talks to
/// (github.com/trionlabs/stellar-8004, contracts/validation-registry).
#[contractclient(name = "ValidationRegistryClient")]
pub trait ValidationRegistryApi {
    fn validation_response(
        e: Env,
        caller: Address,
        request_hash: BytesN<32>,
        response: u32,
        response_uri: String,
        response_hash: BytesN<32>,
        tag: String,
    );
    fn request_exists(e: Env, request_hash: BytesN<32>) -> bool;
    fn get_summary(
        e: Env,
        agent_id: u32,
        validator_addresses: Vec<Address>,
        tag: String,
    ) -> ValidationSummary;
}

/// The subset of Stellar 8004's Identity Registry the bridge talks to.
#[contractclient(name = "IdentityRegistryClient")]
pub trait IdentityRegistryApi {
    fn find_owner(e: Env, agent_id: u32) -> Option<Address>;
}
