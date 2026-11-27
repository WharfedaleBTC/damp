//! Parsed deployment and policy records.
mod entry;
mod error;
mod identity;
mod manifest;
mod metadata;
pub mod publication;
mod snapshot;
mod supply;
pub mod wire;

pub use crate::policy::{PolicyRoot, SetRoot};
pub use entry::BlacklistEntry;
pub use error::RegistryError;
pub use identity::ScriptHash;
pub use identity::{BundleHash, DeploymentId, DeploymentSalt, IssuanceEntropy, ProgramHash};
pub use manifest::DeploymentManifest;
pub use metadata::{AssetMetadata, AuditEpoch, NativeAuditConfig};
pub use snapshot::PolicySnapshot;
pub use supply::{Supply, SupplyMode};

pub const REGISTRY_SCHEMA: &str = "simplicity-damp-registry-v1";
pub const PROTOCOL_ID: &str = "simplicity-damp/v0.2";

use serde::{Deserialize, Serialize};

/// The Wharfedale chain a deployment lives on, identified by its genesis block hash. The hash is
/// committed by every Taproot sighash and by Simplicity's `sig_all_hash`, so a deployment is
/// bound to one chain. Serialized as `wharfedale/<genesis hash>`, the hash in the byte order of
/// `getblockchaininfo`'s `genesis_hash` (reversed, as Bitcoin block hashes are displayed).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct DeploymentNetwork {
    /// Genesis block hash in internal byte order.
    genesis_hash: [u8; 32],
}

const NETWORK_PREFIX: &str = "wharfedale/";

impl DeploymentNetwork {
    /// The network with genesis hash `genesis_hash` (internal byte order).
    #[must_use]
    pub const fn wharfedale(genesis_hash: [u8; 32]) -> Self {
        Self { genesis_hash }
    }

    /// Genesis block hash in internal byte order.
    #[must_use]
    pub const fn genesis_hash(self) -> [u8; 32] {
        self.genesis_hash
    }

    /// `wharfedale/<genesis hash>`, the hash displayed reversed.
    #[must_use]
    pub fn as_string(self) -> String {
        let mut displayed = self.genesis_hash;
        displayed.reverse();
        format!("{NETWORK_PREFIX}{}", hex::encode(displayed))
    }
}

impl std::fmt::Display for DeploymentNetwork {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.as_string())
    }
}

impl std::str::FromStr for DeploymentNetwork {
    type Err = String;

    fn from_str(text: &str) -> Result<Self, Self::Err> {
        let hash = text
            .strip_prefix(NETWORK_PREFIX)
            .ok_or_else(|| format!("network must be {NETWORK_PREFIX}<genesis hash>"))?;
        let mut bytes: [u8; 32] = hex::decode(hash)
            .ok()
            .and_then(|bytes| bytes.try_into().ok())
            .ok_or("genesis hash must be 32 bytes of hex")?;
        if hex::encode(bytes) != hash {
            return Err("genesis hash must be lowercase hex".into());
        }
        bytes.reverse();
        Ok(Self::wharfedale(bytes))
    }
}

impl Serialize for DeploymentNetwork {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.as_string())
    }
}

impl<'de> Deserialize<'de> for DeploymentNetwork {
    fn deserialize<D: serde::Deserializer<'de>>(decoder: D) -> Result<Self, D::Error> {
        String::deserialize(decoder)?
            .parse()
            .map_err(serde::de::Error::custom)
    }
}
