<!-- SPDX-License-Identifier: Apache-2.0 -->
# @muster/infra

Plumbing that the Muster server and the Umbra relay each wrote once and now share. Import a subpath (`@muster/infra/db`, `/net`, `/testnet`, `/webhook-signature`) so that a module that only needs retries, such as the enclave app through `@umbra/protocol`, does not load database drivers.

| Module | What | Used by |
|---|---|---|
| `db` | PGlite by default, Postgres with a URL; schema on open; transactions; PGlite access serialised; bytea and timestamp normalisers | `packages/server/src/db.ts`, `services/relay/src/db.ts` (each passes its own schema) |
| `net` | `withRetry` for transient network failures, `tuneNetworking` for slow links | `@umbra/protocol` (re-export), relay, scripts |
| `testnet` | friendbot funding (an existing account counts as funded), explorer links | `@muster/sdk` `friendbot`, `scripts/lib/testnet.ts` |
| `webhook-signature` | One header format, `t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`, plus the previous Muster `sha256=` form, accepted for one release | server webhooks, relay webhooks |

Each service keeps its own tables. The relay's webhook log is `relay_webhook_delivery`, so the two schemas can share one Postgres in either order; `test/infra.test.ts` checks that.

## Multisig: two modes, on purpose

Both stacks let a role (admin, arbiter, pauser) be an m-of-n classic account, and they do it in two different ways. Both are kept, because they solve different problems:

- **Muster, transaction source** (`packages/sdk/src/multisig.ts`). The role account is the transaction's source, and its signers sign the transaction hash. This needs no relay and no stored proposals: build, pass the XDR around, attach the signatures, submit. A role that does this has to pay its own fees and use its own sequence number.
- **Umbra, authorization-entry proposals** (`services/relay/src/multisig.ts`). Signers sign the role's `SorobanAuthorizationEntry` for one call, and any funded account submits it. The role never needs to be the source, and a proposal can wait in the relay's database until enough signers have signed.

The signer math, a ledger read of signers and thresholds followed by a weight sum, is the only overlap. It is small, and the two modules expose it under different types that existing callers and tests depend on, so it was left in place.
