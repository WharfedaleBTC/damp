//! DAMP end to end on a running Wharfedale network (`make e2e`; ignored by `cargo test`):
//! fresh issuer and holder phrases funded from the chain's faucet key; bootstrap, a confidential
//! transfer, a blacklist policy update, a refused and a stale transfer of the blacklisted coin,
//! a transfer under the new policy; the node's Esplora asset history; and a signed audit report
//! from the `damp-report` service reading the node's Esplora API.
//!
//! Environment: `NODE_URL` (JSON-RPC and Esplora, default `http://127.0.0.1:18447`, the local
//! network's rpc0) and `FAUCET_KEY` (the chain's faucet key file, `{"secret": "<hex>"}`).

use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{Context, bail, ensure};
use damp_core::ledger::ConsensusTxid;
use damp_core::policy::{PolicyError, PolicySet, TreeDepth};
use damp_core::registry::{
    AssetMetadata, BlacklistEntry, PROTOCOL_ID, PolicySnapshot, REGISTRY_SCHEMA, SupplyMode,
};
use damp_report::config::{Config, ProviderConfig};
use damp_signer::{
    Error, Signer,
    audit::{RecoveryRequest, RecoveryStatus},
    keys::{HolderKeyLocator, WalletBranch, WalletKeyLocator},
    network::DeploymentNetwork,
    ops::request::{BootstrapRequest, PolicyUpdateRequest, PreparePolicyRequest, TransferRequest},
    seed::Seed,
    transaction::{TransactionRecord, minimum_fee},
    utxo::{InputSource, InputStatus, Ownership, Utxo},
    wire::export_audit_credentials_json,
};
use elements::{Script, Transaction};
use serde_json::{Value, json};
use wharfedale_sdk::{Client, Key, SendOptions, Wallet};

const CONFIRM: Duration = Duration::from_secs(60);

struct Node {
    client: Client,
    faucet: Wallet,
}

impl Node {
    fn connect() -> anyhow::Result<Self> {
        let url = std::env::var("NODE_URL").unwrap_or_else(|_| "http://127.0.0.1:18447".into());
        let key_file =
            std::env::var("FAUCET_KEY").context("set FAUCET_KEY to the chain's faucet key file")?;
        let file: Value = serde_json::from_slice(&std::fs::read(&key_file)?)?;
        let secret: [u8; 32] = hex::decode(
            file["secret"]
                .as_str()
                .context("faucet key has no secret")?,
        )?
        .try_into()
        .map_err(|_| anyhow::anyhow!("faucet secret is not 32 bytes"))?;
        let client = Client::new(url);
        let faucet = Wallet::new(client.clone(), Key::from_secret(secret)?);
        Ok(Self { client, faucet })
    }

    /// The node's chain as a DAMP network, and its fee asset (WBTC).
    fn network(&self) -> anyhow::Result<(DeploymentNetwork, elements::AssetId)> {
        let info = self.client.chain_info()?;
        Ok((
            DeploymentNetwork::wharfedale(info.genesis_hash.to_byte_array()),
            info.fee_asset,
        ))
    }

    /// Pays `amount` explicit WBTC from the faucet key to `script` and waits for the block.
    fn fund(&self, script: &Script, amount: u64) -> anyhow::Result<Transaction> {
        let txid = self.faucet.send(
            &hex::encode(script.as_bytes()),
            amount,
            &SendOptions::default(),
        )?;
        self.client.wait_for_tx(&txid, CONFIRM)?;
        Ok(self.client.transaction(&txid)?)
    }

    /// Broadcasts a signer transaction and waits until it is in a block.
    fn submit(&self, label: &str, hex_tx: &str, reviewed_fee: u64) -> anyhow::Result<Transaction> {
        let tx: Transaction = elements::encode::deserialize(&hex::decode(hex_tx)?)?;
        ensure!(
            reviewed_fee >= minimum_fee(&tx),
            "{label}: fee below the signer minimum"
        );
        let txid = self
            .client
            .send_transaction(&tx)
            .with_context(|| format!("{label} refused by the node"))?;
        let height = self.client.wait_for_tx(&txid, CONFIRM)?;
        println!(
            "{label}: {txid} in block {height}, weight {} WU, fee {reviewed_fee}",
            tx.weight()
        );
        Ok(tx)
    }

