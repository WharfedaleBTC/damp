use damp_core::ledger::XOnlyKey;
use serde::{Deserialize, Serialize};

use super::{KeyIndex, WalletBranch};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WalletKeyLocator {
    pub branch: WalletBranch,
    pub index: KeyIndex,
}

impl WalletKeyLocator {
    /// The wallet's one key, `m/86'/1'/0'/0/0`, as in the Wharfedale web wallet and the lending
    /// app: fee funding, change and split outputs all pay it. Other locators still sign and
    /// unblind coins already paid to them.
    pub const WALLET: Self = Self {
        branch: WalletBranch::Receive,
        index: KeyIndex::ZERO,
    };
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HolderKeyLocator {
    pub derivation_index: KeyIndex,
    pub owner_public_key: XOnlyKey,
}
