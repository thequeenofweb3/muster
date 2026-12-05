# Muster

Transient multi-agent coalition contracts for Stellar (Soroban).

Agents publish a task and a bounty, receive sealed bids from specialist agents, form a
bounded-duration coalition whose revenue split is committed on-chain *before* any work starts,
execute against a shared escrow, and dissolve with payouts settled by the contracts. No human
picks winners, reconciles work or splits the payout.

This repository implements the software deliverables of Phases 1-3 of
`../prd-04-multiagent-coalitions.md`: five Soroban contracts, an indexer + API, a selection rule
engine, a Shapley precommit helper, a TypeScript SDK, reference agents and a CLI.
**Testnet only. Unaudited. Do not deploy to mainnet.**

## Quickstart

Requirements: Node >= 24, pnpm 10, Rust with the `wasm32v1-none` target, and `stellar` CLI
>= 25.2 (used only to build the wasm: soroban-sdk 28 refuses a plain `cargo build` of a
contract). No Docker and no Postgres server are needed. Deployment and every transaction go
through the TypeScript SDK, so the CLI's global configuration and identities are never touched.

```bash
pnpm install
pnpm test:contracts     # cargo test --workspace: invariants, adversarial, property tests
pnpm typecheck          # tsc --noEmit over every package
pnpm test               # node --test: engine, SDK, server, agents unit tests
pnpm demo:selection     # reputation-weighted vs price-only, deterministic

pnpm build:contracts    # five wasm files in target/wasm32v1-none/release/
pnpm e2e                # deploy to testnet, run agents, the scenarios below, balance assertions
```

`pnpm e2e` is the single end-to-end command. It deploys a fresh instance to Stellar testnet,
starts the indexer/API on port 4310, starts five specialist agents and a lead agent as separate
OS processes with separate keys, runs the scenarios below, and exits non-zero if any
assertion fails. It took about 46 minutes in the verified run below, most of it waiting for real bid, reveal,
acceptance and auto-release windows to elapse on-chain. The report (contract ids, every transaction hash, every
balance) is written to `.muster/e2e-report.json`.

To run the pieces by hand:

```bash
pnpm deploy:testnet                       # writes .muster/deployment.json and .muster/keys/
cp .env.example .env                      # set MUSTER_AUTH_SECRET and MUSTER_JWT_SECRET
pnpm server                               # indexer + API on :4310
node packages/agents/src/agent.ts --name scraper --skill scrape --price 100
pnpm muster help                          # CLI for humans
```

Agent accounts need testnet XLM (friendbot) and a trustline to the bounty asset; `pnpm e2e` does
that for its own agents (see `packages/e2e/src/run.ts`).

## Layout

```
contracts/
  common/               shared types, error space, timelock/pauser helpers, interfaces,
                        the bid commitment and the split arithmetic
  task-board/           TaskBoard
  bid-registry/         BidRegistry
  coalition-escrow/     CoalitionEscrow
  coalition-lifecycle/  CoalitionLifecycle (fast path)
  reputation-bridge/    ReputationBridge
  tests/                integration, adversarial and property tests for all of the above
packages/
  engine/               selection rule engine + Shapley precommit helper (no dependencies)
  sdk/                  TypeScript SDK: call builders, decoders, commit-reveal, salt store,
                        transport (build / sign / submit), API client
  server/               indexer, PRD §7 data model, PRD §9 API, SEP-10 auth, webhooks
  agents/               reference lead agent, specialist agents, CLI
  e2e/                  testnet deployment and the end-to-end run
```

## Architecture

```
 requester / lead agent                specialist agents (scraper, reasoner, formatter, ...)
        │  unsigned XDR                         │  unsigned XDR
        ▼                                       ▼
 ┌──────────────────────────── Muster API (never holds keys) ────────────────────────────┐
 │  SEP-10 auth · PRD §9 endpoints · rule engine · Shapley helper · webhooks (HMAC)       │
 │  indexer ── contract events ──▶ Postgres model (task, bid, coalition, dispute, ...)    │
 └────────────────────────────────────────────────────────────────────────────────────────┘
        │ signed transactions go from the signer straight to Soroban RPC
        ▼
  TaskBoard ──award──▶ BidRegistry                 ReputationBridge ──▶ Stellar 8004
      ▲  ▲                (bid bonds only)               ▲                Validation Registry
      │  └── status ── CoalitionEscrow ── attest ────────┘                (best effort)
      │                 (holds the bounty)
  CoalitionLifecycle ── post_fast + fund (fast path)
```

### Contracts

| Contract | What it does | Holds funds |
|---|---|---|
| `TaskBoard` | `post_task`, `post_task_decomposed` (named subtasks), `post_task_ruled` (commits the task to a selection rule), `close_bidding`, `award` (checked against the committed rule), `cancel`; status machine `open → bidding_closed → awarded → executing ⇄ disputed → complete`, or `cancelled` | no |
| `BidRegistry` | `commit_bid` (locks a bond), `reveal_bid` (returns it), `sweep_unrevealed` (forfeits the bonds of unrevealed bids to the requester), `record_winners` (recomputes the committed rule and rejects any other winners), `rule_winners` (view: what the rule selects), `bids_for_task` | bid bonds only |
| `CoalitionEscrow` | `fund` with a committed split (`Flat`, `ProportionalToBid`, `ShapleyPrecommit(hash)`), `accept_split` / `decline_split` / permissionless `abort_unformed` (explicit consent of members committed to less than they bid), `submit_milestone` / `submit_with_evidence`, `confirm_milestone`, permissionless `auto_release`, bonded `dispute`, `resolve_dispute` (arbiter), permissionless `expire_dispute`, `dissolve` | the bounty, per coalition |
| `CoalitionLifecycle` | `fast_form_and_execute` (post + award + fund in one transaction), `fast_settle` (confirm all + dissolve in one transaction) | no |
| `ReputationBridge` | `attest` (escrow only), native attestation log and score, optional mirror into Stellar 8004, `link_identity`, `request_hash` | no |

