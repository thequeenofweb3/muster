<!-- SPDX-License-Identifier: Apache-2.0 -->
# Architecture

Muster is one monorepo with two halves that share role accounts, a deployment and a test run:
the **coalition contracts** (sealed bids, escrow, consent, disputes, reputation) and the
**attestation layer** that came from Umbra (a verifier contract, a relay, enclaves). The rules
the contracts enforce are in [SPEC.md](SPEC.md); byte formats in [PROTOCOL.md](PROTOCOL.md).
Why it is one repository: [ADR-0001](adr/ADR-0001-monorepo.md).

## Layout

```
contracts/
  common/                shared types, error space, timelock/pauser helpers, interfaces,
                         the bid commitment, the split arithmetic, the attestation gate
  task-board/            TaskBoard
  bid-registry/          BidRegistry
  coalition-escrow/      CoalitionEscrow
  coalition-lifecycle/   CoalitionLifecycle (fast path)
  reputation-bridge/     ReputationBridge
  verifier-interface/    the verifier's types, client trait and signed-message encoding
  attestation-verifier/  AttestationVerifier (registry, timelock, revocation, verify, reads)
  credit-pool/           example: lending gated on a verified credit score
  signal-settlement/     example: on-chain reveal of a committed-only output
  tests/                 integration, adversarial, invariant and property tests
packages/
  engine/                selection rule engine + Shapley precommit helper (no dependencies)
  sdk/                   TypeScript SDK: call builders, decoders, commit-reveal, salt store,
                         multisig, transport (build / sign / submit), API client
  server/                indexer, data model, API, SEP-10 auth, webhooks
  agents/                reference lead agent, specialist agents, the relay attestor, CLI
  protocol/              quote encoding, commitments, sealed boxes, the TeeAdapter interface
  workloads/             the attested workloads (reason, credit, signal) and measurement hashing
  infra/                 database, network and webhook-signature code shared by server and relay
  e2e/                   the single deployment, its read-back check and the testnet runs
services/
  relay/                 attestation relay: API, chain client, TEE adapters, multisig
                         proposals, webhooks, revocation monitor
  enclave-sim/           SIMULATED enclave process
  enclave-app/           the app meant to run in a partner TEE (dstack, Acurast), with mocks
web/                     the console: a static page over muster-run-export/v1 (recorded,
                         live from GET /v1/export, or a file)
scripts/                 Umbra's own deploy, e2e, drill, admin and revoke tools; check.sh
docs/                    this documentation; evidence/ holds recorded runs
```

## The whole system

```
 requester / lead agent                 specialist agents (scraper, reasoner, formatter, ...)
        │  unsigned XDR                          │  unsigned XDR        │ sealed input
        ▼                                        ▼                      ▼
 ┌──────────── Muster API (never holds keys) ────────────┐   ┌──── attestation relay ────┐
 │ SEP-10 · tasks, bids, coalitions · rule engine ·      │   │ forwards sealed inputs,   │
 │ Shapley helper · webhooks · artifacts · attestation   │   │ submits quotes to verify; │──▶ enclave
 │ status · indexer ── contract events ──▶ Postgres       │   │ anyone may run one        │◀── (SIMULATED)
 └───────────────────────────────────────────────────────┘   └─────────────┬─────────────┘    signs quotes
        │ signed transactions go from the signer straight to Soroban RPC     │ verify(quote)
        ▼                                                                    ▼
  TaskBoard ──award──▶ BidRegistry ─────────── latest_valid ──────▶ AttestationVerifier
      ▲  ▲               (bid bonds only)                              ▲     (registry, revocation)
      │  └── status ── CoalitionEscrow ── submit_attested: latest_valid ┘
      │                 (holds the bounty) ── attest ──▶ ReputationBridge ──▶ Stellar 8004
  CoalitionLifecycle ── post_fast + fund (fast path)                            (best effort)
```

- Every state change is a transaction signed by the account that acts. The API prepares
  unsigned transactions and never sees a key; the relay pays fees for `verify` and holds no
  admin key.
- Plain tasks never touch the verifier. Attested tasks read it at two points only: when a bid
  is committed and when a milestone is submitted.
- One deployment, one set of role accounts: `pnpm deploy:testnet` deploys the five Muster
  contracts and the verifier, registers the `reason` workload, and points the TaskBoard's
  timelocked `verifier` parameter at it. `pnpm deploy:verify` reads all of that back from the
  chain.

