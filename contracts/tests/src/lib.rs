//! Test harness for the Muster contracts: deploys and wires all five
//! contracts plus a Stellar Asset Contract into one `Env`, and offers the
//! helpers the integration tests in `tests/` share.

pub mod attest;
pub mod mock8004;

use muster_bid_registry::{BidRegistry, BidRegistryClient};
use muster_coalition_escrow::{CoalitionEscrow, CoalitionEscrowClient};
use muster_coalition_lifecycle::{CoalitionLifecycle, CoalitionLifecycleClient};
use muster_common::{commitment::bid_commitment, split, SelectionRule, SplitMethod, Subtask};
use muster_reputation_bridge::{ReputationBridge, ReputationBridgeClient};
use muster_task_board::{TaskBoard, TaskBoardClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token, vec, Address, BytesN, Env, String, Vec,
};

/// One whole token (the SAC uses 7 decimals).
pub const UNIT: i128 = 10_000_000;

pub const TIMELOCK: u64 = 3_600;
pub const REVEAL_SECS: u64 = 600;
pub const BID_BOND: i128 = UNIT / 2;
pub const MIN_WINDOW: u64 = 60;
pub const BID_WINDOW: u64 = 300;
pub const AUTO_SECS: u64 = 1_000;
pub const DISPUTE_SECS: u64 = 2_000;
pub const BOND_BPS: u32 = 1_000;
pub const GRACE_SECS: u64 = 100;
pub const FAST_ETA: u64 = 120;
pub const ACCEPT_SECS: u64 = 500;

pub struct World<'a> {
    pub e: Env,
    pub admin: Address,
    pub pauser: Address,
    pub arbiter: Address,
    pub requester: Address,
    pub asset: Address,
    pub token: token::Client<'a>,
    pub mint: token::StellarAssetClient<'a>,
    pub board: TaskBoardClient<'a>,
    pub registry: BidRegistryClient<'a>,
    pub escrow: CoalitionEscrowClient<'a>,
    pub lifecycle: CoalitionLifecycleClient<'a>,
    pub bridge: ReputationBridgeClient<'a>,
}

pub struct Options {
    pub validation_registry: Option<Address>,
    pub identity_registry: Option<Address>,
}

impl<'a> World<'a> {
    pub fn new() -> Self {
        let e = Env::default();
        Self::with(e, |_| Options {
            validation_registry: None,
            identity_registry: None,
        })
    }

    pub fn with(e: Env, options: impl FnOnce(&Env) -> Options) -> Self {
        e.mock_all_auths();
        e.ledger().with_mut(|l| {
            l.timestamp = 1_800_000_000;
            l.sequence_number = 1_000;
        });
        let opts = options(&e);
        let admin = Address::generate(&e);
        let pauser = Address::generate(&e);
        let arbiter = Address::generate(&e);
        let requester = Address::generate(&e);

        let sac = e.register_stellar_asset_contract_v2(Address::generate(&e));
        let asset = sac.address();
        let token = token::Client::new(&e, &asset);
        let mint = token::StellarAssetClient::new(&e, &asset);

        let board_id = e.register(
            TaskBoard,
            (&admin, &pauser, TIMELOCK, REVEAL_SECS, BID_BOND, MIN_WINDOW),
        );
        let bridge_id = e.register(
            ReputationBridge,
            (
                &admin,
                TIMELOCK,
                opts.validation_registry,
                opts.identity_registry,
            ),
        );
        let registry_id = e.register(
            BidRegistry,
            (&admin, TIMELOCK, &board_id, &bridge_id, 50u32),
        );
        let escrow_id = e.register(
            CoalitionEscrow,
            (
                &admin,
                &pauser,
                TIMELOCK,
                &board_id,
                &bridge_id,
                &arbiter,
                AUTO_SECS,
                DISPUTE_SECS,
                BOND_BPS,
                GRACE_SECS,
                ACCEPT_SECS,
            ),
        );
        let lifecycle_id = e.register(
            CoalitionLifecycle,
            (&admin, TIMELOCK, &board_id, &escrow_id, FAST_ETA, 8u32),
        );

        let board = TaskBoardClient::new(&e, &board_id);
        let bridge = ReputationBridgeClient::new(&e, &bridge_id);
        board.wire(&registry_id, &escrow_id, &lifecycle_id);
        bridge.wire(&vec![&e, escrow_id.clone()]);

        mint.mint(&requester, &(100_000 * UNIT));

        World {
            registry: BidRegistryClient::new(&e, &registry_id),
            escrow: CoalitionEscrowClient::new(&e, &escrow_id),
            lifecycle: CoalitionLifecycleClient::new(&e, &lifecycle_id),
            board,
            bridge,
            token,
            mint,
            asset,
            admin,
            pauser,
            arbiter,
            requester,
            e,
        }
    }

