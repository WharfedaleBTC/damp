//! A governance spend: the issuer's key moves the verifier output from its current program (a
//! policy's verifier or the pause output) to another script, paying the fee from the wallet.
use anyhow::Context;
use damp_core::ledger::Amount;
use damp_core::policy::TreeDepth;
use damp_core::registry::DeploymentManifest;
use elements::Script;
use elements::bitcoin::PublicKey as BitcoinPublicKey;
use elements::confidential::{AssetBlindingFactor, ValueBlindingFactor};
use elements::pset::{Output, PartiallySignedTransaction};
use elements::secp256k1_zkp::{Keypair, Message};
use simplicityhl::WitnessValues;
use simplicityhl::simplicity::jet::elements::ElementsEnv;
use std::sync::Arc;

use crate::blinding;
use crate::covenant::program::{AnchorBranch, CompiledAnchor, CompiledPause, Protocol};
use crate::keys::derive::{derive_xprv, xonly_from_xprv};
use crate::keys::{KeyIndex, WalletKeyLocator};
use crate::network::DeploymentNetwork;
use crate::ops::review::{OperationReview, SignedOperation};
use crate::ops::transfer::finish;
use crate::seed::Seed;
use crate::transaction::{
    add_validated_input, add_wallet_metadata, decode_confidential_wallet_utxo, decode_utxo,
    finalize_wallet_inputs, select_fee_funding, wallet_address,
};
use crate::utxo::input::Utxo;

/// The program the verifier output sits under now.
pub(crate) enum Source<'a> {
    Anchor(&'a CompiledAnchor),
    Pause(&'a CompiledPause),
}

impl Source<'_> {
    fn script_pubkey(&self) -> Script {
        match self {
            Self::Anchor(anchor) => anchor.script_pubkey(),
            Self::Pause(pause) => pause.script_pubkey(),
        }
    }

    fn environment(
        &self,
        pset: &PartiallySignedTransaction,
        network: DeploymentNetwork,
    ) -> anyhow::Result<ElementsEnv<Arc<elements::Transaction>>> {
        match self {
            Self::Anchor(anchor) => anchor.environment(pset, 0, AnchorBranch::Governance, network),
            Self::Pause(pause) => pause.environment(pset, network),
        }
    }

    fn finalize(
        &self,
        pset: &PartiallySignedTransaction,
        witness: &WitnessValues,
        network: DeploymentNetwork,
    ) -> anyhow::Result<Vec<Vec<u8>>> {
        match self {
            Self::Anchor(anchor) => {
                anchor.finalize(pset, witness, 0, AnchorBranch::Governance, network)
            }
            Self::Pause(pause) => pause.finalize(pset, witness, network),
        }
    }
}

pub(crate) struct Move<'a> {
    pub deployment: &'a DeploymentManifest,
    pub source: Source<'a>,
    pub destination: Script,
    pub verifier_utxo: &'a Utxo,
    pub fee_utxos: &'a [Utxo],
    pub fee: Amount,
    pub issuer_derivation_index: KeyIndex,
    pub operation: &'static str,
    pub current_depth: TreeDepth,
    pub successor_depth: Option<TreeDepth>,
}

