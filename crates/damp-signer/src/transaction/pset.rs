use anyhow::Context;
use damp_core::registry::DeploymentNetwork;
use elements::pset::{Input, PartiallySignedTransaction};
use elements::secp256k1_zkp::{Message, SECP256K1};
use elements::sighash::{Prevouts, SighashCache};
use elements::{SchnorrSighashType, TxOut};

use crate::keys::wallet::WalletKey;
use crate::keys::{KeyIndex, WalletBranch, WalletKeyLocator};
use crate::seed::Seed;
use crate::utxo::validated::ValidatedUtxo;

pub fn add_validated_input(pset: &mut PartiallySignedTransaction, utxo: &ValidatedUtxo) -> usize {
    let index = pset.inputs().len();
    let mut input = Input::from_prevout(utxo.outpoint);
    input.asset = Some(utxo.opening().asset);
    input.amount = Some(utxo.opening().value);
    input.witness_utxo = Some(utxo.txout.clone());
    pset.add_input(input);
    index
}

/// Sign the wallet inputs at `expected_indexes` on the Taproot key path (`SIGHASH_DEFAULT`,
/// Elements' Taproot sighash committing to the chain's genesis hash). Each input must carry the
/// derivation recorded by [`crate::keys::wallet::add_wallet_metadata`]; no other input may.
pub fn finalize_wallet_inputs(
    signer: &Seed,
    network: DeploymentNetwork,
    pset: &mut PartiallySignedTransaction,
    expected_indexes: &[usize],
) -> anyhow::Result<()> {
    let with_derivation: Vec<usize> = pset
        .inputs()
        .iter()
        .enumerate()
        .filter(|(_, input)| !input.bip32_derivation.is_empty())
        .map(|(index, _)| index)
        .collect();
    anyhow::ensure!(
        with_derivation == expected_indexes,
        "wallet signing found an unexpected input set"
    );
    let prevouts: Vec<TxOut> = pset
        .inputs()
        .iter()
        .map(|input| {
            input
                .witness_utxo
                .clone()
                .context("input is missing its spent output")
        })
        .collect::<anyhow::Result<_>>()?;
    let transaction = pset
        .extract_tx()
        .map_err(|error| anyhow::anyhow!("could not assemble the transaction: {error}"))?;
    let genesis = crate::network::genesis_block_hash(network);
    let mut cache = SighashCache::new(&transaction);
    for &index in expected_indexes {
        let input = pset
            .inputs()
            .get(index)
            .context("signed wallet input index is out of range")?;
        anyhow::ensure!(
            input.bip32_derivation.len() == 1,
            "wallet input needs exactly one key"
        );
        let (_, (fingerprint, path)) = input
            .bip32_derivation
            .iter()
            .next()
            .expect("checked length");
        anyhow::ensure!(
            *fingerprint == signer.fingerprint(),
            "wallet input belongs to another signer"
        );
        let locator = wallet_locator(path)?;
        let key = WalletKey::derive(signer, &locator)?;
        anyhow::ensure!(
            prevouts[index].script_pubkey == key.script_pubkey(),
            "wallet key does not own the input"
        );
        let hash = cache
            .taproot_key_spend_signature_hash(
                index,
                &Prevouts::All(&prevouts),
                SchnorrSighashType::Default,
                genesis,
            )
            .map_err(|error| anyhow::anyhow!("taproot sighash: {error}"))?;
        let tweaked =
            elements::schnorr::TapTweak::tap_tweak(key.keypair(), SECP256K1, None).to_inner();
        let signature =
            SECP256K1.sign_schnorr(&Message::from_digest(hash.to_byte_array()), &tweaked);
        pset.inputs_mut()[index].final_script_witness =
            Some(elements::Witness::from_slice(&[signature.serialize()]));
    }
    Ok(())
}

/// The wallet locator of `m/86'/1'/0'/branch/index`.
fn wallet_locator(
    path: &elements::bitcoin::bip32::DerivationPath,
) -> anyhow::Result<WalletKeyLocator> {
    use elements::bitcoin::bip32::ChildNumber;
    let steps: Vec<ChildNumber> = path.into_iter().copied().collect();
    let [
        ChildNumber::Hardened { index: 86 },
        ChildNumber::Hardened { index: 1 },
        ChildNumber::Hardened { index: 0 },
        ChildNumber::Normal { index: branch },
        ChildNumber::Normal { index },
    ] = steps[..]
    else {
        anyhow::bail!("wallet input has a non-wallet derivation path");
    };
    Ok(WalletKeyLocator {
        branch: WalletBranch::try_from(branch)?,
        index: KeyIndex::try_from(index)?,
    })
}
