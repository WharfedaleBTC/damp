use crate::seed::Seed;
use damp_core::registry::DeploymentManifest;

use crate::keys::info::{DerivedDampKey, DerivedHolderAddress, DerivedWalletAddress, SignerInfo};
use crate::keys::{KeyIndex, KeyRole, WalletBranch};
use crate::network::DeploymentNetwork;
use crate::ops::request::{
    BootstrapRequest, PolicyUpdateRequest, PreparePolicyRequest, PublicationRequest,
    ReissuanceRequest, SplitFundingRequest, TransferRequest,
};
use crate::ops::review::{BootstrapResult, PreparedPolicy, SignedOperation, SplitFundingResult};
use crate::ops::{bootstrap, policy_update, reissuance, split, transfer};
use crate::utxo::input::{InspectedUtxo, Utxo};
use crate::{Error, SIGNER_SDK_VERSION, keys, transaction};

/// A test-network signer. Debug output excludes signing and blinding material.
pub struct Signer {
    pub(crate) inner: Seed,
    pub(crate) network: DeploymentNetwork,
}

impl std::fmt::Debug for Signer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Signer")
            .field("network", &self.network)
            .finish_non_exhaustive()
    }
}

impl Signer {
    /// Check confidential proofs, value balance and the reviewed fee of a finalized transaction.
    pub fn verify_transaction(
        transaction: &elements::Transaction,
        spent_outputs: &[elements::TxOut],
        fee: damp_core::ledger::Amount,
    ) -> Result<(), Error> {
        crate::transaction::verify_transaction_amounts(transaction, spent_outputs)
            .and_then(|()| crate::transaction::validate_network_fee(transaction, fee.get()))
            .map_err(|error| Error::operation("transaction verification", error))
    }
    /// Parse a mnemonic without including it in errors.
    ///
    /// # Errors
    /// Returns `Error::Mnemonic` when the wallet seed cannot be constructed.
    pub fn new(mnemonic: &str, network: DeploymentNetwork) -> Result<Self, Error> {
        let inner = Seed::new(mnemonic).map_err(|_| Error::Mnemonic)?;
        Ok(Self { inner, network })
    }

    pub fn info(&self) -> Result<SignerInfo, Error> {
        Ok(SignerInfo {
            sdk: SIGNER_SDK_VERSION,
            fingerprint: self.inner.fingerprint().to_string(),
            descriptor: keys::signer_descriptor(&self.inner).map_err(Error::Derivation)?,
            network: self.network,
        })
    }

    pub fn derive_damp_key(
        &self,
        deployment_salt: &damp_core::registry::DeploymentSalt,
        role: KeyRole,
    ) -> Result<DerivedDampKey, Error> {
        let index = keys::derive_key_index(deployment_salt, role).map_err(Error::Derivation)?;
        let (path, key) = keys::derive_xprv(&self.inner, role, index).map_err(Error::Derivation)?;
        Ok(DerivedDampKey {
            sdk: SIGNER_SDK_VERSION,
            derivation_index: index,
            derivation_path: path.to_string(),
            public_key: keys::xonly_from_xprv(&key).to_string(),
            role: role.to_string(),
        })
    }

    pub fn wallet_address(
        &self,
        branch: WalletBranch,
        index: KeyIndex,
    ) -> Result<DerivedWalletAddress, Error> {
        keys::derive_wallet_address(&self.inner, self.network, branch, index)
            .map_err(Error::Derivation)
    }

    pub fn holder_address(
        &self,
        deployment: &DeploymentManifest,
    ) -> Result<DerivedHolderAddress, Error> {
        keys::holder::derive_holder_address(&self.inner, self.network, deployment)
            .map_err(Error::Derivation)
    }

    pub fn validate_recipient_address(
        &self,
        deployment: &DeploymentManifest,
        address: &keys::ConfidentialAddress,
    ) -> Result<keys::HolderRecipient, Error> {
        keys::holder::validate_recipient_address(self.network, deployment, address)
            .map_err(|error| Error::operation("recipient validation", error))
    }