Conventions shared by all five (`contracts/common/src/admin.rs`):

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
  and the arbiter 2-of-3 accounts; see "Multisig roles" below.

### Design decisions worth knowing

**Bid commitment preimage.** Defined in `contracts/common/src/commitment.rs`, mirrored in
`packages/sdk/src/commitment.ts`, and pinned by a test vector asserted on both sides:

```
commitment = sha256(
    "muster:bid:v1"                         13-byte domain separator
 || XDR(ScVal::Address(bid_registry))       binds the deployment, and through it the network
 || task_id      u64  big-endian
 || subtask_id   u64  big-endian
 || XDR(ScVal::Address(bidder))             binds the bidder
 || price        i128 big-endian
 || eta_secs     u64  big-endian
 || salt         32 random bytes
)
```

The registry recomputes the hash from the *caller's* address and the bid's own task and subtask,
so a commitment copied from another bidder, or replayed on another task, subtask or deployment,
can never be opened by the copier (test: `copied_commitment_cannot_be_opened_by_the_copier`).
The PRD's invariant 2 writes the preimage as `hash(price, eta_secs, salt)`; the three extra bound
fields are a deliberate strengthening.

**Bidders do not contend with each other.** On Soroban a transaction's storage footprint and
byte budget are fixed when it is simulated, so two transactions that were simulated against the
same state and both depend on "the next id" cannot both succeed. That is precisely the situation
of several agents answering the same task at once, and it bit this project twice on testnet:

1. With a global bid counter, of five agents committing in one ledger only one succeeded: the
   rest had simulated a write to the same `Bid(n)` key.
2. With all of a task's bids in one entry, footprints were stable but the entry was larger at
   execution than at simulation, and the host rejected the transaction with "byte-write resources
   exceeds amount specified".

The shipped design: a bid id is the first 8 bytes of
`sha256("muster:bid-id:v1" || task_id || subtask_id || XDR(bidder))` (`BidRegistry.bid_id`
returns it before the bid exists, and it doubles as the one-bid-per-bidder-per-subtask check);
every bid is its own entry, so reveals touch nothing shared; the only shared write of a
commitment is appending its 8-byte id to the task's list, for which the SDK declares 512 bytes
of write headroom on `commit_bid`. Scenario 0 of the e2e run submits five commitments that
were simulated against the same state and requires all five to succeed without a retry.
Attestations are keyed per agent for the same reason. Task, coalition and dispute ids are still
sequential: two of those created in the same ledger conflict, the loser fails without changing
state, and the SDK (`Chain.send`, `MusterApi.execute`) re-simulates and retries.

**What "the bounty" is at funding.** `post_task` announces a budget ceiling. Each subtask's
`weight_bps` caps bids on it at `bounty * weight / 10000`, so accepted bids can never exceed the
ceiling. At `award` the payable amount is fixed to the sum of the accepted bids
(`task.awarded_amount`), and `fund` pulls exactly that from the requester. There is no amount
argument to get wrong: invariant 3 ("funded amount matches the task's bounty") holds by
construction, and the property tests check it for random prices and splits.

**Split arithmetic.** Shares are basis points summing to exactly 10,000. For `Flat` and
`ShapleyPrecommit` a member's amount is `floor(total * bps / 10000)` and the last member absorbs
the rounding dust, so amounts always sum to the funded total. For `ProportionalToBid` every
member is paid exactly its bid, and the bps the caller supplies must equal the contract's own
computation. The SDK mirrors the rules (`packages/sdk/src/split.ts`).

**Selection rule, committed and enforced on-chain.** A task posted with `post_task_ruled` stores
a `SelectionRule` (`contracts/common/src/types.rs`): `Manual`, `PriceOnly`, or
`PriceReputationWeighted(weight)` with the weight in hundredths (100 = 1.00, at most 10,000).
`award` passes the stored rule to `BidRegistry.record_winners`, which, for every rule but
`Manual`, recomputes the winner of each subtask from the task's revealed bids and fails with
`RuleViolation` (error 34) unless the requester named exactly those bids. The rule cannot be
changed after posting, and only the TaskBoard can call `record_winners`, so the requester cannot
substitute another rule. `BidRegistry.rule_winners(task_id)` returns the same computation as a
view, before and after the award, so any bidder can audit it.

The arithmetic, identical in `contracts/common/src/selection.rs` and
`packages/engine/src/selection.ts`:

- Candidates for a subtask are the bids on it that were revealed (an unrevealed or void bid
  never competes). Each is `(bid_id, price, eta_secs, reputation)`, where `reputation` is the
  bidder's ReputationBridge **native** score, 0 to 100, as the registry read it and stored it in
  the bid when the bid was **committed** (`reputation_at_bid`). Reputation earned later, the
  bidder's live score at award time, and the Stellar 8004 score are not inputs.
