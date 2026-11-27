use crate::covenant::policy::{prepare_policy, protocol_for_deployment};
use crate::network::DeploymentNetwork;
use crate::ops::governance::{Move, Source, sign_governance_move};
use crate::ops::request::PolicyUpdateRequest;
use crate::ops::review::SignedOperation;
use crate::seed::Seed;

pub fn sign_policy_update(
    signer: &Seed,
    network: DeploymentNetwork,
    request: PolicyUpdateRequest,
) -> anyhow::Result<SignedOperation> {
    let deployment_id = request.deployment.deployment_id();
    crate::network::require_network(network, request.deployment.network())?;
    anyhow::ensure!(
        request.current_policy.deployment_id() == deployment_id,
        "current policy deployment mismatch"
    );
    anyhow::ensure!(
        request.successor_policy.deployment_id() == deployment_id,
        "successor policy deployment mismatch"
    );
    anyhow::ensure!(
        request.successor_policy.policy_root() != request.current_policy.policy_root(),
        "the successor policy is the current policy"
    );
    // A new policy extends the current one. A list the verifier held before (for example after
    // blocking a coin and unblocking it) has the same verifier script as that earlier policy, and
    // the registry keeps one policy per script: the update then returns to the earlier snapshot,
    // which keeps its own sequence and parent.
    let returning = request.successor_policy.sequence() <= request.current_policy.sequence();
    if !returning {
        anyhow::ensure!(
            request.current_policy.sequence().checked_add(1)
                == Some(request.successor_policy.sequence()),
            "successor policy sequence must increment exactly once"
        );
        anyhow::ensure!(
            request.successor_policy.parent_policy_root()
                == Some(request.current_policy.policy_root()),
            "successor policy does not name the current policy as parent"
        );
        anyhow::ensure!(
            request.successor_policy.parent_verifier_script_hash()
                == Some(request.current_policy.verifier_script_hash()),
            "successor policy does not name the current verifier script as parent"
        );
    }
    let current_set = request.current_policy.tree();
    let successor_set = request.successor_policy.tree();
    let current = current_set.commitment();
    let successor = successor_set.commitment();
    for (snapshot, commitment) in [
        (&request.current_policy, current),
        (&request.successor_policy, successor),
    ] {
        let prepared = prepare_policy(crate::ops::request::PreparePolicyRequest {
            deployment: request.deployment.clone(),
            policy: commitment,
        })?;
        anyhow::ensure!(
            prepared.policy_root == snapshot.policy_root(),
            "policy digest mismatch"
        );
        anyhow::ensure!(
            prepared.verifier_program_hash == snapshot.verifier_program_hash()
                && &prepared.verifier_script_pubkey == snapshot.verifier_script_pubkey(),
            "snapshot does not match the bundled verifier"
        );
    }
    let protocol = protocol_for_deployment(&request.deployment)?;
    let anchor = protocol.anchor(current)?;
    let successor_anchor = protocol.anchor(successor)?;
    sign_governance_move(
        signer,
        network,
        Move {
            deployment: &request.deployment,
            source: Source::Anchor(&anchor),
            destination: successor_anchor.script_pubkey(),
            verifier_utxo: &request.verifier_utxo,
            fee_utxos: &request.fee_utxos,
            fee: request.fee,
            issuer_derivation_index: request.issuer_derivation_index,
            operation: "policy-update",
            current_depth: current.depth(),
            successor_depth: Some(successor.depth()),
        },
    )
}
