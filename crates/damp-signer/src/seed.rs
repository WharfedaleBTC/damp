//! The recovery phrase and the keys derived from it (BIP39 seed, BIP32 derivation).
//!
//! Wallet keys follow the Wharfedale wallets: BIP86 key-path Taproot outputs at
//! `m/86'/1'/0'/branch/index`, each blinded with a key derived from its own secret (see
//! [`crate::keys::wallet`]). `m/86'/1'/0'/0/0` is the same key and the same addresses as the
//! Wharfedale web wallet and SDKs for the same phrase.

use elements::bitcoin::NetworkKind;
use elements::bitcoin::bip32::{DerivationPath, Fingerprint, Xpriv};
use elements::secp256k1_zkp::SECP256K1;
use zeroize::Zeroizing;

/// A parsed recovery phrase. Debug output never shows key material.
pub struct Seed {
    master: Xpriv,
}

impl std::fmt::Debug for Seed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Seed")
            .field("fingerprint", &self.fingerprint())
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("invalid recovery phrase")]
pub struct InvalidMnemonic;

impl Seed {
    /// The seed of an English BIP39 phrase (whitespace and case normalized), no passphrase.
    ///
    /// # Errors
    /// Not a valid English BIP39 phrase. The error never contains the phrase.
    pub fn new(mnemonic: &str) -> Result<Self, InvalidMnemonic> {
        let normalized = Zeroizing::new(
            mnemonic
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase(),
        );
        let mnemonic = bip39::Mnemonic::parse_in(bip39::Language::English, normalized.as_str())
            .map_err(|_| InvalidMnemonic)?;
        let seed = Zeroizing::new(mnemonic.to_seed(""));
        let master =
            Xpriv::new_master(NetworkKind::Test, seed.as_ref()).map_err(|_| InvalidMnemonic)?;
        Ok(Self { master })
    }

    /// A new random 12-word phrase.
    #[must_use]
    pub fn random_mnemonic() -> Zeroizing<String> {
        let mut entropy = Zeroizing::new([0u8; 16]);
        rand::RngCore::fill_bytes(&mut rand::thread_rng(), entropy.as_mut());
        let mnemonic = bip39::Mnemonic::from_entropy_in(bip39::Language::English, entropy.as_ref())
            .expect("16 bytes is a valid entropy length");
        Zeroizing::new(mnemonic.to_string())
    }

    #[must_use]
    pub fn fingerprint(&self) -> Fingerprint {
        self.master.fingerprint(SECP256K1)
    }

    /// The private key at `path`.
    ///
    /// # Errors
    /// The derivation failed (an invalid child key, astronomically unlikely).
    pub fn derive_xprv(
        &self,
        path: &DerivationPath,
    ) -> Result<Xpriv, elements::bitcoin::bip32::Error> {
        self.master.derive_priv(SECP256K1, path)
    }
}

impl Drop for Seed {
    fn drop(&mut self) {
        self.master.private_key.non_secure_erase();
    }
}
