<!-- SPDX-License-Identifier: Apache-2.0 -->
# Security policy

Muster runs on Stellar testnet only and has not been audited. Its contracts hold escrowed
bounties and bid bonds, so a bug can still pay the wrong agent, lock funds or let someone act
without the right signatures. Please report problems privately.

## Reporting a problem

Use GitHub's private vulnerability reporting: open the repository's **Security** tab and choose
**Report a vulnerability**. Do not open a public issue or pull request for a security problem.

Include what you found, the smallest way to reproduce it (a testnet transaction, a request or a
test) and the impact you expect. Reproduce on testnet only; never send mainnet transactions to
show a problem.

This is a small project, and fixes are made on a best-effort basis. A problem that can move
funds without the owner's consent is handled first.

## In scope

- **Contracts** (`contracts/`): a payout, refund or bond release the rules do not allow; an
  award that differs from the committed selection rule; a sealed bid that can be read or changed
  before the reveal; a dispute that can be decided by someone other than the arbiter, or never
  expire; funds that can be locked for good.
- **Role accounts**: any admin, arbiter or pauser action that succeeds with fewer signatures than
  its threshold.
- **The attestation verifier**: accepting an attestation that is revoked, stale, replayed, for an
  unregistered measurement or not bound to the delivery's evidence; registering a measurement
  before its timelock.
- **The API and relay** (`packages/server`, `services/relay`): bypassing SEP-10 sign-in or JWT
  checks, forging webhook signatures, or reading another account's private data.
- Any secret written to a file, a log, a fixture or the CI workflow.

## Known limits, not vulnerabilities

- Testnet only, and no audit yet.
- The enclaves are simulated. Whoever runs one can read its inputs and sign anything for its
  measurement; this is stated everywhere and is not a finding. See
  [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md).
- Signer keys for the demo role accounts sit in one directory.
- The API server runs on 127.0.0.1 without TLS.

## Supported versions

Only the latest commit on `main`.

## Safe harbour

Good-faith research that follows this policy, stays on testnet, avoids other people's funds and
data, and gives reasonable time for a fix before disclosure will not be pursued.
