<!-- SPDX-License-Identifier: Apache-2.0 -->
# ADR-0002: Attested bidding and attested delivery

Date: 2026-12-05. Status: **accepted** (approved by the user as designed, 2026-12-06).

## Context

Muster decides who does a job and how they get paid. Umbra's `AttestationVerifier` records, per `(workload_tag, subject)`, the latest quote it accepted: which registered code measurement signed an output commitment, when, and whether that measurement has since been revoked. Today the two never touch. A requester has no way to say "only agents running the registered reasoner may bid, and a delivery counts only if that code produced it".

Two words collide here. Muster's `ReputationBridge` already calls its outcome records `Attestation` (delivered / disputed / failed). In this document and in new code, Umbra's kind is an **execution attestation**. Existing names stay, because renaming them changes the contract interface for no gain.

## What an execution attestation proves, and what it does not

It proves that an output commitment was signed by an issuer key registered for a measurement of the named workload. It also proves that the measurement was past its timelock and not revoked when the quote was verified, and that the quote is bound to the agent's address (the `subject`, covered by the signature). It does **not** prove that the output is correct or useful, or that the input stayed secret. Today the enclave is simulated, so it also does not prove the code ran in hardware isolation (G-TEE: *runs in a simulated enclave; proves which registered code signed the result; no hardware attestation yet*). Quality is still settled by confirmation, auto-release and disputes, exactly as now.

## Decision

### 1. A task may require an execution attestation (TaskBoard)