pub(crate) fn sign_governance_move(
    signer: &Seed,
    network: DeploymentNetwork,
    m: Move<'_>,
) -> anyhow::Result<SignedOperation> {
    let fee = m.fee.get();
    let verifier_asset = crate::utxo::asset_id(m.deployment.verifier_asset());
    let policy_asset = crate::utxo::asset_id(m.deployment.policy_asset());
    let verifier = decode_utxo(signer, m.verifier_utxo, verifier_asset)?;
    anyhow::ensure!(
        verifier.opening().value == 1,
        "verifier anchor must contain exactly one unit"
    );
    anyhow::ensure!(
        verifier.txout.script_pubkey == m.source.script_pubkey(),
        "verifier UTXO script does not match its current program"
    );
    let fee_candidates = m
        .fee_utxos
        .iter()
        // Wallet coins: the faucet and the web wallet send WBTC with its asset blinded too.
        .map(|utxo| decode_confidential_wallet_utxo(signer, utxo, policy_asset))
        .collect::<anyhow::Result<Vec<_>>>()?;
    let selected_fees = select_fee_funding(fee_candidates, fee, usize::MAX, 1)?;
    let fee_total = selected_fees.iter().try_fold(0u64, |sum, utxo| {
        sum.checked_add(utxo.opening().value)
            .context("fee amount overflow")
    })?;
    let confidential_fee_funding = selected_fees.iter().any(|utxo| {
        utxo.opening().asset_bf != AssetBlindingFactor::zero()
            || utxo.opening().value_bf != ValueBlindingFactor::zero()
    });

    let (_, issuer_xprv) = derive_xprv(
        signer,
        crate::keys::KeyRole::Issuer,
        m.issuer_derivation_index,
    )?;
    anyhow::ensure!(
        xonly_from_xprv(&issuer_xprv) == m.deployment.issuer_public_key().public_key(),
        "issuer derivation does not match deployment"
    );
    let mut pset = PartiallySignedTransaction::new_v2();
    add_validated_input(&mut pset, &verifier);
    for utxo in &selected_fees {
        add_validated_input(&mut pset, utxo);
    }
    pset.add_output(Output::new_explicit(
        m.destination.clone(),
        1,
        verifier_asset,
        None,
    ));
    let fee_change = fee_total - fee;
    let mut value_only_outputs = Vec::new();
    if fee_change > 0 {
        let locator = selected_fees
            .first()
            .and_then(|utxo| utxo.wallet_key())
            .context("policy-asset change needs a wallet key locator")?;
        let change = wallet_address(signer, m.deployment.network(), locator)?;
        let index = pset.outputs().len();
        pset.add_output(Output::new_explicit(
            change.script_pubkey(),
            fee_change,
            policy_asset,
            confidential_fee_funding
                .then(|| {
                    change
                        .blinding_pubkey
                        .context("policy-asset change address is not confidential")
                        .map(BitcoinPublicKey::new)
                })
                .transpose()?,
        ));
        if confidential_fee_funding {
            value_only_outputs.push(index);
        }
    } else if confidential_fee_funding {
        anyhow::bail!("confidential fee funding requires policy-asset change");
    }
    pset.add_output(Output::new_explicit(Script::new(), fee, policy_asset, None));

    let mut all_inputs = Vec::with_capacity(1 + selected_fees.len());
    all_inputs.push(verifier);
    all_inputs.extend(selected_fees);
    if !value_only_outputs.is_empty() {
        let secrets = all_inputs
            .iter()
            .enumerate()
            .map(|(index, utxo)| (index, utxo.opening()))
            .collect::<crate::blinding::secrets::InputOpenings>();
        blinding::blind_values(&mut pset, &secrets, &value_only_outputs)
            .context("governance fee-change blinding failed")?;
    }
    let environment = m.source.environment(&pset, network)?;
    let message = Message::from_digest(environment.c_tx_env().sighash_all().to_byte_array());
    let keypair = Keypair::from_secret_key(
        elements::secp256k1_zkp::SECP256K1,
        &issuer_xprv.secret_key(),
    );
    let signature = elements::secp256k1_zkp::SECP256K1.sign_schnorr(&message, &keypair);
    let witness = Protocol::governance_witness(signature);
    pset.inputs_mut()[0].final_script_witness =
        Some(m.source.finalize(&pset, &witness, network)?.into());

    let mut wallet_indexes = Vec::new();
    for (index, input) in all_inputs.iter().enumerate().skip(1) {
        let locator: &WalletKeyLocator = input
            .wallet_key()
            .context("fee input is missing its wallet locator")?;
        add_wallet_metadata(
            signer,
            &mut pset,
            index,
            locator,
            &input.txout.script_pubkey,
        )?;
        wallet_indexes.push(index);
    }
    finalize_wallet_inputs(signer, network, &mut pset, &wallet_indexes)?;
    let output_count = pset.outputs().len();
    finish(
        pset,
        OperationReview {
            deployment_id: m.deployment.deployment_id(),
            operation: m.operation,
            regulated_amount: "0".to_owned(),
            fee: m.fee,
            input_count: all_inputs.len(),
            output_count,
            current_depth: m.current_depth,
            successor_depth: m.successor_depth,
            recipients: Vec::new(),
        },
    )
}
