# Umbra

A coprocessor pattern for confidential agent logic on Soroban: an agent's
proprietary logic runs off-chain in a TEE, the TEE emits a signed attestation
quote, and a Soroban contract verifies that quote so other contracts can gate
actions on it.

This repository implements the software deliverables of Phases 0-2 of
`prd-03-tee-confidential-agents.md`, on Stellar **testnet**.

> **Every enclave here is a simulator or a mock.** No SGX/TDX hardware, no
> Acurast processor and no Phala or Acurast account were available.
> `services/enclave-sim` is an ordinary Node.js process that follows the
> enclave protocol. The Phala adapter has been run against the dstack
> simulator and the Acurast adapter against an in-repo mock of the processor
> runtime; neither has touched the vendor's service or attested hardware. All
> of them provide **no confidentiality and no hardware attestation**: whoever
> controls the host can read every input and forge quotes. Everything
> on-chain, the relay, and the gating logic are real and run on testnet.
> Nothing in this repository is evidence that any input or model stays
> secret. See `docs/THREAT-MODEL.md`.

## What is real and what is simulated

One table covers the whole project: [README.md](../../README.md#what-is-real-and-what-is-simulated).
`docs/tee-adapters.md` lists, per vendor, what was confirmed from primary sources and what was
not.

## Layout

```
contracts/
  verifier-interface/     shared types, client trait, signed-message encoding
  attestation-verifier/   the verifier (registry, timelock, revocation, verify, reads)
  credit-pool/            example: lending gated on a verified credit score
  signal-settlement/      example: on-chain reveal of a committed-only output
packages/
  protocol/               quote encoding, commitments, sealed boxes, TeeAdapter interface
  workloads/              the two workloads and bundle/measurement hashing
services/
  enclave-sim/            SIMULATED enclave process
  enclave-app/            the app meant to run in a partner TEE (dstack, Acurast); mock guest agent and mock runtime
  relay/                  relay: API, chain client, adapters, multisig proposals, webhooks, revocation monitor
scripts/
  deploy.ts               deploy to testnet with throwaway accounts and multisig admin / pauser accounts
  e2e.ts                  end-to-end run; `--only-drill` for the incident drill
  admin.ts                `pnpm umbra:admin`: draft, sign and submit admin calls for the multisig admin
  revoke.ts               `pnpm umbra:revoke`: revoke as one pauser signer, without the relay
  attest-phala.ts         `pnpm umbra:attest:phala`: verify a dstack app's TDX evidence before signing a registration
  dstack-simulator.ts     `pnpm umbra:dstack-sim:fetch`: fetch the official dstack simulator
  lib/drill.ts            the incident drill
docs/
  THREAT-MODEL.md         attacker classes, what a TEE break gives, compensating controls
  incident-response.md    revocation runbook
  PROTOCOL.md             signed-message format, verifier rules, webhooks
  tee-adapters.md         adapters, evidence formats, what was confirmed per vendor, where trust sits
```

## Architecture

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
                                   ┌──────────────────────┐   latest_valid / check_reveal
                                   │ AttestationVerifier  │◀──────────────┬───────────────┐
                                   └──────────────────────┘        ┌──────┴──────┐ ┌──────┴────────────┐
                                                                   │ credit-pool │ │ signal-settlement │
                                                                   └─────────────┘ └───────────────────┘
```

- The client checks the enclave's key binding and the on-chain registry
  itself, then seals its input. The relay stores and forwards ciphertext and
  refuses anything that is not a sealed box.
- The enclave returns a quote signed by its issuer key. For a committed-only
  workload it also returns the output sealed to the client's reply key.
- The relay submits `verify`. The contract decides; the relay is not trusted
  and anyone may relay a quote.
- Downstream contracts call the verifier cross-contract. Their own owners sign
  their own transactions; the relay holds no key for any downstream action.

Signed-message format and all verifier rules: `docs/PROTOCOL.md`.

## Quickstart

Requirements: Node 24+, pnpm 10, Rust with the `wasm32v1-none` target, the
`stellar` CLI (used only for `stellar contract build`), and network access to
Stellar testnet. No Docker.

```sh
pnpm install

pnpm test:contracts     # cargo test: unit and property tests for all contracts
pnpm typecheck          # tsc --noEmit
pnpm test               # node --test: protocol, workloads, enclave simulator, relay, multisig, partner adapters
pnpm umbra:test:adapters      # partner adapter tests only (mock dstack guest agent, mock Acurast runtime)
pnpm umbra:dstack-sim:fetch   # optional: official dstack simulator v0.5.3 into .umbra/ (8 MB, x86_64 Linux)
pnpm umbra:test:dstack-sim    # the adapter tests against that simulator binary

pnpm umbra:e2e          # full run against testnet, about 15-25 minutes
pnpm umbra:drill              # deploy + the incident drill only
```

TypeScript runs directly on Node 24 (type stripping); there is no build step.

### What `pnpm umbra:e2e` does

Each run creates ten throwaway accounts funded by friendbot, turns two of them
into the multisig admin (2-of-3) and pauser (1-of-2) accounts, builds the
contracts if needed, deploys fresh instances, and starts as local processes:
two simulated enclaves (ports 4210, 4211), the enclave app on a dstack guest
agent (4230; the official simulator if `pnpm umbra:dstack-sim:fetch` was run, else
the in-repo mock on 4231), the relay (4200, with its Acurast mailbox on
4240), the mock Acurast runtime, and a webhook receiver (4220). Then:

1. registers both workloads through admin proposals signed by two of the
   three admin signers; the relay holds no admin key and its single-key
   endpoint answers 501;
2. **multisig:** drafts `register_measurement`, shows that with one signature
   the relay refuses to submit, the host rejects it at preflight, and a
   transaction carrying it **fails on-chain**; then adds a second signature
   and registers. Shows that this measurement is rejected with
   `MeasurementPending`, registers the rest (including `credit@sim-phala` and
   `arb@sim-acurast`, each through a 2-of-3 proposal), and waits out the
   timelock;
2b. **partner adapters:** verifies on-chain one credit quote from the enclave
   app on the dstack guest agent (`sim-phala`) and one arb quote from the
   deployment script under the mock Acurast runtime (`sim-acurast`);
3. **workload 1, disclosed:** a confidential credit score for `alice`,
   verified on-chain; the credit pool then lends her 20 XLM, refuses an
   unattested borrower, refuses an over-limit amount, and refuses a second
   draw on the same attestation;
4. **workload 2, committed-only:** an arbitrage signal whose output never
   appears in the quote; the client opens the sealed reply, checks it against
   the commitment locally and through `check_reveal`, and reveals it through
   `signal-settlement` (a forged reveal is rejected);
5. **replay:** resubmits a verified quote (rejected at preflight), then races
   one fresh quote from two accounts so that one transaction fails *on-chain*;
6. **stale:** holds a transaction prepared while a quote was fresh and submits
   it after the 45 s window, so that it fails *on-chain*;
7. attests each workload from a second measurement (multi-issuer);
8. runs the **incident drill**: revokes one measurement through the relay
   (which signs as one of the two pauser signers), shows its new quotes
   rejected and its old attestations no longer usable downstream, shows the
   other issuer unaffected, closes the incident, then revokes another
   measurement with `pnpm umbra:revoke` as the other pauser signer and waits for the
   relay's monitor to notice;
9. checks that all five webhook types arrived with valid HMAC signatures.

It prints every transaction hash and writes `.umbra/e2e-report.json`. The exit
code is non-zero if any step fails.

### Running the pieces by hand

```sh
pnpm umbra:deploy:testnet      # Umbra alone: writes .umbra/testnet.json and .umbra/relay.env
                               # (or `pnpm deploy:testnet` for Muster + the verifier: .muster/relay.env)
pnpm umbra:enclave:alpha       # SIMULATED enclave on :4210
pnpm umbra:enclave:beta        # SIMULATED enclave on :4211
node --env-file=.umbra/relay.env services/relay/src/main.ts
```

Then use the API below with the tokens from `.umbra/relay.env`. Admin calls need two of
the three admin signers (`docs/PROTOCOL.md` §6):

```sh
pnpm umbra:admin propose register-workload --tag credit --vendor sim-alpha --window 300 --disclosure disclosed
pnpm umbra:admin sign <id> --demo-signer 0      # on testnet; otherwise UMBRA_SIGNER_SECRET=S... pnpm umbra:admin sign <id>
pnpm umbra:admin sign <id> --demo-signer 1
pnpm umbra:admin submit <id>
pnpm umbra:admin propose register-measurement --tag credit --vendor sim-alpha   # then sign twice and submit
```

`pnpm umbra:admin` and `pnpm umbra:revoke` were exercised through the same library calls
and HTTP endpoints by `pnpm umbra:e2e` (`pnpm umbra:revoke` itself is run by the drill);
the `pnpm umbra:admin` command line was not run as part of any automated test.

## The demo timelock

The PRD requires a 48 h timelock on `register_measurement`. In the contract it
is a constructor argument, `timelock_s`, stored once with no setter, and the
contract cannot be upgraded. `PRODUCTION_TIMELOCK_S = 172800`.

**The testnet demo does not use 48 h.** `pnpm umbra:e2e` deploys with 60 s and
`pnpm umbra:deploy:testnet` with 30 s (override either with `UMBRA_TIMELOCK_S`).
A timelock that short protects nothing; it exists so the demo can show the
mechanism. Anyone can read a deployment's value with `config()`. The contract
tests run against the 48 h value.

## Last verified run

2026-11-03, Stellar testnet (protocol 30), `pnpm e2e` (run as `node scripts/e2e.ts --verbose`):
26/26 steps passed, with `sim-phala` running on the official dstack simulator binary.
Full output with every transaction hash: `docs/evidence/e2e-testnet-2026-11-03.log`
(the 2026-10-07 run, before multisig and partner adapters, is in `e2e-testnet-2026-10-07.log`).

| Contract | Id |
|---|---|
| AttestationVerifier (timelock_s = 60, demo) | `CBXFPPCG3HOAS6YKV4GC35XBTNZTQQKEVCPTOAUXUOACD7UFT55THG56` |
| credit-pool | `CCAZCMP7WHPJHUSEBNVNLUNTHLITIETH75UMCD5OUYV44DPGJXDTF654` |
| signal-settlement | `CCDF4YQTNSLV2TCKAPRKJ654X37HAEYEH5SNL65E4HZ2UZTTVJONPRT4` |

Multisig proof from that run (admin account `GA3UUUK556XNWBMX36Y7BSRFVPG72XG4JD7Q7ANSPIZYLHZJB7PHL5ON`, 2-of-3):

| What | Transaction |
|---|---|
| Admin account made 2-of-3, own key weight 0 | `59e5d712ce429da6e8e7c2b1921898977085d71541ae6aa9b2da48100221815b` |
| Pauser account made 1-of-2 | `1f3c4e9b6ad3bf6b9df40f5edb0d382f1f4b31ede85d8fba91f2219a54c0e1e2` |
| `register_measurement` with **1 of 3** signatures, **failed on-chain** | `b770143315052ddf863b48a143410835382ed544a901a21e58f62b01c28d6102` |
| The same proposal with **2 of 3** signatures, succeeded | `dc3ecf51b022f9b802660df1985e966ea0bf8691e8ff3ebebc2f08275197790c` |
| Revocation by the relay as one pauser signer | `098d9a785f605a48edac073afa782283826f08be74167c4795fed6436571af04` |
| Revocation by `pnpm umbra:revoke` as the other pauser signer | `b6344871f8dec21fa9a93359551a5ec8a307f538c9294461a3bec3a4eb5f440d` |
| `verify` of a quote from the enclave app on the dstack simulator (`sim-phala`) | `0478e835183a0707913e49f69f3ba3e560d8b7dbcc03746eefd151cc331fa76e` |
| `verify` of a quote from the deployment script under the mock Acurast runtime (`sim-acurast`) | `35d1a7b2cf6f3fed3854dcbd9b9c7c4107535169813bdc3b20ce73e94bd77475` |

Same day: `cargo test` 46 passed (33 verifier including 5 property tests, 8 credit-pool,
5 signal-settlement); `pnpm typecheck` clean; `pnpm test` 51 passed (including 8 partner
adapter tests on the mock dstack guest agent and 4 multisig tests); `pnpm umbra:test:dstack-sim`
8 passed on the official simulator; `pnpm test:pg` 16 passed on Postgres 17.
Each e2e run deploys new contracts, so these ids are a record of that run, not a
long-lived deployment. Testnet is reset periodically.

## Relay API

Bearer tokens: `api` (operators), `admin`, `pauser`.

| Method and path | Role | Notes |
|---|---|---|
| `POST /v1/workloads/{tag}/execute` | api | PRD. Body `{ agent_id, input_payload \| input_ref, enclave_measurement, reply_key? }`. Returns `202 { execution_id, status: "pending" }` |
| `GET /v1/executions/{id}` | api | PRD. `{ status, vendor, simulated, attestation_quote?, output_disclosed?, sealed_reply?, verify_tx_hash?, expires_at?, failure_reason? }` |
| `POST /v1/workloads/{tag}/measurements` | admin | PRD. Body `{ vendor }`. On-chain, timelocked; returns `trusted_from` and `tx_hash`. Single-key admin only; 501 with a multisig admin |
| `POST /v1/admin/proposals` | admin | Draft `register_workload` or `register_measurement` for the multisig admin. Body `{ action, tag, vendor, ... }`. Returns the proposal to sign |
| `GET /v1/admin/proposals/{id}` | admin | The proposal, who signed, its outcome |
| `POST /v1/admin/proposals/{id}/signatures` | admin | Body `{ public_key, signature }` from one admin signer |
| `POST /v1/admin/proposals/{id}/submit` | admin | Submit once signatures reach the threshold; the relay pays the fee |
| `DELETE /v1/workloads/{tag}/measurements/{id}` | pauser | PRD. Body `{ reason, source?, description? }`. On-chain, immediate; opens an incident |
| `GET /v1/workloads/{tag}/status` | api | PRD. Measurement set with state, revocation history, uptime |
| `POST /v1/workloads` | admin | Create a workload on-chain and in the relay. Single-key admin only, or to mirror a workload that already exists on-chain |
| `GET /v1/workloads/{tag}/enclaves` | api | Enclaves to seal an input to, with encryption key, key binding and hardware evidence if any |
| `POST /v1/workloads/{tag}/inputs` | api | Store a sealed input, returns an `input_ref` |
| `POST /v1/workloads/{tag}/attestations` | api | Relay a quote produced elsewhere |
| `GET /v1/incidents`, `POST /v1/incidents/{id}/close` | pauser | Incident log; closing records customer communications |
| `POST /v1/webhooks` | admin | Register an HMAC-signed webhook endpoint |

`agent_id` is the Stellar address the attestation is about (the quote's
`subject`). `input_payload` must be a sealed box; plaintext is refused.
`enclave_measurement` names the enclave the input was sealed to.

## Design decisions worth knowing

- **`subject` is part of the signed quote.** The PRD sketch omits it, but
  `latest(workload_tag, subject)` needs it and it must be covered by the
  signature.
- **Revocation is re-checked at read time.** `latest()` returns the stored
  record; `status()` and `latest_valid()` report `Revoked` once the measurement
  or its issuer key is revoked. The PRD says existing valid attestations are
  "unaffected" by a revocation; we read that as attestations from *other*
  measurements. The reasoning is in `docs/THREAT-MODEL.md` §4.
- **Windows only shrink.** Lengthening a freshness window in place would
  extend trust without a timelock.
- **`verify` is permissionless.** The `relay` argument only pays and
  authorizes the submission.
- **Hardware attestation is checked off-chain at registration**, not per
  execution on-chain. The enclave signs quotes with an ed25519 issuer key; a
  TDX quote (or the Acurast chain) is what binds that key to hardware, and it
  is verified by the admin signers and their tools before they register the
  key. The relay never re-signs anything, so it is not a trust bottleneck;
  the signers' verification step is (`docs/tee-adapters.md`, PRD §16 Q2).
- **The admin is a multisig account, not a contract feature.** The contract
  calls `require_auth()` on one address; the Stellar host enforces that
  account's 2-of-3 threshold. Signatures are collected on a detached
  authorization entry, so the relay drafts and submits without holding a key
  (`docs/PROTOCOL.md` §6).
- **Extra tables.** Beyond the PRD §8 model the relay adds `execution`,
  `sealed_input`, `webhook_endpoint`, `relay_webhook_delivery`, and a few columns
  marked "added" in `services/relay/src/schema.ts`.

## Database

The schema is plain Postgres SQL (`services/relay/src/schema.ts`). With
`DATABASE_URL` set the relay uses a real server through `pg`; otherwise it uses
embedded PGlite. The relay test suite has been run against a real Postgres 17
server (see below); the testnet e2e has only been run on PGlite.

PGlite can take minutes to start on a heavily loaded machine.

## Not built (non-software PRD items)

- Partner diligence with Acurast, Phala, or a cloud SGX provider, and the
  build-versus-partner decision.
- Design-partner interviews and a committed design partner.
- Cost data for attested versus unattested execution (the kill-criterion input).
- Contract audit, external review of the threat model, bug bounty.
- CVE-feed monitoring, mainnet anything.
- An Acurast chain reader, so the real `acurast` vendor cannot be used.
- Anything that needs a vendor account or hardware: deploying the enclave app
  to Phala Cloud or to an Acurast processor, and verifying a hardware quote
  produced by it.
- Pricing, go-to-market, regulatory analysis.

## Limitations

- Simulated and mocked enclaves only; see the top of this file.
- The off-chain verification of hardware evidence is the root of trust and is
  re-done by nobody after registration (`docs/THREAT-MODEL.md` §3.5).
- With the default ephemeral issuer key, every restart of a dstack enclave is
  a new measurement that must be registered and wait out the timelock.
- Testnet moved to protocol 30 in October 2026. `@stellar/stellar-sdk` 17.2.1
  can no longer decode the ledger header returned by `getLatestLedger`, so the
  chain client reads the ledger close time from the raw RPC response instead.
  Every other call used here still decodes; a newer SDK has not been tried.
- Contracts are unaudited.
- A failed signature check traps instead of returning a contract error code.
- The workloads' models are small demonstrations with public parameters.
- `partner_account` exists in the schema but nothing populates it.
- Rejections other than replay and stale are shown at preflight only: a
  Soroban transaction that fails simulation has no footprint to submit.

### Running the database tests against a real Postgres server

The DB-backed tests use embedded PGlite by default. Point them at a server with
`TEST_DATABASE_URL` (an empty database; the tests create the schema):

```bash
podman run -d --name pg-verify -e POSTGRES_PASSWORD=verify -p 127.0.0.1:4299:5432 docker.io/library/postgres:17-alpine
podman exec pg-verify psql -U postgres -c 'create database umbra'
TEST_DATABASE_URL=postgres://postgres:verify@127.0.0.1:4299/umbra pnpm test:pg
```

This was run on 2026-11-03 against Postgres 17 (alpine image, port 4299) and passed:
16 relay tests, including the admin-proposal table and flow. The full testnet e2e has
only been run on PGlite.
