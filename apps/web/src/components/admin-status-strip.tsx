import { shortHash } from "../lib/domain";

/** The active deployment at a glance: name, live verifier anchor, policy depth, confirmations. */
export function AdminStatusStrip({
  deploymentName,
  liveAnchorTxid,
  treeDepth,
  confirmations,
}: {
  deploymentName: string;
  liveAnchorTxid?: string;
  treeDepth?: number;
  confirmations: number;
}) {
  return (
    <section className="spec" aria-label="Active deployment status">
      <div className="spec__cell">
        <span className="spec__term">Deployment</span>
        <span className="spec__value spec__value--text" title={deploymentName}>{deploymentName}</span>
      </div>
      <div className="spec__cell">
        <span className="spec__term">Live anchor</span>
        {liveAnchorTxid
          ? <code className="spec__value" title={liveAnchorTxid}>{shortHash(liveAnchorTxid, 10, 6)}:0</code>
          : <span className="spec__value">Resolving…</span>}
      </div>
      <div className="spec__cell">
        <span className="spec__term">Depth / capacity</span>
        <span className="spec__value">{treeDepth === undefined ? "Not resolved" : `D${treeDepth} / ${2 ** treeDepth}`}</span>
      </div>
      <div className="spec__cell">
        <span className="spec__term">Chain</span>
        <span className="spec__value"><span className={`badge ${confirmations > 0 ? "badge--signal" : "badge--caution"}`}>{confirmations} confirmations</span></span>
      </div>
    </section>
  );
}
