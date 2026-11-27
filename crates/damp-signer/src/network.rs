//! The Wharfedale chain: address parameters and the deployment's network identity.
pub use damp_core::registry::DeploymentNetwork;

/// Wharfedale address parameters: bech32m `wf1…` (explicit), blech32 `wfc1…` (confidential),
/// as the node and the Wharfedale SDKs.
pub static ADDRESS_PARAMS: elements::AddressParams = elements::AddressParams {
    p2pkh_prefix: 73,
    p2sh_prefix: 87,
    blinded_prefix: 25,
    bech_hrp: elements::bitcoin::bech32::Hrp::parse_unchecked("wf"),
    blech_hrp: elements::bitcoin::bech32::Hrp::parse_unchecked("wfc"),
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("signer network {signer} does not match requested network {requested}")]
pub struct NetworkMismatch {
    pub signer: DeploymentNetwork,
    pub requested: DeploymentNetwork,
}

/// Every Wharfedale chain uses the same address parameters; the genesis hash tells chains apart.
pub(crate) const fn address_params(
    _network: DeploymentNetwork,
) -> &'static elements::AddressParams {
    &ADDRESS_PARAMS
}

/// The genesis block hash committed by every sighash and by Simplicity's `sig_all_hash`.
pub fn genesis_block_hash(network: DeploymentNetwork) -> elements::BlockHash {
    elements::BlockHash::from_byte_array(network.genesis_hash())
}

pub(crate) fn require_network(
    signer: DeploymentNetwork,
    requested: DeploymentNetwork,
) -> Result<(), NetworkMismatch> {
    if signer == requested {
        Ok(())
    } else {
        Err(NetworkMismatch { signer, requested })
    }
}