    /// Polls Esplora until `done` holds (the node's query index runs behind the tip).
    fn esplora_until(&self, path: &str, done: impl Fn(&Value) -> bool) -> anyhow::Result<Value> {
        let start = Instant::now();
        loop {
            if let Ok(v) = self.client.rest(path) {
                if done(&v) {
                    return Ok(v);
                }
                if start.elapsed() > CONFIRM {
                    bail!("{path}: {v}");
                }
            } else if start.elapsed() > CONFIRM {
                bail!("{path}: no answer");
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
}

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

/// Output `vout` of `tx` as a coin of `signer`'s wallet: its key (receive or change branch,
/// index < 4) found by its script.
fn wallet_coin(signer: &Signer, tx: &Transaction, vout: u32) -> Utxo {
    let script = &tx.output[vout as usize].script_pubkey;
    for branch in [WalletBranch::Receive, WalletBranch::Change] {
        for index in 0..4u32 {
            let address = signer
                .wallet_address(branch, index.try_into().unwrap())
                .unwrap();
            if hex::encode(script.as_bytes()) == address.script_pubkey {
                let ownership = Ownership::Wallet(WalletKeyLocator {
                    branch,
                    index: index.try_into().unwrap(),
                });
                return coin(tx, vout, ownership);
            }
        }
    }
    panic!("output {vout} of {} is not this wallet's", tx.txid());
}

fn wallet_script(signer: &Signer, index: u32) -> Script {
    let address = signer
        .wallet_address(WalletBranch::Receive, index.try_into().unwrap())
        .unwrap();
    Script::from(hex::decode(address.script_pubkey).unwrap())
}

fn public_asset(asset: elements::AssetId) -> damp_core::ledger::AssetId {
    damp_core::ledger::AssetId::from_consensus_byte_array(asset.to_byte_array())
}

fn write_private(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    use std::io::Write as _;
    use std::os::unix::fs::OpenOptionsExt as _;
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?
        .write_all(bytes)?;
    Ok(())
}

/// The `damp-report serve` process, killed on drop.
struct ReportService {
    child: Child,
    url: String,
    token: String,
    http: reqwest::blocking::Client,
}

impl Drop for ReportService {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl ReportService {
    fn start(config: &Path) -> anyhow::Result<Self> {
        let mut child = Command::new(env!("CARGO_BIN_EXE_damp-report"))
            .args(["serve", config.to_str().unwrap()])
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()?;
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut line)?;
        let url = line
            .split_whitespace()
            .find(|w| w.starts_with("http:"))
            .with_context(|| format!("no URL in {line:?}"))?
            .trim_end_matches(';')
            .to_owned();
        Ok(Self {
            child,
            url,
            token: std::fs::read_to_string(config.parent().unwrap().join("access-token"))?,
            http: reqwest::blocking::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(60))
                .build()?,
        })
    }

    fn post(&self, body: Value) -> anyhow::Result<(u16, Value)> {
        let r = self
            .http
            .post(&self.url)
            .bearer_auth(&self.token)
            .json(&body)
            .send()?;
        Ok((r.status().as_u16(), r.json()?))
    }

    /// Starts a report job and advances it to its result.
    fn report(&self, request: Value) -> anyhow::Result<Value> {
        let (status, v) = self.post(json!({"action": "start", "request": request}))?;
        ensure!(status == 202, "start: {status} {v}");
        let id = v["jobId"].as_str().context("no job id")?.to_owned();
        let start = Instant::now();
        loop {
            let (status, v) = self.post(json!({"action": "advance", "jobId": id}))?;
            match status {
                202 if start.elapsed() < Duration::from_secs(300) => {
                    std::thread::sleep(Duration::from_millis(100))
                }
                200 => return Ok(v),
                _ => bail!("report: {status} {v}"),
            }
        }
    }
}

#[test]
#[ignore = "needs a running Wharfedale network: make e2e"]
fn damp_on_a_running_wharfedale_network() -> anyhow::Result<()> {
    let node = Node::connect()?;
    let (network, wbtc) = node.network()?;
    println!("network {network}, fee asset {wbtc}");
    let issuer_phrase = Seed::random_mnemonic();
    let holder_phrase = Seed::random_mnemonic();
    let issuer = Signer::new(&issuer_phrase, network)?;
    let holder = Signer::new(&holder_phrase, network)?;

    // 1. Explicit WBTC in the issuer's and the holder's BIP86 wallets.
    let funding = [
        node.fund(&wallet_script(&issuer, 0), 100_000)?,
        node.fund(&wallet_script(&issuer, 1), 100_000)?,
    ];
    let holder_funding = node.fund(&wallet_script(&holder, 0), 100_000)?;
    let funding_coin = |tx: &Transaction, index: u32| -> anyhow::Result<Utxo> {
        let script = wallet_script(&issuer, index);
        let vout = tx
            .output
            .iter()
            .position(|o| o.script_pubkey == script)
            .context("funding output")?;
        Ok(coin(tx, vout as u32, wallet(index)))
    };
    let holder_vout = holder_funding
        .output
        .iter()
        .position(|o| o.script_pubkey == wallet_script(&holder, 0))
        .context("holder funding output")? as u32;

    // 2. Bootstrap.
    let mut salt = [0u8; 32];
    rand_bytes(&mut salt);
    let boot = issuer.bootstrap(BootstrapRequest {
        network,
        policy_asset: public_asset(wbtc),
        deployment_salt: hex::encode(salt).parse()?,
        asset: AssetMetadata::new("Wharfedale DAMP e2e".to_owned(), "WDE2E".to_owned(), 0)?,
        issued_supply: "1000".parse()?,
        supply_mode: SupplyMode::IssuerManaged,
        policy_utxos: vec![funding_coin(&funding[0], 0)?, funding_coin(&funding[1], 1)?],
        fee: "4000".parse()?,
        required_confirmations: 1,
    })?;
    let boot_tx = node.submit("bootstrap", &boot.transaction, 4000)?;
    let deployment = boot.deployment.clone();
    let issuer_holder = HolderKeyLocator {
        derivation_index: boot.holder_derivation_index,
        owner_public_key: boot.initial_holder_address.owner_public_key.parse()?,
    };

    // The node indexes the regulated asset's history: the bootstrap issuance.
    let regulated =
        elements::AssetId::from_byte_array(deployment.regulated_asset().to_consensus_byte_array());
    let record = node.esplora_until(&format!("/asset/{regulated}"), |v| {
        v["chain_stats"]["tx_count"] == json!(1)
    })?;
    assert_eq!(
        record["chain_stats"]["issuance_count"],
        json!(1),
        "{record}"
    );
    assert_eq!(
        record["issuance_txin"]["txid"],
        json!(boot_tx.txid().to_string()),
        "{record}"
    );
    let history = node.client.rest(&format!("/asset/{regulated}/txs/chain"))?;
    assert_eq!(
        history[0]["txid"],
        json!(boot_tx.txid().to_string()),
        "{history}"
    );

    // 3. Issuer -> holder, confidential amounts with audit records.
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
        fee_utxos: vec![wallet_coin(&issuer, &boot_tx, 3)],
        recipient_address: holder_address.confidential_address.clone(),
        amount: "400".parse()?,
        fee: "6000".parse()?,
    })?;
    let first_tx = node.submit("transfer", &first.transaction, 6000)?;
    let received = coin(&first_tx, 1, Ownership::Holder(holder_locator));
    let issuer_change = coin(&first_tx, 2, Ownership::Holder(issuer_holder));
    assert_eq!(
        holder.inspect(std::slice::from_ref(&received))?[0].amount,
        "400"
    );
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

