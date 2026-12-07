<!-- SPDX-License-Identifier: Apache-2.0 -->
# Threat model

Status: draft for testnet work. Not reviewed by an external party. Nothing here has been
audited.

Part M covers the coalition contracts: who can take money, block it or bend a selection.
Part U covers the attestation layer from Umbra, keeps its original section numbers (§0 to
§7, cited elsewhere), and ends with the bridge between the two (§7).

Two rules govern every claim here and in any Muster material: no claim is stronger than the
evidence for it; and nothing is described as unbreakable, guaranteed, private or
hardware-attested. Attestations come from a simulated enclave: they prove which registered
code signed a result, not hardware isolation (gate G-TEE, [GATES.md](GATES.md)).

# Part M: coalition contracts

## M1. Assets

| Asset | Where | Worth protecting because |
|---|---|---|
| The bounty | CoalitionEscrow, per coalition, from `fund` until each milestone is paid or refunded | it is the requester's money until a member has earned it, then the member's |
| Bid bonds | BidRegistry, from `commit_bid` until reveal, sweep or cancel | they make a bid cost something, which is what deters spam bidding |
| Dispute bonds | CoalitionEscrow, while a dispute is open | they make a frivolous dispute cost something |
| The selection | which bid wins each subtask | a requester who can choose freely can favour itself or a friend |
| Reputation | ReputationBridge native log, mirrored into Stellar 8004 | it feeds the weighted selection rule and other parties' decisions |
| Sealed bid terms | the bidder's salt store until reveal | a price seen early can be undercut |

## M2. Attackers and what they can do

