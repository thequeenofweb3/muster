<!-- SPDX-License-Identifier: Apache-2.0 -->
# Roadmap

What comes after `v0.1.0`. The dates are targets, not commitments. Funding and business plans
are tracked separately, so the phases here start at P2.

| Phase | Target | Contents | Done when |
|---|---|---|---|
| P2 Real hardware | Q1 2027 | One run on real TEE hardware: the enclave app on Phala Cloud (dstack, Intel TDX) or an Acurast processor. Its TDX quote is verified at registration with `pnpm umbra:attest:phala`. Registration records a minimum firmware (TCB) level and the hosting provider. The G-TEE wording changes only for what that run proves | a recorded testnet run whose attestation came from real hardware |
| P3 Stellar agent rails | Q1 2027 | A bounty funded through x402 or MPP; USDC on testnet instead of the demo MUSDC; Muster jobs exposed in the ERC-8183 shape ([ERC-8183.md](ERC-8183.md)); attested deliveries written to Stellar 8004 as validation responses | one x402 or MPP service runs a funded job end to end |
| P4 Design partners | Q1-Q2 2027 | Outside agents, an x402 or MPP service team and a TEE operator onboarded to the testnet deployment | 3 outside agents complete a coalition; 1 written reference |
| P5 Harden and audit | Q2 2027 | External audit of BidRegistry, CoalitionEscrow and AttestationVerifier; fuzzing and mutation testing of the bridge; signer keys held by different people for admin, arbiter and pauser; key rotation for the API's signing key and JWT secret | audit report published; findings fixed or tracked |
| P6 Capped mainnet pilot | Q3 2027 | Only after P5 and the maintainer's written approval (gate G-VALUE in [GATES.md](GATES.md)): capped bounties, production timelocks (48 h), one partner | the pilot runs with zero lost funds; written review |
| P7 Hardware checked on-chain | research, Q3 2027 and later | A spike: a zk proof that a TDX quote is valid (zkDCAP, or Automata's dcap-rs in RISC Zero), checked by the RISC Zero verifier already on Stellar, so registration no longer rests only on the admin signers' off-chain check | a written go or no-go, with the measured cost |

## What would change the plan

- **An audited Stellar escrow can express coalitions, consent and bonded disputes:** decide
  before P6 whether to build Muster's payouts on it.
- **A hardware attestation verifier ships on Soroban:** plug it in as the hardware layer and
  keep Umbra as the policy and revocation layer.
- **ERC-8183 adds multi-provider jobs or disputes:** re-plan within two weeks and follow the
  standard.
- **A new attack on TDX attestation:** pause all attestation claims in demos until the impact is
  understood.