    pub fn now(&self) -> u64 {
        self.e.ledger().timestamp()
    }

    /// Move ledger time forward (roughly one ledger per five seconds).
    pub fn advance(&self, secs: u64) {
        self.e.ledger().with_mut(|l| {
            l.timestamp += secs;
            l.sequence_number += (secs / 5).max(1) as u32;
        });
    }

    /// A fresh account holding `units` whole tokens.
    pub fn agent(&self, units: i128) -> Address {
        let a = Address::generate(&self.e);
        if units > 0 {
            self.mint.mint(&a, &(units * UNIT));
        }
        a
    }

    pub fn hash(&self, seed: u8) -> BytesN<32> {
        BytesN::from_array(&self.e, &[seed; 32])
    }

    pub fn subtasks(&self, parts: &[(&str, u32)]) -> Vec<Subtask> {
        let mut v = Vec::new(&self.e);
        for (i, (label, weight_bps)) in parts.iter().enumerate() {
            v.push_back(Subtask {
                label: String::from_str(&self.e, label),
                spec_hash: self.hash(100 + i as u8),
                weight_bps: *weight_bps,
            });
        }
        v
    }

    /// Post a decomposed task with the default bid window.
    pub fn post(&self, bounty: i128, parts: &[(&str, u32)], min_reputation: Option<u32>) -> u64 {
        self.board.post_task_decomposed(
            &self.requester,
            &self.hash(1),
            &bounty,
            &self.asset,
            &BID_WINDOW,
            &min_reputation,
            &self.subtasks(parts),
        )
    }

    /// Post a decomposed task that commits to a selection rule.
    pub fn post_ruled(&self, bounty: i128, parts: &[(&str, u32)], rule: SelectionRule) -> u64 {
        self.board.post_task_ruled(
            &self.requester,
            &self.hash(1),
            &bounty,
            &self.asset,
            &BID_WINDOW,
            &None,
            &self.subtasks(parts),
            &rule,
        )
    }

    /// Give `agent` a native reputation score by attesting `delivered`
    /// successful coalitions for it (20 points each, capped at 100).
    pub fn reputation(&self, agent: &Address, delivered: u32) {
        for i in 0..delivered {
            self.bridge.attest(
                &self.escrow.address,
                &(9_000 + i as u64),
                agent,
                &muster_common::Outcome::Delivered,
            );
        }
    }

    pub fn commitment(
        &self,
        bidder: &Address,
        task_id: u64,
        subtask_id: u64,
        price: i128,
        eta: u64,
        salt: &BytesN<32>,
    ) -> BytesN<32> {
        bid_commitment(
            &self.e,
            &self.registry.address,
            task_id,
            subtask_id,
            bidder,
            price,
            eta,
            salt,
        )
    }

    /// Commit a well-formed bid. Returns `(bid_id, salt)`.
    pub fn commit(
        &self,
        bidder: &Address,
        task_id: u64,
        subtask_id: u64,
        price: i128,
        eta: u64,
    ) -> SealedBid {
        let salt = self.hash((price % 251) as u8 ^ (subtask_id as u8).wrapping_mul(31) ^ 0x5a);
        let c = self.commitment(bidder, task_id, subtask_id, price, eta, &salt);
        let bid_id = self
            .registry
            .commit_bid(bidder, &task_id, &Some(subtask_id), &c);
        SealedBid {
            bid_id,
            bidder: bidder.clone(),
            price,
            eta,
            salt,
        }
    }

