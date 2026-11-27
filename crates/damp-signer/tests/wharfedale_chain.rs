//! The DAMP lifecycle through Wharfedale's own consensus code.
//!
//! An in-process chain (modelled on simplicity-lending's `testing.rs`) puts every signed
//! transaction into its own block and validates it with `wharfedale_ledger::connect_block`:
//! amounts and confidential proofs, Taproot key-path signatures (sighash committing to the test
//! genesis hash) and Simplicity programs executed by the C library.
use damp_core::ledger::ConsensusTxid;
use damp_core::policy::{PolicyError, PolicySet, TreeDepth};
use damp_core::registry::{
    AssetMetadata, BlacklistEntry, PROTOCOL_ID, PolicySnapshot, REGISTRY_SCHEMA, SupplyMode,
};
use elements::confidential::{Asset, Nonce, Value};
use elements::{AssetId, OutPoint, Script, Transaction, TxIn, TxOut, TxOutWitness, Txid};
use simplicity_damp_signer::{
    Error, Signer,
    audit::{RecoveryRequest, RecoveryStatus},
    keys::{HolderKeyLocator, WalletBranch, WalletKeyLocator},
    network::{DeploymentNetwork, genesis_block_hash},
    ops::request::{
        BootstrapRequest, PauseRequest, PolicyUpdateRequest, PreparePolicyRequest, ResumeRequest,
        TransferRequest,
    },
    transaction::{TransactionRecord, minimum_fee},
    utxo::{InputSource, InputStatus, Ownership, Utxo},
};
use wharfedale_ledger::consts::MAX_TX_WEIGHT;
use wharfedale_ledger::{BlockError, ChainCtx, MemoryLedger, TxError, UtxoEntry, connect_block};

const MNEMONIC: &str =
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const HOLDER_MNEMONIC: &str =
    "legal winner thank year wave sausage worth useful legal winner thank yellow";
const START_TIME: u64 = 1_800_000_000;

/// One block per transaction on top of a [`MemoryLedger`].
struct Chain {
    ledger: MemoryLedger,
    network: DeploymentNetwork,
    height: u64,
    /// Weight and fee of every accepted transaction, by label.
    log: Vec<(&'static str, usize, u64)>,
}

impl Chain {
    fn new(network: DeploymentNetwork) -> Self {
        let mut ledger = MemoryLedger::new();
        ledger.set_block_time(0, START_TIME);
        Self {
            ledger,
            network,
            height: 0,
            log: Vec::new(),
        }
    }

    /// An explicit coin out of thin air (the genesis allocation of the test).
    fn fund(&mut self, script: Script, asset: AssetId, value: u64, tag: u8) -> Transaction {
        let tx = Transaction {
            version: 2,
            lock_time: elements::LockTime::ZERO,
            input: vec![TxIn {
                previous_output: OutPoint::new(Txid::from_byte_array([tag; 32]), 0),
                ..Default::default()
            }],
            output: vec![TxOut {
                asset: Asset::Explicit(asset),
                value: Value::Explicit(value),
                nonce: Nonce::Null,
                script_pubkey: script,
                witness: TxOutWitness::empty(),
            }],
        };
        self.ledger.insert(
            OutPoint::new(tx.txid(), 0),
            UtxoEntry::new(tx.output[0].clone(), 0, false),
        );
        tx
    }

    /// A coin to `address` with its asset and amount blinded, as the faucet and the web wallet
    /// send WBTC.
    fn fund_confidential(
        &mut self,
        address: &elements::Address,
        asset: AssetId,
        value: u64,
        tag: u8,
    ) -> Transaction {
        use elements::confidential::{AssetBlindingFactor, ValueBlindingFactor};
        let spent = [elements::TxOutSecrets::new(
            asset,
            AssetBlindingFactor::zero(),
            value,
            ValueBlindingFactor::zero(),
        )];
        let (output, ..) = TxOut::new_not_last_confidential(
            &mut rand::thread_rng(),
            elements::secp256k1_zkp::SECP256K1,
            value,
            address,
            asset,
            &spent,
        )
        .unwrap();
        assert!(matches!(output.asset, Asset::Confidential(_)));
        let tx = Transaction {
            version: 2,
            lock_time: elements::LockTime::ZERO,
            input: vec![TxIn {
                previous_output: OutPoint::new(Txid::from_byte_array([tag; 32]), 0),
                ..Default::default()
            }],
            output: vec![output],
        };
        self.ledger.insert(
            OutPoint::new(tx.txid(), 0),
            UtxoEntry::new(tx.output[0].clone(), 0, false),
        );
        tx
    }

