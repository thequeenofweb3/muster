# Incident response: a trusted measurement is broken

This is the runbook for the scenario the design assumes will happen: a
vulnerability affecting the hardware generation, vendor, or code behind a
registered measurement becomes known. `pnpm umbra:drill` rehearses it against
testnet (with simulated enclaves).

## Roles

| Role | Holds | Does |
|---|---|---|
| Pauser on call | One pauser signer key (or the relay's pauser token) | Revokes. Does not need anyone's approval to do so: the pauser account is 1-of-2 |
| Incident lead | — | Owns the incident record and communications |
| Registry admin | Admin signer keys (2-of-3 multisig account) | Register replacement measurements through signed proposals (`pnpm umbra:admin`); subject to the timelock |

Revoking is deliberately cheap and unilateral. A wrong revocation costs
availability until a measurement is re-registered. A late revocation costs
whatever downstream contracts will pay out against forged attestations.
**When in doubt, revoke.**

## Triggers

- A CVE, vendor bulletin, or paper affecting the TEE generation behind a measurement.
- A vendor reports a compromise.
- Attestations appear on-chain that the operator did not request.
- A workload code bundle is found to leak inputs.
- The relay's monitor reports a revocation nobody on the team performed (treat as a possible pauser-key compromise).

## Steps

### 1. Revoke (target: minutes)

Through the relay, which also opens the incident record and notifies integrators:

```sh
curl -X DELETE "$RELAY/v1/workloads/$TAG/measurements/$MEASUREMENT_ID" \
  -H "authorization: Bearer $UMBRA_PAUSER_TOKEN" -H 'content-type: application/json' \
  -d '{"reason":"cve_2025_xxxx","source":"vendor_bulletin","description":"..."}'
```

This inserts an `incident_log` row, fires `incident.opened`, submits
`revoke_measurement` (effective in the ledger it lands in), records the
transaction hash, and fires `measurement.revoked`.

If the relay is down or its pauser key is unavailable, revoke directly with
either pauser signer. The pauser account's own key has weight 0, so the call
is authorized by a signer and paid for by any funded account. The relay's
monitor will notice within one polling interval and open the incident itself.

```sh
UMBRA_PAUSER_SIGNER_SECRET=S... UMBRA_FEE_SECRET=S... UMBRA_VERIFIER_ID=$VERIFIER \
  pnpm umbra:revoke --measurement <hex> --reason cve_2025_xxxx
```

If the issue is the issuer key or the whole vendor rather than one build, use
`revoke_issuer` (direct contract call), which stops every measurement
registered under that key.

Find measurement ids with `GET /v1/workloads/$TAG/status`.

### 2. Confirm containment

- `GET /v1/workloads/$TAG/status`: the measurement's state is `revoked`, with `revoke_tx_hash`.
- New executions routed to it return `409 measurement_revoked`.
- A quote from it submitted anyway is rejected by the contract with `MeasurementRevoked`.
- `status(tag, subject)` reads `Revoked` for subjects whose latest attestation came from it, so downstream contracts using `latest_valid` stop acting on them.
- Other measurements for the workload still verify.

### 3. Assess exposure

Revocation does not undo anything. Establish:

- **Which attestations were verified under the measurement** during the suspected exposure window: `attestation_submission` filtered by `measurement`, and the `AttestationVerified` contract events.
- **Which downstream actions consumed them.** Any action taken on an attestation from a compromised enclave should be treated as unverified.
- **Which inputs were sealed to the enclave.** Assume they are disclosed if the vulnerability affects confidentiality. This cannot be reversed.
- **Whether the issuer key is likely exposed.** If so, assume forgeries were possible for the whole exposure window, not just after disclosure.

### 4. Communicate

Pre-agreed plan:

| Audience | When | Content |
|---|---|---|
| Integrators (downstream contracts, relay API users) | Immediately, automatically | `incident.opened` and `measurement.revoked` webhooks |
| Affected agent operators | Within 1 hour of revocation | What was revoked and why; the exposure window; whether inputs should be assumed disclosed; which attestations to treat as unverified; how to re-attest |
| Public | Within 24 hours | Incident summary with on-chain transaction hashes. No minimising language |

Record that affected customers were told by closing the incident:

```sh
curl -X POST "$RELAY/v1/incidents/$INCIDENT_ID/close" \
  -H "authorization: Bearer $UMBRA_PAUSER_TOKEN" -H 'content-type: application/json' \
  -d '{"customer_comms_sent":true,"resolution":"..."}'
```

This sets `customer_comms_sent_at` and `closed_at` and fires `incident.closed`.
Do not close an incident before step 3 is complete.

### 5. Recover

- Affected subjects re-attest on a healthy measurement (another vendor, or a patched build).
- A patched build has a new measurement and must be registered by the admin; it becomes trusted only after the timelock (48 h in production). Until then, capacity comes from the other registered issuer. This is the reason the registry is multi-issuer from the start: with a single issuer, a break means at least 48 h of downtime.
- A revoked measurement can never be re-registered.

### 6. Review

Within a week: time from trigger to revocation, what the exposure assessment
found, whether downstream caps held, and what changes. Update
`docs/THREAT-MODEL.md` if an assumption turned out wrong.

## Drill cadence

PRD §10 calls for monthly pauser drills. `pnpm umbra:drill` deploys a fresh verifier
to testnet and walks steps 1, 2, 4 and 5, printing the transaction hashes and
the resulting `incident_log` rows. It does not rehearse step 3 or real
customer communication, and it runs against simulated enclaves.