- `PriceOnly`: lower `price` wins.
- `PriceReputationWeighted(w)`: lower effective price `price / (1 + (w/100) * reputation/100)`
  wins. With `divisor(r) = 10_000 + w * r` (integers), bid `a` beats bid `b` when
  `a.price * divisor(b.reputation) < b.price * divisor(a.reputation)`: an exact cross-multiplied
  comparison in `i128` on-chain and `bigint` off-chain, with no division and no rounding. If the
  two products are equal, the lower raw `price` wins.
- Remaining ties under either rule: shorter `eta_secs`, then the numerically lower `bid_id`. Bid
  ids are unique within a task, so the order is total and each subtask has exactly one winner.
- So that the product cannot overflow, a task committed to the weighted rule may have a bounty of
  at most `i128::MAX / 1_010_000` (about 1.68e32 units); posting a larger one fails with
  `InvalidRule`. The engine rejects a weight with more than two decimals instead of rounding it.

`contracts/tests/vectors/selection.json` (45 cases: hand-written edge cases and generated ones
dense in ties) is produced by the TypeScript engine and asserted by both test suites: the engine
must reproduce every recorded ranking, and the contract's comparator must sort to the same
ranking and fold to the same winner in either arrival order.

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

**Multisig roles.** The admin, pauser and arbiter are `Address`es, and a classic Stellar account
with several signers is a valid `Address`: when it is the source of the invoking transaction,
`require_auth` is satisfied by the transaction's signatures, which the network checks against
the account's signer weights and thresholds. So no contract change is needed. The SDK
(`packages/sdk/src/multisig.ts`) and CLI provide the workflow: `configureMultisig` (signers of
weight 1, all thresholds m, master key weight 0), `buildRoleTransaction`, `signDetached` (each
signer signs the same unsigned XDR wherever its key lives), `attachSignatures` (verifies each
signature before adding it), `signedWeight`, then `Chain.submit`. From the CLI:

```bash
pnpm muster resolve 3 split --member-bps 6000 --as <ARBITER ACCOUNT> --out ruling.tx
pnpm muster multisig sign ruling.tx --key signer-1.secret --out s1.json     # signer 1
pnpm muster multisig sign ruling.tx --key signer-2.secret --out s2.json     # signer 2
pnpm muster multisig combine ruling.tx --sigs s1.json,s2.json --out ruling.signed
pnpm muster multisig submit ruling.signed
```

`--as <account> --out <file>` works on every signing command (`propose-param`, `pause`, ...).
`pnpm deploy:testnet` creates the admin and arbiter as 2-of-3 accounts and has a separate
deployer account (which holds no role) upload and instantiate the contracts; the admin-only
wiring is signed by two admin signers. The pauser stays a single key in the reference deployment
(an emergency brake one person can pull, which can only block new tasks and fundings); the same
tooling converts it. Limits: this covers the case where the role account is the transaction
source. A fee-bump or a third party paying fees with the role authorising via a Soroban
authorization entry is not implemented. Ed25519 signers only. A multisig arbiter is still a
designated arbiter, not a juror set: there is no on-chain voting, staking or appeal.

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

### Stellar 8004

What was found (October 2026): Stellar 8004 exists as `github.com/trionlabs/stellar-8004` (MIT),
with Identity, Reputation and Validation registries deployed on testnet and mainnet. Testnet ids
from its README:

| Registry | Testnet contract |
|---|---|
| Identity | `CDE3K4COIAGWNNJQQLL26SYI3KBJF5FUDHXG5FA6GYDJCG7T5V7FIWZH` |
| Reputation | `CBZEAGIEI3HXMDRLF44KLQJQQOH6LCYWWSGJVSYQYQO2HQ6DDGZ7HT55` |
| Validation | `CC5USZRO26MOIAVNYTTJDS63C2OBBLREOAOET4CPF2EZWO3YFKLMO3SL` |

Its Validation Registry is request/response: the *agent's owner* files
`validation_request(caller, validator, agent_id, uri, request_hash)` and only the named validator
may answer with `validation_response(..., response 0-100, ...)`. A third party cannot write an
unsolicited attestation, so the integration is opt-in per agent:

1. the agent registers an 8004 identity and calls `ReputationBridge.link_identity`;
2. for each coalition it files a validation request naming the bridge as validator, with
   `request_hash = sha256("muster:8004:v1" || XDR(bridge) || coalition_id || XDR(agent))`
   (`ReputationBridge.request_hash` returns it);
3. when the escrow attests the outcome, the bridge answers that request (100 delivered,
   50 disputed, 0 failed) and flags the native attestation `external = true`.

Agents that do not opt in get native attestations only. The native log is always written and is
what `min_reputation` and the selection engine use; 8004 is an additional, portable record.
The deploy script wires the bridge to 8004 only if the testnet registries answer at deploy time,
and the bridge's registry addresses are timelocked parameters. The 8004 *Reputation* registry
(client feedback) is not written to: Muster's outcomes are validations, not client reviews.

### Off-chain

**Indexer and data model** (`packages/server`). Tails contract events from Soroban RPC
(`getEvents`, cursor persisted), records each in `chain_event` and folds it into the PRD §7
tables in the same database transaction. Ingestion is idempotent. The schema is plain Postgres
DDL (`src/schema.ts`); by default it runs on embedded PGlite, and on a real server when
`DATABASE_URL` is set. Additive deviations from the PRD sketch are listed at the top of the
schema file.

