use anyhow::Context;
use elements::bitcoin::bip32::{ChildNumber, DerivationPath};
use elements::bitcoin::bip32::{Xpriv, Xpub};
use elements::secp256k1_zkp::{Keypair, SecretKey, XOnlyPublicKey};
use sha2::{Digest, Sha256};

use super::{KeyIndex, KeyRole, WalletBranch};
use crate::SIGNER_SDK_VERSION;
use crate::keys::info::DerivedWalletAddress;
use crate::network::DeploymentNetwork;
use crate::seed::Seed;

pub(crate) fn derive_key_index(
    deployment_salt: &damp_core::registry::DeploymentSalt,
    role: KeyRole,
) -> anyhow::Result<KeyIndex> {
    let salt = deployment_salt.to_byte_array();
    let mut hasher = Sha256::new();
    hasher.update(b"simplicity-damp/key-index/v1");
    hasher.update(salt);
    hasher.update(role.as_str().as_bytes());
    let hash: [u8; 32] = hasher.finalize().into();
    Ok(KeyIndex::try_from(
        u32::from_be_bytes(hash[..4].try_into()?) & 0x7fff_ffff,
    )?)
}

fn path(purpose: u32, branch: u32, index: KeyIndex) -> DerivationPath {
    DerivationPath::from(vec![
        ChildNumber::Hardened { index: purpose },
        ChildNumber::Hardened { index: 1 },
        ChildNumber::Hardened { index: 0 },
        ChildNumber::Normal { index: branch },
        ChildNumber::Normal { index: index.get() },
    ])
}

/// BIP86, as the Wharfedale wallets: `m/86'/1'/0'/0/0` is the Wharfedale web wallet's key.
pub(crate) fn wallet_path(branch: WalletBranch, index: KeyIndex) -> DerivationPath {
    path(86, branch.get(), index)
}

pub(crate) struct ProtectedXpriv(Xpriv);

impl std::fmt::Debug for ProtectedXpriv {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ProtectedXpriv([REDACTED])")
    }
}

impl ProtectedXpriv {
    pub(crate) fn secret_key(&self) -> SecretKey {
        self.0.private_key
    }
}

impl Drop for ProtectedXpriv {
    fn drop(&mut self) {
        self.0.private_key.non_secure_erase();
    }
}

pub(crate) fn derive_path(signer: &Seed, path: &DerivationPath) -> anyhow::Result<ProtectedXpriv> {
    signer
        .derive_xprv(path)
        .map(ProtectedXpriv)
        .context("could not derive private key")
}

pub(crate) fn derive_xprv(
    signer: &Seed,
    role: KeyRole,
    index: KeyIndex,
) -> anyhow::Result<(DerivationPath, ProtectedXpriv)> {
    let path = path(87, role.branch(), index);
    let key = derive_path(signer, &path)?;
    Ok((path, key))
}

pub(crate) fn xonly_from_xprv(xprv: &ProtectedXpriv) -> XOnlyPublicKey {
    let keypair = Keypair::from_secret_key(elements::secp256k1_zkp::SECP256K1, &xprv.0.private_key);
    keypair.x_only_public_key().0
}

/// The wallet's output descriptor (informational): `tr([fingerprint/86'/1'/0']xpub/<0;1>/*)`.
/// It covers the ordinary wallet subtree only, never the DAMP key subtree (`m/87'`).
pub(crate) fn signer_descriptor(signer: &Seed) -> anyhow::Result<String> {
    let account: DerivationPath = "m/86'/1'/0'".parse().expect("static path");
    let xprv = ProtectedXpriv(
        signer
            .derive_xprv(&account)
            .context("could not derive the wallet account")?,
    );
    let xpub = Xpub::from_priv(elements::secp256k1_zkp::SECP256K1, &xprv.0);
    Ok(format!(
        "tr([{}/86'/1'/0']{xpub}/<0;1>/*)",
        signer.fingerprint()
    ))
}

pub(crate) fn derive_wallet_address(
    signer: &Seed,
    network: DeploymentNetwork,
    branch: WalletBranch,
    index: KeyIndex,
) -> anyhow::Result<DerivedWalletAddress> {
    let path = wallet_path(branch, index);
    let address = crate::keys::wallet::wallet_address(
        signer,
        network,
        &super::WalletKeyLocator { branch, index },
    )?;
    Ok(DerivedWalletAddress {
        sdk: SIGNER_SDK_VERSION,
        branch: branch.get(),
        index: index.get(),
        derivation_path: path.to_string(),
        script_pubkey: hex::encode(address.script_pubkey().as_bytes()),
        confidential_address: address.try_into()?,
    })
}
