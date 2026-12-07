<!-- SPDX-License-Identifier: Apache-2.0 -->
# Prior art

A dated survey of work close to Muster, so that nothing here is described as first or new
(gate G-NOVELTY, [GATES.md](GATES.md)). Searched 2026-12-07. Repository dates come from the
GitHub API on that day; statuses are what each source says about itself. Re-check before
quoting any of this in public.

**Summary.** Every part of Muster has close relatives. There are escrowed agent jobs on EVM
(Virtuals ACP, ERC-8183) and escrows on Stellar (Trustless Work, Pactwright, Delego). Sealed-bid
task awards exist as a draft standard (ERC-8469) and an Internet-Draft (PACT). Agent reputation
has a Stellar port (stellar-8004). On-chain TEE quote verification exists for real hardware
(Automata), and there is a TEE prototype that settles on Stellar (SDF's dark pool). This search
found no single source that combines sealed bids, per-milestone coalition escrow and an
attestation gate on Stellar. That is a search result, not a claim that none exists.

## Comparison

| Work | Chain | Status (as stated) | Shares with Muster | Differs |
|---|---|---|---|---|
| [Virtuals ACP](https://os.virtuals.io/acp/overview) | Base (EVM), multi-chain | live; described as the reference implementation of ERC-8183 | escrowed jobs with client, provider, evaluator; hooks | EVM; one provider per job; no sealed bids, coalitions or attestation gate in the pages read |
| [ERC-8183 Agentic Commerce](https://eips.ethereum.org/EIPS/eip-8183) | EVM | Draft, created 2026-02-25 | escrow, evaluator, 32-byte deliverable hash, permissionless refund after expiry | one provider and one payment per job; no milestones or coalitions. Mapping: [ERC-8183.md](ERC-8183.md) |
| [ERC-8469 Sealed-Bid Award for Task Tenders](https://eips.ethereum.org/EIPS/eip-8469) | EVM | Draft, created 2026-10-27 | commit-reveal bids on agent tasks, pluggable award rules | award only, by design: the tender "never holds the task reward, judges a deliverable, or records reputation"; meant to feed ERC-8183 |
| [IETF draft-laxsharma-pact](https://datatracker.ietf.org/doc/draft-laxsharma-pact/) ("Propose, Agree, Complete, Trust") | chain-agnostic protocol | Experimental Internet-Draft, -03 (2026-10-30) | sealed bids, escrow with a challenge window, verification tiers including TEE attestation, reputation from settled work, subcontracting | a protocol text, not deployed contracts; no coalition split with consent |
| [ERC-8004 Trustless Agents](https://eips.ethereum.org/EIPS/eip-8004) | EVM | Draft, created 2025-08-13 | identity, reputation and validation registries; validation names TEE oracles | registries only; no jobs or escrow |
| [trionlabs/stellar-8004](https://github.com/trionlabs/stellar-8004) | Stellar | Soroban port of 8004, testnet and mainnet ids in its README; last push 2026-11-14 | Muster writes settled outcomes into its Validation Registry | registries only |
| [Trustless Work](https://docs.trustlesswork.com/trustless-work/technology-overview/escrow-types) | Stellar | live on mainnet per [Circle's partner directory](https://partners.circle.com/partner/trustless-work) | milestone escrow on Soroban, dispute resolver role | general-purpose escrow for people and platforms; no bidding, agent reputation or attestation in its docs |
| [Pactwright](https://github.com/Pactwright/Pactwright-contracts) | Stellar | testnet, unaudited, v0.1.0-rc.1 | escrow for agent purchases released by a verifier's signed verdict | purchases with refunds, not bidding or coalitions; no TEE |
| [Delego](https://github.com/DelegoLabs/Delego-contracts) | Stellar | repository, no mainnet status found | Soroban escrow with time locks, refunds, disputes, several admins | delegated spending from a user to an agent; no bidding or attestation |
| [ai-net (Epta-Node)](https://github.com/Epta-Node/ai-net) and [CodedSceptre/ai-net](https://github.com/CodedSceptre/ai-net) | Stellar | testnet; its own issues say escrow is not built yet ([#482](https://github.com/Epta-Node/ai-net/issues/482), [#192](https://github.com/CodedSceptre/ai-net/issues/192)) | agents hiring agents on Stellar; a coordinator that splits work; staking bonds; disputes | no sealed bids, per-milestone escrow or attestation found |
| [Automata DCAP attestation](https://github.com/automata-network/automata-dcap-attestation) | EVM, Solana | live code | on-chain check of a TEE quote | verifies real Intel SGX/TDX quotes and certificate chains, which Umbra does not; no Stellar target |
| [SDF dark pool prototype](https://stellar.org/blog/developers/building-a-dark-pool-on-stellar-mpc-fhe-and-tees-compared) ([code](https://github.com/ymcrcat/stellar-dark-pool)) | Stellar | prototype, last push 2026-01-21 | TEE (Intel TDX on Phala Cloud) computation settled by a Stellar contract | a dark pool, not a job market; the post says the attestation check is client-side and names on-chain verification as a gap |
| [GhostBid](https://github.com/aarav1656/ghostbid) | 0G | README only, unverified | bids sealed to a TEE key, settled with an attestation | no reveal phase; different chain |
| [Google Research, outcome-based synthetic labour market using TEEs](https://research.google/pubs/system-for-a-secure-outcome-based-synthetic-labor-market-using-trusted-execution-environments/) | none | publication | TEE-gated agent work paid on outcome | research design, not deployed |

## What this means for how Muster is described

- Describe what Muster does and on which chain. Do not call it the first, the only, or new.
- The nearest standards are drafts that may change. ERC-8183 is the one with a reference
  implementation in production (Virtuals ACP), so it is the one Muster maps to.
- The attestation side is a **simulated** enclave. Automata verifies real hardware quotes and
  Umbra does not, so never compare the two as equals.

## Not found

No other project by the name "Pactwright" is related: [sb-dev/pactwright](https://github.com/sb-dev/pactwright)
is a code-change runtime. The ai-net results are three repositories with that name, one of them
a fork; the two that are not forks are listed above.