## The attestation layer

```
 client ── seals input to the enclave key ──┐
   │                                        ▼
   │  POST /v1/workloads/{tag}/execute   ┌────────┐  sealed input   ┌──────────────────────┐
   └────────────────────────────────────▶│ relay  │────────────────▶│ enclave (SIMULATED)  │
        GET /v1/executions/{id}          │        │◀────────────────│ runs the workload,   │
                                         │        │ quote (+ sealed │ signs a quote        │
                                         └───┬────┘  reply)         └──────────────────────┘
                              verify(quote)  │   ▲ registry polling (revocations)
                                             ▼   │
                                   ┌──────────────────────┐   latest_valid
                                   │ AttestationVerifier  │◀──────────────┬───────────────┬────────────────┐
                                   └──────────────────────┘     BidRegistry, CoalitionEscrow  credit-pool  signal-settlement
```

- The client checks the enclave's key binding and the on-chain registry itself, then seals its
  input. The relay stores and forwards ciphertext and refuses anything that is not a sealed box.
- The enclave returns a quote signed by its issuer key. The relay submits `verify`; the
  contract decides, so the relay is not trusted and anyone may relay a quote.
- Other contracts call the verifier cross-contract. Their own callers sign their own
  transactions.

The relay's API, quickstart and adapters: [umbra/README.md](umbra/README.md),
[tee-adapters.md](tee-adapters.md). Revocation runbook: [incident-response.md](incident-response.md).

### How an attested agent works

`packages/agents/src/specialist.ts` with a `RelayAttestor` (`packages/agents/src/attestor.ts`):

1. Before bidding on an attested task, the agent checks that the task's workload matches its
   skill, checks the enclave's key binding and that its measurement is registered on-chain,
   then runs a fixed readiness input through the relay so the verifier holds a fresh
   attestation for it. Only then does it commit its bid.
2. To deliver, it computes its analysis, runs the same input through the enclave, and checks
   that the disclosed output equals the sha256 of the artifact it is about to publish. It
   publishes the artifact and calls `submit_attested` with that hash as evidence.
3. If the measurement has been revoked, the relay lists no live enclave for the workload and
   the agent refuses to send anything.

