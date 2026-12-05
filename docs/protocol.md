# Umbra protocol reference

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

1. **Draft.** `POST /v1/admin/proposals` (or `pnpm admin propose ...`). The
   relay simulates the call to obtain the authorization entry, fixes its nonce
   and expiration (`valid_ledgers`, default 17 280, about a day), and stores a
   `Proposal`: plain JSON with the entry, a summary of the call, and the
   payload hash.
2. **Review and sign, per signer, offline if wanted.** `pnpm admin sign <id>`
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
also revoke without the relay (`pnpm revoke`, `docs/incident-response.md`).