    pub fn reveal(&self, b: &SealedBid) {
        self.registry
            .reveal_bid(&b.bidder, &b.bid_id, &b.price, &b.eta, &b.salt);
    }

    /// Close the bid window (time + call) so reveals can begin.
    pub fn close(&self, task_id: u64) {
        self.advance(BID_WINDOW);
        self.board.close_bidding(&task_id);
    }

    /// Let the reveal window elapse.
    pub fn end_reveal(&self) {
        self.advance(REVEAL_SECS);
    }

    /// Post a three-piece task (scrape/reason/format), run a full sealed
    /// auction with one bidder per piece at the given prices, award it and
    /// return everything needed to fund.
    pub fn awarded_task(&self, prices: [i128; 3]) -> Awarded {
        let bounty = 1_000 * UNIT;
        let task_id = self.post(
            bounty,
            &[("scrape", 3_000), ("reason", 5_000), ("format", 2_000)],
            None,
        );
        let agents = [self.agent(10), self.agent(10), self.agent(10)];
        let bids: std::vec::Vec<SealedBid> = (0..3)
            .map(|i| self.commit(&agents[i], task_id, i as u64, prices[i], 60))
            .collect();
        self.close(task_id);
        for b in &bids {
            self.reveal(b);
        }
        self.end_reveal();
        let ids = vec![&self.e, bids[0].bid_id, bids[1].bid_id, bids[2].bid_id];
        self.board.award(&self.requester, &task_id, &ids);
        Awarded {
            task_id,
            agents,
            prices,
        }
    }

    /// Fund `a` with a proportional-to-bid split. Returns the coalition id.
    pub fn fund_proportional(&self, a: &Awarded) -> u64 {
        let prices = vec![&self.e, a.prices[0], a.prices[1], a.prices[2]];
        let bps = split::proportional_bps(&self.e, &prices).unwrap();
        self.escrow.fund(
            &self.requester,
            &a.task_id,
            &self.members(
                a,
                [
                    bps.get_unchecked(0),
                    bps.get_unchecked(1),
                    bps.get_unchecked(2),
                ],
            ),
            &SplitMethod::ProportionalToBid,
        )
    }

    pub fn members(&self, a: &Awarded, bps: [u32; 3]) -> Vec<(Address, u32)> {
        vec![
            &self.e,
            (a.agents[0].clone(), bps[0]),
            (a.agents[1].clone(), bps[1]),
            (a.agents[2].clone(), bps[2]),
        ]
    }

    /// A funded three-member coalition with bids of 200 / 500 / 100 tokens.
    pub fn coalition(&self) -> (Awarded, u64) {
        let a = self.awarded_task([200 * UNIT, 500 * UNIT, 100 * UNIT]);
        let id = self.fund_proportional(&a);
        (a, id)
    }

    /// Have every member that was committed less than it bid accept its
    /// amount, forming the coalition. Returns how many had to.
    pub fn accept_all(&self, coalition_id: u64) -> u32 {
        let mut n = 0;
        for m in self.escrow.get_coalition(&coalition_id).members.iter() {
            if !m.accepted {
                self.escrow
                    .accept_split(&m.agent, &coalition_id, &m.subtask_id, &m.amount);
                n += 1;
            }
        }
        n
    }

    pub fn balance(&self, who: &Address) -> i128 {
        self.token.balance(who)
    }

    pub fn escrow_balance(&self) -> i128 {
        self.token.balance(&self.escrow.address)
    }
}

impl<'a> Default for World<'a> {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Clone)]
pub struct SealedBid {
    pub bid_id: u64,
    pub bidder: Address,
    pub price: i128,
    pub eta: u64,
    pub salt: BytesN<32>,
}

pub struct Awarded {
    pub task_id: u64,
    pub agents: [Address; 3],
    pub prices: [i128; 3],
}

/// Assert that a `try_` client call failed with a specific Muster error.
#[macro_export]
macro_rules! assert_err {
    ($call:expr, $err:expr) => {{
        match $call {
            Err(Ok(e)) => assert_eq!(e, $err.into(), "wrong error"),
            Err(Err(e)) => panic!("expected {:?}, got invoke error {:?}", $err, e),
            Ok(_) => panic!("expected {:?}, but the call succeeded", $err),
        }
    }};
}
