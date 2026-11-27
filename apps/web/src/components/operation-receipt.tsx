import { ExternalLink } from "lucide-react";

import { shortHash, type Deployment } from "../lib/domain";
import { transactionExplorerUrl, type OperationReceipt } from "../lib/operation-receipt";

export function OperationReceiptPanel({
  receipt,
  network,
  amountLabel,
  resetLabel,
  tone,
  onReset,
}: {
  receipt: OperationReceipt;
  network: Deployment["network"];
  amountLabel: string;
  resetLabel: string;
  tone: "holder" | "issuer";
  onReset: () => void;
}) {
  const explorer = transactionExplorerUrl(network, receipt.txid);
  return (
    <div className="panel stack-md receipt" role="status" data-tone={tone}>
      <div className="row row--between"><h2 className="h2">Broadcast accepted</h2><span className="badge badge--signal"><span className="badge__dot" aria-hidden="true" />Sent</span></div>
      <p className="hint">This receipt prevents the reviewed operation from being signed or broadcast again.</p>
      <dl className="dl">
        <div><dt>Transaction</dt><dd><code title={receipt.txid}>{shortHash(receipt.txid, 12, 10)}</code></dd></div>
        <div><dt>Amount</dt><dd>{amountLabel}</dd></div>
      </dl>
      <div className="button-row">
        {explorer && <a className="button secondary" href={explorer} target="_blank" rel="noreferrer">View transaction <ExternalLink size={14} aria-hidden="true" /></a>}
        <button className="button primary" type="button" onClick={onReset}>{resetLabel}</button>
      </div>
    </div>
  );
}
