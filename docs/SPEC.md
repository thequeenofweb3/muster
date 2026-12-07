<!-- SPDX-License-Identifier: Apache-2.0 -->
# Muster specification

What the contracts do, who may call what, and what they enforce. Byte formats and
arithmetic are in [PROTOCOL.md](PROTOCOL.md); the components around the contracts are in
[ARCHITECTURE.md](ARCHITECTURE.md); what can go wrong is in [THREAT-MODEL.md](THREAT-MODEL.md)
and [RISKS.md](RISKS.md).

## 1. Roles

| Role | Who | Can |
|---|---|---|
| Requester | any account | post a task with a bounty ceiling, award, fund a coalition, confirm or dispute milestones, cancel before the award |
| Agent (bidder, member) | any account | commit and reveal sealed bids, accept or decline a split below its bid, submit milestones, auto-release its own payment when the requester goes silent |
| Arbiter | one address per deployment, snapshotted into each coalition; a 2-of-3 account in the reference deployment | rule on an open dispute: `ForMember`, `ForRequester` or `Split(bps)`, over the disputed share and its bond only |
| Admin | a 2-of-3 account in the reference deployment, master weight 0 | queue a parameter change (`propose_param`), which anyone may apply after the timelock; register attestation workloads and code measurements on the verifier |
| Pauser | a 1-of-2 account in the reference deployment | flip the pause flag, which blocks new tasks and fundings and nothing else; revoke a code measurement on the verifier |
| Anyone | any account, no stake needed | the permissionless calls: `close_bidding`, `sweep_unrevealed`, `abort_unformed`, `expire_dispute`, `apply_param`, `auto_release` |

The same three role accounts govern Muster's contracts and the attestation verifier
(`pnpm deploy:testnet`).

## 2. Job lifecycle

A task moves through:

```
open ──close_bidding──▶ bidding_closed ──award──▶ awarded ──fund (formed)──▶ executing ⇄ disputed ──▶ complete
  │                                        │  ▲
  └──────────── cancel ────────────────────┘  └── coalition aborted (split declined or not accepted in time)
cancelled
```

A coalition, the funded execution of one awarded task, moves through:

```
Forming ──last below-bid member accepts──▶ Funded ──dissolve──▶ Dissolved
   └──decline_split / abort_unformed──▶ Aborted (whole deposit back to the requester)
```

A coalition is created `Funded` directly when every member's committed amount is at least
its bid. Each member's milestone moves:

```
Pending ──submit──▶ Submitted ──confirm / auto_release──▶ Paid
   │                    └──dispute──▶ Disputed ──resolve / expire──▶ Paid | Refunded | Submitted
   └──(deadline passed) dispute for non-delivery──▶ Disputed
```

The mapping of these states onto ERC-8183 is in [ERC-8183.md](ERC-8183.md).

## 3. Contracts

| Contract | What it does | Holds funds |
|---|---|---|
| `TaskBoard` | `post_task`, `post_task_decomposed` (named subtasks), `post_task_ruled` (commits the task to a selection rule), `close_bidding`, `award` (checked against the committed rule), `cancel`; status machine `open → bidding_closed → awarded → executing ⇄ disputed → complete`, or `cancelled` | no |
| `BidRegistry` | `commit_bid` (locks a bond), `reveal_bid` (returns it), `sweep_unrevealed` (forfeits the bonds of unrevealed bids to the requester), `record_winners` (recomputes the committed rule and rejects any other winners), `rule_winners` (view: what the rule selects), `bids_for_task` | bid bonds only |
| `CoalitionEscrow` | `fund` with a committed split (`Flat`, `ProportionalToBid`, `ShapleyPrecommit(hash)`), `accept_split` / `decline_split` / permissionless `abort_unformed` (explicit consent of members committed to less than they bid), `submit_milestone` / `submit_with_evidence`, `confirm_milestone`, permissionless `auto_release`, bonded `dispute`, `resolve_dispute` (arbiter), permissionless `expire_dispute`, `dissolve` | the bounty, per coalition |
| `CoalitionLifecycle` | `fast_form_and_execute` (post + award + fund in one transaction), `fast_settle` (confirm all + dissolve in one transaction) | no |
| `ReputationBridge` | `attest` (escrow only), native attestation log and score, optional mirror into Stellar 8004, `link_identity`, `request_hash` | no |
| `AttestationVerifier` (from Umbra) | workload and measurement registry with a timelock, `verify` of signed execution quotes, revocation by the pauser, `latest_valid(workload, subject)` for other contracts | no |
| `CreditPool`, `SignalSettlement` (examples) | Umbra's two downstream examples of gating on the verifier, deployed with `MUSTER_DEPLOY_EXAMPLES=1` | the pool holds testnet XLM |