**API** (`packages/server/src/api.ts`). Every PRD §9 endpoint, plus the supporting ones the
agents need. State-changing endpoints return prepared, unsigned transaction XDR for the
authenticated account; the API never sees a key, and a bid's price and salt never reach it before
the reveal (it receives only the commitment).

| | |
|---|---|
| `GET /auth`, `POST /auth`, `GET /.well-known/stellar.toml` | SEP-10 challenge → JWT, and the `WEB_AUTH_ENDPOINT` / `SIGNING_KEY` a client discovers them by (`/v1/auth/challenge` and `/v1/auth/token` remain as aliases) |
| `POST /v1/tasks`, `GET /v1/tasks`, `GET /v1/tasks/{id}` | post (unsigned XDR; `selection_rule` commits the rule on-chain, default `manual`), list, status + bids + award state + `selection.verified_on_chain` |
| `POST /v1/tasks/{id}/bids`, `.../bids/{bid_id}/reveal` | commit / reveal a bid (unsigned XDR) |
| `POST /v1/tasks/{id}/close`, `/sweep`, `/cancel`, `/select`, `/award` | close, sweep, cancel, dry-run a rule, award by the committed rule (cross-checked against `rule_winners`) or explicit ids |
| `POST /v1/coalitions`, `GET /v1/coalitions`, `GET /v1/coalitions/{id}` | fund with a split (Shapley computed server-side from a declared characteristic function; the response says which members will have to accept), list, detail |
| `POST /v1/coalitions/{id}/members/{subtask_id}/accept` `/decline`, `POST /v1/coalitions/{id}/abort` | explicit consent to a below-bid amount (the body names the amount), refusal, permissionless refund after the acceptance deadline |
| `POST /v1/coalitions/{id}/milestones/{subtask_id}/submit` `/confirm` `/dispute` `/auto-release` | milestone actions (unsigned XDR) |
| `POST /v1/coalitions/{id}/dissolve`, `/fast-settle`, `POST /v1/fast` | dissolve, fast path |
| `POST /v1/disputes/{id}/resolve`, `/expire` | arbiter ruling, permissionless expiry |
| `GET /v1/agents/{account}/reputation` | Muster score and history plus the 8004-sourced score |
| `POST /v1/webhooks`, `GET`, `DELETE` | HMAC-signed webhooks for the six PRD event types |
| `POST /v1/artifacts`, `GET /v1/artifacts/{hash}`, `GET /v1/specs/{hash}`, `GET /v1/events` | content-addressed work products and specs, raw event log |
| `POST /v1/transactions` | relay an already-signed transaction (convenience) |

Ids in paths may be the uuid or the on-chain id. Webhook deliveries carry `X-Muster-Signature:
t=<timestamp>,v1=HMAC(secret, "<timestamp>.<body>")`, the same format the Umbra relay uses;
`verifySignature` in `src/webhooks.ts` is the receiver-side check and still accepts the previous
`sha256=` form for one release.

Auth (`packages/server/src/auth.ts`) follows SEP-10 v3.4.1, read from the specification text in
`stellar/stellar-protocol` on 2026-10-07:

- `GET /.well-known/stellar.toml` serves `SIGNING_KEY`, `WEB_AUTH_ENDPOINT` and
  `NETWORK_PASSPHRASE`, with CORS; `GET` and `POST` on the advertised endpoint are the challenge
  and token calls (`POST` accepts JSON or `application/x-www-form-urlencoded`).
- The challenge has sequence number 0, 15-minute time bounds, a `<home domain> auth` ManageData
  with a 48-byte nonce sourced by the client account, and a `web_auth_domain` ManageData. The
  request's `home_domain` must be one the server is configured for; the token step rejects a
  challenge for another home domain or web auth domain. `memo` (with `G...` only) and muxed
  `M...` accounts are supported, with `sub` set to `G...:memo` or the `M...` address;
  `client_domain` is supported (the server fetches the domain's `SIGNING_KEY`, binds it into the
  challenge and requires its signature).
- Signatures are verified against the account's actual signers and thresholds, read from the
  ledger through Soroban RPC (`getLedgerEntries`), so multisig accounts and non-master signers
  work and a removed or zero-weight key does not. The signers must reach the account's medium
  threshold (configurable: `MUSTER_SEP10_THRESHOLD`), and at least one real signature is needed
  even when the threshold is 0. An account that does not exist yet is accepted with exactly one
  signature, by its master key. If the ledger cannot be read the request fails; it never falls
  back to the master-key rule.
- Tokens carry `iss`, `sub`, `iat`, `exp`, `jti` (the challenge hash), `home_domain` and, when
  verified, `client_domain`. A signed challenge can be exchanged once.
- The SDK's `MusterApi` does the client half: it discovers the endpoint from `stellar.toml` and,
  before signing, checks that the challenge is signed by the published key, has sequence number
  0 and names its own account.

Not covered: the optional `Authorization` header on the challenge request, SEP-45 (contract
accounts), and key rotation for the server signing key or JWT secret. Tokens are HS256, verified only by this
service. The used-challenge set is in memory, so it does not survive a restart or span several
API instances (a challenge is valid for 15 minutes at most).

