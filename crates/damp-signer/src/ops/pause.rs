//! Pausing and resuming holder transfers. Pausing moves the verifier output to the deployment's
//! pause output, which has only the governance leaf, so no transfer can spend it; resuming moves it
//! back under a policy's verifier. Both are governance spends signed by the issuer key.
use crate::covenant::policy::{prepare_policy, protocol_for_deployment};
use crate::network::DeploymentNetwork;
use crate::ops::governance::{Move, Source, sign_governance_move};
use crate::ops::request::{PauseRequest, PreparePolicyRequest, ResumeRequest};
use crate::ops::review::SignedOperation;
use crate::seed::Seed;
use damp_core::registry::{DeploymentManifest, PolicySnapshot};

/// The policy's commitment, checked against the bundled verifier like a policy update does.
fn checked(
    deployment: &DeploymentManifest,
    snapshot: &PolicySnapshot,
) -> anyhow::Result<damp_core::policy::SetCommitment> {
    anyhow::ensure!(
        snapshot.deployment_id() == deployment.deployment_id(),
        "policy deployment mismatch"
    );
    let commitment = snapshot.tree().commitment();
    let prepared = prepare_policy(PreparePolicyRequest {
        deployment: deployment.clone(),
        policy: commitment,
    })?;
    anyhow::ensure!(
        prepared.policy_root == snapshot.policy_root()
            && prepared.verifier_program_hash == snapshot.verifier_program_hash()
            && &prepared.verifier_script_pubkey == snapshot.verifier_script_pubkey(),
        "snapshot does not match the bundled verifier"
    );
    Ok(commitment)
}

/// The deployment's pause output script, as hex.
pub fn pause_script(deployment: &DeploymentManifest) -> anyhow::Result<String> {
    let protocol = protocol_for_deployment(deployment)?;
    Ok(hex::encode(protocol.pause()?.script_pubkey().as_bytes()))
}

pub fn sign_pause(
    signer: &Seed,
    network: DeploymentNetwork,
    request: PauseRequest,
) -> anyhow::Result<SignedOperation> {
    crate::network::require_network(network, request.deployment.network())?;
    let current = checked(&request.deployment, &request.current_policy)?;
    let protocol = protocol_for_deployment(&request.deployment)?;
    let anchor = protocol.anchor(current)?;
    let pause = protocol.pause()?;
    sign_governance_move(
        signer,
        network,
        Move {
            deployment: &request.deployment,
            source: Source::Anchor(&anchor),
            destination: pause.script_pubkey(),
            verifier_utxo: &request.verifier_utxo,
            fee_utxos: &request.fee_utxos,
            fee: request.fee,
            issuer_derivation_index: request.issuer_derivation_index,
            operation: "pause",
            current_depth: current.depth(),
            successor_depth: None,
        },
    )
}

pub fn sign_resume(
    signer: &Seed,
    network: DeploymentNetwork,
    request: ResumeRequest,
) -> anyhow::Result<SignedOperation> {
    crate::network::require_network(network, request.deployment.network())?;
    let policy = checked(&request.deployment, &request.policy)?;
    let protocol = protocol_for_deployment(&request.deployment)?;
    let anchor = protocol.anchor(policy)?;
    let pause = protocol.pause()?;
    sign_governance_move(
        signer,
        network,
        Move {
            deployment: &request.deployment,
            source: Source::Pause(&pause),
            destination: anchor.script_pubkey(),
            verifier_utxo: &request.verifier_utxo,
            fee_utxos: &request.fee_utxos,
            fee: request.fee,
            issuer_derivation_index: request.issuer_derivation_index,
            operation: "resume",
            current_depth: policy.depth(),
            successor_depth: Some(policy.depth()),
        },
    )
}
