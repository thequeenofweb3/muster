//! BidRegistry: sealed bids via commit-reveal.
//!
//! * `commit_bid` during the task's bid window locks a hash and a bond.
//! * `reveal_bid` during the reveal window opens it and returns the bond.
//! * A commitment that is never (validly) revealed is void and its bond is
//!   forfeited to the task's requester by the permissionless `sweep_unrevealed`.
//!
//! The registry only ever holds bid bonds, never bounty funds.
//!
//! Concurrency. On Soroban a transaction's storage footprint and byte
//! budget are fixed when it is simulated, so anything a commitment touches
//! must not depend on what other bidders do in the same ledger. Therefore:
//!   * a bid id is derived from `(task, subtask, bidder)` alone (see
//!     [`BidRegistry::bid_id`]), never from a counter;
//!   * every bid is its own ledger entry, so reveals never touch shared state;
//!   * the only shared write is the task's list of bid ids, which grows by
//!     one 8-byte id per commitment. Clients give `commit_bid` a little
//!     write-byte headroom for that (the SDK does) and retry otherwise.
#![no_std]

use muster_common::{
    admin::{self, ParamValue, PendingParam},
    attested, bump_instance,
    commitment::bid_commitment,
    get,
    interfaces::{ReputationBridgeClient, TaskBoardClient},
    put, selection, Award, BidStatus, BidView, Error, SelectionRule, Task, TaskStatus, BPS,
};
use soroban_sdk::{
    contract, contractevent, contractimpl, contracttype, symbol_short, token, xdr::ToXdr, Address,
    Bytes, BytesN, Env, Symbol, Vec,
};

pub const TASK_BOARD: Symbol = symbol_short!("taskboard");
pub const BRIDGE: Symbol = symbol_short!("bridge");
/// Upper bound on commitments per task (bounds `bids_for_task` and sweeping).
pub const MAX_BIDS: Symbol = symbol_short!("max_bids");

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Bid(u64),
    /// task id -> ids of every bid on the task, in commit order.
    TaskBids(u64),
}

/// Deterministic bid id: the first 8 bytes of
/// `sha256("muster:bid-id:v1" || task_id || subtask_id || XDR(bidder))`.
fn derive_bid_id(e: &Env, task_id: u64, subtask_id: u64, bidder: &Address) -> u64 {
    let mut b = Bytes::from_slice(e, b"muster:bid-id:v1");
    b.extend_from_array(&task_id.to_be_bytes());
    b.extend_from_array(&subtask_id.to_be_bytes());
    b.append(&bidder.clone().to_xdr(e));
    let h = e.crypto().sha256(&b).to_array();
    u64::from_be_bytes([h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]])
}

#[contractevent]
pub struct BidCommitted {
    #[topic]
    pub task_id: u64,
    #[topic]
    pub bid_id: u64,
    pub subtask_id: u64,
    pub bidder: Address,
    pub commitment: BytesN<32>,
    pub reputation_at_bid: u32,
    pub bond: i128,
    /// True when the task required an execution attestation and the bidder
    /// held a valid one at commit (ADR-0002).
    pub attested: bool,
}

#[contractevent]
pub struct BidRevealed {
    #[topic]
    pub task_id: u64,
    #[topic]
    pub bid_id: u64,
    pub bidder: Address,
    pub price: i128,
    pub eta_secs: u64,
}

#[contractevent]
pub struct BidVoided {
    #[topic]
    pub task_id: u64,
    #[topic]
    pub bid_id: u64,
    pub bidder: Address,
    /// Bond forfeited to the requester (0 when the task was cancelled and the
    /// bond was returned instead).
    pub bond_forfeited: i128,
    pub bond_returned: i128,
}

#[contractevent]
pub struct BidsSettled {
    #[topic]
    pub task_id: u64,
    pub selected: Vec<u64>,
    pub rejected: Vec<u64>,
}

#[contract]
pub struct BidRegistry;

fn load_bid(e: &Env, bid_id: u64) -> Result<BidView, Error> {
    get(e, &DataKey::Bid(bid_id)).ok_or(Error::BidNotFound)
}

fn task_bids(e: &Env, task_id: u64) -> Vec<u64> {
    get(e, &DataKey::TaskBids(task_id)).unwrap_or(Vec::new(e))
}

fn task_board(e: &Env) -> Result<TaskBoardClient<'_>, Error> {
    Ok(TaskBoardClient::new(e, &admin::addr(e, &TASK_BOARD)?))
}

