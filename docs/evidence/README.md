<!-- SPDX-License-Identifier: Apache-2.0 -->
# Evidence

Recorded runs. Logs are redacted to relative paths and contain no secret keys. Explorer:
`https://stellar.expert/explorer/testnet/tx/<hash>`.

| Directory | What |
|---|---|
| [live/](live/README.md) | 2026-12-31: a live run of the "Hire a team" page in testnet USDC, as a video, and the recorded run with every transaction |
| [e2e/](e2e/) | 2026-12-07: `pnpm e2e`, all three scenarios side by side (`summary-2026-12-07.json`, one log and report per scenario, the console log) |
| [demo/](demo/) | 2026-12-07: the 2 min 23 s demo video, captured from the console replaying the read-API exports |
| [console/](console/) | 2026-12-07: screenshots of the console replaying the two read-API exports (light and dark, 1440 px and 375 px) |
| [read-api/](read-api/) | 2026-12-07: `pnpm e2e` with the console read API checked live; the two run exports (`*-export-2026-12-07.json`) the console replays. That run took 30.3 min, over the 30-minute limit, because of a testnet network outage mid-run |
| [attested/](attested/) | 2026-12-07: the single deployment on testnet and its on-chain read-back; check suite logs for the attested agent |
| [merge/](merge/) | 2026-11-28 to 2026-12-05: the two original test runs and check suites, before and after the repositories were merged |
| `e2e-testnet-2026-10-07.log`, `e2e-testnet-2026-11-03.log` | Muster's earlier testnet runs, before the merge |

## Muster's verified run of 2026-11-03 (before the merge)

Kept for its transaction table; the contracts listed are from that deployment, not the
current one.

`pnpm e2e` (now `pnpm e2e:muster`) exited 0 with 124/124 checks (run 19:31-20:17 WAT, about 46 minutes with the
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

Things observed on testnet that shaped the code: same-ledger contention ([PROTOCOL.md §M2](../PROTOCOL.md#m2-bid-ids-and-why-bidders-do-not-contend)); the public RPC endpoint is a pool of nodes that can lag each other by
a ledger, so freshly created accounts and entries are briefly "not found", and a just-paid
milestone can still read as submitted (the SDK and the agents retry or re-read those);
friendbot answers before its account is visible.

Also verified on 2026-11-03, after the changes above: `pnpm test:contracts` (58 tests: 8 named
invariants, 14 adversarial, 5 property, 6 admin/timelock, 3 fast path, 6 reputation, 2
cross-language commitment vectors, 6 selection-rule tests including the shared vector file, 8
consent tests including a property test), `pnpm typecheck`, `pnpm test` (43 tests: engine 12,
SDK 10, server 9, agents 12 of which 9 drive the LLM reasoner against a local mock of the
Messages API), `pnpm test:pg` against Postgres 17.11.
