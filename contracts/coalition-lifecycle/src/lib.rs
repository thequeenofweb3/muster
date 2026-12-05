//! CoalitionLifecycle: the opt-in fast path.
//!
//! For small tasks whose members pre-agreed price and split off-chain, the
//! auction is pointless overhead. `fast_form_and_execute` posts the task,
//! records the awards and funds the escrow in a single transaction;
//! `fast_settle` confirms every submitted milestone and dissolves the
//! coalition in another. Between the two each member submits its milestone.
//! The whole coalition therefore spans a handful of ledgers instead of two
//! bid/reveal windows.
//!
//! The fast path adds no new trust: it only composes the public entrypoints
//! of TaskBoard and CoalitionEscrow, holds no funds, and the escrow's
//! auto-release and dispute paths apply to fast coalitions unchanged.
#![no_std]

use muster_common::{
    admin::{self, ParamValue, PendingParam},
    bump_instance,
    interfaces::{CoalitionEscrowClient, TaskBoardClient},
    split, CoalitionStatus, Error, MilestoneStatus, SplitMethod, BPS,
};
use soroban_sdk::{
    contract, contractevent, contractimpl, symbol_short, Address, BytesN, Env, Symbol, Vec,
};

pub const TASK_BOARD: Symbol = symbol_short!("taskboard");
pub const ESCROW: Symbol = symbol_short!("escrow");
/// Delivery ETA assumed for fast-path members.
pub const FAST_ETA: Symbol = symbol_short!("fast_eta");
/// Largest coalition the fast path will form.
pub const MAX_MEMBERS: Symbol = symbol_short!("max_mem");

#[contractevent]
pub struct FastFormed {
    #[topic]
    pub coalition_id: u64,
    #[topic]
    pub task_id: u64,
    pub requester: Address,
    pub ledger: u32,
}

#[contractevent]
pub struct FastSettled {
    #[topic]
    pub coalition_id: u64,
    pub confirmed: u32,
    pub dissolved: bool,
    pub ledger: u32,
}

#[contract]
pub struct CoalitionLifecycle;

#[contractimpl]
impl CoalitionLifecycle {
    pub fn __constructor(
        e: Env,
        admin: Address,
        timelock_delay_secs: u64,
        task_board: Address,
        escrow: Address,
        fast_eta_secs: u64,
        max_members: u32,
    ) {
        assert!(fast_eta_secs > 0 && max_members > 0, "invalid parameters");
        admin::init(&e, &admin, &admin, timelock_delay_secs);
        admin::set_param(&e, &TASK_BOARD, &ParamValue::Addr(task_board));
        admin::set_param(&e, &ESCROW, &ParamValue::Addr(escrow));
        admin::set_param(&e, &FAST_ETA, &ParamValue::Num(fast_eta_secs as i128));
        admin::set_param(&e, &MAX_MEMBERS, &ParamValue::Num(max_members as i128));
    }

    /// Form and fund a coalition in one transaction.
    ///
    /// `members` is `(agent, price, share_bps)` per subtask. The bounty is the
    /// sum of the prices. The split method recorded on the escrow is inferred
    /// from the shares: proportional-to-price, flat, or otherwise an explicit
    /// precommitted split whose commitment is `spec_hash` (the agreement the
    /// parties signed off-chain).
    ///
    /// Returns the coalition id.
    pub fn fast_form_and_execute(
        e: Env,
        requester: Address,
        spec_hash: BytesN<32>,
        members: Vec<(Address, i128, u32)>,
        bounty_asset: Address,
    ) -> Result<u64, Error> {
        requester.require_auth();
        let n = members.len();
        if n == 0 || n as i128 > admin::num(&e, &MAX_MEMBERS) {
            return Err(Error::MembersMismatch);
        }
        let mut priced: Vec<(Address, i128)> = Vec::new(&e);
        let mut shares: Vec<(Address, u32)> = Vec::new(&e);
        let mut prices: Vec<i128> = Vec::new(&e);
        let mut bps: Vec<u32> = Vec::new(&e);
        let mut sum: u32 = 0;
        for (agent, price, share) in members.iter() {
            if share == 0 || share > BPS {
                return Err(Error::SharesNotTenThousand);
            }
            sum += share;
            priced.push_back((agent.clone(), price));
            shares.push_back((agent, share));
            prices.push_back(price);
            bps.push_back(share);
        }
        if sum != BPS {
            return Err(Error::SharesNotTenThousand);
        }
        let split_method = if bps == split::proportional_bps(&e, &prices)? {
            SplitMethod::ProportionalToBid
        } else if bps == split::flat_bps(&e, n) {
            SplitMethod::Flat
        } else {
            SplitMethod::ShapleyPrecommit(spec_hash.clone())
        };

        let board = TaskBoardClient::new(&e, &admin::addr(&e, &TASK_BOARD)?);
        let escrow = CoalitionEscrowClient::new(&e, &admin::addr(&e, &ESCROW)?);
        let task_id = board.post_fast(
            &requester,
            &spec_hash,
            &bounty_asset,
            &priced,
            &(admin::num(&e, &FAST_ETA) as u64),
        );
        let coalition_id = escrow.fund(&requester, &task_id, &shares, &split_method);
        bump_instance(&e);
        FastFormed {
            coalition_id,
            task_id,
            requester,
            ledger: e.ledger().sequence(),
        }
        .publish(&e);
        Ok(coalition_id)
    }

    /// Confirm every submitted milestone of a coalition and, if that settles
    /// it, dissolve it. Returns the number of milestones confirmed.
    pub fn fast_settle(e: Env, requester: Address, coalition_id: u64) -> Result<u32, Error> {
        requester.require_auth();
        let escrow = CoalitionEscrowClient::new(&e, &admin::addr(&e, &ESCROW)?);
        let coalition = escrow.get_coalition(&coalition_id);
        if coalition.requester != requester {
            return Err(Error::NotRequester);
        }
        let mut confirmed = 0u32;
        for m in coalition.members.iter() {
            if m.status == MilestoneStatus::Submitted {
                escrow.confirm_milestone(&requester, &coalition_id, &m.subtask_id);
                confirmed += 1;
            }
        }
        let dissolved = escrow.get_coalition(&coalition_id).status == CoalitionStatus::Complete;
        if dissolved {
            escrow.dissolve(&requester, &coalition_id);
        }
        FastSettled {
            coalition_id,
            confirmed,
            dissolved,
            ledger: e.ledger().sequence(),
        }
        .publish(&e);
        Ok(confirmed)
    }

    // ------------------------------------------------------ admin / params

    pub fn propose_param(e: Env, key: Symbol, value: ParamValue) -> Result<u64, Error> {
        let ok = match (&key, &value) {
            (k, ParamValue::Num(n)) if *k == FAST_ETA => *n > 0,
            (k, ParamValue::Num(n)) if *k == MAX_MEMBERS => *n > 0 && *n <= 16,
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