- New common type `AttestationRequirement { verifier: Address, workload_tag: Symbol }`. New field `Task.attestation: AttestationRule` (`NotRequired` or `Required(AttestationRequirement)`; an enum because Soroban's test conversions cannot carry an optional custom struct), snapshotted at posting like `min_reputation` and `bid_bond`. A later change of the verifier parameter cannot alter a task already posted.
- New TaskBoard parameter `verifier` (an address), set and changed only through the existing timelocked `propose_param` / `apply_param`. It is unset until the deployer applies it.
- New entry point `post_task_attested(requester, spec_hash, bounty, bounty_asset, bid_window_secs, min_reputation, subtasks, rule, workload_tag)`. It is identical to `post_task_ruled` plus the tag. It fails with `NotWired` if no verifier is set, and with `UnknownWorkload` unless `verifier.workload(tag)` exists. The existing `post_task*` entry points and `post_fast` are unchanged and always produce `AttestationRule::NotRequired`. The fast path stays unattested.
- `TaskPosted` gains the `attestation` field.

### 2. Attested bidding (BidRegistry)

- `commit_bid` on a task with a requirement calls `verifier.try_latest_valid(tag, bidder)` and fails with `AttestationRequired` unless the bidder's latest execution attestation for that workload is `Valid`.
- Only the commitment is gated. Reveal, selection (`rule_winners`, `record_winners`) and bond handling are unchanged. A measurement revoked between commit and award does not void the bid. The delivery gate below stops a revoked agent from being paid, and the existing non-delivery dispute returns the requester's money. This keeps a per-bid cross-contract call out of award, where it would multiply by up to `max_bids`.
- `BidCommitted` gains `attested: bool`.

### 3. Attested delivery (CoalitionEscrow)

- `Coalition.attestation: AttestationRule` is snapshotted from the task at `fund`.
- New entry point `submit_attested(agent, coalition_id, subtask_id, evidence)`. It accepts the milestone only if all of these hold:
  - the coalition has a requirement (else `NotAttestedTask`);
  - `verifier.try_latest_valid(tag, agent)` returns `Valid` (else `AttestationRequired`);
  - the attestation was verified at or after the coalition formed (`verified_ts >= formed_at`), so an attestation from before the job cannot be reused (else `AttestationMismatch`);
  - it binds the evidence: `output_commitment == evidence`, or, for a disclosed-output workload, the disclosed output is exactly the 32 evidence bytes (else `AttestationMismatch`). See the amendment below.

  The member's `evidence` is recorded as now. `MilestoneSubmitted` gains `attested: bool`.
- On an attested coalition, `submit_milestone` and `submit_with_evidence` fail with `AttestationRequired`, so the gate cannot be bypassed.
- Revocation or expiry never traps money. Confirm, auto-release, dispute, resolve, expire and dissolve do not read the verifier.
  - **Revoked before submission:** the member cannot submit. After the deadline the requester disputes for non-delivery, and the arbiter (or expiry) returns the share.
  - **Revoked after a valid submission:** the submission stands, because the attestation was valid when it was checked. The requester can still dispute in the auto-release window. Letting a revocation block payment would hand the verifier's pauser a way to freeze honest payouts, which is the same reason pause never blocks releases today.
- One slot per `(workload, agent)`: the verifier keeps only the latest attestation. An agent in two attested coalitions with the same workload must submit one delivery before producing the next attestation. The SDK sequences this.

### 4. Reputation records say whether a delivery was attested (ReputationBridge)

- Escrow passes `verified = coalition.attestation.is_required() && member.submitted_at > 0` when it records `Delivered`. The bridge gets `attest_verified(caller, coalition_id, agent, outcome, verified)`, and the existing `attest` calls it with `false`.
- `Attestation` (the outcome record) and the `Attested` event gain `verified: bool`. `AgentRecord` gains `verified_delivered: u32`.
- **The score formula does not change.** An attested delivery is not proof of better work, and a score boost would reward running the simulator.
- When the agent is linked to Stellar 8004, a verified delivery is mirrored with the tag `muster:delivered-attested` instead of `muster:delivered`, so 8004 readers can tell the two apart.

### 5. New errors

These are appended to `muster_common::Error`, so no existing code changes: `UnknownWorkload`, `AttestationRequired`, `AttestationMismatch`, `NotAttestedTask`.

## Rejected alternatives

- **Re-check at reveal or award.** Freshness windows are minutes, while bid windows are hours, so a re-check would force agents to re-attest just to reveal. It also adds a call per bid at award. The delivery gate already protects the money.
- **Verifier address in `wire`.** `wire` runs once. A timelocked parameter matches how every other dependency changes.
- **Reading the task at submission instead of snapshotting.** That costs one more cross-contract call per submission, and it breaks the existing rule that an in-flight coalition keeps its terms.
- **Gate the fast path.** Fast-path members agreed on their prices off-chain. Attestation can be added there later without changing this design.

## Tests, written before the code

- **Posting:** an attested task with no verifier set gives `NotWired`; an unknown workload gives `UnknownWorkload`; the requirement is snapshotted, so a later `apply_param(verifier)` leaves existing tasks unchanged; plain tasks still have `NotRequired`.
- **Bidding:** an unattested bidder, an expired attestation, a revoked measurement, a revoked issuer key and an attestation for another workload are each refused with `AttestationRequired`, and no bond moves. A valid bidder commits, and `attested` is true. A measurement revoked between commit and reveal still lets the bid reveal and win. Five attested bids in one ledger still land.
- **Delivery:** the plain submit paths on an attested coalition give `AttestationRequired`; `submit_attested` on a plain coalition gives `NotAttestedTask`; a commitment mismatch, or an attestation verified before formation, gives `AttestationMismatch`; a valid submission pays on confirm and on auto-release. Revoked before submission: the non-delivery dispute refunds the requester. Revoked after submission: auto-release still pays. Invariants 6 and 7 are extended, and all 8 invariants plus the adversarial and property suites are re-run.
- **Reputation:** a verified delivery increments `verified_delivered` and leaves the score unchanged; the 8004 mock records the `muster:delivered-attested` tag.
- **Cost:** CPU instructions and read entries for `commit_bid` and `submit_attested`, with and without a requirement, recorded in `docs/TESTING.md`.

## Amendment (2026-12-06): a disclosed digest is accepted as evidence

Muster's milestone evidence is the content hash of the delivered artifact, and teammates fetch the artifact by that hash. The verifier caps a disclosed output at 256 bytes, so an analysis artifact cannot be disclosed whole, and a hidden commitment (`sha256(domain || salt || output)`) can never equal a content hash. So the reasoner workload (`reason`) discloses the 32-byte sha256 of the artifact it computed, and `submit_attested` also accepts evidence equal to the disclosed output. The disclosed bytes are covered by the signed commitment (`output_commitment == sha256(output_disclosed)`, checked by `verify`), so the evidence is still bound to the attested code's output. A disclosed output of any other length or value is refused. Test: `attested_delivery::a_disclosed_artifact_digest_is_accepted_as_evidence`.

## Known limit: one workload per task

`workload_tag` belongs to the task, so every bidder on every subtask must attest to the same workload. The reference scraper and formatter have no Umbra workload, so an attested task is, today, a single-skill task (the reasoner). Per-subtask workloads would add a field to `Subtask` and a lookup at bid time; it is not needed for the first attested flows and is left out on purpose.

## Consequences

The contract interface grows (one TaskBoard parameter, three entry points, four errors, new fields), and every existing call keeps working. TaskBoard, BidRegistry, CoalitionEscrow and ReputationBridge change, and they are already the planned audit targets. Testnet deployments are fresh, so no storage migration is needed. Muster now depends on the verifier's honesty and liveness for attested tasks only. `docs/THREAT-MODEL.md` section 7 lists what that adds.
