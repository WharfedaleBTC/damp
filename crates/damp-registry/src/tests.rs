use std::collections::HashMap;

use damp_core::registry::publication::publication_message;
use secp256k1_zkp::{Keypair, Message, SecretKey};
use serde_json::json;

use super::*;

const NETWORK: &str = "wharfedale/0202020202020202020202020202020202020202020202020202020202020202";
const ANCHOR_TX: &str = "0505050505050505050505050505050505050505050505050505050505050505";

#[derive(Default)]
struct FakeChain {
    network: String,
    txs: HashMap<String, Value>,
    histories: HashMap<String, Vec<Value>>,
}

impl Chain for FakeChain {
    async fn network(&self) -> anyhow::Result<String> {
        Ok(self.network.clone())
    }
    async fn transaction(&self, txid: &str) -> anyhow::Result<Option<Value>> {
        Ok(self.txs.get(txid).cloned())
    }
    async fn script_history(&self, script_hash: &str) -> anyhow::Result<Vec<Value>> {
        Ok(self.histories.get(script_hash).cloned().unwrap_or_default())
    }
}

struct Fixture {
    issuer: Keypair,
    manifest: String,
    id: String,
    snapshot: String,
    script: String,
    script_hash: String,
    verifier_asset: String,
}

fn fixture(issuer_secret: u8) -> Fixture {
    let secp = Secp256k1::new();
    let issuer =
        Keypair::from_secret_key(&secp, &SecretKey::from_slice(&[issuer_secret; 32]).unwrap());
    let mut manifest: Value = serde_json::from_str(include_str!(
        "../../../registry/fixtures/deployment.valid.json"
    ))
    .unwrap();
    manifest["issuerPublicKey"] = json!(hex::encode(issuer.x_only_public_key().0.serialize()));
    let parsed: DeploymentManifest = serde_json::from_value(manifest.clone()).unwrap();
    let id = parsed.deployment_id().to_string();
    let manifest = format!("{}\n", serde_json::to_string_pretty(&parsed).unwrap());

    let mut snapshot: Value =
        serde_json::from_str(include_str!("../../../registry/fixtures/policy.valid.json")).unwrap();
    snapshot["deploymentId"] = json!(id);
    let parsed: PolicySnapshot = serde_json::from_value(snapshot).unwrap();
    let script = parsed.verifier_script_pubkey().to_string();
    let script_hash = parsed.verifier_script_hash().to_string();
    let snapshot = format!("{}\n", serde_json::to_string_pretty(&parsed).unwrap());
    Fixture {
        issuer,
        manifest,
        id,
        snapshot,
        script,
        script_hash,
        verifier_asset: "81c628cd3170001ae60b4cfaba1c5b2cf12130da2a0b7ae21a7086aff1f5a050".into(),
    }
}

fn sign(keypair: &Keypair, path: &str, content: &str) -> String {
    let secp = Secp256k1::new();
    let message = Message::from_digest(publication_message(path, content.as_bytes()));
    hex::encode(secp.sign_schnorr_no_aux_rand(&message, keypair).as_ref())
}

fn publication(f: &Fixture, path: &str, content: &str) -> Publication {
    Publication {
        path: path.to_owned(),
        content: content.to_owned(),
        signature: sign(&f.issuer, path, content),
    }
}

/// A chain where the fixture's anchor and verifier output are confirmed.
fn chain(f: &Fixture) -> FakeChain {
    let verifier_output =
        json!({ "scriptpubkey": f.script, "asset": f.verifier_asset, "value": 1 });
    let anchor =
        json!({ "txid": ANCHOR_TX, "status": { "confirmed": true }, "vout": [verifier_output] });
    FakeChain {
        network: NETWORK.into(),
        txs: HashMap::from([(ANCHOR_TX.to_owned(), anchor.clone())]),
        histories: HashMap::from([(f.script_hash.clone(), vec![anchor])]),
    }
}

fn open_registry(
    settings: impl FnOnce(&mut Settings),
    chain: FakeChain,
) -> (tempfile::TempDir, Registry<FakeChain>) {
    let dir = tempfile::tempdir().unwrap();
    let mut s = Settings {
        dir: dir.path().to_owned(),
        ..Settings::default()
    };
    settings(&mut s);
    (dir, Registry::new(s, chain))
}

fn deployment_path(f: &Fixture) -> String {
    format!("deployments/{}.json", f.id)
}

fn policy_path(f: &Fixture) -> String {
    format!("policies/{}/{}.json", f.id, f.script_hash)
}

