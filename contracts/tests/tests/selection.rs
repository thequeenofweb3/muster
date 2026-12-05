//! The selection rule a task commits to is enforced at `award`.
//!
//! `contracts/tests/vectors/selection.json` is produced by the TypeScript
//! engine (packages/engine) and asserted there too, so the first test pins
//! the contract's comparator to the engine's, tie-breaks included.
use core::cmp::Ordering;
use muster_common::{
    selection::{self, Candidate, MAX_WEIGHTED_BOUNTY},
    BidStatus, Error, SelectionRule, TaskStatus,
};
use muster_tests::{assert_err, World, UNIT};
use serde::Deserialize;
use soroban_sdk::vec;

#[derive(Deserialize)]
struct VectorFile {
    max_weighted_bounty: String,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    rule: String,
    weight_hundredths: u32,
    candidates: Vec<RawCandidate>,
    ranking: Vec<String>,
}

#[derive(Deserialize)]
struct RawCandidate {
    bid_id: String,
    price: String,
    eta_secs: u64,
    reputation: u32,
}

fn vectors() -> VectorFile {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/vectors/selection.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("vector file"))
        .expect("valid vectors")
}

#[test]
fn comparator_matches_the_engine_vectors() {
    let file = vectors();
    assert_eq!(file.max_weighted_bounty, MAX_WEIGHTED_BOUNTY.to_string());
    assert!(file.cases.len() >= 40);
    for case in &file.cases {
        let rule = match case.rule.as_str() {
            "price_only" => SelectionRule::PriceOnly,
            "price_reputation_weighted" => {
                SelectionRule::PriceReputationWeighted(case.weight_hundredths)
            }
            other => panic!("unknown rule {other}"),
        };
        let mut candidates: Vec<Candidate> = case
            .candidates
            .iter()
            .map(|c| Candidate {
                bid_id: c.bid_id.parse().unwrap(),
                price: c.price.parse().unwrap(),
                eta_secs: c.eta_secs,
                reputation: c.reputation,
            })
            .collect();

        // The winner as the registry computes it: a fold in arrival order...
        let mut best = None;
        for c in &candidates {
            best = Some(selection::pick(&rule, best, *c).unwrap());
        }
        assert_eq!(
            best.unwrap().bid_id.to_string(),
            case.ranking[0],
            "winner of {}",
            case.name
        );
        // ...and in reverse arrival order: the order is total, so the fold
        // cannot depend on the order bids were committed in.
        let mut best = None;
        for c in candidates.iter().rev() {
            best = Some(selection::pick(&rule, best, *c).unwrap());
        }
        assert_eq!(
            best.unwrap().bid_id.to_string(),
            case.ranking[0],
            "reversed winner of {}",
            case.name
        );

        candidates.sort_by(|a, b| selection::compare(&rule, a, b).unwrap());
        let ranking: Vec<String> = candidates.iter().map(|c| c.bid_id.to_string()).collect();
        assert_eq!(ranking, case.ranking, "ranking of {}", case.name);
        for pair in candidates.windows(2) {
            assert_eq!(
                selection::compare(&rule, &pair[0], &pair[1]).unwrap(),
                Ordering::Less,
                "strict order in {}",
                case.name
            );
        }
    }
}