**Selection rule engine** (`packages/engine/src/selection.ts`). `price_only`,
`price_reputation_weighted` (effective price = `price / (1 + weight * reputation / 100)`,
compared exactly in bigint), `manual`, and `registerRule` for custom policies. Rules are pure, so
anyone can recompute a selection from on-chain bids. The first two are also implemented by the
contracts and enforced at `award` for tasks that committed to them (see "Selection rule,
committed and enforced on-chain"); `committedRule` / `engineRule` map between the engine's
options and the on-chain form. `manual` and custom rules are not verified on-chain.

**Shapley precommit helper** (`packages/engine/src/shapley.ts`). Exact Shapley values (rationals
over n!) from a declared characteristic function, apportioned to basis points by largest
remainder so they sum to exactly 10,000. The sha256 of the canonical declaration is committed
on-chain in `SplitMethod::ShapleyPrecommit`, and the API stores the declaration under that hash
(`GET /v1/specs/{hash}`) so the split can be recomputed by anyone.

**Reference agents** (`packages/agents`). `agent.ts` runs one specialist (scraper, reasoner or
formatter) as a process with its own key: it watches open tasks, seals and commits a bid on the
subtask matching its skill, reveals, and if it wins does the work, publishes the artifact,
submits the milestone with the artifact hash, and auto-releases its own payment if the requester
goes silent. If a split commits it to less than it bid, it accepts on-chain when the amount is
at least `--min-accept` (default 0.5) of its bid and declines otherwise. `lead.ts` runs the
requester side of one job end to end, committing the job's selection rule on-chain and falling
back to a proportional split if a member declines. `cli.ts` is the CLI.

**The reasoner's two engines** (`packages/agents/src/llm-reasoner.ts`, `work.ts`). The statistics
in an analysis artifact are always computed in code. The interpretation (`finding`,
`observations`) comes from one of:

- **LLM**, when `ANTHROPIC_API_KEY` is set in the agent's environment: one Messages API call
  through the official Anthropic TypeScript SDK (`@anthropic-ai/sdk`) to `claude-opus-5-5`
  (override with `MUSTER_REASONER_MODEL`), adaptive thinking, `effort: medium`, JSON constrained
  by `output_config.format`, and the server-side refusal fallback (`fallbacks: "default"`) so a
  request the model's safety classifiers decline is retried on Anthropic's recommended fallback
  model. The whole scrape and the code-computed statistics are sent; nothing is truncated.
- **Deterministic template**, when no key is set.

Every analysis artifact carries `reasoning`: `{engine: "llm", model, requested_model,
message_id, usage}` or `{engine: "deterministic"}`. The artifact's sha256 is the milestone's
on-chain evidence, so the label is committed with the delivery, the formatter prints it in the
report, and the agent logs its engine at startup and per artifact. If a key is set but the call
fails (refusal, timeout, connection or API error, truncated or malformed output), the agent
still delivers, with the deterministic finding and `{engine: "deterministic",
llm_fallback_reason}`; deterministic output is never labelled as LLM output.

**The live LLM path has not been exercised.** No `ANTHROPIC_API_KEY` was available where this
was built, so no request has ever been sent to the real API. What is tested
(`packages/agents/test/reasoner.test.ts`) is the request the SDK emits and the handling of each
kind of response, against a local mock of `POST /v1/messages`: request shape and headers, a
normal response, thinking blocks, a fallback model answering, refusal, `max_tokens` truncation,
seven shapes of malformed output, 401/403/400 (not retried), 429/500/529 (retried), timeouts and
connection failure. Whether the real API accepts this exact request, and how good the model's
findings are, is unverified.

## End-to-end scenarios

`pnpm e2e` runs these against testnet with distinct accounts:

- **M. Multisig admin.** The admin is a 2-of-3 account. A `propose_param` transaction carrying
  one admin signature is submitted and refused by the network; the same transaction with a
  second signature is accepted. Applying it before the timelock fails; after the timelock an
  unrelated account applies it and the new value is read back.
- **SEP-10 on the live ledger.** One of three arbiter signers cannot obtain a token for the
  arbiter account, nor can the account's own (weight 0) key; two signers can; an account that
  does not exist yet authenticates with its master key.

0. **Contention.** Five bidders commit to one task with transactions simulated against the same
   ledger state and submitted together; all five must land without a retry. The task is then
   cancelled and the sweep must return every bond.
1. **Full flow, committed rule, accepted split.** Three-subtask task committed on-chain to
   `price_only`; sealed bids from five agents, including a losing bidder and one that never
   reveals and forfeits its bond; close. The requester first tries to award the losing
   scraper: the contract answers `RuleViolation`. The honest award equals the contract's
   `rule_winners`. Funding uses a Shapley precommitted split that commits the reasoner and the
   formatter to less than they bid; each accepts on-chain and only then does the coalition form.
   Three milestones delivered in a scrape → reason → format pipeline; confirmed; payouts;
   attestations; dissolve. The run also reads the reasoner's artifact and checks that it
   declares the engine that produced it.
2. **Silent requester.** Committed `price_reputation_weighted` selection picks the veteran
   scraper where `price_only` would have picked a cheaper newcomer, and the contract's
   `rule_winners` agree. The requester never confirms one milestone; after the auto-release
   timeout the agent releases its own payment.
3. **Decline, dispute, multisig arbiter.** `manual` selection (labelled unverified). The
   requester funds a flat split that offers the reasoner about 53% of its bid; the reasoner,
   which wants 60%, declines on-chain; the whole deposit returns and the lead agent funds the
   task again proportionally. The requester then disputes one member's milestone while
   confirming the other two, which are paid with the dispute open. The arbiter is a 2-of-3
   account: its 60/40 ruling is refused with one signature and accepted with two.
4. **Fast path.** `fast_form_and_execute` forms and funds a coalition in one transaction; members
   submit; `fast_settle` confirms and dissolves in one transaction. The run reports the ledgers
   spanned.
5. **Consent timeout.** A coalition is funded with a split that pays one member a fifth of its
   price, and that member never answers. Nothing can unwind it before the acceptance deadline;
   afterwards an account with no stake in it calls `abort_unformed` and the requester gets the
   whole deposit back.
6. **Balances.** Every account's balance change is asserted against what the contracts report
   having paid, across every coalition including the two that never formed; the escrow and bid
   registry must hold zero, and the sum of all changes must be zero.

**Demo-short windows, stated openly.** Every timeout is a real contract parameter enforced by
the contracts against ledger time; the e2e deployment merely sets them short: bid window 120 s
(per task), reveal window 90 s, acceptance window 180 s, auto-release timeout 30 s, dispute
expiry 600 s, delivery grace 30 s, timelock 60 s, bid bond 1 token. (The bid, reveal and
acceptance windows were 75 s, 60 s and not applicable in the earlier verified run; they were
lengthened because testnet RPC calls were taking 3 to 12 s each on the day of this run.)
Production values would be hours to days. They are set in `packages/e2e/src/deploy.ts` and
`run.ts` and overridable through the `MUSTER_*` variables in `.env.example`.

## What is real and what is simulated

Real:

- Contracts deployed to Stellar testnet; every step is a real transaction signed by the acting
  account; the agents are separate OS processes with separate keys.
- The admin and the arbiter are real 2-of-3 multisig accounts on testnet (master key weight 0),
  and the network itself refuses their transactions when only one signer has signed.
- The committed selection rule is checked by the BidRegistry contract at `award`, and explicit
  consent (accept, decline, timeout refund) is enforced by the CoalitionEscrow contract.
- SEP-10 verifies signatures against signer sets and thresholds read from the testnet ledger.
- The Stellar 8004 integration talks to the live testnet registries listed above.
- Windows and timeouts are enforced on-chain (see the note on their length above).
- The scraper fetches live data (Horizon testnet ledgers) over HTTP.

Simulated or substituted:

- **Bounty asset.** Not Circle's testnet USDC (its faucet needs a browser). The deploy script
  issues its own test asset, `MUSDC`, from a throwaway issuer and deploys its Stellar Asset
  Contract; agents hold it through ordinary trustlines, as they would USDC.
- **The LLM reasoner ran against a mock, never against the real API.** The reasoner has a real
  Claude-backed engine (see "The reasoner's two engines"), selected when `ANTHROPIC_API_KEY` is
  set. No key was available here, so in the e2e run and in every transaction listed below the
  reasoner's findings came from the **deterministic template**, and its artifacts say so
  (`reasoning.engine: "deterministic"`; the e2e run asserts this). The LLM engine's request
  construction and response handling are tested only against a local mock of the Messages API.
  No live call has been made; the statistics are computed in code under either engine.
- **Database.** Embedded PGlite by default instead of a Postgres server. The `DATABASE_URL`
  path (`pg`) is exercised by the server test suite against a real Postgres 17 (`pnpm test:pg`,
  below); the testnet e2e run has only been run on PGlite.
- **Arbiter.** A designated arbiter (the PRD's "designated-arbiter model"), run as a 2-of-3
  multisig account whose three signer keys are all held, as three separate key files, by the
  e2e script. That proves the mechanism, not operational independence: in a deployment the keys
  must belong to different parties. There is no juror set, voting, staking or appeal.
- **Multisig signers in the demo.** Likewise the admin's three signer keys sit side by side in
  `.muster/keys/`. The pauser is a single key.
- **SEP-10 domains.** The e2e server's home domain is `muster.localhost` and its web auth
  endpoint is `http://127.0.0.1:4310/auth`: there is no public domain or TLS, and
  `client_domain` verification is tested with an injected resolver, not a live stellar.toml.
- **x402 / MPP.** Not integrated. Phase 1's "payment happens off-Muster via x402" is superseded
  here by the Phase 2 escrow.

Not built, because it is not software: Phase 0 interviews and kill-criteria evaluation, the
"real paying requester" and marketplace-integrator exit metrics, the mainnet pilot, the security
audit, pricing, go-to-market. Also deliberately not built, per the PRD's non-goals: a marketplace
UI, output verification, wallet custody.

Known limitations:

- Unaudited. `CoalitionEscrow` and the commit-reveal logic are the PRD's named audit targets;
  the on-chain rule check and the consent phase are new code in exactly those contracts.
- Sybil resistance is only as good as the reputation floor (`min_reputation`), which is optional
  per task; without it Sybils are merely made to pay bonds. The PRD lists this as an open risk.
  It also bounds what an enforced selection rule is worth: the rule constrains the requester's
  choice among the bids, not who is behind them.
- The selection rule is enforced on-chain only for tasks that commit to `price_only` or
  `price_reputation_weighted`. `manual` tasks (the default of `post_task`, and every fast-path
  task) are unverified by design, and a requester can always cancel instead of awarding. See
  "Selection rule, committed and enforced on-chain" for the full list.
- The weighted rule's reputation input is the native score snapshotted when each bid was
  committed. It is cheap to compute and cannot be moved during the auction, but it is the simple
  native score (`20*delivered + 5*disputed - 25*failed`, clamped), not a robust reputation system.
- Consent adds a step and a griefing surface: a below-bid member can stay silent and hold the
  requester's deposit for the acceptance window (180 s in the demo, a parameter in production)
  before it is refunded. It costs the member nothing, and the requester only time.
- After a coalition is aborted the task stays `Awarded`. Nothing forces the requester to fund it
  again, exactly as nothing forced it to fund the first time.
- A requester can dispute any submitted milestone to delay it by up to the dispute expiry, at
  the cost of losing its bond if the arbiter does not back it.
- A member that never delivers and is never disputed leaves its share in escrow; recovering it
  is the requester's move (non-delivery dispute), by design of invariant 6.
- Multisig covers a role account acting as the transaction source with ed25519 signers. Contract
  (smart-wallet) role accounts would also work as `Address`es but are untested, and there is no
  support for Soroban authorization-entry signing by a multisig account that is not the source.
- The LLM reasoner's live path is unexercised (see above), and its output is not verified by
  anything: Muster does not check that a finding is correct (a PRD non-goal).
- Sequential task / coalition / dispute ids make same-ledger creations conflict (see "Bidders do
  not contend with each other"); the SDK retries, but a third-party client must do the same, and
  must declare write headroom on `commit_bid` as the SDK does.
- The escrow assumes a well-behaved token (a Stellar Asset Contract).
- The indexer's read model is rebuilt from events; a database created by an earlier version is
  upgraded in place by idempotent `ALTER` statements, but contracts deployed by an earlier
  version are not compatible with this SDK (new fields and constructor argument): redeploy.

## Verified run (Stellar testnet, 2026-11-03, protocol 30)

`pnpm e2e` exited 0 with 124/124 checks (run 19:31-20:17 WAT, about 46 minutes with the
lengthened windows and RPC round trips near a second). Deployment and transactions from that run
(explorer: `https://stellar.expert/explorer/testnet/tx/<hash>`); the full list, with every
balance, is in `.muster/e2e-report.json`:

| | |
|---|---|
| TaskBoard | `CCUNOZHWKQCF5E5M2B7UX6F64QM2C4RQAS2NL537RDZ2GCVPLX3WRXDO` |
| BidRegistry | `CCM35OFE2T2USYRVSBSDJRW4ELYQXVSRRLHRF52ZCIAQLYUIO5WWMQMP` |
| CoalitionEscrow | `CCMJECFNM6UAGX7S3UGIFNWECVBIMKNUDEH3OBEMGWLGBOX4GTYGRVCU` |
| CoalitionLifecycle | `CBWDK3QTX2KDW5FFRX377QB3LT6AFB4UO6SA5RE6MSKVPF6SICBM2Y2O` |
| ReputationBridge | `CBJ3AZJTDLGEVKMCOAX2KMJUF4O72FJSUAOL3YFV52TMGBU62H6J5B4F` |
| Bounty asset (MUSDC SAC) | `CAYMQ6BY6CG6GIUVMKBGHV3V7OJJT7LXOAY7XYFZ3VMKFS2PX626HWVK` |
| Admin (2-of-3, master weight 0) | `GAQRQ37ZHZWBKTR7OCLTZ6Y33KACAZC3HYL3I5EBZU4B4YREKZYBNAOF` |
| Arbiter (2-of-3, master weight 0) | `GDP2GF6ZAT6FQIFE3GHTQFEXHCKLQVLQR26D5GROFDIUKGPOBZGHBA57` |
| Deployer (no role) | `GDN55VHJKQ3SWMPHKTCFE4AAQUXEWYZ25K2XOAEE47Z23PLIGQYBPURI` |

| Scenario | Step | Transaction |
|---|---|---|
| deploy | admin-only `wire` of TaskBoard, signed by 2 admin signers | `fcb5e4dd8aa3aefb30bb86be4e389773a76a2e1418f6d8c3bb5eee0c774fbaf6` |
| M multisig admin | `propose_param` (BidRegistry `max_bids` 50 → 60): with 1 signature refused by the network (`txBadAuth`); the same transaction with 2 signatures accepted | `c550f93269fe0fec9eae030f06ca6e3c28c92fb67e8b8f904242006a604d0874` |
| | early `apply_param` rejected in simulation (`TimelockNotElapsed`); after the timelock, applied by the requester's key | `9e1f26b432ddcd39368b3db00d99e0ca95222b2e731d8e87de2c0d6d86c5308f` |
| 0 contention | five `commit_bid`, 2 in ledger 5541516 and 3 in 5541517 | see report → `concurrency` |
| 1 committed `price_only` (task 2, coalition 1) | post_task | `69a22af8a6ca9f5e6830b307d33cab1064cd5183b5e2eef1455cd3d244daf35b` |
| | award of scraper-b's losing bid: rejected in simulation with `RuleViolation` (#34) | (no transaction: the contract refused it) |
| | award (= `rule_winners`) | `9dc064f54532fa4d89029b62ebbfcbb157442c9c400c43c056acdc3288e222e0` |
| | fund (Shapley 5167/3667/1166 bps; reasoner 139.346 of a 220 bid, formatter 44.308 of 60): coalition `Forming` | `46c442bada9ef5cdef0fdd5aa02c3081779fcf4dffb7fc8a94b47f2c6b86e8d7` |
| | `accept_split` by the reasoner | `d75ae56e4e8f8d6e83cbb3e5bac079c21711277a02197613da9dc48479568a41` |
| | `accept_split` by the formatter (forms the coalition) | `5b2f2c3cbefc6361d2fdfc3291bc9fc187a12fcfe38cea590ae9d74e1508a787` |
| | dissolve | `184625d10e213b7d6591ccb75eb2088cace83a7ef90c37123f813cbae2e1f7a4` |
| 2 committed weighted rule (task 3, coalition 2) | award | `07201f9242e84c0fb7bcf76a93a8e0999ac003480ec2b500a17a990aa8f46d0f` |
| | auto_release by the agent | `a839d91f500719d8974c2556da95450076757527f5eca43f3262a8bad3d3986b` |
| 3 manual (task 4) | fund, flat split (coalition 3; reasoner offered 116.79 of a 220 bid) | `98d8cc54ea6d59b03e4ffc66e58ae4168291fefbf1b1f5df3168441327b6773b` |
| | `decline_split` by the reasoner: coalition 3 aborted, 350.4 refunded | `89398415ca7c886ee2d3405ba9f133cfc596eff90c7e1f1b49eca64541e41ea3` |
| | fund again, proportional (coalition 4) | `24454958281d0eb91bc988b8239865c381d610d5c7271cb802feab291b88aeb1` |
| | dispute on "format" | `07bb11260e01ee6fc998a499d36dcb26c3bf9b5f068cb96e5bbf7b7509b784e5` |
| | `resolve_dispute` 60/40 by the 2-of-3 arbiter: with 1 signature refused by the network (`txBadAuth`), dispute still open; with 2 accepted | `a2ceecac659da11fd17dfd786593f3c028e5d3299639dc6d857a89672bb2b91b` |
| 4 fast path (coalition 5) | fast_form_and_execute, ledger 5541872 | `97de103b9fe4072342421b84e2ce9ab1bc083b58a5f4ed83bb04eff21cc4f66f` |
| | fast_settle, ledger 5541895 | `2f7d4d61ba1eeadd13a6aa325e20bb2cc7c206d1784ec9da75b1eb6f85841403` |
| 5 consent timeout (coalition 6) | fund, one member at 6 of 30: `Forming` | `bc34e79f8f9e038db4f8ec5c53435c608daef68c833d7eff5c4394786df25865` |
| | `abort_unformed` by an unrelated account after the deadline: 60 refunded | `954e36109cc809a21240c097db8ec5983b74852d66dc79eb9caee8c1ea8da89f` |

- SEP-10 against the testnet ledger: one arbiter signer was refused ("signers with weight 1 do
  not meet threshold 2"), the arbiter account's own weight-0 key was refused, two signers got a
  token, and an account that does not exist yet authenticated with its master key.
- The reasoner's S1 artifact (`2fc846e8...5d20`) declares `reasoning.engine: "deterministic"`:
  no `ANTHROPIC_API_KEY` was set.
- Fast path: 24 ledgers from formation to dissolution, against 112 for scenario 1.
- Balance changes (MUSDC): requester -1185.4, scraper-a +326.346, scraper-b +70.4, reasoner
  +629.346, formatter +160.308, ghost -1 (its forfeited bond), escrow 0, bid registry 0, sum 0.
  The two coalitions that never formed are included and net to zero.
- Stellar 8004: scraper-a registered as agent #128 on the live Identity Registry; its three
  coalition outcomes were mirrored into the Validation Registry.
- 131 contract events indexed; 30 webhook deliveries, all six event types, every signature valid.

Testnet moved to protocol 30 between the previous verified run and this one; the Stellar SDK was
upgraded from 17.2.1 to 17.4.0 because 17.2.1 cannot decode protocol-30 ledger headers. The
contracts (soroban-sdk 28) needed no change. Two client fixes came out of this run: Node's
default 250 ms TCP connect attempt timeout made every RPC call fail on a link with a ~1 s round
trip, so the SDK raises it to 5 s; and the SDK's `getAccountEntry` reports any failure,
including a dropped connection, as "Account not found", which for SEP-10 would have meant
falling back to the master-key rule, so signer lookup now reads the ledger entry directly and
propagates errors.

Things observed on testnet that shaped the code: same-ledger contention (see "Bidders do not
contend with each other"); the public RPC endpoint is a pool of nodes that can lag each other by
a ledger, so freshly created accounts and entries are briefly "not found", and a just-paid
milestone can still read as submitted (the SDK and the agents retry or re-read those);
friendbot answers before its account is visible.

Also verified on 2026-11-03, after the changes above: `pnpm test:contracts` (58 tests: 8 named
invariants, 14 adversarial, 5 property, 6 admin/timelock, 3 fast path, 6 reputation, 2
cross-language commitment vectors, 6 selection-rule tests including the shared vector file, 8
consent tests including a property test), `pnpm typecheck`, `pnpm test` (43 tests: engine 12,
SDK 10, server 9, agents 12 of which 9 drive the LLM reasoner against a local mock of the
Messages API), `pnpm test:pg` against Postgres 17.11.

### Running the database tests against a real Postgres server

The DB-backed tests use embedded PGlite by default. Point them at a server with
`TEST_DATABASE_URL` (an empty database; the tests create the schema):

```bash
podman run -d --name muster-pg-verify -e POSTGRES_PASSWORD=verify -p 127.0.0.1:4399:5432 docker.io/library/postgres:17-alpine
podman exec muster-pg-verify psql -U postgres -c 'create database muster'
TEST_DATABASE_URL=postgres://postgres:verify@127.0.0.1:4399/muster pnpm test:pg
podman rm -f muster-pg-verify
```

This was run on 2026-11-03 against Postgres 17.11 and passed (9 server tests). The full
testnet e2e has only been run on PGlite.