#[tokio::test]
async fn publishes_a_signed_deployment_and_its_policy_and_lists_it() {
    let f = fixture(7);
    let (dir, registry) = registry_with(chain(&f));
    registry.prepare().await.unwrap();

    let published = registry
        .publish(&publication(&f, &deployment_path(&f), &f.manifest))
        .await
        .unwrap();
    assert_eq!(
        published,
        Published {
            path: deployment_path(&f),
            stored: true
        }
    );
    let published = registry
        .publish(&publication(&f, &policy_path(&f), &f.snapshot))
        .await
        .unwrap();
    assert!(published.stored);

    assert_eq!(
        std::fs::read_to_string(dir.path().join(deployment_path(&f))).unwrap(),
        f.manifest
    );
    assert_eq!(
        std::fs::read_to_string(dir.path().join(policy_path(&f))).unwrap(),
        f.snapshot
    );
    let index: Vec<String> =
        serde_json::from_str(&std::fs::read_to_string(dir.path().join(INDEX_PATH)).unwrap())
            .unwrap();
    assert_eq!(index, vec![f.id.clone()]);

    // Publishing again is a no-op; the index keeps one entry.
    let again = registry
        .publish(&publication(&f, &deployment_path(&f), &f.manifest))
        .await
        .unwrap();
    assert!(!again.stored);
    let index: Vec<String> =
        serde_json::from_str(&std::fs::read_to_string(dir.path().join(INDEX_PATH)).unwrap())
            .unwrap();
    assert_eq!(index.len(), 1);
}

#[tokio::test]
async fn the_script_hash_is_the_plain_sha256_of_the_verifier_script() {
    // Wallets name policy files by SHA-256(script) in digest order, as Esplora's scripthash.
    let f = fixture(7);
    let script = hex::decode(&f.script).unwrap();
    let digest: [u8; 32] = <sha2::Sha256 as sha2::Digest>::digest(&script).into();
    assert_eq!(f.script_hash, hex::encode(digest));
}