#[test]
fn award_must_follow_the_committed_price_only_rule() {
    let w = World::new();
    let task = w.post_ruled(
        1_000 * UNIT,
        &[("scrape", 4_000), ("format", 6_000)],
        SelectionRule::PriceOnly,
    );
    assert_eq!(w.board.get_task(&task).selection, SelectionRule::PriceOnly);
    let (cheap, dear, crony, solo, ghost) = (
        w.agent(10),
        w.agent(10),
        w.agent(10),
        w.agent(10),
        w.agent(10),
    );
    let b_cheap = w.commit(&cheap, task, 0, 90 * UNIT, 60);
    let b_dear = w.commit(&dear, task, 0, 100 * UNIT, 60);
    let b_crony = w.commit(&crony, task, 0, 399 * UNIT, 60);
    let b_solo = w.commit(&solo, task, 1, 50 * UNIT, 60);
    // Cheaper than everyone, but never revealed: it does not compete.
    let b_ghost = w.commit(&ghost, task, 0, UNIT, 60);
    w.close(task);
    for b in [&b_cheap, &b_dear, &b_crony, &b_solo] {
        w.reveal(b);
    }
    // Before the reveal window closes the rule's answer is already public.
    assert_eq!(
        w.registry.rule_winners(&task),
        vec![&w.e, b_cheap.bid_id, b_solo.bid_id]
    );
    w.end_reveal();

    // The requester tries to hand "scrape" to anyone but the rule's winner.
    for cheat in [&b_dear, &b_crony] {
        assert_err!(
            w.board.try_award(
                &w.requester,
                &task,
                &vec![&w.e, cheat.bid_id, b_solo.bid_id]
            ),
            Error::RuleViolation
        );
    }
    // An unrevealed bid cannot be awarded under any rule.
    assert_err!(
        w.board.try_award(
            &w.requester,
            &task,
            &vec![&w.e, b_ghost.bid_id, b_solo.bid_id]
        ),
        Error::BidNotRevealed
    );
    // A rejected award changes nothing.
    assert_eq!(w.board.get_task(&task).status, TaskStatus::BiddingClosed);
    assert_eq!(
        w.registry.get_bid(&b_dear.bid_id).status,
        BidStatus::Revealed
    );

    w.board.award(
        &w.requester,
        &task,
        &vec![&w.e, b_cheap.bid_id, b_solo.bid_id],
    );
    let t = w.board.get_task(&task);
    assert_eq!(t.status, TaskStatus::Awarded);
    assert_eq!(t.awarded_amount, 140 * UNIT);
    assert_eq!(
        w.registry.get_bid(&b_crony.bid_id).status,
        BidStatus::Rejected
    );
    // The award stays auditable: the rule gives the same answer afterwards.
    assert_eq!(
        w.registry.rule_winners(&task),
        vec![&w.e, b_cheap.bid_id, b_solo.bid_id]
    );
}

#[test]
fn weighted_rule_uses_the_native_reputation_recorded_when_the_bid_was_committed() {
    let w = World::new();
    let (veteran, newcomer) = (w.agent(10), w.agent(10));
    w.reputation(&veteran, 1);
    assert_eq!(w.bridge.score(&veteran), 20);

    let rule = SelectionRule::PriceReputationWeighted(100);
    let task = w.post_ruled(1_000 * UNIT, &[("main", 10_000)], rule);
    let b_vet = w.commit(&veteran, task, 0, 100 * UNIT, 60);
    let b_new = w.commit(&newcomer, task, 0, 88 * UNIT, 60);
    assert_eq!(w.registry.get_bid(&b_vet.bid_id).reputation_at_bid, 20);
    // Reputation earned after committing is not an input: the newcomer
    // cannot buy the award by farming attestations during the auction.
    w.reputation(&newcomer, 5);
    assert_eq!(w.bridge.score(&newcomer), 100);
    w.close(task);
    w.reveal(&b_vet);
    w.reveal(&b_new);
    w.end_reveal();

    // 100 / 1.2 = 83.33 < 88 / 1.0: the veteran wins although it bid more.
    assert_err!(
        w.board
            .try_award(&w.requester, &task, &vec![&w.e, b_new.bid_id]),
        Error::RuleViolation
    );
    w.board
        .award(&w.requester, &task, &vec![&w.e, b_vet.bid_id]);

    // The same bids under price_only select the newcomer, and only it.
    let task = w.post_ruled(1_000 * UNIT, &[("main", 10_000)], SelectionRule::PriceOnly);
    let b_vet = w.commit(&veteran, task, 0, 100 * UNIT, 60);
    let b_new = w.commit(&newcomer, task, 0, 88 * UNIT, 60);
    w.close(task);
    w.reveal(&b_vet);
    w.reveal(&b_new);
    w.end_reveal();
    assert_err!(
        w.board
            .try_award(&w.requester, &task, &vec![&w.e, b_vet.bid_id]),
        Error::RuleViolation
    );
    w.board
        .award(&w.requester, &task, &vec![&w.e, b_new.bid_id]);
}

