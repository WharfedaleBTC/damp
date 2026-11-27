//! The DAMP registry service: the one writer of a registry directory.
//!
//! The registry is the static directory wallets read deployment manifests and policy snapshots
//! from (`deployments/index.json`, `deployments/<id>.json`, `policies/<id>/<script hash>.json`;
//! nginx serves it read-only). This service adds files to it, one `POST /publish` at a time, and
//! stores a file only when:
//!
//! - it is a deployment manifest or a policy snapshot in its canonical bytes, at its own path;
//! - its deployment is on this chain (the network names this chain's genesis block);
//! - the deployment's issuer signed the path and bytes (`damp_core::registry::publication`), and,
//!   when an allowlist is configured, the issuer is on it;
//! - the chain backs it: a manifest's genesis anchor is a confirmed output holding the verifier
//!   asset; a first policy's verifier script holds the verifier asset in a confirmed transaction;
//!   a successor policy (published before the governance update that activates it) extends a
//!   policy the registry holds. A policy needs its deployment's manifest published first.
//!
//! The service can refuse or lose files, but it cannot make wallets accept false ones: wallets
//! check every file against the chain again.
use std::collections::BTreeSet;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::extract::{DefaultBodyLimit, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use damp_core::ledger::XOnlyKey;
use damp_core::registry::publication::verify_publication;
use damp_core::registry::{DeploymentManifest, PolicySnapshot};
use secp256k1_zkp::{Secp256k1, VerifyOnly};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Mutex;

/// Largest registry file accepted (a depth-6 policy with notes is far below this).
pub const MAX_FILE_BYTES: usize = 128 * 1024;
const INDEX_PATH: &str = "deployments/index.json";

/// What the service reads from the chain (a Wharfedale node's Esplora API, or a test double).
pub trait Chain: Send + Sync + 'static {
    /// `wharfedale/<genesis hash>`, as deployment manifests name the network.
    fn network(&self) -> impl Future<Output = anyhow::Result<String>> + Send;
    /// The Esplora JSON of a transaction, or `None` when the node doesn't know it.
    fn transaction(&self, txid: &str)
    -> impl Future<Output = anyhow::Result<Option<Value>>> + Send;
    /// Esplora's transaction history of a script (newest first), by SHA-256 of the script.
    fn script_history(
        &self,
        script_hash: &str,
    ) -> impl Future<Output = anyhow::Result<Vec<Value>>> + Send;
}

/// A Wharfedale node's Esplora API.
pub struct Esplora {
    base: String,
    http: reqwest::Client,
}

impl Esplora {
    /// # Errors
    /// Fails when the HTTP client cannot be built.
    pub fn new(base: &str) -> anyhow::Result<Self> {
        Ok(Self {
            base: base.trim_end_matches('/').to_owned(),
            http: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(15))
                .build()?,
        })
    }

    async fn get(&self, path: &str) -> anyhow::Result<Option<reqwest::Response>> {
        let response = self
            .http
            .get(format!("{}/{path}", self.base))
            .send()
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        Ok(Some(response.error_for_status()?))
    }
}

impl Chain for Esplora {
    async fn network(&self) -> anyhow::Result<String> {
        let genesis = self
            .get("block-height/0")
            .await?
            .ok_or_else(|| anyhow::anyhow!("no genesis block"))?;
        Ok(format!("wharfedale/{}", genesis.text().await?.trim()))
    }

    async fn transaction(&self, txid: &str) -> anyhow::Result<Option<Value>> {
        match self.get(&format!("tx/{txid}")).await? {
            Some(response) => Ok(Some(response.json().await?)),
            None => Ok(None),
        }
    }

    async fn script_history(&self, script_hash: &str) -> anyhow::Result<Vec<Value>> {
        match self.get(&format!("scripthash/{script_hash}/txs")).await? {
            Some(response) => Ok(response.json().await?),
            None => Ok(Vec::new()),
        }
    }
}

/// Service settings.
#[derive(Debug, Clone, Default)]
pub struct Settings {
    /// The registry directory (nginx serves it at `/registry/`).
    pub dir: PathBuf,
    /// Issuer keys (x-only hex) allowed to publish; empty allows every issuer.
    pub allowed_issuers: BTreeSet<String>,
}

pub struct Registry<C> {
    settings: Settings,
    chain: C,
    secp: Secp256k1<VerifyOnly>,
    /// One writer at a time: file writes and index updates.
    write: Mutex<()>,
}