#[tokio::test]
async fn refuses_unsigned_misplaced_or_noncanonical_files() {
    let f = fixture(7);
    let (_dir, registry) = registry_with(chain(&f));

    // Another key's signature, and the issuer's signature over another path.
    let stranger = fixture(8);
    let mut forged = publication(&f, &deployment_path(&f), &f.manifest);
    forged.signature = sign(&stranger.issuer, &deployment_path(&f), &f.manifest);
    assert_eq!(
        registry.publish(&forged).await.unwrap_err().status,
        StatusCode::FORBIDDEN
    );
    let mut replayed = publication(&f, &deployment_path(&f), &f.manifest);
    replayed.signature = sign(&f.issuer, &policy_path(&f), &f.manifest);
    assert_eq!(
        registry.publish(&replayed).await.unwrap_err().status,
        StatusCode::FORBIDDEN
    );

    // Compact JSON, a path naming another deployment, a path outside the layout.
    let compact =
        serde_json::to_string(&serde_json::from_str::<Value>(&f.manifest).unwrap()).unwrap();
    let refused = registry
        .publish(&publication(&f, &deployment_path(&f), &compact))
        .await
        .unwrap_err();
    assert!(refused.message.contains("canonical"), "{refused:?}");
    let elsewhere = format!("deployments/{}.json", "ab".repeat(32));
    assert_eq!(
        registry
            .publish(&publication(&f, &elsewhere, &f.manifest))
            .await
            .unwrap_err()
            .status,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        registry
            .publish(&publication(&f, "../etc/passwd", &f.manifest))
            .await
            .unwrap_err()
            .status,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn a_policy_needs_its_published_deployment_and_a_verifier_output_on_chain() {
    let f = fixture(7);
    let (_dir, registry) = registry_with(chain(&f));
    let first = registry
        .publish(&publication(&f, &policy_path(&f), &f.snapshot))
        .await
        .unwrap_err();
    assert_eq!(first.status, StatusCode::CONFLICT);

    let mut unbacked = chain(&f);
    unbacked.histories.clear();
    let (_dir, registry) = registry_with(unbacked);
    registry
        .publish(&publication(&f, &deployment_path(&f), &f.manifest))
        .await
        .unwrap();
    let refused = registry
        .publish(&publication(&f, &policy_path(&f), &f.snapshot))
        .await
        .unwrap_err();
    assert_eq!(refused.status, StatusCode::UNPROCESSABLE_ENTITY);
}

/// A successor of the fixture's first policy, at another verifier script.
fn successor(f: &Fixture) -> (String, String) {
    let mut next: Value = serde_json::from_str(&f.snapshot).unwrap();
    let parent: PolicySnapshot = serde_json::from_str(&f.snapshot).unwrap();
    next["sequence"] = json!(1);
    next["parentPolicyRoot"] = json!(parent.policy_root().to_string());
    next["parentVerifierScriptHash"] = json!(f.script_hash);
    next["verifierScriptPubkey"] = json!(format!("5120{}", "11".repeat(32)));
    let next: PolicySnapshot = serde_json::from_value(next).unwrap();
    let path = format!("policies/{}/{}.json", f.id, next.verifier_script_hash());
    (
        path,
        format!("{}\n", serde_json::to_string_pretty(&next).unwrap()),
    )
}

#[tokio::test]
async fn a_successor_policy_extends_a_held_policy_before_it_is_on_chain() {
    let f = fixture(7);
    let (path, content) = successor(&f);
    let (_dir, registry) = registry_with(chain(&f));
    registry
        .publish(&publication(&f, &deployment_path(&f), &f.manifest))
        .await
        .unwrap();
    // Its parent isn't in the registry yet.
    let refused = registry
        .publish(&publication(&f, &path, &content))
        .await
        .unwrap_err();
    assert_eq!(refused.status, StatusCode::CONFLICT);
    registry
        .publish(&publication(&f, &policy_path(&f), &f.snapshot))
        .await
        .unwrap();
    assert!(
        registry
            .publish(&publication(&f, &path, &content))
            .await
            .unwrap()
            .stored
    );

    // A successor naming another parent root is refused.
    let mut wrong: Value = serde_json::from_str(&content).unwrap();
    wrong["parentPolicyRoot"] = json!("22".repeat(32));
    wrong["verifierScriptPubkey"] = json!(format!("5120{}", "33".repeat(32)));
    let wrong: PolicySnapshot = serde_json::from_value(wrong).unwrap();
    let wrong_path = format!("policies/{}/{}.json", f.id, wrong.verifier_script_hash());
    let wrong = format!("{}\n", serde_json::to_string_pretty(&wrong).unwrap());
    let refused = registry
        .publish(&publication(&f, &wrong_path, &wrong))
        .await
        .unwrap_err();
    assert!(refused.message.contains("does not extend"), "{refused:?}");
}

fn registry_with(chain: FakeChain) -> (tempfile::TempDir, Registry<FakeChain>) {
    open_registry(|_| {}, chain)
}

#[tokio::test]
async fn a_deployment_must_be_on_this_chain_with_a_confirmed_anchor() {
    let f = fixture(7);
    let mut other = chain(&f);
    other.network = format!("wharfedale/{}", "03".repeat(32));
    let (_dir, registry) = registry_with(other);
    let refused = registry
        .publish(&publication(&f, &deployment_path(&f), &f.manifest))
        .await
        .unwrap_err();
    assert_eq!(refused.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(refused.message.contains("this registry serves"));

    let mut pending = chain(&f);
    pending.txs.get_mut(ANCHOR_TX).unwrap()["status"]["confirmed"] = json!(false);
    let (_dir, registry) = registry_with(pending);
    let refused = registry
        .publish(&publication(&f, &deployment_path(&f), &f.manifest))
        .await
        .unwrap_err();
    assert!(refused.message.contains("not confirmed"), "{refused:?}");

    let mut wrong_asset = chain(&f);
    wrong_asset.txs.get_mut(ANCHOR_TX).unwrap()["vout"][0]["asset"] = json!("11".repeat(32));
    let (_dir, registry) = registry_with(wrong_asset);
    let refused = registry
        .publish(&publication(&f, &deployment_path(&f), &f.manifest))
        .await
        .unwrap_err();
    assert!(refused.message.contains("verifier asset"), "{refused:?}");

    let (_dir, registry) = registry_with(FakeChain {
        network: NETWORK.into(),
        ..FakeChain::default()
    });
    let refused = registry
        .publish(&publication(&f, &deployment_path(&f), &f.manifest))
        .await
        .unwrap_err();
    assert!(refused.message.contains("not on chain"), "{refused:?}");
}

#[tokio::test]
async fn an_allowlist_admits_only_its_issuers() {
    let f = fixture(7);
    let (_dir, registry) = open_registry(
        |s| {
            s.allowed_issuers.insert("cc".repeat(32));
        },
        chain(&f),
    );
    let refused = registry
        .publish(&publication(&f, &deployment_path(&f), &f.manifest))
        .await
        .unwrap_err();
    assert_eq!(refused.status, StatusCode::FORBIDDEN);

    let issuer = hex::encode(f.issuer.x_only_public_key().0.serialize());
    let (_dir, registry) = open_registry(
        |s| {
            s.allowed_issuers.insert(issuer);
        },
        chain(&f),
    );
    assert!(
        registry
            .publish(&publication(&f, &deployment_path(&f), &f.manifest))
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn a_conflicting_file_is_never_overwritten() {
    let f = fixture(7);
    let (dir, registry) = registry_with(chain(&f));
    std::fs::create_dir_all(dir.path().join("deployments")).unwrap();
    std::fs::write(dir.path().join(deployment_path(&f)), "other").unwrap();
    let refused = registry
        .publish(&publication(&f, &deployment_path(&f), &f.manifest))
        .await
        .unwrap_err();
    assert_eq!(refused.status, StatusCode::CONFLICT);
    assert_eq!(
        std::fs::read_to_string(dir.path().join(deployment_path(&f))).unwrap(),
        "other"
    );
}

#[tokio::test]
async fn serves_publications_over_http() {
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    let f = fixture(7);
    let (_dir, registry) = registry_with(chain(&f));
    let request = |body: Value| {
        axum::http::Request::post("/publish")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(body.to_string()))
            .unwrap()
    };
    let app = router(Arc::new(registry));
    let body = json!({ "path": deployment_path(&f), "content": f.manifest, "signature": sign(&f.issuer, &deployment_path(&f), &f.manifest) });
    let response = app.clone().oneshot(request(body)).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let json: Value =
        serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(json, json!({ "path": deployment_path(&f), "stored": true }));

    let response = app
        .oneshot(request(
            json!({ "path": "x", "content": "", "signature": "" }),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let json: Value =
        serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert!(json["error"].as_str().unwrap().contains("path"));
}
