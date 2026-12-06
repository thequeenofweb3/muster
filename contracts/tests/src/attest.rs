//! An Umbra `AttestationVerifier` next to the Muster contracts, for the
//! attested-task tests (ADR-0002). Issuers are simulated ed25519 keys from the
//! verifier's own test helpers.
extern crate std;

use crate::{World, TIMELOCK};
use attestation_verifier::{
    testutils::Issuer, AttestationVerifier, AttestationVerifierClient, Disclosure,
};
use muster_common::{admin::ParamValue, SelectionRule};
use muster_task_board::VERIFIER;
use soroban_sdk::{symbol_short, testutils::Address as _, Address, BytesN, Symbol};
use std::cell::Cell;

/// The workload attested tasks require in these tests.
pub const WORKLOAD: Symbol = symbol_short!("reason");
/// A second workload, for "attested, but for the wrong code" cases.
pub const OTHER_WORKLOAD: Symbol = symbol_short!("other");
pub const VERIFIER_TIMELOCK: u64 = 60;
/// How long a quote stays valid after it was produced.
pub const FRESHNESS: u64 = 600;

pub struct Attestor<'a> {
    pub client: AttestationVerifierClient<'a>,
    pub admin: Address,
    pub pauser: Address,
    pub relay: Address,
    /// Registered for `WORKLOAD`.
    pub issuer: Issuer,
    /// Registered for `OTHER_WORKLOAD`.
    pub other_issuer: Issuer,
    nonce: Cell<u8>,
}

impl<'a> World<'a> {
    /// Deploy a verifier with both workloads and one trusted issuer each, and
    /// point the TaskBoard's `verifier` parameter at it (through the timelock).
    pub fn attestor(&self) -> Attestor<'a> {
        let e = &self.e;
        let admin = Address::generate(e);
        let pauser = Address::generate(e);
        let id = e.register(AttestationVerifier, (&admin, &pauser, VERIFIER_TIMELOCK));
        let client = AttestationVerifierClient::new(e, &id);
        let issuer = Issuer::new(7);
        let other_issuer = Issuer::new(8);
        for (tag, iss) in [(WORKLOAD, &issuer), (OTHER_WORKLOAD, &other_issuer)] {
            client.register_workload(&admin, &tag, &FRESHNESS, &Disclosure::Disclosed);
            client.register_measurement(&admin, &iss.measurement(e), &iss.public_key(e), &tag);
        }
        self.board.propose_param(&VERIFIER, &ParamValue::Addr(id));
        self.advance(TIMELOCK.max(VERIFIER_TIMELOCK));
        self.board.apply_param(&VERIFIER);
        Attestor {
            client,
            admin,
            pauser,
            relay: Address::generate(e),
            issuer,
            other_issuer,
            nonce: Cell::new(0),
        }
    }

    /// Post a ruled, decomposed task that requires `workload`.
    pub fn post_attested(
        &self,
        bounty: i128,
        parts: &[(&str, u32)],
        rule: SelectionRule,
        workload: &Symbol,
    ) -> u64 {
        self.board.post_task_attested(
            &self.requester,
            &self.hash(1),
            &bounty,
            &self.asset,
            &crate::BID_WINDOW,
            &None,
            &self.subtasks(parts),
            &rule,
            workload,
        )
    }
}

impl<'a> Attestor<'a> {
    /// Have `agent`'s simulated enclave attest to `output` for `WORKLOAD` now,
    /// and verify the quote on-chain. Returns the output commitment.
    pub fn attest(&self, w: &World, agent: &Address, output: &[u8]) -> BytesN<32> {
        self.attest_as(w, &self.issuer, &WORKLOAD, agent, output)
    }

    pub fn attest_as(
        &self,
        w: &World,
        issuer: &Issuer,
        tag: &Symbol,
        agent: &Address,
        output: &[u8],
    ) -> BytesN<32> {
        let n = self.nonce.get().wrapping_add(1);
        self.nonce.set(n);
        let quote = issuer.disclosed_quote(
            &w.e,
            &self.client.address,
            tag,
            agent,
            [n; 32],
            w.now(),
            output,
        );
        self.client
            .verify(&self.relay, tag, &quote)
            .output_commitment
    }

    pub fn revoke(&self, w: &World) {
        self.client.revoke_measurement(
            &self.pauser,
            &self.issuer.measurement(&w.e),
            &symbol_short!("bug"),
        );
    }

    pub fn revoke_issuer_key(&self, w: &World) {
        self.client
            .revoke_issuer(&self.pauser, &self.issuer.public_key(&w.e));
    }
}
