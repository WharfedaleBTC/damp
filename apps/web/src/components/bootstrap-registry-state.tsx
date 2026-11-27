import { Download, ExternalLink, RefreshCw } from "lucide-react";

import { shortHash, type Deployment } from "../lib/domain";
import { configuredNetwork, transactionExplorerUrl } from "../lib/runtime-config";

export function BootstrapRegistryState({
  network,
  txid,
  assetId,
  confirmations,
  publication,
  filesReady,
  busyAction,
  onCheckConfirmation,
  onPrepareRegistry,
}: {
  network: Deployment["network"];
  txid: string;
  assetId: string;
  confirmations: number;
  publication: Deployment["publication"];
  filesReady: boolean;
  busyAction?: "confirm" | "registry";
  onCheckConfirmation: () => void;
  onPrepareRegistry: () => void;
}) {
  const confirmed = confirmations > 0;
  const explorer = network === configuredNetwork() ? transactionExplorerUrl(txid) : undefined;
  const registryState = publication === "published"
    ? "Published"
    : filesReady
      ? "Ready to publish"
      : confirmed
        ? "Confirmation verified"
        : "Pending confirmation check";

  return (
    <div className="stack-md">
      <dl className="dl" aria-label="Bootstrap result">
        <div><dt>Issued asset</dt><dd><code title={assetId}>{shortHash(assetId, 12, 10)}</code></dd></div>
        <div><dt>Issuance transaction</dt><dd><code title={txid}>{shortHash(txid, 12, 10)}</code></dd></div>
        <div><dt>Chain</dt><dd>{confirmed ? `${confirmations} confirmation${confirmations === 1 ? "" : "s"}` : "Awaiting confirmation"}</dd></div>
        <div><dt>Registry</dt><dd>{registryState}</dd></div>
      </dl>
      {(explorer || (publication !== "published" && !filesReady)) && (
        <div className="button-row bootstrap-registry-actions" role="group" aria-label="Registry publication actions">
          {explorer && <a className="button secondary" href={explorer} target="_blank" rel="noreferrer">View transaction <ExternalLink size={14} aria-hidden="true" /></a>}
          {publication !== "published" && !filesReady && (!confirmed ? (
            <button className="button primary" disabled={Boolean(busyAction)} aria-busy={busyAction === "confirm"} type="button" onClick={onCheckConfirmation}><RefreshCw size={16} aria-hidden="true" /> {busyAction === "confirm" ? "Checking confirmation…" : "Check transaction confirmation"}</button>
          ) : (
            <button className="button primary" disabled={Boolean(busyAction)} aria-busy={busyAction === "registry"} type="button" onClick={onPrepareRegistry}><Download size={16} aria-hidden="true" /> {busyAction === "registry" ? "Preparing registry files…" : "Prepare the registry files"}</button>
          ))}
        </div>
      )}
    </div>
  );
}