    // A transfer of the holder's coin, signed now and held back.
    let holder_fee = coin(&holder_funding, holder_vout, wallet(0));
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

    // 4. Blacklist the holder's coin.
    let entry = BlacklistEntry::new(received.outpoint(), Some("e2e".into()))?;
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
        fee_utxos: vec![wallet_coin(&issuer, &first_tx, 3)],
        fee: "4000".parse()?,
        issuer_derivation_index: boot.issuer_derivation_index,
    })?;
    let update_tx = node.submit("policy update", &update.transaction, 4000)?;

    // 5. The blacklisted coin: the signer refuses; the transfer signed before the update is
    // refused by the node (its verifier anchor is spent).
    let refused = holder
        .transfer(TransferRequest {
            deployment: deployment.clone(),
            current_policy: blacklist.clone(),
            verifier_utxo: coin(&update_tx, 0, Ownership::Unlocated),
            regulated_utxos: vec![received.clone()],
            fee_utxos: vec![holder_fee],
            recipient_address: boot.initial_holder_address.confidential_address.clone(),
            amount: "100".parse()?,
            fee: "6000".parse()?,
        })
        .expect_err("a blacklisted coin was signed");
    let Error::Operation { source, .. } = &refused else {
        panic!("unexpected error {refused:?}")
    };
    assert!(matches!(
        source.downcast_ref::<PolicyError>(),
        Some(PolicyError::Blacklisted)
    ));
    let stale: Transaction = elements::encode::deserialize(&hex::decode(&held_back.transaction)?)?;
    let verdict = node.client.test_accept(&stale)?;
    println!("stale blacklisted transfer: {verdict:?}");
    assert!(
        verdict.is_err(),
        "the node accepted a transfer of the blacklisted coin"
    );

    // 6. A coin that is not blacklisted moves under the new policy.
    let second = issuer.transfer(TransferRequest {
        deployment: deployment.clone(),
        current_policy: blacklist.clone(),
        verifier_utxo: coin(&update_tx, 0, Ownership::Unlocated),
        regulated_utxos: vec![issuer_change],
        fee_utxos: vec![wallet_coin(&issuer, &update_tx, 1)],
        recipient_address: holder_address.confidential_address,
        amount: "250".parse()?,
        fee: "6000".parse()?,
    })?;
    let second_tx = node.submit("transfer after blacklist", &second.transaction, 6000)?;
    assert_eq!(
        holder.inspect(&[coin(&second_tx, 1, Ownership::Holder(holder_locator))])?[0].amount,
        "250"
    );

    // 7. A signed audit report from the report service, over the node's Esplora API.
    let dir = tempfile::tempdir()?;
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))?;
    }
    let credentials = export_audit_credentials_json(
        &issuer_phrase,
        network,
        json!({"deployment": deployment, "issuerTransactions": [boot.transaction]}),
    )?;
    write_private(
        &dir.path().join("audit-credentials.json"),
        credentials.as_bytes(),
    )?;
    damp_indexer::token::generate(
        &dir.path().join("access-token"),
        damp_indexer::token::TokenAction::Create,
    )?;
    let config = Config {
        credentials: "audit-credentials.json".into(),
        token: "access-token".into(),
        index_dir: "history".into(),
        port: 0,
        origin: "http://127.0.0.1:8091".into(),
        provider: ProviderConfig::Esplora {
            url: node.client.url().to_owned(),
        },
        index_max_mib: 64,
    };
    let config_path = dir.path().join("config.json");
    write_private(&config_path, &serde_json::to_vec(&config)?)?;
    let service = ReportService::start(&config_path)?;
    let result = service.report(json!({
        "deployment": deployment,
        "policies": [boot.initial_policy, blacklist],
        "confirmations": 1,
        "dlpUpperBound": 0,
    }))?;
    let report = &result["report"];
    println!(
        "report: complete {}, supply {}",
        report["complete"], report["supply"]
    );
    assert_eq!(report["complete"], json!(true), "{result}");
    assert_eq!(report["supply"]["issued"], json!("1000"), "{result}");
    assert_eq!(report["network"], json!(network.to_string()), "{result}");

    let deployment_file = dir.path().join("deployment.json");
    write_private(&deployment_file, &serde_json::to_vec(&deployment)?)?;
    let signed = dir.path().join("report.json");
    write_private(&signed, &serde_json::to_vec(&result)?)?;
    let verified = Command::new(env!("CARGO_BIN_EXE_damp-report"))
        .args([
            "verify",
            deployment_file.to_str().unwrap(),
            signed.to_str().unwrap(),
        ])
        .status()?;
    assert!(verified.success(), "damp-report verify rejected the report");
    Ok(())
}

fn rand_bytes(out: &mut [u8]) {
    use rand::RngCore as _;
    rand::thread_rng().fill_bytes(out);
}