    fn context(&self) -> ChainCtx {
        ChainCtx {
            height: self.height + 1,
            time: START_TIME + self.height + 1,
            genesis_hash: genesis_block_hash(self.network),
            coinbase_maturity: 1,
        }
    }

    /// Validates `tx` as the only transaction of the next block without applying it.
    fn check(&self, tx: &Transaction) -> Result<wharfedale_ledger::BlockDiff, BlockError> {
        connect_block(&self.ledger, std::slice::from_ref(tx), &self.context())
    }

    /// Connects the signer's hex transaction in a new block; checks its weight and fee.
    fn submit(&mut self, label: &'static str, hex_tx: &str, reviewed_fee: u64) -> Transaction {
        let tx: Transaction = elements::encode::deserialize(&hex::decode(hex_tx).unwrap()).unwrap();
        let diff = self
            .check(&tx)
            .unwrap_or_else(|error| panic!("{label} rejected by consensus: {error:?}"));
        let ctx = self.context();
        self.ledger.apply(&diff);
        self.ledger.set_block_time(ctx.height, ctx.time);
        self.height = ctx.height;

        let fees: u64 = diff.fees.values().sum();
        assert_eq!(
            fees, reviewed_fee,
            "{label}: block fees differ from the review"
        );
        assert_eq!(diff.fees.len(), 1, "{label}: fees are paid in one asset");
        let weight = tx.weight();
        assert!(
            fees >= minimum_fee(&tx),
            "{label}: fee below the signer minimum"
        );
        assert!(weight < MAX_TX_WEIGHT, "{label}: weight {weight}");
        println!(
            "{label}: weight {weight} WU, vsize {}, fee {fees}, signer minimum {}",
            weight.div_ceil(4),
            minimum_fee(&tx)
        );
        self.log.push((label, weight, fees));
        tx
    }
}

fn public_asset(asset: AssetId) -> damp_core::ledger::AssetId {
    damp_core::ledger::AssetId::from_consensus_byte_array(asset.to_byte_array())
}

/// A spendable output of a chain transaction.
fn coin(tx: &Transaction, vout: u32, ownership: Ownership) -> Utxo {
    Utxo::new(
        damp_core::ledger::Outpoint::new(
            ConsensusTxid::from(tx.txid().to_byte_array()).into(),
            vout,
        ),
        InputSource::Parent(tx.clone()),
        ownership,
        InputStatus::Spendable,
    )
    .unwrap()
}

fn wallet(index: u32) -> Ownership {
    Ownership::Wallet(WalletKeyLocator {
        branch: WalletBranch::Receive,
        index: index.try_into().unwrap(),
    })
}

fn wallet_script(signer: &Signer, index: u32) -> Script {
    let address = signer
        .wallet_address(WalletBranch::Receive, index.try_into().unwrap())
        .unwrap();
    Script::from(hex::decode(address.script_pubkey).unwrap())
}

#[test]
fn damp_lifecycle_is_accepted_by_wharfedale_consensus() -> anyhow::Result<()> {
    let network = DeploymentNetwork::wharfedale([2; 32]);
    let mut chain = Chain::new(network);
    // The chain's native fee asset (WBTC on Wharfedale): an issued asset, here a test ID.
    let policy_asset = AssetId::from_byte_array([0x5a; 32]);
    let issuer = Signer::new(MNEMONIC, network)?;
    let holder = Signer::new(HOLDER_MNEMONIC, network)?;

    // 1. Explicit policy-asset coins in the issuer's BIP86 wallet.
    let funding = [
        chain.fund(wallet_script(&issuer, 0), policy_asset, 100_000, 1),
        chain.fund(wallet_script(&issuer, 1), policy_asset, 100_000, 2),
    ];
    let holder_funding = chain.fund(wallet_script(&holder, 0), policy_asset, 100_000, 3);

    // 2. Bootstrap: issue the regulated asset, its reissuance token and the verifier anchor.
    let boot = issuer.bootstrap(BootstrapRequest {
        network,
        policy_asset: public_asset(policy_asset),
        deployment_salt: "11".repeat(32).parse()?,
        asset: AssetMetadata::new("Wharfedale DAMP".to_owned(), "WDAMP".to_owned(), 0)?,
        issued_supply: "1000".parse()?,
        supply_mode: SupplyMode::IssuerManaged,
        policy_utxos: vec![
            coin(&funding[0], 0, wallet(0)),
            coin(&funding[1], 0, wallet(1)),
        ],
        fee: "4000".parse()?,
        required_confirmations: 1,
    })?;
    let boot_tx = chain.submit("bootstrap", &boot.transaction, 4000);
    let deployment = boot.deployment.clone();
    let issuer_holder = HolderKeyLocator {
        derivation_index: boot.holder_derivation_index,
        owner_public_key: boot.initial_holder_address.owner_public_key.parse()?,
    };

    // 3. Issuer -> holder: confidential regulated amounts with native audit records.
    let holder_address = holder.holder_address(&deployment)?;
    let holder_locator = HolderKeyLocator {
        derivation_index: holder_address.derivation_index,
        owner_public_key: holder_address.owner_public_key.parse()?,
    };
    let first = issuer.transfer(TransferRequest {
        deployment: deployment.clone(),
        current_policy: boot.initial_policy.clone(),
        verifier_utxo: coin(&boot_tx, 0, Ownership::Unlocated),
        regulated_utxos: vec![coin(&boot_tx, 1, Ownership::Holder(issuer_holder))],
        fee_utxos: vec![coin(&boot_tx, 3, wallet(0))],
        recipient_address: holder_address.confidential_address.clone(),
        amount: "400".parse()?,
        fee: "6000".parse()?,
    })?;
    let first_tx = chain.submit("transfer", &first.transaction, 6000);
    assert!(first_tx.output[1].value.is_confidential());
    assert!(first_tx.output[2].value.is_confidential());
    let received = coin(&first_tx, 1, Ownership::Holder(holder_locator));
    let issuer_change = coin(&first_tx, 2, Ownership::Holder(issuer_holder));
    assert_eq!(
        holder.inspect(std::slice::from_ref(&received))?[0].amount,
        "400"
    );
    assert_eq!(
        issuer.inspect(std::slice::from_ref(&issuer_change))?[0].amount,
        "600"
    );

    // The issuer's audit key recovers both amounts from the accepted transaction.
    let recovered = issuer.recover_audit(&RecoveryRequest::new(
        deployment.clone(),
        boot.initial_policy.clone(),
        TransactionRecord::new(first_tx.clone())?,
        [TransactionRecord::new(boot_tx.clone())?],
        None,
    )?)?;
    for (row, expected) in recovered.outputs().iter().zip([400, 600]) {
        assert_eq!(row.outcome().status(), RecoveryStatus::Recovered);
        assert_eq!(row.outcome().amount().unwrap().get(), expected);
    }

    // The holder signs a transfer of the coin under the current policy, but holds it back.
    let holder_fee = coin(&holder_funding, 0, wallet(0));
    let held_back = holder.transfer(TransferRequest {
        deployment: deployment.clone(),
        current_policy: boot.initial_policy.clone(),
        verifier_utxo: coin(&first_tx, 0, Ownership::Unlocated),
        regulated_utxos: vec![received.clone()],
        fee_utxos: vec![holder_fee.clone()],
        recipient_address: boot.initial_holder_address.confidential_address.clone(),
        amount: "100".parse()?,
        fee: "6000".parse()?,
    })?;

    // 4. Policy update: blacklist the holder's coin.
    let entry = BlacklistEntry::new(received.outpoint(), Some("chain test".into()))?;
    let set = PolicySet::new(TreeDepth::D4, [entry.key()])?;
    let prepared = Signer::prepare_policy(PreparePolicyRequest {
        deployment: deployment.clone(),
        policy: set.commitment(),
    })?;
    let blacklist: PolicySnapshot = damp_core::registry::wire::SnapshotFields {
        schema: REGISTRY_SCHEMA.to_owned(),
        protocol: PROTOCOL_ID.to_owned(),
        deployment_id: boot.deployment_id,
        sequence: 1,
        parent_policy_root: Some(boot.initial_policy.policy_root()),
        parent_verifier_script_hash: Some(boot.initial_policy.verifier_script_hash()),
        tree_depth: TreeDepth::D4,
        set_root: set.commitment().root(),
        entry_count: 1,
        policy_root: prepared.policy_root,
        verifier_program_hash: prepared.verifier_program_hash,
        verifier_script_pubkey: prepared.verifier_script_pubkey,
        entries: vec![entry],
    }
    .try_into()?;
    let update = issuer.update_policy(PolicyUpdateRequest {
        deployment: deployment.clone(),
        current_policy: boot.initial_policy.clone(),
        successor_policy: blacklist.clone(),
        verifier_utxo: coin(&first_tx, 0, Ownership::Unlocated),
        fee_utxos: vec![coin(&first_tx, 3, wallet(0))],
        fee: "4000".parse()?,
        issuer_derivation_index: boot.issuer_derivation_index,
    })?;
    let update_tx = chain.submit("policy update", &update.transaction, 4000);
    assert_eq!(
        update_tx.output[0].script_pubkey.as_bytes(),
        blacklist.verifier_script_pubkey().as_bytes()
    );

    // 5a. The signer cannot prove the blacklisted coin's non-membership: signing fails.
    let refused = holder
        .transfer(TransferRequest {
            deployment: deployment.clone(),
            current_policy: blacklist.clone(),
            verifier_utxo: coin(&update_tx, 0, Ownership::Unlocated),
            regulated_utxos: vec![received.clone()],
            fee_utxos: vec![holder_fee.clone()],
            recipient_address: boot.initial_holder_address.confidential_address.clone(),
            amount: "100".parse()?,
            fee: "6000".parse()?,
        })
        .expect_err("a blacklisted coin was signed");
    let Error::Operation { source, .. } = &refused else {
        panic!("unexpected error {refused:?}");
    };
    assert!(matches!(
        source.downcast_ref::<PolicyError>(),
        Some(PolicyError::Blacklisted)
    ));

    // 5b. The transfer signed before the update is rejected by consensus: the verifier
    // anchor it spends, the only way to prove non-membership, was consumed by the update.
    let held_back: Transaction =
        elements::encode::deserialize(&hex::decode(&held_back.transaction)?)?;
    match chain.check(&held_back) {
        Err(BlockError::Tx {
            error: TxError::MissingInput(0, outpoint),
            ..
        }) => assert_eq!(outpoint, OutPoint::new(first_tx.txid(), 0)),
        other => panic!("stale blacklisted transfer was not rejected: {other:?}"),
    }

    // 6. A coin that is not blacklisted still moves under the new policy.
    let second = issuer.transfer(TransferRequest {
        deployment: deployment.clone(),
        current_policy: blacklist,
        verifier_utxo: coin(&update_tx, 0, Ownership::Unlocated),
        regulated_utxos: vec![issuer_change],
        fee_utxos: vec![coin(&update_tx, 1, wallet(0))],
        recipient_address: holder_address.confidential_address,
        amount: "250".parse()?,
        fee: "6000".parse()?,
    })?;
    let second_tx = chain.submit("transfer after blacklist", &second.transaction, 6000);
    assert_eq!(
        holder.inspect(&[coin(&second_tx, 1, Ownership::Holder(holder_locator))])?[0].amount,
        "250"
    );
    assert_eq!(
        issuer.inspect(&[coin(&second_tx, 2, Ownership::Holder(issuer_holder))])?[0].amount,
        "350"
    );
    assert_eq!(chain.log.len(), 4);
    Ok(())
}

#[test]
fn pause_and_resume_are_accepted_by_wharfedale_consensus() -> anyhow::Result<()> {
    let network = DeploymentNetwork::wharfedale([2; 32]);
    let mut chain = Chain::new(network);
    let policy_asset = AssetId::from_byte_array([0x5a; 32]);
    let issuer = Signer::new(MNEMONIC, network)?;
    let funding = [
        chain.fund(wallet_script(&issuer, 0), policy_asset, 100_000, 1),
        chain.fund(wallet_script(&issuer, 1), policy_asset, 100_000, 2),
    ];
    let boot = issuer.bootstrap(BootstrapRequest {
        network,
        policy_asset: public_asset(policy_asset),
        deployment_salt: "22".repeat(32).parse()?,
        asset: AssetMetadata::new("Pausable".to_owned(), "PAUSE".to_owned(), 0)?,
        issued_supply: "1000".parse()?,
        supply_mode: SupplyMode::Fixed,
        policy_utxos: vec![
            coin(&funding[0], 0, wallet(0)),
            coin(&funding[1], 0, wallet(1)),
        ],
        fee: "4000".parse()?,
        required_confirmations: 1,
    })?;
    let boot_tx = chain.submit("bootstrap", &boot.transaction, 4000);
    let deployment = boot.deployment.clone();
    let issuer_holder = HolderKeyLocator {
        derivation_index: boot.holder_derivation_index,
        owner_public_key: boot.initial_holder_address.owner_public_key.parse()?,
    };
    let fee_change = boot_tx
        .output
        .iter()
        .position(|output| {
            output.asset == Asset::Explicit(policy_asset)
                && output.value != Value::Explicit(4000)
                && !output.script_pubkey.is_empty()
        })
        .expect("bootstrap fee change") as u32;
    let transfer = |verifier: Utxo, fee: Utxo| TransferRequest {
        deployment: deployment.clone(),
        current_policy: boot.initial_policy.clone(),
        verifier_utxo: verifier,
        regulated_utxos: vec![coin(&boot_tx, 1, Ownership::Holder(issuer_holder))],
        fee_utxos: vec![fee],
        recipient_address: boot.initial_holder_address.confidential_address.clone(),
        amount: "10".parse().unwrap(),
        fee: "6000".parse().unwrap(),
    };
    // Signed before the pause, held back.
    let held_back = issuer.transfer(transfer(
        coin(&boot_tx, 0, Ownership::Unlocated),
        coin(&boot_tx, fee_change, wallet(0)),
    ))?;

    // Pause: the verifier output moves to the governance-only pause output.
    let paused = issuer.pause(PauseRequest {
        deployment: deployment.clone(),
        current_policy: boot.initial_policy.clone(),
        verifier_utxo: coin(&boot_tx, 0, Ownership::Unlocated),
        fee_utxos: vec![coin(&boot_tx, fee_change, wallet(0))],
        fee: "4000".parse()?,
        issuer_derivation_index: boot.issuer_derivation_index,
    })?;
    let pause_tx = chain.submit("pause", &paused.transaction, 4000);
    assert_eq!(
        hex::encode(pause_tx.output[0].script_pubkey.as_bytes()),
        simplicity_damp_signer::ops::pause::pause_script(&deployment)?
    );
    assert_eq!(pause_tx.output[0].value, Value::Explicit(1));

    // No transfer while paused: the earlier one lost its input, and none can be signed.
    let held_back: Transaction =
        elements::encode::deserialize(&hex::decode(&held_back.transaction)?)?;
    assert!(matches!(
        chain.check(&held_back),
        Err(BlockError::Tx {
            error: TxError::MissingInput(0, _),
            ..
        })
    ));
    issuer
        .transfer(transfer(
            coin(&pause_tx, 0, Ownership::Unlocated),
            coin(&pause_tx, 1, wallet(0)),
        ))
        .expect_err("a transfer was signed against the pause output");

    // Resume under the same policy: transfers work again.
    let resumed = issuer.resume(ResumeRequest {
        deployment: deployment.clone(),
        policy: boot.initial_policy.clone(),
        verifier_utxo: coin(&pause_tx, 0, Ownership::Unlocated),
        fee_utxos: vec![coin(&pause_tx, 1, wallet(0))],
        fee: "4000".parse()?,
        issuer_derivation_index: boot.issuer_derivation_index,
    })?;
    let resume_tx = chain.submit("resume", &resumed.transaction, 4000);
    assert_eq!(
        resume_tx.output[0].script_pubkey.as_bytes(),
        boot.initial_policy.verifier_script_pubkey().as_bytes()
    );
    let after = issuer.transfer(transfer(
        coin(&resume_tx, 0, Ownership::Unlocated),
        coin(&resume_tx, 1, wallet(0)),
    ))?;
    chain.submit("transfer after resume", &after.transaction, 6000);
    Ok(())
}

#[test]
fn consensus_rejects_a_transaction_signed_for_another_genesis() -> anyhow::Result<()> {
    let network = DeploymentNetwork::wharfedale([2; 32]);
    let other = DeploymentNetwork::wharfedale([3; 32]);
    let policy_asset = AssetId::from_byte_array([0x5a; 32]);
    let issuer = Signer::new(MNEMONIC, other)?;
    let mut chain = Chain::new(network);
    let funding = [
        chain.fund(wallet_script(&issuer, 0), policy_asset, 100_000, 1),
        chain.fund(wallet_script(&issuer, 1), policy_asset, 100_000, 2),
    ];
    let boot = issuer.bootstrap(BootstrapRequest {
        network: other,
        policy_asset: public_asset(policy_asset),
        deployment_salt: "11".repeat(32).parse()?,
        asset: AssetMetadata::new("Wrong chain".to_owned(), "WRONG".to_owned(), 0)?,
        issued_supply: "1000".parse()?,
        supply_mode: SupplyMode::Fixed,
        policy_utxos: vec![
            coin(&funding[0], 0, wallet(0)),
            coin(&funding[1], 0, wallet(1)),
        ],
        fee: "4000".parse()?,
        required_confirmations: 1,
    })?;
    let tx: Transaction = elements::encode::deserialize(&hex::decode(&boot.transaction)?)?;
    // The wallet key-path signatures commit to the signer's genesis hash.
    let error = chain
        .check(&tx)
        .expect_err("a foreign-genesis signature was accepted");
    assert!(
        matches!(
            error,
            BlockError::Tx {
                error: TxError::BadSignature(0),
                ..
            }
        ),
        "{error:?}"
    );
    Ok(())
}

/// Governance spends paid with wallet coins whose asset is blinded: the faucet and the web wallet
/// send WBTC that way, and an issuer often holds nothing else.
#[test]
fn governance_accepts_fee_coins_with_a_blinded_asset() -> anyhow::Result<()> {
    let network = DeploymentNetwork::wharfedale([2; 32]);
    let mut chain = Chain::new(network);
    let policy_asset = AssetId::from_byte_array([0x5a; 32]);
    let issuer = Signer::new(MNEMONIC, network)?;
    let funding = [
        chain.fund(wallet_script(&issuer, 0), policy_asset, 100_000, 1),
        chain.fund(wallet_script(&issuer, 1), policy_asset, 100_000, 2),
    ];
    let boot = issuer.bootstrap(BootstrapRequest {
        network,
        policy_asset: public_asset(policy_asset),
        deployment_salt: "33".repeat(32).parse()?,
        asset: AssetMetadata::new("Blinded fees".to_owned(), "BFEE".to_owned(), 0)?,
        issued_supply: "1000".parse()?,
        supply_mode: SupplyMode::Fixed,
        policy_utxos: vec![
            coin(&funding[0], 0, wallet(0)),
            coin(&funding[1], 0, wallet(1)),
        ],
        fee: "4000".parse()?,
        required_confirmations: 1,
    })?;
    let boot_tx = chain.submit("bootstrap", &boot.transaction, 4000);
    let deployment = boot.deployment.clone();
    let blinded = |chain: &mut Chain, index: u32, tag: u8| {
        let address = issuer
            .wallet_address(WalletBranch::Receive, index.try_into().unwrap())
            .unwrap();
        chain.fund_confidential(
            address.confidential_address.as_address(),
            policy_asset,
            50_000,
            tag,
        )
    };

    let fee = blinded(&mut chain, 2, 3);
    let paused = issuer.pause(PauseRequest {
        deployment: deployment.clone(),
        current_policy: boot.initial_policy.clone(),
        verifier_utxo: coin(&boot_tx, 0, Ownership::Unlocated),
        fee_utxos: vec![coin(&fee, 0, wallet(2))],
        fee: "4000".parse()?,
        issuer_derivation_index: boot.issuer_derivation_index,
    })?;
    let pause_tx = chain.submit("pause, blinded fee coin", &paused.transaction, 4000);

    let fee = blinded(&mut chain, 3, 4);
    let resumed = issuer.resume(ResumeRequest {
        deployment: deployment.clone(),
        policy: boot.initial_policy.clone(),
        verifier_utxo: coin(&pause_tx, 0, Ownership::Unlocated),
        fee_utxos: vec![coin(&fee, 0, wallet(3))],
        fee: "4000".parse()?,
        issuer_derivation_index: boot.issuer_derivation_index,
    })?;
    let resume_tx = chain.submit("resume, blinded fee coin", &resumed.transaction, 4000);

    let entry = BlacklistEntry::new(
        damp_core::ledger::Outpoint::new(
            ConsensusTxid::from(boot_tx.txid().to_byte_array()).into(),
            1,
        ),
        None,
    )?;
    let successor_set = PolicySet::new(TreeDepth::D4, [entry.key()])?;
    let prepared = Signer::prepare_policy(PreparePolicyRequest {
        deployment: deployment.clone(),
        policy: successor_set.commitment(),
    })?;
    let successor: PolicySnapshot = damp_core::registry::wire::SnapshotFields {
        schema: REGISTRY_SCHEMA.to_owned(),
        protocol: PROTOCOL_ID.to_owned(),
        deployment_id: boot.deployment_id,
        sequence: 1,
        parent_policy_root: Some(boot.initial_policy.policy_root()),
        parent_verifier_script_hash: Some(boot.initial_policy.verifier_script_hash()),
        tree_depth: TreeDepth::D4,
        set_root: successor_set.commitment().root(),
        entry_count: 1,
        policy_root: prepared.policy_root,
        verifier_program_hash: prepared.verifier_program_hash,
        verifier_script_pubkey: prepared.verifier_script_pubkey,
        entries: vec![entry],
    }
    .try_into()?;
    let fee = blinded(&mut chain, 4, 5);
    let update = issuer.update_policy(PolicyUpdateRequest {
        deployment: deployment.clone(),
        current_policy: boot.initial_policy.clone(),
        successor_policy: successor.clone(),
        verifier_utxo: coin(&resume_tx, 0, Ownership::Unlocated),
        fee_utxos: vec![coin(&fee, 0, wallet(4))],
        fee: "6000".parse()?,
        issuer_derivation_index: boot.issuer_derivation_index,
    })?;
    let update_tx = chain.submit("policy update, blinded fee coin", &update.transaction, 6000);
    assert_eq!(
        update_tx.output[0].script_pubkey.as_bytes(),
        successor.verifier_script_pubkey().as_bytes()
    );
    Ok(())
}
