//! Ordinary wallet keys (fee funding and change): BIP86 key-path Taproot outputs, as the
//! Wharfedale wallets. Each key's blinding key is `SHA-256("wharfedale/blinding-key" ‖ secret)`,
//! so `m/86'/1'/0'/0/0` has the Wharfedale web wallet's addresses for the same phrase.

use anyhow::Context;
use damp_core::registry::DeploymentNetwork;
use elements::bitcoin::PublicKey as BitcoinPublicKey;
use elements::hashes::sha256;
use elements::pset::PartiallySignedTransaction;
use elements::secp256k1_zkp::{Keypair, SECP256K1, SecretKey, XOnlyPublicKey};
use elements::{Address, Script};

use crate::keys::WalletKeyLocator;
use crate::network::address_params;
use crate::seed::Seed;

/// A wallet key's secret, the key-path output's internal key, and its blinding key.
pub(crate) struct WalletKey {
    secret: SecretKey,
}

impl Drop for WalletKey {
    fn drop(&mut self) {
        self.secret.non_secure_erase();
    }
}

impl WalletKey {
    pub(crate) fn derive(signer: &Seed, locator: &WalletKeyLocator) -> anyhow::Result<Self> {
        let path = crate::keys::derive::wallet_path(locator.branch, locator.index);
        let xprv = crate::keys::derive::derive_path(signer, &path)?;
        Ok(Self {
            secret: xprv.secret_key(),
        })
    }

    pub(crate) fn keypair(&self) -> Keypair {
        Keypair::from_secret_key(SECP256K1, &self.secret)
    }

    pub(crate) fn xonly(&self) -> XOnlyPublicKey {
        self.keypair().x_only_public_key().0
    }

    /// The BIP86 output script `OP_1 <tweak(xonly)>`.
    pub(crate) fn script_pubkey(&self) -> Script {
        Script::new_v1_p2tr(SECP256K1, self.xonly(), None)
    }

    pub(crate) fn blinding_key(&self) -> SecretKey {
        let mut data = b"wharfedale/blinding-key".to_vec();
        data.extend_from_slice(&self.secret.secret_bytes());
        let key = SecretKey::from_slice(&sha256::Hash::hash(&data).to_byte_array())
            .expect("a SHA-256 digest is a valid key");
        data.fill(0);
        key
    }
}

/// Check that `locator` owns `expected_script` and record its derivation on the input, so
/// [`crate::transaction::finalize_wallet_inputs`] can sign it.
pub fn add_wallet_metadata(
    signer: &Seed,
    pset: &mut PartiallySignedTransaction,
    input_index: usize,
    locator: &WalletKeyLocator,
    expected_script: &Script,
) -> anyhow::Result<()> {
    let key = WalletKey::derive(signer, locator)?;
    anyhow::ensure!(
        &key.script_pubkey() == expected_script,
        "wallet derivation does not own the selected input"
    );
    let path = crate::keys::derive::wallet_path(locator.branch, locator.index);
    let public_key = BitcoinPublicKey::new(key.keypair().public_key());
    let input = pset
        .inputs_mut()
        .get_mut(input_index)
        .context("wallet input index is out of range")?;
    input
        .bip32_derivation
        .insert(public_key, (signer.fingerprint(), path));
    Ok(())
}

/// The confidential wallet address `wfc1…` of `locator`.
pub fn wallet_address(
    signer: &Seed,
    network: DeploymentNetwork,
    locator: &WalletKeyLocator,
) -> anyhow::Result<Address> {
    let key = WalletKey::derive(signer, locator)?;
    let blinding = key.blinding_key().public_key(SECP256K1);
    Ok(Address::p2tr(
        SECP256K1,
        key.xonly(),
        None,
        Some(blinding),
        address_params(network),
    ))
}
