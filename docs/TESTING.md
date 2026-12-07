<!-- SPDX-License-Identifier: Apache-2.0 -->
# Testing

`bash scripts/check.sh` runs every offline check: typecheck, Node tests on embedded PGlite, Node tests on Postgres when `TEST_DATABASE_URL` is set, `cargo fmt --check`, `cargo clippy -D warnings`, the contract tests and the Wasm build. `pnpm e2e` runs every testnet scenario side by side and fails if any fails or the run takes 30 minutes or more: `pnpm e2e:muster` (Muster), `pnpm umbra:e2e` (Umbra) and `pnpm e2e:attested` (the two together: an attested coalition, with the enclave's measurement revoked mid-coalition). Each can also run alone. Logs land in `.muster/e2e-all/`. Recorded runs are in `docs/evidence/`.

`pnpm e2e:attested` deploys into its own state directory, `.muster/attested-run/`, and uses ports 4331, 4332 and 4335, so it can run beside the other two. The enclave it starts is a simulated process: the run proves which registered code signed each result, not hardware isolation.

## Cost of the attestation gates (ADR-0002)

Measured by the contract tests on the native test host, with all auths mocked (`cost_estimate().budget()`). Contract code runs natively there, so these figures count host work only and understate on-chain cost. Testnet figures come from the end-to-end run.

| Call | CPU instructions | Memory bytes | Test |
|---|---|---|---|
| `commit_bid`, plain task | 797,469 | 402,584 | `attested_bidding::commit_bid_cost_with_and_without_the_gate` |
| `commit_bid`, attested task | 998,184 (+200,715, +25%) | 477,082 | same |
| `submit_with_evidence`, plain coalition | 715,139 | 425,698 | `attested_delivery::submit_cost_with_and_without_the_gate` |
| `submit_attested`, attested coalition | 932,234 (+217,095, +30%) | 519,827 | same |

In both cases the difference is one cross-contract call to the verifier's `latest_valid`, which reads the latest attestation, its measurement record and the issuer's revocation flag.

## Testnet scenarios

### Muster (`pnpm e2e:muster`)

`pnpm e2e:muster` runs these against testnet with distinct accounts:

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

### Attested coalition (`pnpm e2e:attested`)

One task that requires the `reason` workload, run against a fresh deployment of Muster and the
verifier with a simulated enclave and the relay as separate processes:

1. The enclave's measurement is registered through the relay: with one of three admin signatures
   the relay refuses to submit; with two it is registered. The run waits out the verifier's
   registration timelock.
2. An unattested bidder is refused by the BidRegistry (`AttestationRequired`) and keeps its
   tokens. The attested reasoner gets a readiness attestation, bids on both milestones and wins
   under `price_only`.
3. It delivers milestone 0 through `submit_attested`. The run checks that the evidence equals
   the digest the verifier accepted, that the published artifact hashes to it, that the
   artifact says it came from the attested workload in a simulated enclave, and that the
   agent's reputation counts one verified delivery.
4. The pauser revokes the measurement through the relay. The agent's next delivery is refused
   before anything is sealed, and a resubmission with the old attestation is refused by the
   escrow. Milestone 1 stays pending.
5. After its deadline, the requester disputes milestone 1 for non-delivery; two of three arbiter
   signers rule for the requester; the coalition dissolves.
6. Balances: the requester paid exactly the delivered milestone, the agent received exactly
   that, the refused bidder lost nothing, the escrow and bid registry are empty, and all changes
   net to zero.

### Umbra (`pnpm umbra:e2e`)

The relay, two simulated enclaves, the dstack simulator and a mock Acurast runtime against a
fresh verifier: multisig registration, the registration timelock, verification, replay and
stale quotes refused on-chain, the two downstream examples, revocation and the incident drill.
See [umbra/README.md](umbra/README.md).

## Running the database tests against a real Postgres server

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