/// The bid the rule selects for `subtask` among a task's bids: every bid on
/// the subtask that was revealed (whatever became of it afterwards) competes.
fn rule_winner(rule: &SelectionRule, bids: &Vec<BidView>, subtask: u64) -> Result<u64, Error> {
    let mut best: Option<selection::Candidate> = None;
    for bid in bids.iter() {
        if bid.subtask_id != subtask {
            continue;
        }
        let revealed = matches!(
            bid.status,
            BidStatus::Revealed | BidStatus::Selected | BidStatus::Rejected
        );
        if let (true, Some(price), Some(eta_secs)) = (revealed, bid.price, bid.eta_secs) {
            let next = selection::Candidate {
                bid_id: bid.bid_id,
                price,
                eta_secs,
                reputation: bid.reputation_at_bid,
            };
            best = Some(selection::pick(rule, best, next)?);
        }
    }
    best.map(|c| c.bid_id).ok_or(Error::SubtaskNotCovered)
}

fn load_task_bids(e: &Env, task_id: u64) -> Result<Vec<BidView>, Error> {
    let mut out = Vec::new(e);
    for bid_id in task_bids(e, task_id).iter() {
        out.push_back(load_bid(e, bid_id)?);
    }
    Ok(out)
}

/// Highest price a bid on `subtask_id` may reveal.
fn price_cap(task: &Task, subtask_id: u64) -> Result<i128, Error> {
    let st = task
        .subtasks
        .get(subtask_id as u32)
        .ok_or(Error::InvalidSubtask)?;
    task.bounty
        .checked_mul(st.weight_bps as i128)
        .map(|v| v / BPS as i128)
        .ok_or(Error::InvalidPrice)
}

#[contractimpl]
impl BidRegistry {
    pub fn __constructor(
        e: Env,
        admin: Address,
        timelock_delay_secs: u64,
        task_board: Address,
        reputation_bridge: Address,
        max_bids_per_task: u32,
    ) {
        assert!(
            max_bids_per_task > 0 && max_bids_per_task <= 100,
            "invalid parameters"
        );
        admin::init(&e, &admin, &admin, timelock_delay_secs);
        admin::set_param(&e, &TASK_BOARD, &ParamValue::Addr(task_board));
        admin::set_param(&e, &BRIDGE, &ParamValue::Addr(reputation_bridge));
        admin::set_param(&e, &MAX_BIDS, &ParamValue::Num(max_bids_per_task as i128));
    }

    /// Commit a sealed bid. `subtask_id` may be `None` only for single-piece tasks.
    /// Locks the task's bid bond from the bidder.
    pub fn commit_bid(
        e: Env,
        bidder: Address,
        task_id: u64,
        subtask_id: Option<u64>,
        commitment: BytesN<32>,
    ) -> Result<u64, Error> {
        bidder.require_auth();
        let task = task_board(&e)?.get_task(&task_id);
        if task.status != TaskStatus::Open || e.ledger().timestamp() >= task.bid_closes_at {
            return Err(Error::BidWindowClosed);
        }
        let subtask_id = match subtask_id {
            Some(s) if (s as u32) < task.subtasks.len() && s <= u32::MAX as u64 => s,
            None if task.subtasks.len() == 1 => 0,
            _ => return Err(Error::InvalidSubtask),
        };
        // One bid per bidder per subtask: the id is a function of exactly
        // those three things, so a second bid lands on the same entry.
        let bid_id = derive_bid_id(&e, task_id, subtask_id, &bidder);
        if e.storage().persistent().has(&DataKey::Bid(bid_id)) {
            return Err(Error::DuplicateBid);
        }
        let mut ids = task_bids(&e, task_id);
        if ids.len() as i128 >= admin::num(&e, &MAX_BIDS) {
            return Err(Error::TooManyBids);
        }

        // Reputation is an input, and a gate only when the task opted in.
        let reputation = ReputationBridgeClient::new(&e, &admin::addr(&e, &BRIDGE)?).score(&bidder);
        if let Some(min) = task.min_reputation {
            if reputation < min {
                return Err(Error::ReputationTooLow);
            }
        }

        // Attested task: only bidders holding a valid execution attestation
        // for the workload may commit. Checked here only; the delivery gate
        // in the escrow protects the funds if it is revoked later (ADR-0002).
        let attested = match task.attestation.requirement() {
            Some(req) => {
                attested::latest_valid(&e, req, &bidder)?;
                true
            }
            None => false,
        };

        if task.bid_bond > 0 {
            token::Client::new(&e, &task.bounty_asset).transfer(
                &bidder,
                e.current_contract_address(),
                &task.bid_bond,
            );
        }

        let bid = BidView {
            bid_id,
            task_id,
            subtask_id,
            bidder: bidder.clone(),
            commitment: commitment.clone(),
            status: BidStatus::Committed,
            price: None,
            eta_secs: None,
            reputation_at_bid: reputation,
            committed_at: e.ledger().timestamp(),
            bond_held: task.bid_bond,
        };
        put(&e, &DataKey::Bid(bid_id), &bid);
        ids.push_back(bid_id);
        put(&e, &DataKey::TaskBids(task_id), &ids);
        bump_instance(&e);
        BidCommitted {
            task_id,
            bid_id,
            subtask_id,
            bidder,
            commitment,
            reputation_at_bid: reputation,
            bond: task.bid_bond,
            attested,
        }
        .publish(&e);
        Ok(bid_id)
    }

