<!-- SPDX-License-Identifier: Apache-2.0 -->
# Protocol reference

Byte formats and arithmetic that a third-party client must reproduce exactly. Part M covers the
coalition contracts; Part U, the attestation layer from Umbra, keeps its original section
numbers (§1 to §6) because code and other documents cite them.

# Part M: coalition contracts

## M1. Bid commitment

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

## M2. Bid ids, and why bidders do not contend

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

## M3. Split arithmetic

**Split arithmetic.** Shares are basis points summing to exactly 10,000. For `Flat` and
`ShapleyPrecommit` a member's amount is `floor(total * bps / 10000)` and the last member absorbs
the rounding dust, so amounts always sum to the funded total. For `ProportionalToBid` every
member is paid exactly its bid, and the bps the caller supplies must equal the contract's own
computation. The SDK mirrors the rules (`packages/sdk/src/split.ts`).

The Shapley helper's apportionment to basis points is described in
[ARCHITECTURE.md](ARCHITECTURE.md#off-chain-components).

## M4. Selection arithmetic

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

## M5. Milestone evidence and the attestation binding

A milestone's evidence is 32 bytes: the sha256 of the exact bytes of the artifact the member
publishes (`POST /v1/artifacts`, fetched back by that hash). On an attested coalition,
`submit_attested` accepts the evidence only if the agent's latest execution attestation for
the task's workload binds it (`contracts/common/src/attested.rs`, `binds`):

```
evidence == attestation.output_commitment
  or
len(attestation.output_disclosed) == 32 and evidence == attestation.output_disclosed
```

The verifier has already checked, when it accepted the quote, that
`output_commitment == sha256(output_disclosed)` for a disclosed-output workload (§4 below), so
in both cases the evidence is covered by the issuer's signature. The `reason` workload
discloses `sha256(JSON.stringify(analysis))`, which is the artifact's content hash.
In addition the attestation must be valid at submission and `verified_ts >= formed_at`.

Stellar 8004 validation requests use
`request_hash = sha256("muster:8004:v1" || XDR(bridge) || coalition_id || XDR(agent))`; see
[ARCHITECTURE.md](ARCHITECTURE.md#stellar-8004).

## M6. SEP-10 authentication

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

Webhook deliveries from the API carry
`X-Muster-Signature: t=<timestamp>,v1=HMAC(secret, "<timestamp>.<body>")`, the same format as
the relay's (§5 below).

# Part U: attestation layer

## 1. What the issuer signs

One ed25519 signature per quote, over the raw concatenation below (ed25519
hashes internally; there is no pre-hash).

| # | Field | Bytes | Encoding |
|---|---|---|---|
| 1 | Domain | 20 | ASCII `umbra.attestation.v1` |
| 2 | Network id | 32 | `sha256(network passphrase)` |
| 3 | Verifier | 40 | ScVal XDR of the verifier contract's address |
| 4 | Workload tag | 8 + padded length | ScVal XDR of the symbol |
| 5 | Subject | 40 or 44 | ScVal XDR of the subject address (contract or account) |
| 6 | Measurement | 32 | raw |
| 7 | Nonce | 32 | raw |
| 8 | Timestamp | 8 | big-endian u64, unix seconds, enclave clock |
| 9 | Output commitment | 32 | raw |
| 10 | Disclosure flag | 1 | `0x01` if the quote carries a disclosed output, else `0x00` |

Fields 3-5 are XDR and self-delimiting; everything else is fixed width, so the
concatenation has exactly one parse.

Why each field is there:

- **Domain**: the issuer key also signs key bindings (§3); the domains keep the
  two kinds of message apart.
- **Network id, verifier**: a quote for testnet, or for another verifier
  deployment, is useless anywhere else.
- **Workload tag**: a measurement is registered for one workload; the tag is
  bound a second time through the signature.
- **Subject**: without it a relay could attach one party's result to another
  address. This is why `subject` was added to the PRD's `AttestationQuote`.
- **Measurement, nonce**: the replay key is `(measurement, nonce)`.
- **Timestamp**: freshness is judged against it, and `expires_at = ts + window`.
- **Output commitment**: fixes the output.
- **Disclosure flag**: a quote cannot be flipped between disclosed and
  committed-only.

The disclosed output bytes are not signed directly. For a disclosed workload
the contract requires `output_commitment == sha256(output_disclosed)`, so the
signature over the commitment covers them.

Implementations: `quote_message` in `contracts/verifier-interface/src/lib.rs`
and `quoteMessage` in `packages/protocol/src/quote.ts`. Both test suites assert
the same fixed vector.

A bad signature makes `verify` trap with a host crypto error
(`ed25519_verify` does not return), so it shows up as a failed call without a
contract error code. Every other rejection has a code.

## 2. Commitments

| Workload kind | Commitment |
|---|---|
| Disclosed | `sha256(output)` |
| Committed-only | `sha256("umbra.commitment.v1" ‖ salt ‖ output)`, `salt` = 32 random bytes chosen in the enclave |

The salt stops anyone brute-forcing a low-entropy output from its public
commitment. The enclave returns `{salt, output}` to the requester only, sealed
to the requester's reply key. To reveal, the requester publishes both;
`AttestationVerifier::check_reveal` (a read) and
`SignalSettlement::reveal` (a transaction that records the reveal) check them
against the attested commitment.

## 3. Enclave identity and sealed inputs

An enclave publishes, per workload: `measurement`, `issuer_key` (ed25519),
`encryption_key` (X25519), and `key_binding_sig`, the issuer's signature over
`"umbra.enclave-key.v1" ‖ measurement ‖ encryption_key`.

A client, before sending anything:

1. verifies `key_binding_sig` against `issuer_key`;
2. reads the registry on-chain and checks that `measurement` is registered
   with exactly that `issuer_key`, for the intended workload, and not revoked;
3. seals the input to `encryption_key`.

Sealed box: ephemeral X25519, HKDF-SHA256 (salt = ephemeral public ‖ recipient
public, info = `umbra.seal.v1`), AES-256-GCM. Wire format
`ephemeral_public(32) ‖ iv(12) ‖ ciphertext ‖ tag(16)`, base64. The associated
data is `umbra.input.v1|<tag>|<subject>` for inputs and
`umbra.reply.v1|<tag>|<subject>` for replies, so a box cannot be replayed for
another workload or subject.

The relay accepts only sealed boxes as `input_payload` and stores and forwards
them unopened.

With a real TEE, step 2 is meaningful because governance verified a hardware
attestation binding the issuer key to the measurement before registering it.
An identity from a real TEE also carries that `evidence` (a TDX quote and
event log, or pointers into the Acurast chain), so a client can repeat the
check; the formats are in `docs/tee-adapters.md`.
**With a simulator, nothing binds the issuer key to any hardware.**

## 4. Verifier rules

`verify(relay, workload_tag, quote)` checks, in this order, all against ledger
state at verification time:

| Check | Error |
|---|---|
| Workload exists | `WorkloadNotFound` (3) |
| Measurement registered | `MeasurementNotFound` (8) |
| Measurement registered for this workload | `WorkloadMismatch` (12) |
| Measurement not revoked | `MeasurementRevoked` (9) |
| Issuer key not revoked | `IssuerRevoked` (11) |
| Timelock elapsed (`now >= trusted_from`) | `MeasurementPending` (10) |
| `ts <= now + 60` | `QuoteFromFuture` (14) |
| `now <= ts + freshness_window` | `QuoteStale` (13) |
| Disclosure mode matches the workload; disclosed output ≤ 256 bytes and hashes to the commitment | `DisclosureMismatch` (16), `OutputTooLarge` (20), `CommitmentMismatch` (17) |
| `(measurement, nonce)` unused | `NonceReplayed` (15) |
| Not older than the subject's current latest quote | `Superseded` (18) |
| ed25519 signature over §1 | host crypto error |

Reads:

- `latest(tag, subject)`: the stored record, unconditionally.
- `status(tag, subject)`: `Missing`, `Valid`, `Expired`, or `Revoked`, with
  expiry and revocation evaluated at read time.
- `latest_valid(tag, subject)`: the record only if `Valid`, else an error.
  This is what a downstream contract should gate on.

Registry:

- `register_workload(admin, tag, window, disclosure)`: immediate. A workload
  with no trusted measurement verifies nothing.
- `shorten_window(admin, tag, window)`: a window can only shrink. Lengthening
  it would extend trust without a timelock; use a new tag.
- `register_measurement(admin, measurement, issuer_key, tag)`: trusted from
  `now + timelock_s`. A measurement can be registered once, ever.
- `revoke_measurement(pauser, measurement, reason)`, `revoke_issuer(pauser, key)`:
  immediate and permanent.
- `set_pauser(admin, new)`: immediate; the pauser can only remove trust.

### The timelock

`timelock_s` is a constructor argument, stored once, with no setter, and the
contract has no upgrade entry point. It is readable by anyone through
`config()`. Production value: `172800` (48 h, exported as
`PRODUCTION_TIMELOCK_S`). The testnet demo deploys with a short value so a run
finishes in minutes: `pnpm e2e` uses 60 s and `pnpm deploy:testnet` 30 s, both
overridable with `UMBRA_TIMELOCK_S`. A deployment with a short timelock gets
none of the protection the timelock is for; check `config().timelock_s` before
trusting any deployment.

## 5. Webhooks

`POST` with a JSON body `{ id, type, created_at, data }` and headers
`x-umbra-event`, `x-umbra-delivery`, and

```
x-umbra-signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
```

Verify with the raw body and reject timestamps more than 5 minutes off
(`verifyWebhookSignature` in `services/relay/src/webhooks.ts`). Failed
deliveries are retried after 0.5 s, 2 s and 8 s; every attempt is recorded in
`relay_webhook_delivery` (named so it cannot collide with the Muster server's `webhook_delivery` in a shared database).

| Event | Fired when |
|---|---|
| `attestation.verified` | `verify` succeeded on-chain |
| `attestation.rejected` | A quote was refused by the relay's pre-check, at simulation, or on-chain |
| `measurement.revoked` | A measurement was revoked, by the relay or detected by its monitor |
| `incident.opened` | An `incident_log` row was created |
| `incident.closed` | An incident was closed |

## 6. Registry governance: who signs what

The verifier's `admin` and `pauser` are Soroban addresses. In every deployment
made by this repository's tooling they are classic Stellar accounts with
several signers, so no single key holds either role.

| Role | Account setup | Needed to act | Why |
|---|---|---|---|
| admin (`register_workload`, `register_measurement`, `shorten_window`, `set_pauser`) | 3 signers of weight 1; low, medium and high thresholds 2; the account's own key has weight 0 | Any 2 of 3 | Adding trust should take more than one person, and is timelocked anyway |
| pauser (`revoke_measurement`, `revoke_issuer`) | 2 signers of weight 1; thresholds 1; own key weight 0 | Any 1 of 2 | Removing trust must be fast. One signer on call is enough; the second is a backup so that a lost key does not block incident response |

The PRD asks for "a smaller, faster-response key set" for revocation without
fixing its size. One-of-two is this repository's choice: a single compromised
pauser signer can revoke healthy measurements (denial of service) but can
never add trust, and the admin can replace the pauser.

The numbers are deployment parameters (`scripts/lib/testnet.ts`), not contract
rules. The contract only calls `require_auth()` on the configured address;
the Stellar host enforces the account's thresholds. Because the high
threshold is also 2, changing the admin's signer set takes two signers.

### How admin signatures are collected

When an account authorizes a Soroban call without being the transaction
source, it does so through a `SorobanAuthorizationEntry`. Each signer signs
one 32-byte payload: the hash of the network id, a nonce, an expiration
ledger, and the exact invocation (contract, function, arguments). The host
sums the weights of the valid signatures and compares them with the account's
medium threshold.

`services/relay/src/multisig.ts` builds on that:

1. **Draft.** `POST /v1/admin/proposals` (or `pnpm umbra:admin propose ...`). The
   relay simulates the call to obtain the authorization entry, fixes its nonce
   and expiration (`valid_ledgers`, default 17 280, about a day), and stores a
   `Proposal`: plain JSON with the entry, a summary of the call, and the
   payload hash.
2. **Review and sign, per signer, offline if wanted.** `pnpm umbra:admin sign <id>`
   decodes the authorization entry itself, checks that the summary matches it,
   prints the call, and signs the payload it recomputed. The signer's key
   never leaves the signer's machine; `--offline` works from a proposal file.
3. **Collect.** `POST /v1/admin/proposals/{id}/signatures` with
   `{ public_key, signature }`. The relay keeps a signature only if it
   verifies and the key is a current signer of the admin account.
4. **Submit.** `POST /v1/admin/proposals/{id}/submit`. The relay refuses below
   the threshold, otherwise attaches the signatures, pays the fee from its own
   account and submits. Anyone with a funded account could submit instead.

The relay holds no admin key and cannot change what was signed: a different
call or argument has a different payload, and the host would reject the
signatures. It can decline to submit; any signer can then submit the same
proposal directly. A proposal is single-use (the nonce is consumed) and
expires at its ledger.

A single-key admin still works (`UMBRA_ADMIN_SECRET`, used by the unit tests):
`POST /v1/workloads` and `POST /v1/workloads/{tag}/measurements` then call the
contract directly. Without that key those two endpoints return 501.

The pauser path stays one call: the relay holds one pauser signer key and
signs the authorization entry for the pauser account itself. Either signer can
also revoke without the relay (`pnpm umbra:revoke`, `docs/incident-response.md`).
