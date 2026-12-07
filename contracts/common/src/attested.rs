//! Reading execution attestations from the Umbra `AttestationVerifier`
//! (ADR-0002). The verifier is called through the `verifier-interface` crate,
//! so its code is not linked into the Muster contracts.
use crate::{AttestationRequirement, Error};
use soroban_sdk::{Address, Bytes, BytesN, Env};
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

/// Whether an execution attestation binds `evidence`: the evidence is the
/// attestation's output commitment, or, for a disclosed-output workload, the
/// disclosed output itself (32 bytes, such as the digest of a larger artifact).
/// The disclosed bytes are covered by the commitment the issuer signed, so
/// both forms tie the evidence to the attested code's output.
pub fn binds(att: &VerifiedAttestation, evidence: Option<&BytesN<32>>) -> bool {
    let Some(evidence) = evidence else {
        return false;
    };
    if att.output_commitment == *evidence {
        return true;
    }
    match &att.output_disclosed {
        Some(out) => *out == Bytes::from(evidence.clone()),
        None => false,
    }
}
