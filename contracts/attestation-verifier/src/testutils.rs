//! Test helpers for producing issuer-signed quotes. Compiled only for tests
//! and for downstream crates that enable the `testutils` feature.
extern crate std;

use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{Address, Bytes, BytesN, Env, Symbol};

use crate::{disclosed_commitment, hidden_commitment, quote_message, AttestationQuote};

/// A simulated issuer: an ed25519 key and the measurement it attests to.
pub struct Issuer {
    pub key: SigningKey,
    pub measurement: [u8; 32],
}

impl Issuer {
    /// Deterministic issuer derived from a single seed byte.
    pub fn new(seed: u8) -> Self {
        Self::from_seeds([seed; 32], [seed.wrapping_add(100); 32])
    }

    pub fn from_seeds(key_seed: [u8; 32], measurement: [u8; 32]) -> Self {
        Self {
            key: SigningKey::from_bytes(&key_seed),
            measurement,
        }
    }

    pub fn public_key(&self, e: &Env) -> BytesN<32> {
        BytesN::from_array(e, &self.key.verifying_key().to_bytes())
    }

    pub fn measurement(&self, e: &Env) -> BytesN<32> {
        BytesN::from_array(e, &self.measurement)
    }

    /// Sign `quote` in place for the given verifier and workload.
    pub fn sign(
        &self,
        e: &Env,
        verifier: &Address,
        workload_tag: &Symbol,
        quote: &mut AttestationQuote,
    ) {
        let msg = quote_message(e, verifier, workload_tag, quote);
        let mut buf = std::vec![0u8; msg.len() as usize];
        msg.copy_into_slice(&mut buf);
        quote.issuer_sig = BytesN::from_array(e, &self.key.sign(&buf).to_bytes());
    }

    /// A signed quote for a disclosed-output workload.
    #[allow(clippy::too_many_arguments)]
    pub fn disclosed_quote(
        &self,
        e: &Env,
        verifier: &Address,
        workload_tag: &Symbol,
        subject: &Address,
        nonce: [u8; 32],
        ts: u64,
        output: &[u8],
    ) -> AttestationQuote {
        let output = Bytes::from_slice(e, output);
        let mut quote = AttestationQuote {
            measurement: self.measurement(e),
            issuer_sig: BytesN::from_array(e, &[0u8; 64]),
            nonce: BytesN::from_array(e, &nonce),
            ts,
            subject: subject.clone(),
            output_commitment: disclosed_commitment(e, &output),
            output_disclosed: Some(output),
        };
        self.sign(e, verifier, workload_tag, &mut quote);
        quote
    }

    /// A signed quote for a committed-only workload.
    #[allow(clippy::too_many_arguments)]
    pub fn committed_quote(
        &self,
        e: &Env,
        verifier: &Address,
        workload_tag: &Symbol,
        subject: &Address,
        nonce: [u8; 32],
        ts: u64,
        salt: [u8; 32],
        output: &[u8],
    ) -> AttestationQuote {
        let mut quote = AttestationQuote {
            measurement: self.measurement(e),
            issuer_sig: BytesN::from_array(e, &[0u8; 64]),
            nonce: BytesN::from_array(e, &nonce),
            ts,
            subject: subject.clone(),
            output_commitment: hidden_commitment(
                e,
                &BytesN::from_array(e, &salt),
                &Bytes::from_slice(e, output),
            ),
            output_disclosed: None,
        };
        self.sign(e, verifier, workload_tag, &mut quote);
        quote
    }
}
