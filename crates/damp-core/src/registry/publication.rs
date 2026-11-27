//! Publication requests: the issuer signs each registry file it asks a registry service to store.
//!
//! The signed message is `SHA-256(tag ‖ 0x00 ‖ path ‖ 0x00 ‖ content)`, with `path` the file's
//! registry path (`deployments/<id>.json` or `policies/<id>/<script hash>.json`) and `content`
//! its canonical bytes. The signature is BIP340 Schnorr by the deployment's issuer key, so only
//! the issuer can list its deployment and its policies, and a signature for one file cannot be
//! replayed for another.
use secp256k1_zkp::{Message, Secp256k1, Verification, schnorr::Signature};
use sha2::{Digest, Sha256};

use crate::ledger::XOnlyKey;

/// Domain separation for publication signatures.
pub const PUBLICATION_TAG: &[u8] = b"simplicity-damp/registry-publication/v1";

/// The 32-byte message an issuer signs to publish `content` at `path`.
#[must_use]
pub fn publication_message(path: &str, content: &[u8]) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(PUBLICATION_TAG);
    hash.update([0]);
    hash.update(path.as_bytes());
    hash.update([0]);
    hash.update(content);
    hash.finalize().into()
}

/// Checks a publication signature (64-byte BIP340 Schnorr) by `issuer`.
///
/// # Errors
/// Returns a message when the signature is malformed or does not verify.
pub fn verify_publication<C: Verification>(
    secp: &Secp256k1<C>,
    issuer: XOnlyKey,
    path: &str,
    content: &[u8],
    signature: &[u8],
) -> Result<(), &'static str> {
    let signature =
        Signature::from_slice(signature).map_err(|_| "the signature is not 64 bytes of BIP340")?;
    let message = Message::from_digest(publication_message(path, content));
    secp.verify_schnorr(&signature, &message, &issuer.public_key())
        .map_err(|_| "the signature is not the issuer's")
}

#[cfg(test)]
mod tests {
    use super::*;
    use secp256k1_zkp::{Keypair, SecretKey};

    #[test]
    fn only_the_signed_path_and_content_verify() {
        let secp = Secp256k1::new();
        let keypair = Keypair::from_secret_key(&secp, &SecretKey::from_slice(&[7; 32]).unwrap());
        let issuer = XOnlyKey::from(keypair.x_only_public_key().0);
        let path = "deployments/aa.json";
        let message = Message::from_digest(publication_message(path, b"{}\n"));
        let signature = secp.sign_schnorr_no_aux_rand(&message, &keypair);
        let bytes = signature.as_ref();

        assert!(verify_publication(&secp, issuer, path, b"{}\n", bytes).is_ok());
        assert!(verify_publication(&secp, issuer, "deployments/bb.json", b"{}\n", bytes).is_err());
        assert!(verify_publication(&secp, issuer, path, b"{ }\n", bytes).is_err());
        assert!(verify_publication(&secp, issuer, path, b"{}\n", &bytes[..63]).is_err());
        let other = Keypair::from_secret_key(&secp, &SecretKey::from_slice(&[8; 32]).unwrap());
        let other = XOnlyKey::from(other.x_only_public_key().0);
        assert!(verify_publication(&secp, other, path, b"{}\n", bytes).is_err());
    }
}
