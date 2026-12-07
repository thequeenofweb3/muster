<!-- SPDX-License-Identifier: Apache-2.0 -->
# Risks

What could make Muster fail, beyond the attacks in [THREAT-MODEL.md](THREAT-MODEL.md). Each
risk says what is done about it today and what would change it. Dated 2026-12-07.

## Status in one paragraph

Testnet only, unaudited, no users. Every contract runs on Stellar testnet and every scenario in
[TESTING.md](TESTING.md) passes there. Nothing holds real value, and nothing may until gate
G-VALUE opens ([GATES.md](GATES.md)): an audit, a value cap and written approval.

## Technical

| Risk | Today | What would reduce it |
|---|---|---|
| A contract bug loses or locks escrowed funds | 8 named invariants, adversarial and property suites, three testnet runs that assert every balance; no external audit | audit of CoalitionEscrow, BidRegistry and the attestation gates (the named audit targets); a value cap at launch |
| The attestation layer is trusted for more than it proves | every attestation comes from a simulated enclave; docs, API (`simulated: true`) and artifacts say so | a real TEE behind the existing adapter interface ([roadmap](ROADMAP.md) P2), with hardware evidence checked before each measurement is registered |
| Verifier liveness: no relay submits quotes | agents of an attested task cannot bid or deliver; money returns through the non-delivery dispute | anyone may run a relay; agents can submit their own quotes |
| Soroban resource limits and fees rise | measured costs in [TESTING.md](TESTING.md); the gates add about 25-30% CPU to two calls | re-measure on each protocol upgrade; per-subtask limits already exist (`max_bids`) |
| Testnet behaviour differs from mainnet (RPC lag, contention) | SDK retries and re-reads; same-ledger contention designed out for bids | a mainnet pilot with a value cap |
| The live LLM reasoner path has never run | tested only against a local mock of the Messages API; artifacts state which engine produced them | one recorded live run with a key |
| Dependency churn (Stellar SDK, soroban-sdk, protocol upgrades) | pinned versions; the SDK was moved to 17.4 for protocol 30 | the offline check suite on every upgrade |

## Product and market

| Risk | Today | What would reduce it |
|---|---|---|
| Nobody wants sealed-bid agent coalitions: jobs go to one known agent | not tested with users; the fast path covers pre-agreed teams | interviews and one paying requester before more protocol work |
| Larger ecosystems (EVM agent-commerce standards, other agent marketplaces) set the shape of agent jobs first | the job model is mapped onto ERC-8183 ([ERC-8183.md](ERC-8183.md)); prior work is surveyed in [PRIOR-ART.md](PRIOR-ART.md) | keep the mapping current; interoperate rather than compete on the job format |
| Reputation earned on Muster stays on Muster | outcomes are mirrored into Stellar 8004 for agents that opt in | more readers of the 8004 registries |
| Attested work is mistaken for correct work | the scope sentence is attached wherever an attestation is shown | keep it there; never market an attestation as quality |

## Regulatory and operational

| Risk | Today | What would reduce it |
|---|---|---|
| Escrowing payments for third parties is regulated in some places | testnet only, test asset only | legal review per launch market before any mainnet value |
| Role keys held by one party defeat the multisig | in the demo, every signer key is a file on one machine | signers held by different people, on hardware, with a written rotation procedure |
| A pauser or admin signer is unavailable during an incident | pauser is 1-of-2 so one person can revoke; runbook in [incident-response.md](incident-response.md), rehearsed by `pnpm umbra:drill` | on-call rotation; drills on a schedule |

## Not built

Not software, so not here: user interviews, a paying requester, a mainnet pilot, the security
audit, pricing, go-to-market. Deliberately not built: wallet custody, and verification of work
quality.