Conventions shared by the five Muster contracts (`contracts/common/src/admin.rs`); the verifier follows the same pattern for its own registry:

- `require_auth` on every user action. The only entrypoints that need no key are the ones the PRD
  makes permissionless, plus the refund of a coalition that never formed: `close_bidding`,
  `sweep_unrevealed`, `expire_dispute`, `abort_unformed`, `apply_param` (`auto_release` takes a
  caller that authorises itself, but any account may be that caller).
- Every tunable, including the admin, pauser, arbiter and the timelock delay itself, is a named
  parameter. `propose_param` (admin) queues a change; `apply_param` works only after the timelock
  delay. Parameters are snapshotted into each task / coalition, so a change never alters one that
  is in flight. Sibling contract addresses are wired once and are immutable.
- The pauser can flip one flag, read only by the task-posting entrypoints, `post_fast` and
  `fund`. Nothing that releases or refunds escrowed funds consults it, and neither does
  `accept_split`.
- A role is an `Address`, so it can be a multisig account. `pnpm deploy:testnet` makes the admin
  and the arbiter 2-of-3 accounts and the pauser a 1-of-2 account; see
  [ARCHITECTURE.md](ARCHITECTURE.md#multisig-roles).

## 4. What is paid, and how it is split

**What "the bounty" is at funding.** `post_task` announces a budget ceiling. Each subtask's
`weight_bps` caps bids on it at `bounty * weight / 10000`, so accepted bids can never exceed the
ceiling. At `award` the payable amount is fixed to the sum of the accepted bids
(`task.awarded_amount`), and `fund` pulls exactly that from the requester. There is no amount
argument to get wrong: invariant 3 ("funded amount matches the task's bounty") holds by
construction, and the property tests check it for random prices and splits.

The split methods (`Flat`, `ProportionalToBid`, `ShapleyPrecommit(hash)`) and their rounding
are in [PROTOCOL.md §M3](PROTOCOL.md#m3-split-arithmetic).

## 5. Selection rules

**Selection rule, committed and enforced on-chain.** A task posted with `post_task_ruled` stores
a `SelectionRule` (`contracts/common/src/types.rs`): `Manual`, `PriceOnly`, or
`PriceReputationWeighted(weight)` with the weight in hundredths (100 = 1.00, at most 10,000).
`award` passes the stored rule to `BidRegistry.record_winners`, which, for every rule but
`Manual`, recomputes the winner of each subtask from the task's revealed bids and fails with
`RuleViolation` (error 34) unless the requester named exactly those bids. The rule cannot be
changed after posting, and only the TaskBoard can call `record_winners`, so the requester cannot
substitute another rule. `BidRegistry.rule_winners(task_id)` returns the same computation as a
view, before and after the award, so any bidder can audit it.

The comparator and its tie-breaks are in [PROTOCOL.md §M4](PROTOCOL.md#m4-selection-arithmetic).

What is not, and cannot soundly be, enforced on-chain:

- **`Manual` is unverified by design.** `post_task`, `post_task_decomposed` and the fast path
  create `Manual` tasks. The task, the API (`selection.verified_on_chain: false`), the CLI and the
  lead agent's log all say so.
- **Custom engine rules** (`registerRule`) have no contract counterpart; a task using one can only
  be posted as `Manual`.
- **A requester can still decline to award at all.** `cancel` remains possible until the award, so
  a requester that dislikes the rule's outcome can walk away (bidders get their bonds back); it
  cannot award anyone else. Forcing an award would mean forcing the requester to fund it, which
  the PRD's flow does not do.
- **The rule constrains the choice among the bids, not who bids.** A requester (or anyone) can
  bid under another identity, and the reputation input is only as trustworthy as the native log.
  That is the Sybil risk the PRD lists as open, not something the comparator can fix.
- **Selection is not atomic across subtasks**: each subtask's winner is chosen independently, so
  the rule does not optimise the total, and a bidder that wins two subtasks holds both.

## 6. Consent to a split below the bid

**Explicit consent to a split below the bid.** Under `Flat` or `ShapleyPrecommit` a member's
committed amount can be lower than the price it bid. A member's bid binds it to work for that
price or more, and to nothing less, so the rule is:

1. `fund` pulls the whole awarded amount from the requester and computes every member's amount,
   as before. For each member, `accepted = (amount >= bid_price)`.
2. If every member is `accepted`, the coalition is formed at once (`Funded`) and nothing else
   changes. `ProportionalToBid` always takes this path.
3. Otherwise the coalition is `Forming` with `accept_deadline = now + acc_secs` (a timelocked
   escrow parameter, snapshotted here). The task stays `Awarded`, a second `fund` for it fails
   with `FormationPending`, and `submit`, `dispute` and `dissolve` fail with
   `CoalitionNotFormed`: nobody can be made to work, or be held to a deadline, under terms a
   member has not agreed to.
4. Each below-bid member calls `accept_split(agent, coalition_id, subtask_id, amount)` with its
   own authorisation; `amount` must equal its committed amount, so the signature covers the
   figure. When the last one accepts (strictly before the deadline) the coalition becomes
   `Funded`, the task `Executing`, and every delivery deadline is shifted by the time spent
   forming.
5. If a below-bid member calls `decline_split`, or the deadline passes and anyone calls
   `abort_unformed`, the coalition is `Aborted`, the entire deposit returns to the requester,
   and the task is `Awarded` again, so the requester can fund it under a split its members will
   take (the reference lead agent then funds proportionally). Declining writes no attestation:
   refusing less than your bid is not a failure to deliver.

How this sits with the PRD invariants. 3 (funded amount = sum of shares = awarded amount) is
unchanged: `fund` still moves exactly that, in one transfer. 4, 5 and 8 concern formed
coalitions and are untouched. 7 holds: acceptance and both refunds ignore the pause flag. 6
("once `fund` succeeds, funds leave only via confirm, auto-release or a resolved dispute, never
back to the requester by direct call") holds exactly for every coalition from the moment it is
*formed*. Before that, the deposit of a `Forming` coalition can return to the requester, but
never on the requester's own say-so: it takes a member's signed decline, or a below-bid member's
silence until a deadline fixed at funding. A requester cannot use this to recover money owed for
work, because no work can be submitted before formation. This is a deliberate, narrow reading
of invariant 6 and the only change to the invariants' wording.

The fast path follows the same rule: shares that pay a pre-agreed member less than its stated
price leave the coalition `Forming` until that member accepts.

## 7. Disputes, reputation and the native score

**Disputes.** A dispute is opened with a bond (at least `dispute_bond_bps` of the disputed
share) and freezes that one milestone. The coalition's arbiter, snapshotted at funding, may rule
`ForMember`, `ForRequester` or `Split(bps)`; the only funds it can direct are the disputed share
and the bond. If nobody rules before the expiry, anyone can call `expire_dispute`, with a
deterministic outcome so funds can never be stuck:

| Dispute | Outcome on expiry |
|---|---|
| requester disputed a *submitted* milestone | member is paid its share and receives the bond |
| requester disputed a milestone *never submitted* past its deadline | share and bond return to the requester (non-delivery is evident on-chain) |
| member disputed its own milestone | milestone returns to `Submitted` (auto-release still applies); bond goes to the requester |

**Reputation writes never block payouts.** The escrow calls the bridge with `try_attest`, and
the bridge calls Stellar 8004 with `try_validation_response`. A broken bridge or registry costs
an attestation, never a payment (test: `a_broken_external_registry_never_blocks_a_payout`).

**Native score.** `clamp(20*delivered + 5*disputed - 25*failed, 0, 100)`. Simple on purpose.

An attested delivery is counted separately (`verified_delivered`) and does not change the
score: see §8.

## 8. Attested tasks

A requester may require that every bidder, and every delivery, comes from a registered piece of
code. The design and its rejected alternatives are in
[ADR-0002](adr/ADR-0002-attestation-bridge.md); this section states the rules.

An **execution attestation** is the verifier's record, per `(workload, agent)`, of the latest
signed quote it accepted. In this repository the enclave that signs quotes is simulated, so an
attestation **proves which registered code signed the result, not hardware isolation, and not
that the result is correct**. The words "attested" and "verified" never mean more than that.

| Step | Rule | Refusal |
|---|---|---|
| Post | `post_task_attested(..., workload_tag)` snapshots `AttestationRule::Required { verifier, workload_tag }` into the task; the verifier is the TaskBoard's timelocked `verifier` parameter, and the workload must exist on it | `NotWired` (no verifier set), `UnknownWorkload` (76) |
| Bid | `commit_bid` asks the verifier for the bidder's latest attestation for that workload; it must be valid (registered, past its timelock, fresh, not revoked) | `AttestationRequired` (77); no bond moves |
| Reveal, select, award | unchanged; a revocation after the commitment does not void the bid | none |
| Fund | the coalition snapshots the task's rule | none |
| Deliver | only `submit_attested(agent, coalition, subtask, evidence)`. The attestation must be valid now, verified at or after the coalition formed, and bound to the evidence: the evidence equals its output commitment, or equals its 32-byte disclosed output | `AttestationRequired` (77) on the plain submit paths or with no valid attestation, `AttestationMismatch` (78), `NotAttestedTask` (79) on a plain coalition |
| Confirm, auto-release, dispute, resolve, expire, dissolve | never read the verifier, so a revocation or an unavailable verifier cannot trap money | none |
| Reputation | a delivery made through `submit_attested` increments `verified_delivered` and is mirrored to Stellar 8004 as `muster:delivered-attested`; the score formula is unchanged | none |

**Revoked before delivery:** the member cannot submit; after the deadline the requester
disputes for non-delivery and gets the share back. **Revoked after a valid delivery:** the
delivery stands and is paid; the requester can still dispute it like any other. Both are shown
on testnet by `pnpm e2e:attested`.

Known limit: the workload belongs to the task, so every subtask of an attested task needs the
same workload. With the reference agents, that makes an attested task a reasoner-only task.

## 9. Invariants

Each is a named contract test (`contracts/tests/tests/invariants.rs`) and is re-checked by the
adversarial and property suites.

| # | Invariant |
|---|---|
| 1 | No award before the bid window has closed |
| 2 | A reveal opens only the commitment it matches (price, ETA, salt, and the bidder, task, subtask and deployment it was made for) |
| 3 | The escrow is funded with exactly the committed shares, which sum to the awarded amount |
| 4 | A member is paid at most once |
| 5 | A dispute freezes only the disputed share; the other members can still be paid |
| 6 | Once a coalition is formed, its funds leave only through confirmation, auto-release or a resolved dispute, never back to the requester by direct call (holds on attested coalitions too) |
| 7 | The pause flag blocks only new business: nothing that releases or refunds funds reads it (holds on attested coalitions too) |
| 8 | A coalition dissolves only when every member's milestone is settled |

How consent before formation sits with invariant 6 is explained in §6.

## 10. Parameters

Every tunable is a named, timelocked parameter, snapshotted into each task or coalition when it
is created, so a change never alters one in flight. The reference deployment's values are demo
values chosen so the testnet run finishes in under 30 minutes; production values would be
hours to days.

| Parameter | Contract | Demo value |
|---|---|---|
| bid window | per task, at least `min_bid_window_secs` | chosen by the requester; at least 20 s; the e2e runs use 90-120 s |
| reveal window | BidRegistry | 90 s |
| bid bond | BidRegistry | 1 token |
| acceptance window (consent) | CoalitionEscrow | 180 s |
| auto-release timeout | CoalitionEscrow | 30 s |
| delivery grace | CoalitionEscrow | 30 s |
| dispute expiry | CoalitionEscrow | 600 s |
| dispute bond | CoalitionEscrow | 10% of the disputed share (1000 bps) |
| max bids per task | BidRegistry | 50 |
| timelock | every contract | 60 s |
| `verifier` | TaskBoard | the deployment's AttestationVerifier |
| measurement registration timelock | AttestationVerifier | 60 s (production: 48 h) |
| `reason` workload freshness | AttestationVerifier | 600 s |

The deploy values live in `packages/e2e/src/deploy.ts` and can be overridden through the
`MUSTER_*` variables in `.env.example`.