    pub fn recover_audit(
        &self,
        request: &crate::audit::recovery::RecoveryRequest,
    ) -> Result<crate::audit::recovery::RecoveryResult, Error> {
        crate::network::require_network(self.network, request.deployment().network())?;
        Ok(crate::audit::recovery::recover(&self.inner, request)?)
    }

    pub fn inspect_public_transaction(
        transaction: &transaction::TransactionRecord,
    ) -> transaction::PublicTransaction {
        transaction::inspect(transaction)
    }

    /// Inspect provided outputs without treating pending outputs as spendable.
    pub fn inspect(&self, outputs: &[Utxo]) -> Result<Vec<InspectedUtxo>, Error> {
        transaction::inspect_utxos(&self.inner, outputs)
            .map_err(|error| Error::operation("inspection", error))
    }

    /// Construct a deployment, checking funding ownership and issuance rules.
    pub fn bootstrap(&self, request: BootstrapRequest) -> Result<BootstrapResult, Error> {
        bootstrap::bootstrap(&self.inner, self.network, request)
            .map_err(|error| Error::operation("bootstrap", error))
    }

    /// Sign only after checking the selected policy, input ownership and proof execution.
    pub fn transfer(&self, request: TransferRequest) -> Result<SignedOperation, Error> {
        transfer::sign_transfer(&self.inner, self.network, request)
            .map_err(|error| Error::operation("transfer", error))
    }

    pub fn reissue(&self, request: ReissuanceRequest) -> Result<SignedOperation, Error> {
        reissuance::reissue(&self.inner, self.network, request)
            .map_err(|error| Error::operation("reissuance", error))
    }

    pub fn pause(
        &self,
        request: crate::ops::request::PauseRequest,
    ) -> Result<SignedOperation, Error> {
        crate::ops::pause::sign_pause(&self.inner, self.network, request)
            .map_err(|error| Error::operation("pause", error))
    }

    pub fn resume(
        &self,
        request: crate::ops::request::ResumeRequest,
    ) -> Result<SignedOperation, Error> {
        crate::ops::pause::sign_resume(&self.inner, self.network, request)
            .map_err(|error| Error::operation("resume", error))
    }

    pub fn update_policy(&self, request: PolicyUpdateRequest) -> Result<SignedOperation, Error> {
        policy_update::sign_policy_update(&self.inner, self.network, request)
            .map_err(|error| Error::operation("policy update", error))
    }

    /// Signs a registry file for publication (`damp_core::registry::publication`) with the
    /// deployment's issuer key: the hex of a 64-byte BIP340 signature.
    ///
    /// # Errors
    /// Fails when the derivation index does not give the deployment's issuer key.
    pub fn sign_publication(&self, request: &PublicationRequest) -> Result<String, Error> {
        let (_, issuer) = keys::derive_xprv(
            &self.inner,
            KeyRole::Issuer,
            request.issuer_derivation_index,
        )
        .map_err(Error::Derivation)?;
        if keys::xonly_from_xprv(&issuer) != request.deployment.issuer_public_key().public_key() {
            return Err(Error::operation(
                "registry publication",
                anyhow::anyhow!("this wallet does not hold the deployment's issuer key"),
            ));
        }
        let keypair = elements::secp256k1_zkp::Keypair::from_secret_key(
            elements::secp256k1_zkp::SECP256K1,
            &issuer.secret_key(),
        );
        let message = elements::secp256k1_zkp::Message::from_digest(
            damp_core::registry::publication::publication_message(
                &request.path,
                request.content.as_bytes(),
            ),
        );
        let signature =
            elements::secp256k1_zkp::SECP256K1.sign_schnorr_no_aux_rand(&message, &keypair);
        Ok(hex::encode(signature.as_ref()))
    }

    pub fn split_funding(&self, request: SplitFundingRequest) -> Result<SplitFundingResult, Error> {
        split::split_funding(&self.inner, self.network, request)
            .map_err(|error| Error::operation("funding split", error))
    }

    pub fn prepare_policy(request: PreparePolicyRequest) -> Result<PreparedPolicy, Error> {
        crate::covenant::policy::prepare_policy(request)
            .map_err(|error| Error::operation("policy preparation", error))
    }
}