    /// Open a commitment. Only inside the reveal window
    /// `[bid_closes_at, reveal_closes_at)`; returns the bond.
    pub fn reveal_bid(
        e: Env,
        bidder: Address,
        bid_id: u64,
        price: i128,
        eta_secs: u64,
        salt: BytesN<32>,
    ) -> Result<(), Error> {
        bidder.require_auth();
        let mut bid = load_bid(&e, bid_id)?;
        if bid.bidder != bidder {
            return Err(Error::NotBidder);
        }
        if bid.status != BidStatus::Committed {
            return Err(Error::BidAlreadyRevealed);
        }
        let task = task_board(&e)?.get_task(&bid.task_id);
        let now = e.ledger().timestamp();
        if task.status == TaskStatus::Cancelled {
            return Err(Error::WrongStatus);
        }
        if now < task.bid_closes_at {
            return Err(Error::RevealNotOpen);
        }
        if now >= task.reveal_closes_at {
            return Err(Error::RevealClosed);
        }
        let expected = bid_commitment(
            &e,
            &e.current_contract_address(),
            bid.task_id,
            bid.subtask_id,
            &bidder,
            price,
            eta_secs,
            &salt,
        );
        if expected != bid.commitment {
            return Err(Error::CommitmentMismatch);
        }
        if price <= 0 || price > price_cap(&task, bid.subtask_id)? || eta_secs == 0 {
            return Err(Error::InvalidPrice);
        }

        let bond = bid.bond_held;
        bid.status = BidStatus::Revealed;
        bid.price = Some(price);
        bid.eta_secs = Some(eta_secs);
        bid.bond_held = 0;
        put(&e, &DataKey::Bid(bid_id), &bid);
        if bond > 0 {
            token::Client::new(&e, &task.bounty_asset).transfer(
                &e.current_contract_address(),
                &bidder,
                &bond,
            );
        }
        BidRevealed {
            task_id: bid.task_id,
            bid_id,
            bidder,
            price,
            eta_secs,
        }
        .publish(&e);
        Ok(())
    }

    /// Void every commitment of a task that was not revealed in time and
    /// forfeit its bond to the requester. If the task was cancelled the bonds
    /// are returned to the bidders instead. Permissionless. Returns how many
    /// bids were voided.
    pub fn sweep_unrevealed(e: Env, task_id: u64) -> Result<u32, Error> {
        let task = task_board(&e)?.get_task(&task_id);
        let cancelled = task.status == TaskStatus::Cancelled;
        if !cancelled && e.ledger().timestamp() < task.reveal_closes_at {
            return Err(Error::RevealWindowOpen);
        }
        let token = token::Client::new(&e, &task.bounty_asset);
        let mut voided = 0u32;
        for bid_id in task_bids(&e, task_id).iter() {
            let mut bid = load_bid(&e, bid_id)?;
            if bid.status != BidStatus::Committed {
                continue;
            }
            let bond = bid.bond_held;
            bid.status = BidStatus::Void;
            bid.bond_held = 0;
            put(&e, &DataKey::Bid(bid_id), &bid);
            let to = if cancelled {
                &bid.bidder
            } else {
                &task.requester
            };
            if bond > 0 {
                token.transfer(&e.current_contract_address(), to, &bond);
            }
            BidVoided {
                task_id,
                bid_id,
                bidder: bid.bidder.clone(),
                bond_forfeited: if cancelled { 0 } else { bond },
                bond_returned: if cancelled { bond } else { 0 },
            }
            .publish(&e);
            voided += 1;
        }
        Ok(voided)
    }

