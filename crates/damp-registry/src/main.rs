//! `damp-registry`: the DAMP registry service (see the library docs). Configured by environment:
//!
//! | Variable | Default | |
//! |---|---|---|
//! | `DAMP_REGISTRY_DIR` | `/registry` | the registry directory (nginx serves it read-only) |
//! | `DAMP_REGISTRY_ESPLORA` | `http://rpc0:18443` | a Wharfedale node's Esplora API |
//! | `DAMP_REGISTRY_LISTEN` | `0.0.0.0:8780` | the address to serve `POST /publish` and `GET /health` on |
//! | `DAMP_REGISTRY_ALLOWED_ISSUERS` | empty | comma-separated issuer keys (x-only hex); empty allows every issuer |
use std::sync::Arc;

use damp_registry::{Esplora, Registry, Settings, router};

fn env(name: &str, default: &str) -> String {
    std::env::var(name)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| default.to_owned())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let allowed_issuers = env("DAMP_REGISTRY_ALLOWED_ISSUERS", "")
        .split(',')
        .map(|key| key.trim().to_ascii_lowercase())
        .filter(|key| !key.is_empty())
        .collect();
    let settings = Settings {
        dir: env("DAMP_REGISTRY_DIR", "/registry").into(),
        allowed_issuers,
    };
    let esplora = env("DAMP_REGISTRY_ESPLORA", "http://rpc0:18443");
    let listen = env("DAMP_REGISTRY_LISTEN", "0.0.0.0:8780");

    let open = if settings.allowed_issuers.is_empty() {
        "every issuer".to_owned()
    } else {
        format!("{} issuers", settings.allowed_issuers.len())
    };
    let registry = Registry::new(settings.clone(), Esplora::new(&esplora)?);
    registry.prepare().await?;
    let listener = tokio::net::TcpListener::bind(&listen).await?;
    println!(
        "damp-registry on {listen}: {} for {open}, chain {esplora}",
        settings.dir.display()
    );
    axum::serve(listener, router(Arc::new(registry)))
        // Ctrl-C, or SIGTERM from `docker stop` (as PID 1 it has no default handler).
        .with_graceful_shutdown(async {
            let mut term =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                    .expect("SIGTERM handler");
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = term.recv() => {}
            }
        })
        .await?;
    Ok(())
}