/// A publication request: a registry path, the file's canonical bytes and the issuer's signature.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Publication {
    pub path: String,
    pub content: String,
    /// Hex of a 64-byte BIP340 signature (`damp_core::registry::publication`).
    pub signature: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Published {
    pub path: String,
    /// False when the registry already held exactly these bytes.
    pub stored: bool,
}

/// Why a publication was refused, with the HTTP status it maps to.
#[derive(Debug, PartialEq, Eq)]
pub struct Refusal {
    pub status: StatusCode,
    pub message: String,
}

fn refuse(status: StatusCode, message: impl Into<String>) -> Refusal {
    Refusal {
        status,
        message: message.into(),
    }
}

impl IntoResponse for Refusal {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(serde_json::json!({ "error": self.message })),
        )
            .into_response()
    }
}

enum Target {
    Deployment { id: String },
    Policy { id: String, script_hash: String },
}

fn is_hash(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn target(path: &str) -> Result<Target, Refusal> {
    let bad = || {
        refuse(
            StatusCode::BAD_REQUEST,
            "the path must be deployments/<id>.json or policies/<id>/<script hash>.json",
        )
    };
    let rest = path.strip_suffix(".json").ok_or_else(bad)?;
    let parts: Vec<&str> = rest.split('/').collect();
    match parts.as_slice() {
        ["deployments", id] if is_hash(id) => Ok(Target::Deployment {
            id: (*id).to_owned(),
        }),
        ["policies", id, hash] if is_hash(id) && is_hash(hash) => Ok(Target::Policy {
            id: (*id).to_owned(),
            script_hash: (*hash).to_owned(),
        }),
        _ => Err(bad()),
    }
}

/// Parses `content` as `T` and requires its canonical bytes: pretty JSON (two spaces) and a
/// final newline, as the console and wallets encode registry files.
fn canonical<T: serde::de::DeserializeOwned + Serialize>(
    content: &str,
    what: &str,
) -> Result<T, Refusal> {
    let value: T = serde_json::from_str(content).map_err(|error| {
        refuse(
            StatusCode::BAD_REQUEST,
            format!("not a valid {what}: {error}"),
        )
    })?;
    let again = serde_json::to_string_pretty(&value)
        .map_err(|error| refuse(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    if format!("{again}\n") != content {
        return Err(refuse(
            StatusCode::BAD_REQUEST,
            format!("the {what} is not in its canonical bytes"),
        ));
    }
    Ok(value)
}

fn unreachable(error: &anyhow::Error) -> Refusal {
    refuse(
        StatusCode::BAD_GATEWAY,
        format!("the chain is unreachable: {error}"),
    )
}

fn confirmed(tx: &Value) -> bool {
    tx["status"]["confirmed"].as_bool() == Some(true)
}

impl<C: Chain> Registry<C> {
    pub fn new(settings: Settings, chain: C) -> Self {
        Self {
            settings,
            chain,
            secp: Secp256k1::verification_only(),
            write: Mutex::new(()),
        }
    }

    /// Creates the registry layout (and an empty index) when missing.
    ///
    /// # Errors
    /// Fails when the directory cannot be written.
    pub async fn prepare(&self) -> std::io::Result<()> {
        tokio::fs::create_dir_all(self.settings.dir.join("deployments")).await?;
        tokio::fs::create_dir_all(self.settings.dir.join("policies")).await?;
        let index = self.settings.dir.join(INDEX_PATH);
        if !tokio::fs::try_exists(&index).await? {
            write_atomically(&index, b"[]\n").await?;
        }
        Ok(())
    }

    fn check_issuer(&self, issuer: XOnlyKey, publication: &Publication) -> Result<(), Refusal> {
        if !self.settings.allowed_issuers.is_empty()
            && !self.settings.allowed_issuers.contains(&issuer.to_string())
        {
            return Err(refuse(
                StatusCode::FORBIDDEN,
                "this registry does not list assets of this issuer",
            ));
        }
        let signature = hex::decode(&publication.signature)
            .map_err(|_| refuse(StatusCode::BAD_REQUEST, "the signature must be hex"))?;
        verify_publication(
            &self.secp,
            issuer,
            &publication.path,
            publication.content.as_bytes(),
            &signature,
        )
        .map_err(|message| refuse(StatusCode::FORBIDDEN, message))
    }

    async fn check_network(&self, network: &str) -> Result<(), Refusal> {
        let chain = self.chain.network().await.map_err(|e| unreachable(&e))?;
        if network != chain {
            return Err(refuse(
                StatusCode::UNPROCESSABLE_ENTITY,
                format!("the deployment is on {network}; this registry serves {chain}"),
            ));
        }
        Ok(())
    }

    /// Checks a publication and stores it.
    ///
    /// # Errors
    /// A `Refusal` says what failed.
    pub async fn publish(&self, publication: &Publication) -> Result<Published, Refusal> {
        if publication.content.len() > MAX_FILE_BYTES {
            return Err(refuse(
                StatusCode::PAYLOAD_TOO_LARGE,
                "the file is too large",
            ));
        }
        match target(&publication.path)? {
            Target::Deployment { id } => self.publish_deployment(publication, &id).await,
            Target::Policy { id, script_hash } => {
                self.publish_policy(publication, &id, &script_hash).await
            }
        }
    }

    async fn publish_deployment(
        &self,
        publication: &Publication,
        id: &str,
    ) -> Result<Published, Refusal> {
        let manifest: DeploymentManifest = canonical(&publication.content, "deployment manifest")?;
        if manifest.deployment_id().to_string() != id {
            return Err(refuse(
                StatusCode::BAD_REQUEST,
                "the path names another deployment id",
            ));
        }
        self.check_issuer(manifest.issuer_public_key(), publication)?;
        self.check_network(&manifest.network().as_string()).await?;

        // The genesis anchor: a confirmed output carrying the verifier asset.
        let fields: Value = serde_json::from_str(&publication.content).expect("parsed above");
        let anchor = fields["genesisAnchor"].as_str().unwrap_or_default();
        let (txid, vout) = anchor.split_once(':').unwrap_or_default();
        let vout: usize = vout
            .parse()
            .map_err(|_| refuse(StatusCode::BAD_REQUEST, "bad genesis anchor"))?;
        let tx = self
            .chain
            .transaction(txid)
            .await
            .map_err(|e| unreachable(&e))?
            .ok_or_else(|| {
                refuse(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "the genesis anchor transaction is not on chain",
                )
            })?;
        if !confirmed(&tx) {
            return Err(refuse(
                StatusCode::UNPROCESSABLE_ENTITY,
                "the genesis anchor transaction is not confirmed yet",
            ));
        }
        let output = &tx["vout"][vout];
        if output["asset"] != fields["verifierAsset"]
            || output["value"] != fields["verifierAssetAmount"]
        {
            return Err(refuse(
                StatusCode::UNPROCESSABLE_ENTITY,
                "the genesis anchor does not hold the deployment's verifier asset",
            ));
        }

        let _guard = self.write.lock().await;
        let published = self.store(&publication.path, &publication.content).await?;
        self.list(id).await?;
        Ok(published)
    }

    async fn publish_policy(
        &self,
        publication: &Publication,
        id: &str,
        script_hash: &str,
    ) -> Result<Published, Refusal> {
        let snapshot: PolicySnapshot = canonical(&publication.content, "policy snapshot")?;
        if snapshot.deployment_id().to_string() != id
            || snapshot.verifier_script_hash().to_string() != script_hash
        {
            return Err(refuse(
                StatusCode::BAD_REQUEST,
                "the path does not match the snapshot's deployment and verifier script",
            ));
        }
        let manifest_path = self.settings.dir.join(format!("deployments/{id}.json"));
        let manifest_text = tokio::fs::read_to_string(&manifest_path)
            .await
            .map_err(|_| {
                refuse(
                    StatusCode::CONFLICT,
                    "publish the deployment manifest first",
                )
            })?;
        let manifest: DeploymentManifest =
            serde_json::from_str(&manifest_text).map_err(|error| {
                refuse(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("the stored manifest is unreadable: {error}"),
                )
            })?;
        self.check_issuer(manifest.issuer_public_key(), publication)?;

        match (
            snapshot.parent_policy_root(),
            snapshot.parent_verifier_script_hash(),
        ) {
            // The first policy: its verifier script holds the verifier asset in a confirmed
            // transaction (the bootstrap).
            (None, _) | (_, None) => {
                let script = snapshot.verifier_script_pubkey().to_string();
                let manifest_fields: Value =
                    serde_json::from_str(&manifest_text).expect("parsed above");
                let history = self
                    .chain
                    .script_history(script_hash)
                    .await
                    .map_err(|e| unreachable(&e))?;
                let backed = history.iter().filter(|tx| confirmed(tx)).any(|tx| {
                    tx["vout"].as_array().is_some_and(|outputs| {
                        outputs.iter().any(|output| {
                            output["scriptpubkey"].as_str() == Some(script.as_str())
                                && output["asset"] == manifest_fields["verifierAsset"]
                        })
                    })
                });
                if !backed {
                    return Err(refuse(
                        StatusCode::UNPROCESSABLE_ENTITY,
                        "no confirmed verifier output on chain uses this policy",
                    ));
                }
            }
            // A successor is published before the governance update that activates it (the
            // console checks the published bytes before signing), so it can't be on chain yet: it
            // must extend a policy this registry holds, and the issuer signed it.
            (Some(parent_root), Some(parent_script)) => {
                let parent_path = self
                    .settings
                    .dir
                    .join(format!("policies/{id}/{parent_script}.json"));
                let parent_text = tokio::fs::read_to_string(&parent_path).await.map_err(|_| {
                    refuse(
                        StatusCode::CONFLICT,
                        "the policy it replaces is not in this registry",
                    )
                })?;
                let parent: PolicySnapshot =
                    serde_json::from_str(&parent_text).map_err(|error| {
                        refuse(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            format!("the stored parent policy is unreadable: {error}"),
                        )
                    })?;
                if parent.policy_root() != parent_root
                    || parent.sequence() + 1 != snapshot.sequence()
                {
                    return Err(refuse(
                        StatusCode::UNPROCESSABLE_ENTITY,
                        "the policy does not extend the one it names as its parent",
                    ));
                }
            }
        }

        let _guard = self.write.lock().await;
        self.store(&publication.path, &publication.content).await
    }

    /// Writes a file unless it exists: the same bytes are a no-op, other bytes a conflict.
    async fn store(&self, path: &str, content: &str) -> Result<Published, Refusal> {
        let file = self.settings.dir.join(path);
        let io = |error: std::io::Error| {
            refuse(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("the registry could not be written: {error}"),
            )
        };
        match tokio::fs::read(&file).await {
            Ok(existing) if existing == content.as_bytes() => {
                return Ok(Published {
                    path: path.to_owned(),
                    stored: false,
                });
            }
            Ok(_) => {
                return Err(refuse(
                    StatusCode::CONFLICT,
                    "the registry already holds other bytes at this path",
                ));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(io(error)),
        }
        tokio::fs::create_dir_all(file.parent().expect("registry paths have a directory"))
            .await
            .map_err(io)?;
        write_atomically(&file, content.as_bytes())
            .await
            .map_err(io)?;
        Ok(Published {
            path: path.to_owned(),
            stored: true,
        })
    }

    /// Adds a deployment to `deployments/index.json` (sorted, no duplicates).
    async fn list(&self, id: &str) -> Result<(), Refusal> {
        let index = self.settings.dir.join(INDEX_PATH);
        let io = |error: std::io::Error| {
            refuse(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("the index could not be written: {error}"),
            )
        };
        let mut ids: BTreeSet<String> = match tokio::fs::read_to_string(&index).await {
            Ok(text) => serde_json::from_str::<Vec<String>>(&text)
                .map_err(|error| {
                    refuse(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("the index is unreadable: {error}"),
                    )
                })?
                .into_iter()
                .collect(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => BTreeSet::new(),
            Err(error) => return Err(io(error)),
        };
        if ids.insert(id.to_owned()) {
            let text = format!(
                "{}\n",
                serde_json::to_string(&ids).expect("strings serialize")
            );
            write_atomically(&index, text.as_bytes())
                .await
                .map_err(io)?;
        }
        Ok(())
    }
}

async fn write_atomically(file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = file.with_extension("json.tmp");
    tokio::fs::write(&tmp, bytes).await?;
    tokio::fs::rename(&tmp, file).await
}

async fn publish<C: Chain>(
    State(registry): State<Arc<Registry<C>>>,
    Json(publication): Json<Publication>,
) -> Result<Json<Published>, Refusal> {
    registry.publish(&publication).await.map(Json)
}

/// `POST /publish` (JSON `Publication`) and `GET /health`.
pub fn router<C: Chain>(registry: Arc<Registry<C>>) -> Router {
    Router::new()
        .route("/publish", post(publish::<C>))
        .route("/health", get(|| async { "ok" }))
        .layer(DefaultBodyLimit::max(2 * MAX_FILE_BYTES + 4096))
        .with_state(registry)
}

#[cfg(test)]
mod tests;