    /// TaskBoard only (called from `award`): check that `bid_ids` names
    /// exactly one revealed bid for every subtask of the task, mark those
    /// `Selected` and every other revealed bid `Rejected`. Returns the awards
    /// ordered by subtask.
    ///
    /// `rule` is the selection rule the task committed to when it was
    /// posted. For every rule but `Manual` the registry recomputes the rule
    /// over the task's revealed bids and fails with `RuleViolation` if a
    /// named bid is not the one the rule selects for its subtask.
    pub fn record_winners(
        e: Env,
        task_id: u64,
        bid_ids: Vec<u64>,
        subtask_count: u32,
        rule: SelectionRule,
    ) -> Result<Vec<Award>, Error> {
        admin::addr(&e, &TASK_BOARD)?.require_auth();
        if bid_ids.len() != subtask_count {
            return Err(Error::SubtaskNotCovered);
        }
        let mut awards: Vec<Award> = Vec::new(&e);
        for subtask in 0..subtask_count as u64 {
            let mut found: Option<Award> = None;
            for bid_id in bid_ids.iter() {
                let bid = load_bid(&e, bid_id)?;
                if bid.task_id != task_id {
                    return Err(Error::BidNotFound);
                }
                if bid.subtask_id != subtask {
                    continue;
                }
                if found.is_some() {
                    return Err(Error::SubtaskNotCovered);
                }
                match (bid.status, bid.price, bid.eta_secs) {
                    (BidStatus::Revealed, Some(price), Some(eta_secs)) => {
                        found = Some(Award {
                            subtask_id: subtask,
                            bid_id,
                            bidder: bid.bidder.clone(),
                            price,
                            eta_secs,
                        });
                    }
                    _ => return Err(Error::BidNotRevealed),
                }
            }
            awards.push_back(found.ok_or(Error::SubtaskNotCovered)?);
        }
        if rule != SelectionRule::Manual {
            let all = load_task_bids(&e, task_id)?;
            for award in awards.iter() {
                if rule_winner(&rule, &all, award.subtask_id)? != award.bid_id {
                    return Err(Error::RuleViolation);
                }
            }
        }

        let mut rejected = Vec::new(&e);
        for bid_id in task_bids(&e, task_id).iter() {
            let mut bid = load_bid(&e, bid_id)?;
            if bid.status != BidStatus::Revealed {
                continue;
            }
            if bid_ids.contains(bid_id) {
                bid.status = BidStatus::Selected;
            } else {
                bid.status = BidStatus::Rejected;
                rejected.push_back(bid_id);
            }
            put(&e, &DataKey::Bid(bid_id), &bid);
        }
        BidsSettled {
            task_id,
            selected: bid_ids,
            rejected,
        }
        .publish(&e);
        Ok(awards)
    }

    // ---------------------------------------------------------------- views

    /// Every bid on a task. Prices are `None` until revealed, which the
    /// contract only allows after the bid window has closed.
    pub fn bids_for_task(e: Env, task_id: u64) -> Vec<BidView> {
        let mut out = Vec::new(&e);
        for bid_id in task_bids(&e, task_id).iter() {
            if let Some(bid) = get::<_, BidView>(&e, &DataKey::Bid(bid_id)) {
                out.push_back(bid);
            }
        }
        out
    }

    /// The winning bid ids, ordered by subtask, that the task's committed
    /// selection rule picks from the bids revealed so far: what `award` will
    /// accept once the reveal window has closed, and what anyone can use to
    /// audit an award afterwards. Fails with `InvalidRule` for a `Manual`
    /// task (there is nothing to compute) and `SubtaskNotCovered` if a
    /// subtask has no revealed bid.
    pub fn rule_winners(e: Env, task_id: u64) -> Result<Vec<u64>, Error> {
        let task = task_board(&e)?.get_task(&task_id);
        if task.selection == SelectionRule::Manual {
            return Err(Error::InvalidRule);
        }
        let all = load_task_bids(&e, task_id)?;
        let mut out = Vec::new(&e);
        for subtask in 0..task.subtasks.len() as u64 {
            out.push_back(rule_winner(&task.selection, &all, subtask)?);
        }
        Ok(out)
    }

    /// The id a bid by `bidder` on `(task_id, subtask_id)` has, whether or
    /// not it exists yet. Ids depend on nothing else, so a bidder knows its
    /// bid id before committing and concurrent bidders never collide.
    pub fn bid_id(e: Env, task_id: u64, subtask_id: u64, bidder: Address) -> u64 {
        derive_bid_id(&e, task_id, subtask_id, &bidder)
    }

    pub fn get_bid(e: Env, bid_id: u64) -> Result<BidView, Error> {
        load_bid(&e, bid_id)
    }

    /// The commitment this registry expects for the given bid parameters.
    /// Pure helper so off-chain code can cross-check its own hashing.
    pub fn compute_commitment(
        e: Env,
        bidder: Address,
        task_id: u64,
        subtask_id: u64,
        price: i128,
        eta_secs: u64,
        salt: BytesN<32>,
    ) -> BytesN<32> {
        bid_commitment(
            &e,
            &e.current_contract_address(),
            task_id,
            subtask_id,
            &bidder,
            price,
            eta_secs,
            &salt,
        )
    }

    // ------------------------------------------------------ admin / params

    pub fn propose_param(e: Env, key: Symbol, value: ParamValue) -> Result<u64, Error> {
        let ok = match (&key, &value) {
            (k, ParamValue::Num(n)) if *k == MAX_BIDS => *n > 0 && *n <= 100,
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
