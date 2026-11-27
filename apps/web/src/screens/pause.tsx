// Pausing and resuming holder transfers: the issuer's key moves the verifier output to the
// deployment's pause output (governance leaf only, so no transfer can spend it) and back under the
// last policy. Each is one issuer-signed transaction; holders' coins never move.
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { broadcastTransaction, liveAnchorUtxo } from "../lib/chain-wallet";
import { signPause, signResume, signerSnapshot } from "../lib/damp-signer";
import { publicManifest, userFacingError, type Deployment } from "../lib/domain";
import { esploraUrlForDeployment, isRetryableEsploraRequest, traverseLiveAnchor } from "../lib/esplora";
import { selectSpendableUtxos, synchronizeWallet } from "../lib/wallet-sync";
import { issuedByThisWallet, usePolicyTimeline, useSigner } from "./issuer";

const FEE = "6000";

async function waitForScript(deployment: Deployment, script: string) {
  const deadline = Date.now() + 15 * 60_000;
  while (Date.now() < deadline) {
    try {
      const anchor = await traverseLiveAnchor(deployment, esploraUrlForDeployment(deployment));
      if (anchor.live.scriptPubkey === script && anchor.live.confirmations > 0) return;
    } catch (error) {
      if (!isRetryableEsploraRequest(error)) throw error;
    }
    await new Promise((resolve) => window.setTimeout(resolve, 4_000));
  }
  throw new Error("Timed out waiting for the confirmation.");
}

export function PauseControl({ deployment }: { deployment: Deployment }) {
  const timeline = usePolicyTimeline(deployment);
  const signer = useSigner();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [phase, setPhase] = useState<"signing" | "broadcasting" | "confirming">();
  const [message, setMessage] = useState<string>();
  const t = timeline.data;
  if (!t || deployment.publication !== "published" || !issuedByThisWallet(deployment, signer.profileId)) return null;
  const paused = t.paused;
  const resumeTo = t.events[0]?.snapshot;

  async function run() {
    setConfirming(false);
    setMessage(undefined);
    setPhase("signing");
    try {
      const current = signerSnapshot();
      if (!current.connected || !current.profileId || deployment.issuerDerivationIndex === undefined) throw new Error("Open the issuer's wallet first.");
      const [verifierUtxo, wallet] = await Promise.all([
        liveAnchorUtxo(deployment, t!.live.txid),
        synchronizeWallet({ profileId: current.profileId, network: deployment.network }),
      ]);
      const feeUtxos = selectSpendableUtxos(wallet, deployment.policyAsset, "wallet");
      const common = { deployment: publicManifest(deployment), verifierUtxo, feeUtxos, fee: FEE, issuerDerivationIndex: deployment.issuerDerivationIndex };
      let target: string;
      let result;
      if (paused) {
        if (!resumeTo) throw new Error("No policy to resume under.");
        result = await signResume({ ...common, policy: resumeTo });
        target = resumeTo.verifierScriptPubkey;
      } else {
        if (!t!.policy) throw new Error("Resolve the live policy first.");
        result = await signPause({ ...common, currentPolicy: t!.policy });
        target = t!.pauseScript;
      }
      setPhase("broadcasting");
      const txid = await broadcastTransaction(deployment, result.transaction);
      if (txid !== result.txid) throw new Error("The node returned a different transaction id.");
      setPhase("confirming");
      await waitForScript(deployment, target);
      setMessage(paused ? "Transfers resumed." : "Transfers paused.");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["policy-timeline", deployment.deploymentId] }),
        queryClient.invalidateQueries({ queryKey: ["anchor", deployment.deploymentId] }),
        queryClient.invalidateQueries({ queryKey: ["policy", deployment.deploymentId] }),
        queryClient.invalidateQueries({ queryKey: ["wallet-sync"] }),
      ]);
    } catch (error) {
      setMessage(userFacingError(error));
    } finally {
      setPhase(undefined);
    }
  }

  const busy = Boolean(phase);
  const busyLabel = phase === "signing" ? "Signing…" : phase === "broadcasting" ? "Broadcasting…" : "Waiting for confirmation…";
  return (
    <section className="emergency" aria-label="Emergency">
      <div className="emergency__text">
        <span className="label label--mark">Emergency</span>
        <h2 className="section-head__title">{paused ? "Transfers are paused" : "Pause all transfers"}</h2>
        <p className="hint">
          {paused
            ? `No holder can send ${deployment.asset.ticker} until you resume. Resuming puts the verifier back under the current blacklist (policy #${(resumeTo?.sequence ?? 0) + 1}).`
            : `Moves the verifier output to a key only this wallet controls. No holder can send ${deployment.asset.ticker} until you resume; their coins stay theirs. Each step is one issuer-signed transaction.`}
        </p>
        {confirming && !paused && (
          <div className="notice" role="alertdialog" aria-label="Confirm pause">
            <strong>Pause every transfer of {deployment.asset.name}?</strong> Transfers holders built but haven't confirmed will fail.
            <div className="button-row notice__actions">
              <button className="button danger button--sm" type="button" onClick={() => void run()}>Pause transfers</button>
              <button className="button secondary button--sm" type="button" onClick={() => setConfirming(false)}>Cancel</button>
            </div>
          </div>
        )}
        {message && <p className="hint" role="status">{message}</p>}
      </div>
      <div className="emergency__actions">
        <span className="hint">{paused ? "Paused" : "Transfers are running"}</span>
        {paused
          ? <button className="button primary" type="button" disabled={busy || !signer.walletReady} aria-busy={busy} onClick={() => void run()}>{busy ? busyLabel : "Resume transfers"}</button>
          : <button className="button danger" type="button" disabled={busy || confirming || !signer.walletReady} aria-busy={busy} onClick={() => setConfirming(true)}>{busy ? busyLabel : "Pause transfers"}</button>}
      </div>
    </section>
  );
}
