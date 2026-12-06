//! Reading execution attestations from the Umbra `AttestationVerifier`
//! (ADR-0002). The verifier is called through the `verifier-interface` crate,
//! so its code is not linked into the Muster contracts.
use crate::{AttestationRequirement, Error};
use soroban_sdk::{Address, Env};
pub use verifier_interface::{AttestationVerifierClient, VerifiedAttestation};

/// The subject's latest attestation for the required workload, if it is
/// currently valid (registered, past its timelock, unrevoked, fresh).
/// Any other state, or a verifier that fails, is `AttestationRequired`.
pub fn latest_valid(
    e: &Env,
    req: &AttestationRequirement,
    subject: &Address,
) -> Result<VerifiedAttestation, Error> {
    match AttestationVerifierClient::new(e, &req.verifier)
        .try_latest_valid(&req.workload_tag, subject)
    {
        Ok(Ok(att)) if att.subject == *subject && att.workload_tag == req.workload_tag => Ok(att),
        _ => Err(Error::AttestationRequired),
    }
}
