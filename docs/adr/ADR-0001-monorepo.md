<!-- SPDX-License-Identifier: Apache-2.0 -->
# ADR-0001: Muster and Umbra in one repository

Date: 2026-11-28. Status: accepted (user decision 2026-11-27).

**Context.** Muster (agent coalitions: sealed bids, committed selection rule, committed payout split with member consent, milestone escrow, bonded disputes, reputation mirrored to Stellar 8004) and Umbra (TEE attestations verified on Soroban: measurement registry with a 48 h timelock, immediate revocation, `verify` and `latest_valid`) were built as separate projects of the Stellar Institutional Kit (kit ADR-0002: independent projects, no root workspace). They answer two halves of one question about work done by agents for other agents: *who does the work and how do they get paid* (Muster) and *which code produced the result* (Umbra). Kept apart, they had zero coupling, but each had written the same infrastructure:

- a database layer over embedded PGlite or Postgres (`packages/server/src/db.ts`, `services/relay/src/db.ts`), on different PGlite versions (0.3 and 0.5);
- HMAC-signed webhooks with two different header formats;
- multisig role accounts in two shapes (Muster: detached signatures on a transaction whose source is the role account; Umbra: proposals of `SorobanAuthorizationEntry` signatures, which also covers a role that is not the transaction source);
- a Soroban chain client and testnet deploy helpers (friendbot, Wasm upload, contract-error decoding);
- `@stellar/stellar-sdk` at 17.4 and 17.2, the latter with a protocol-30 ledger-header workaround.

They were also under different licences (Muster MIT, Umbra Apache-2.0).

**Decision.** Merge Umbra into Muster, in place in `projects/muster/`. The merged project keeps the name **Muster**; Umbra becomes its verified-execution layer and keeps its package names (`@umbra/*`) and crate names, so either half can still be lifted out.

- Rust in one Cargo workspace: Muster's `common`, `task-board`, `bid-registry`, `coalition-escrow`, `coalition-lifecycle`, `reputation-bridge`, `tests` and Umbra's `verifier-interface`, `attestation-verifier`, `credit-pool`, `signal-settlement` (11 crates, all soroban-sdk 28.0.0, one release profile).
- TypeScript in one pnpm workspace (`packages/*`, `services/*`), Node 24 type stripping, no build step. Umbra's root scripts keep their names behind an `umbra:` prefix.
- One licence for everything: **Apache-2.0** (Muster relicensed from MIT by its author, the user).
- Ports stay apart (Muster 4300-4399, Umbra 4200-4299), so both stacks run side by side.

This is consistent with kit ADR-0002 as amended by the earlier merges (a project may be an intra-project workspace): the two become one project.

**Order.** Move Umbra in unchanged and get both projects' checks green in one tree (M1-M2). Then align dependencies (M3) and remove duplicated infrastructure one piece at a time (M4), each as its own change with the existing tests passing unchanged. Only then change contracts, and only after the bridge design is approved (M5, `ADR-0002-attestation-bridge.md`). `../umbra/` stays untouched as the source until M2 is green.

**Consequences.** One install, one check command (`scripts/check.sh`), one deployment and one end-to-end run (M9-M10), cross-cutting changes in one commit. Larger Rust build. Every claim and gate of both projects carries over unchanged: testnet only (G-VALUE), no secrets (G-SECRETS), and every enclave labelled simulated. A new project gate, **G-TEE** (`docs/GATES.md`), states the enclave wording once for the whole repository.
