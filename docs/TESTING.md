<!-- SPDX-License-Identifier: Apache-2.0 -->
# Testing

`bash scripts/check.sh` runs every offline check: typecheck, Node tests on embedded PGlite, Node tests on Postgres when `TEST_DATABASE_URL` is set, `cargo fmt --check`, `cargo clippy -D warnings`, the contract tests and the Wasm build. The testnet runs are separate: `pnpm e2e` (Muster) and `pnpm umbra:e2e` (Umbra). Recorded runs are in `docs/evidence/`.

## Cost of the attestation gates (ADR-0002)

Measured by the contract tests on the native test host, with all auths mocked (`cost_estimate().budget()`). Contract code runs natively there, so these figures count host work only and understate on-chain cost. Testnet figures come from the end-to-end run.

| Call | CPU instructions | Memory bytes | Test |
|---|---|---|---|
| `commit_bid`, plain task | 797,469 | 402,584 | `attested_bidding::commit_bid_cost_with_and_without_the_gate` |
| `commit_bid`, attested task | 998,184 (+200,715, +25%) | 477,082 | same |
| `submit_with_evidence`, plain coalition | 715,139 | 425,698 | `attested_delivery::submit_cost_with_and_without_the_gate` |
| `submit_attested`, attested coalition | 932,234 (+217,095, +30%) | 519,827 | same |

In both cases the difference is one cross-contract call to the verifier's `latest_valid`, which reads the latest attestation, its measurement record and the issuer's revocation flag.
