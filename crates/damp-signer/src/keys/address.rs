use crate::network::ADDRESS_PARAMS;
use elements::{Address, secp256k1_zkp::PublicKey};
use serde::{Deserialize, Serialize};
use std::{fmt, str::FromStr};

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum AddressError {
    #[error("recipient is not a valid Elements address: {0}")]
    Encoding(#[from] elements::AddressError),
    #[error("recipient address must be confidential")]
    Unconfidential,
    #[error("recipient address must be a Wharfedale address (wfc1…)")]
    Network,
    #[error("recipient address must use its canonical spelling")]
    Canonical,
}

/// A parsed confidential Wharfedale address. Deployment ownership is checked separately.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct ConfidentialAddress {
    address: Address,
    blinding_key: PublicKey,
}

impl ConfidentialAddress {
    pub fn as_address(&self) -> &Address {
        &self.address
    }
    pub const fn blinding_key(&self) -> PublicKey {
        self.blinding_key
    }
}

impl TryFrom<Address> for ConfidentialAddress {
    type Error = AddressError;
    fn try_from(address: Address) -> Result<Self, Self::Error> {
        if address.params != &ADDRESS_PARAMS {
            return Err(AddressError::Network);
        }
        let blinding_key = address
            .blinding_pubkey
            .ok_or(AddressError::Unconfidential)?;
        Ok(Self {
            address,
            blinding_key,
        })
    }
}

impl FromStr for ConfidentialAddress {
    type Err = AddressError;
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        let address = Address::parse_with_params(value, &ADDRESS_PARAMS)?;
        if address.to_string() != value {
            return Err(AddressError::Canonical);
        }
        address.try_into()
    }
}
impl TryFrom<String> for ConfidentialAddress {
    type Error = AddressError;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        value.parse()
    }
}
impl From<ConfidentialAddress> for String {
    fn from(value: ConfidentialAddress) -> Self {
        value.to_string()
    }
}
impl fmt::Display for ConfidentialAddress {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.address.fmt(f)
    }
}