The `reason` workload (`packages/workloads/src/reason/`) is the deterministic analysis the
reasoner delivers. It discloses only the 32-byte digest of its artifact, which is why an
artifact of any size can be bound to an attestation ([ADR-0002, amendment](adr/ADR-0002-attestation-bridge.md#amendment-2026-12-06-a-disclosed-digest-is-accepted-as-evidence)).
An attested analysis is always the deterministic one and says so in the artifact; the LLM
engine never runs on an attested coalition.

## Multisig roles

The admin, pauser and arbiter are `Address`es, and a classic Stellar account with several
signers is a valid `Address`. Two ways of signing as such an account are used:

- **As the transaction source** (Muster's contracts). `require_auth` is satisfied by the
  transaction's own signatures, which the network checks against the account's signer weights
  and thresholds. No contract change is needed. The SDK (`packages/sdk/src/multisig.ts`) and
  CLI provide the workflow: `configureMultisig` (signers of weight 1, all thresholds m, master
  key weight 0), `buildRoleTransaction`, `signDetached` (each signer signs the same unsigned XDR
  wherever its key lives), `attachSignatures` (verifies each signature before adding it),
  `signedWeight`, then `Chain.submit`.
- **Through Soroban authorization entries** (the verifier's admin calls). The relay drafts a
  proposal, each admin signer signs its payload offline, and the relay submits once the
  signatures reach the account's threshold, paying the fee without holding an admin key
  (`services/relay/src/multisig.ts`, `pnpm umbra:admin`).

From the CLI, a 2-of-3 arbiter ruling:

```bash
pnpm muster resolve 3 split --member-bps 6000 --as <ARBITER ACCOUNT> --out ruling.tx
pnpm muster multisig sign ruling.tx --key signer-1.secret --out s1.json     # signer 1
pnpm muster multisig sign ruling.tx --key signer-2.secret --out s2.json     # signer 2
pnpm muster multisig combine ruling.tx --sigs s1.json,s2.json --out ruling.signed
pnpm muster multisig submit ruling.signed
```

`--as <account> --out <file>` works on every signing command (`propose-param`, `pause`, ...).
`pnpm deploy:testnet` creates the admin and arbiter as 2-of-3 accounts and the pauser as a
1-of-2 account, all with master weight 0, and has a separate deployer account (which holds no
role) upload and instantiate the contracts. Limits: ed25519 signers only; contract
(smart-wallet) role accounts would also work as `Address`es but are untested. A multisig
arbiter is still a designated arbiter, not a juror set: there is no on-chain voting, staking or
appeal.

## Stellar 8004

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

A delivery made through `submit_attested` is answered with the tag `muster:delivered-attested`
instead of `muster:delivered`, so 8004 readers can tell the two apart.

## Off-chain components

**Indexer and data model** (`packages/server`). Tails the five Muster contracts' events, and
the attestation verifier's when one is wired, from Soroban RPC (`getEvents`, cursor persisted), records each in `chain_event` and folds it into the PRD §7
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
| `GET /v1/agents/{account}/attestation` | the agent's latest execution attestation for one workload (`?workload=`, default `reason`) on the deployment's verifier: status (`valid`, `expired`, `revoked`, ...), measurement, output commitment and disclosed output, when verified and when it expires, `simulated: true` and the scope sentence |
| `GET /v1/tasks/{id}/timeline`, `GET /v1/coalitions/{id}/timeline` | every event of a task (posting, sealed bids, reveals, award), or of a coalition from its task's first sealed bid to dissolution, including reputation records and the execution attestations its members' submissions relied on; each event carries its transaction hash, explorer link, contract and phase |
| `GET /v1/disputes`, `GET /v1/disputes/{id}` | disputes by status or coalition; one dispute with its outcome and timeline |
| `GET /v1/agents`, `GET /v1/agents/{account}` | agents ranked by score; one agent's bids, memberships, payouts, reputation history (with Stellar 8004 link) and verified attestations from the index, plus live reputation and attestation status under `live` when the chain answers within a few seconds (`null` otherwise) |
| `GET /v1/verifier` | the verifier's registry from its indexed events: workloads, measurements (`pending_timelock`, `trusted` or `revoked`), recent attestations; `simulated: true` |
| `GET /v1/export` | a self-contained JSON of the deployment's history (`muster-run-export/v1`): final state of every task, coalition, dispute and agent, the verifier registry and every indexed event in ledger order, so the console can replay a run with no chain |

Attested tasks and coalitions carry `required_attestation` (`verifier`, `workload_tag`,
`simulated`, and the scope sentence); bids and members carry `attested`; the reputation
response reports `verified_delivered`.

Ids in paths may be the uuid or the on-chain id. Webhook deliveries carry `X-Muster-Signature:
t=<timestamp>,v1=HMAC(secret, "<timestamp>.<body>")`, the same format the Umbra relay uses;
`verifySignature` in `src/webhooks.ts` is the receiver-side check and still accepts the previous
`sha256=` form for one release.

SEP-10 details: [PROTOCOL.md §M6](PROTOCOL.md#m6-sep-10-authentication).

**Console** (`web/`). A static Vite and React page on the kit design system. It reads only
`muster-run-export/v1` documents: the recorded runs bundled from `docs/evidence/`, a live API's
`GET /v1/export` polled every 5 s (the API sends `Access-Control-Allow-Origin: *` on every
response), or a file. Timelines are derived in the browser with the same topic-based event
selection as the server's read model, so a recorded run and a live one render through the same
code. Details: [web/README.md](../web/README.md).

**Selection rule engine** (`packages/engine/src/selection.ts`). `price_only`,
`price_reputation_weighted` (effective price = `price / (1 + weight * reputation / 100)`,
compared exactly in bigint), `manual`, and `registerRule` for custom policies. Rules are pure, so
anyone can recompute a selection from on-chain bids. The first two are also implemented by the
contracts and enforced at `award` for tasks that committed to them ([SPEC.md §5](SPEC.md#5-selection-rules)); `committedRule` / `engineRule` map between the engine's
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

## State and secrets

Every secret a deployment creates lives in its state directory (`.muster/`, gitignored), in
files of mode 0600: the key files under `keys/` and the relay's environment file
`relay.env`. `deployment.json` holds addresses and transaction hashes only, and the deploy
refuses to write it if a secret key ever ends up in it (`packages/e2e/src/state.ts`). The
attested e2e run uses its own state directory, `.muster/attested-run/`; Umbra's own tools use
`.umbra/`.