| Attacker | Wants | Can | Cannot, and why |
|---|---|---|---|
| Requester | work without paying, or a cheaper or friendlier winner | cancel before the award (bidders get their bonds back); dispute a submitted milestone to delay it up to the dispute expiry, at the risk of its bond; post `Manual` tasks, whose selection is unverified by design; bid under another identity | take back funded money by direct call (invariant 6); award anyone but the rule's winners on a task committed to `price_only` or `price_reputation_weighted` (`RuleViolation`); change the rule, the split or any parameter of a task in flight (snapshotted) |
| Bidder | win without being cheapest, or learn others' prices | commit and never reveal (forfeits its bond to the requester); bid under many identities (pays a bond each; bounded only by `min_reputation`) | open someone else's commitment or replay its own on another task, subtask or deployment (the commitment binds the bidder, task, subtask and registry; [PROTOCOL.md §M1](PROTOCOL.md#m1-bid-commitment)); see a price before the reveal window |
| Member | be paid without delivering, or be paid more | stay silent on a below-bid split and hold the deposit for the acceptance window; dispute its own milestone | be paid twice (invariant 4); be paid for a milestone that was never submitted except through the arbiter; be made to work for less than it bid without signing the amount |
| Arbiter (2-of-3) | favour one side | rule any outcome on a disputed milestone, or let it expire | move anything but the disputed share and its bond; act with one signer |
| Admin (2-of-3) | change the rules | queue any parameter change, visible on-chain for the timelock before it applies | change a task or coalition already in flight; act with one signer; skip the timelock |
| Pauser (1-of-2) | stop the system | block new tasks and fundings | block any payout, refund, acceptance or dispute (invariant 7) |
| API or indexer operator | lie to clients, or steal | serve a stale or wrong read model; withhold service | sign anything: the API never holds a key, and clients can read the chain directly |
| RPC node | censor or delay | delay or drop a transaction; serve stale state | forge a transaction or a ledger entry that the network accepted |
| Observer of the chain | front-run | see that a bid was committed, and by whom | see its price before the reveal |

## M3. Controls

| Control | Where | Evidence |
|---|---|---|
| Sealed bids bound to bidder, task, subtask and deployment | `contracts/common/src/commitment.rs`, mirrored in the SDK with a shared test vector | `copied_commitment_cannot_be_opened_by_the_copier`, invariant 2 |
| Selection rule committed at posting and recomputed at award | `BidRegistry.record_winners` | contract tests and the shared 45-case vector file; refused on testnet in `pnpm e2e:muster` |
| Explicit consent to any amount below a bid | `CoalitionEscrow.accept_split` / `decline_split` / `abort_unformed` | 8 consent tests including a property test; testnet scenarios 1, 3 and 5 |
| Funds leave formed coalitions only by confirm, auto-release or ruling | CoalitionEscrow | invariant 6, adversarial suite |
| Every stuck state has a permissionless exit | `auto_release`, `expire_dispute`, `abort_unformed`, `sweep_unrevealed` | testnet scenarios 2 and 5; [SPEC.md §7](SPEC.md#7-disputes-reputation-and-the-native-score) |
| Timelocked, snapshotted parameters | `contracts/common/src/admin.rs` | admin/timelock tests; refused early on testnet |
| Multisig roles with master weight 0 | the role accounts | one signature refused by the network on testnet, two accepted |
| Reputation writes never block payouts | `try_attest`, `try_validation_response` | `a_broken_external_registry_never_blocks_a_payout` |
| No keys in the API | `packages/server` returns unsigned XDR | by construction; SEP-10 reads real signer sets |

## M4. Known gaps

- **Sybil bidders.** The rule constrains the requester's choice among the bids, not who is
  behind them. Without a `min_reputation` floor, Sybils only pay bonds. The native score is
  simple (`20*delivered + 5*disputed - 25*failed`, clamped) and can be farmed with
  self-dealing jobs that cost only fees and bonds.
- **`Manual` selection is unverified**, and it is the default of `post_task` and the fast path.
- **A requester can always decline to award** by cancelling.
- **Consent griefing.** A below-bid member can hold the deposit for the acceptance window at no
  cost to itself.
- **Delay by dispute.** A requester can delay a submitted milestone up to the dispute expiry, at
  the risk of its bond.
- **No output verification.** Muster does not check that work is correct; confirmation,
  auto-release and disputes settle quality. An attestation does not change that.
- **One designated arbiter**, not a juror set: no voting, staking or appeal.
- **Same-ledger creations conflict** for task, coalition and dispute ids; the SDK retries, a
  third-party client must too.
- **Token assumptions.** The escrow assumes a well-behaved token (a Stellar Asset Contract).
- **Demo key custody.** In the reference deployment every role signer key is a file in one
  directory on one machine: the mechanism is shown, the separation of people is not.

# Part U: attestation layer

Status: draft for Phase 0-2 testnet work. Not reviewed by an external party.

This document is a product deliverable (PRD Goal 2), not an appendix. It says
what Umbra's design does and does not protect, against whom, and on what
evidence. Where the evidence is thin, it says so.

Two rules govern every claim here and in any Umbra material:

1. No claim is stronger than the evidence for it.
2. Umbra is never described as unbreakable, military-grade, guaranteed, or
   free of side-channel risk. No vendor or academic result supports such a
   claim for any TEE.

## 0. What this repository actually runs

**The enclave in this repository is a simulator.** `services/enclave-sim` is an
ordinary Node.js process. It follows the protocol a TEE coprocessor would
follow (measured code bundle, issuer key, sealed inputs, signed quotes), and
that is all.

The simulator does not protect:

- **Confidentiality of inputs.** Anyone who can read the process memory, attach
  a debugger, or read its logs can see every decrypted input.
- **Confidentiality of the model or strategy.** The parameters sit in process
  memory and, in the demo, in the repository (`packages/workloads/src/demo-params.ts`).
- **Integrity of execution.** Anyone who controls the host can run different
  code and still sign a quote carrying the "right" measurement. The measurement
  is computed by the simulator about itself; no hardware vouches for it.
- **The issuer key.** It is a file on disk (`.umbra/enclave-<vendor>.issuer-seed`).
  Anyone who reads that file can forge quotes that the on-chain verifier accepts.
- **Anything against the operator of the host.** There is no isolation boundary.

Two further "vendors" exist, and neither is a TEE either. `sim-phala` is the
Umbra enclave app (`services/enclave-app`) running on an ordinary process next
to the **dstack simulator**, which serves a canned TDX quote that does not
verify. `sim-acurast` is the same app running under an **in-repo mock** of the
Acurast processor runtime with a software key. Everything above applies to
both. They exist to exercise the adapter code paths, the evidence formats and
the bindings; they are evidence of nothing about hardware.

What the simulator does let us test for real, on testnet: the on-chain
verifier's rules, revocation, replay protection, freshness, the multi-issuer
registry, the relay, and downstream gating. Those results carry over to a real
TEE. Nothing about confidentiality carries over, because nothing about
confidentiality was tested.

The remainder of this document describes the threat model of the **intended**
system, with a real TEE behind the `TeeAdapter` interface. Sections are marked
where a statement is a design intention that has not been exercised.

## 1. What Umbra claims, precisely

With a real TEE, a verified attestation means:

> A key that the registry governance accepted as living inside an enclave with
> measurement M signed a statement that M ran on some input and produced an
> output with commitment C, for subject S, at time T; and at verification time
> M and its issuer key were registered, past their timelock, and not revoked;
> T was within the workload's freshness window; and this (M, nonce) had not
> been verified before.

It does **not** mean:

- that the output is correct for any particular model (that is verifiable
  inference, a different problem; Umbra attests *which code ran*, not that the
  computation was *mathematically proven*);
- that the input was truthful (the enclave computes on what it is given);
- that the hardware was not compromised at the time (see §3);
- that the inputs stayed secret (confidentiality depends entirely on the TEE
  holding, which is the part with known, unresolved weaknesses).

## 2. Assets

| Asset | Where it lives | Why an attacker wants it |
|---|---|---|
| Model weights / strategy parameters | Inside the enclave | Copy the operator's edge; reverse-engineer scoring |
| Per-request inputs (borrower data, market view, inventory) | Sealed in transit, plaintext only inside the enclave | Privacy breach; front-running |
| Hidden outputs before reveal (e.g. a trading signal) | Inside the enclave; sealed to the operator | Front-running |
| Issuer signing key | Inside the enclave | Forge attestations for arbitrary outputs |
| Registry admin signer keys | Three signers, any two required (a multisig Stellar account); none held by the relay | Two of them together can register a malicious measurement |
| Pauser signer keys | Two signers, either sufficient; one held by the relay for one-call revocation | Deny service by revoking; if both are lost, block incident response |
| Relay fee key | Relay host | Spend the relay's XLM on fees; nothing else |
| Downstream funds | The downstream contract, never the verifier | The actual payout of a forged attestation |

Deliberately **not** an asset inside the enclave: any long-lived, catastrophic
secret (an operator's treasury key, a full customer database). See control C2.

## 3. Attacker classes

The PETS 2022 survey of TEE-assisted confidential smart contracts
(arXiv:2203.08548) found that none of the surveyed systems had remedied
physical side-channel attacks, and characterised them as inherent weaknesses of
the approach. The research summarised in the PRD reports that new attacks on
Intel SGX continued to be published through 2025, including attacks that
recover attestation keys. Umbra's design therefore assumes a trusted
measurement **will** eventually be publicly broken. (The PRD notes that the
exact 2025 citation must be re-pulled before this document is used externally;
that has not been done here.)

### 3.1 Remote attacker (network access only)

Can talk to the relay API, the chain, and whatever network surface the enclave
host exposes.

| Can | Cannot (given the stated assumption) |
|---|---|
| Submit arbitrary quotes to `verify` (it is permissionless by design) | Get a quote accepted without a registered, unrevoked issuer key's signature (assumes ed25519 and the issuer key hold) |
| Replay an observed quote | Have it accepted twice (nonce check), or after its window (freshness check), or on another network, verifier deployment, workload or subject (all bound into the signed message) |
| Observe all on-chain data: measurements, issuer keys, commitments, disclosed outputs, timing and frequency of attestations | Read sealed inputs or sealed replies in transit (assumes X25519 + AES-256-GCM and the enclave's encryption key hold) |
| Try to brute-force a hidden commitment for a low-entropy output | Succeed without the 32-byte random salt |
| Attack the relay host | Gain anything beyond the relay's own keys and what the relay sees (§5) |
| Exploit a bug in the workload code, the enclave runtime, or the verifier contract | — this is ordinary software risk; it is not mitigated by the TEE and is not audited yet |

Metadata is not hidden. Who requests attestations, how often, and for which
workload is public. For some strategies that alone is a leak.

### 3.2 Co-located tenant (shares hardware with the enclave)

A cloud neighbour, or malicious code on the same host outside the enclave. This
is the classic position for microarchitectural side channels (cache timing,
speculative execution, and related classes).

| Can (realistically, per the published literature) | Cannot / is bounded by |
|---|---|
| Possibly extract secrets processed inside the enclave: inputs, parameters, hidden outputs | Nothing in Umbra prevents this. It depends on the hardware generation, microcode level, and how the workload code is written. Umbra's workload code is **not** written to be constant-time. |
| Possibly extract the issuer key, in the worst published attack classes | If so: forge attestations until the measurement is revoked (C3), each valid for at most one freshness window (C1), each bounded by downstream caps (C5) |
| Degrade or deny service | Availability is not a TEE guarantee |

What breaking the TEE from this position gives the attacker: **confidentiality
of everything that passes through that enclave, and possibly the ability to
forge its attestations.** What it does not give: any other measurement's key,
the registry keys, downstream funds beyond what downstream contracts allow per
attestation, or anything the operator kept out of the enclave.

Past confidentiality cannot be restored by revocation. If inputs sealed to a
compromised enclave were recorded by an attacker, they are disclosed. Revoking
stops future damage only.

### 3.3 Physical attacker (hands on the host)

The hosting provider, a data-centre insider, or anyone with physical access:
bus probing, fault injection, voltage glitching, cold boot, or simply operating
the machine.

| Can | Bounded by |
|---|---|
| Everything in 3.2, generally more reliably | Same controls: C1, C2, C3, C5 |
| For device-based TEEs (phones, as in Acurast's model), physical possession is the normal case, not an exotic one | Vendor-specific hardware protections that Umbra has **not** evaluated |
| Withhold service or selectively censor requests | Multi-issuer registry (C3) allows moving to another vendor |

A hosting provider is in this class by default. "Partner-hosted TEE" means the
partner is a party you are trusting not to mount, or to be unable to mount,
these attacks.

### 3.4 Insiders and key holders

Not TEE attacks, but they matter as much.

| Party | Can | Bounded by |
|---|---|---|
| One admin signer | Nothing on their own: the admin account needs two of its three signers (enforced by the Stellar host; shown on testnet in `pnpm e2e`) | — |
| Two colluding or compromised admin signers | Register a measurement for a key they control, then forge any attestation; replace the admin account's signers; replace the pauser | 48 h timelock: the registration is public for 48 h before it has effect, and a pauser can revoke it while pending. On the testnet demo the timelock is shortened (see README); a short timelock gives essentially no protection |
| An admin signer who signs without verifying evidence | The same outcome, by negligence: a second signer who also does not check turns the 2-of-3 into a rubber stamp | Process only: each signer runs `pnpm umbra:attest:phala` themselves. Nothing technical forces it |
| One pauser signer | Revoke healthy measurements (denial of service) | Cannot grant trust. Admin can replace the pauser |
| Relay operator | Drop or delay submissions; decline to submit a signed admin proposal (any signer can submit it instead); misuse the one pauser signer key it holds (revocation only); see everything in §5 | Cannot forge, alter, or redirect a quote; cannot extend its validity (`expires_at` is anchored to the enclave's timestamp); cannot replace a newer attestation with an older one (`Superseded`) |
| Workload author | Ship code that leaks inputs through its output | The measurement pins the code so it can be reviewed; Umbra does not review it for you |

### 3.5 Whoever verifies the hardware evidence

The contract checks an ed25519 signature. It cannot check that the signing key
lives in a TEE. That link is established once, off-chain, when a
`(measurement, issuer key)` pair is registered (`docs/tee-adapters.md`). It is
the system's root of trust and it is not on-chain.

| Trusted for | Who or what | What goes wrong if it fails |
|---|---|---|
| Checking evidence before signing a registration | Two of three admin signers | An unattested key is registered; every "attestation" from it is a forgery the chain accepts |
| The verdict on a TDX quote | Intel's signing keys and TCB data; the `@phala/dcap-qvl` implementation (unaudited here); the PCCS for freshness | A quote from compromised or out-of-date hardware is accepted |
| The verdict on an Acurast processor | The Acurast chain's runtime, validators and attestation policy; the processor's own statement of its deployment keys | As above, with a larger and less inspectable trusted set. No verifier for this exists in the repository |
| What the measured code is | A human comparing `compose_hash` and the OS registers with what they reviewed | Attested hardware running the wrong code is registered |
| Freshness of the hardware statement | Nobody, automatically | A platform whose TCB was fine at registration and has since been broken keeps its registration until someone revokes it |

The last row is a real gap: an on-chain attestation means "a registered key
signed this", and the hardware check behind that key is as old as its
registration. Per-execution hardware quotes verified on-chain would close it;
that is not built.

## 4. Compensating controls

These are the actual security posture. None of them prevents a TEE break; each
bounds what a break is worth.

| # | Control | What it bounds | Where | Evidence in this repo |
|---|---|---|---|---|
| C1 | Short, per-workload freshness windows; expiry anchored to quote time; windows can be shortened but not lengthened in place | Time value of one forged or stolen attestation | `AttestationVerifier::verify`, `status` | Unit + property tests; rejected on testnet in `pnpm e2e` |
| C2 | No catastrophic secret lives only in the enclave | Worst case of a full break is "this workload's sessions", not "the operator's treasury" | Design rule; the relay and workloads hold no downstream signing keys | Design rule only. Nothing technical stops an operator from violating it |
| C3 | Multi-issuer registry and immediate revocation, by measurement or by issuer key | Blast radius of one vendor's or one hardware generation's break | `revoke_measurement`, `revoke_issuer`, `status` | Unit + property tests; incident drill on testnet |
| C4 | Slow to grant, fast to remove: timelocked registration, non-upgradeable verifier | Silent extension of trust by a compromised admin | Constructor `timelock_s`, no upgrade entry point | Tests. Production value is 48 h; demo uses seconds |
| C10 | Two-of-three admin, one-of-two pauser, as multisig Stellar accounts; the relay holds no admin key | What one stolen or coerced key can do: nothing for an admin signer, revocation only for a pauser signer | Account thresholds enforced by the Stellar host; `services/relay/src/multisig.ts` | Offline tests of the proposal format; on testnet in `pnpm e2e`: one signature fails in a ledger, two succeed |
| C5 | Downstream contracts keep their own limits | Funds at risk per bad attestation | `credit-pool`: per-loan cap, one loan per borrower, one loan per attestation | Unit tests; exercised on testnet |
| C6 | Replay protection per (measurement, nonce); signature bound to network, verifier, workload, subject | Reuse of a legitimately produced quote | `verify`, `quote_message` | Tests; on-chain failed transaction in `pnpm e2e` |
| C7 | Revocation re-checked at read time | Acting on an attestation whose measurement was broken after verification | `status`, `latest_valid` | Tests; drill shows the pool refusing a borrower after revocation |
| C8 | Written, drilled incident response | Time to contain after public disclosure | `docs/incident-response.md`, `pnpm umbra:drill` | Drill run on testnet with simulated enclaves |
| C9 | Monitoring of disclosures (CVE feeds, vendor bulletins) | Time to detect | Operational process | **Not implemented.** The relay monitors the on-chain registry only |

### An honest limit on C1 and C3

Freshness windows and revocation bound damage from the moment a break is
**known**. The realistic pattern in the SGX literature is published research,
which gives a detection signal. A break that is exploited silently, before
anyone publishes, is bounded only by C2 and C5. Umbra has no mechanism to
detect a silent compromise.

### On already-verified attestations

When a measurement is revoked, `latest()` still returns the stored record, but
`status()` reports `Revoked` and `latest_valid()` fails. The PRD's drill
language says existing valid attestations are "unaffected"; we read that as
"attestations from other measurements, and the historical record". Treating
attestations from a measurement now known to be broken as still valid until
they expire would be the weaker choice, and windows are short enough that the
cost of the stricter reading is small. Downstream contracts that prefer the
other policy can read `latest()` and decide for themselves.

## 5. What the relay sees

The relay is not inside the trust boundary for confidentiality, by design.

| The relay sees | The relay does not see |
|---|---|
| Subject address, workload tag, chosen enclave, timing | Plaintext inputs: clients seal them to the enclave's encryption key, and the relay refuses anything that is not a sealed box |
| Sealed inputs and sealed replies (ciphertext) | Hidden outputs: sealed by the enclave to the client's reply key |
| Quotes, commitments, and disclosed outputs (all public on-chain anyway) | Model or strategy parameters |
| Its own fee-paying key; one of the two pauser signer keys; admin proposals and the signatures collected for them | Any admin signer key; any key that authorizes a downstream action |

Clients must not take the relay's word for which key to seal to. The client
flow in `scripts/lib/client.ts` checks the enclave's key-binding signature and
compares the (measurement, issuer key) pair with the on-chain registry before
sealing. With a real TEE, the missing link — that the issuer key really lives
in an enclave with that measurement — is established by the vendor's remote
attestation at registration time (`docs/tee-adapters.md`). In the simulator
that link does not exist.

The relay holds no admin key. Admin calls are drafted by the relay, signed by
two of the three admin signers on their own machines, and submitted by the
relay, which only pays the fee (`docs/PROTOCOL.md` §6). The relay does hold
one pauser signer key so that revocation is a single API call; that key can
only remove trust. In the testnet demo all signer keys are generated by the
deploy script and sit together in `.umbra/testnet.json`, which defeats the
separation; in production each signer generates and keeps their own key.

## 6. Known gaps

- No real TEE has been integrated. The Phala adapter has been run against the
  dstack simulator and the Acurast adapter against an in-repo mock of the
  processor runtime. Neither has been run against the vendor's service or on
  attested hardware.
- TDX quote verification (DCAP) is implemented and tested on a recorded quote
  from unrelated hardware. It has never verified a quote produced by Umbra's
  enclave app, because that app has never run on TDX.
- Acurast processor attestations are not verified anywhere: the chain reader
  the adapter needs is not implemented, so the real `acurast` vendor cannot
  be used.
- Hardware evidence is verified off-chain at registration only, which makes
  the admin signers and their tooling the root of trust (§3.5). Nothing
  re-verifies evidence after registration.
- The DCAP library, the enclave app and the adapters are unaudited, like the
  contracts.
- Workload code is not constant-time and has had no side-channel review.
- The 2025 SGX review cited by the PRD has not been re-pulled and pinned.
- No disclosure monitoring (C9). No bug bounty. No mainnet deployment, and the
  relay refuses to start against the public network.
- The demo generates every signer key in one place. The multisig mechanics are
  real; the custody separation is not demonstrated.
- The enclave clock is trusted for `ts`. A compromised enclave can post-date
  quotes by up to the allowed skew (60 s); it cannot exceed that.
- Sealed inputs have no forward secrecy beyond the enclave's key lifetime.

## 7. The Muster bridge (ADR-0002)

Status: ADR-0002 accepted 2026-12-06.

Attested tasks make Muster depend on the verifier. Plain tasks do not touch it. What that adds:

| Threat | Effect on an attested task | Control |
|---|---|---|
| Verifier admin multisig registers a malicious measurement | A bidder running unregistered code could pass the bid and delivery gates | 48 h timelock in production (`PRODUCTION_TIMELOCK_S`) gives the pauser time to revoke; the requirement names a workload, not a measurement, so requesters inherit the registry's policy, and [SPEC.md §8](SPEC.md#8-attested-tasks) says so |
| Verifier pauser revokes a measurement mid-job | The member cannot submit | Never traps money: the non-delivery dispute refunds the requester. Revocation after a valid submission does not block payment, so the pauser cannot freeze honest payouts |
| Relay withholds `verify` (liveness) | The agent cannot get a fresh attestation, so it cannot bid or deliver | Any relay address can submit a quote (the relay only pays the fee); agents can run their own. Missed deadlines go to the existing dispute path |
| An old attestation is replayed for a new job | A delivery is credited to code that did not produce it | `submit_attested` requires `verified_ts >= formed_at` and evidence bound to the attestation (equal to its output commitment or to its 32-byte disclosed output, [PROTOCOL.md §M5](PROTOCOL.md#m5-milestone-evidence-and-the-attestation-binding)); nonces are single-use in the verifier |
| Someone else's attestation is attached to an agent | A bidder borrows another agent's standing | The quote's `subject` is covered by the issuer signature, and the contracts look it up by the bidder's own address |
| One agent in two attested coalitions with the same workload | The second attestation replaces the first before the first delivery is submitted | The verifier keeps one slot per `(workload, subject)`. The SDK submits a delivery before requesting the next attestation, and a mismatch is refused (`AttestationMismatch`), never mis-credited |
| Simulated enclave (all enclaves today) | The issuer key lives in an ordinary process; whoever runs it can sign anything for the registered measurement | G-TEE: no hardware or confidentiality claims. The attestation proves only which registered key signed. Real hardware is roadmap P2 |
| Verifier contract replaced by the TaskBoard admin | New attested tasks point at a different registry | The `verifier` parameter is timelocked; in-flight tasks and coalitions keep the snapshotted address |