#[test]
fn ties_break_on_eta_then_on_the_lower_bid_id() {
    let w = World::new();
    let task = w.post_ruled(
        1_000 * UNIT,
        &[("a", 5_000), ("b", 5_000)],
        SelectionRule::PriceReputationWeighted(250),
    );
    let (p, q, r, s) = (w.agent(10), w.agent(10), w.agent(10), w.agent(10));
    // Subtask 0: same price and reputation, different ETA.
    let slow = w.commit(&p, task, 0, 70 * UNIT, 90);
    let fast = w.commit(&q, task, 0, 70 * UNIT, 30);
    // Subtask 1: identical in every respect but the (address-derived) id.
    let x = w.commit(&r, task, 1, 40 * UNIT, 60);
    let y = w.commit(&s, task, 1, 40 * UNIT, 60);
    w.close(task);
    for b in [&slow, &fast, &x, &y] {
        w.reveal(b);
    }
    w.end_reveal();
    let (low, high) = if x.bid_id < y.bid_id {
        (&x, &y)
    } else {
        (&y, &x)
    };
    assert_err!(
        w.board
            .try_award(&w.requester, &task, &vec![&w.e, slow.bid_id, low.bid_id]),
        Error::RuleViolation
    );
    assert_err!(
        w.board
            .try_award(&w.requester, &task, &vec![&w.e, fast.bid_id, high.bid_id]),
        Error::RuleViolation
    );
    w.board
        .award(&w.requester, &task, &vec![&w.e, fast.bid_id, low.bid_id]);
}

#[test]
fn manual_tasks_are_labelled_and_unverified_and_rules_are_validated_at_posting() {
    let w = World::new();
    // The two PRD entrypoints post manual tasks; so does the fast path.
    let task = w.post(1_000 * UNIT, &[("main", 10_000)], None);
    assert_eq!(w.board.get_task(&task).selection, SelectionRule::Manual);
    let (a, b) = (w.agent(10), w.agent(10));
    let cheap = w.commit(&a, task, 0, 10 * UNIT, 60);
    let dear = w.commit(&b, task, 0, 900 * UNIT, 60);
    w.close(task);
    w.reveal(&cheap);
    w.reveal(&dear);
    w.end_reveal();
    assert_err!(w.registry.try_rule_winners(&task), Error::InvalidRule);
    // Nothing constrains the requester's pick: that is what "manual" means.
    w.board.award(&w.requester, &task, &vec![&w.e, dear.bid_id]);

    let h = w.hash(1);
    let none = soroban_sdk::Vec::new(&w.e);
    assert_err!(
        w.board.try_post_task_ruled(
            &w.requester,
            &h,
            &UNIT,
            &w.asset,
            &300,
            &None,
            &none,
            &SelectionRule::PriceReputationWeighted(10_001)
        ),
        Error::InvalidRule
    );
    assert_err!(
        w.board.try_post_task_ruled(
            &w.requester,
            &h,
            &(MAX_WEIGHTED_BOUNTY + 1),
            &w.asset,
            &300,
            &None,
            &none,
            &SelectionRule::PriceReputationWeighted(100)
        ),
        Error::InvalidRule
    );
    // The cap exists only where the weighted product needs it.
    let big = w.board.post_task_ruled(
        &w.requester,
        &h,
        &(MAX_WEIGHTED_BOUNTY + 1),
        &w.asset,
        &300,
        &None,
        &none,
        &SelectionRule::PriceOnly,
    );
    let t = w.board.get_task(&big);
    assert_eq!(
        (t.subtasks.len(), t.selection),
        (1, SelectionRule::PriceOnly)
    );
    let max = w.board.post_task_ruled(
        &w.requester,
        &h,
        &MAX_WEIGHTED_BOUNTY,
        &w.asset,
        &300,
        &None,
        &none,
        &SelectionRule::PriceReputationWeighted(10_000),
    );
    assert_eq!(
        w.board.get_task(&max).selection,
        SelectionRule::PriceReputationWeighted(10_000)
    );
}

#[test]
fn a_committed_rule_cannot_be_dodged_by_calling_the_registry_directly() {
    let w = World::new();
    let task = w.post_ruled(100 * UNIT, &[("main", 10_000)], SelectionRule::PriceOnly);
    let (a, b) = (w.agent(10), w.agent(10));
    let cheap = w.commit(&a, task, 0, 10 * UNIT, 60);
    let dear = w.commit(&b, task, 0, 90 * UNIT, 60);
    w.close(task);
    w.reveal(&cheap);
    w.reveal(&dear);
    w.end_reveal();
    // Only the TaskBoard may record winners, and it always passes the rule
    // stored on the task: the requester cannot substitute `Manual`.
    w.e.set_auths(&[]);
    assert!(w
        .registry
        .try_record_winners(&task, &vec![&w.e, dear.bid_id], &1, &SelectionRule::Manual)
        .is_err());
    assert_eq!(w.registry.get_bid(&dear.bid_id).status, BidStatus::Revealed);
}
