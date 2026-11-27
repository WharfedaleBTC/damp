import { ExternalLink, Fuel, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";

import {
  signerSessionRevision,
  signerSnapshot,
  splitFunding,
  type Utxo,
  type SplitFundingResult,
  type SignerNetwork,
} from "../lib/damp-signer";
import { broadcastTransaction } from "../lib/chain-wallet";
import { formatUnits, userFacingError } from "../lib/domain";
import { isRetryableEsploraRequest } from "../lib/esplora";
import { transactionExplorerUrl } from "../lib/operation-receipt";
import { setSignerOperationPending } from "../lib/signer-operation-state";
import { getDraft, putDraft } from "../lib/store";
import { nativeTicker, networkSchema } from "../lib/runtime-config";

const SPLIT_FEE = 500n;

const receiptSchema = z.object({
  schema: z.literal("simplicity-damp-funding-split-receipt-v1"),
  signerProfileId: z.string(),
  network: networkSchema,
  sourceOutpoint: z.string().regex(/^[0-9a-f]{64}:[0-9]+$/),
  sourceAmount: z.string().regex(/^[1-9][0-9]*$/),
  txid: z.string().regex(/^[0-9a-f]{64}$/),
  transaction: z.string().regex(/^(?:[0-9a-f]{2})+$/),
  fee: z.literal("500"),
  outputs: z.array(z.object({ vout: z.number().int().min(0).max(1), amount: z.string().regex(/^[1-9][0-9]*$/) }).strict()).length(2),
  phase: z.enum(["signed", "broadcast"]),
  createdAt: z.string().datetime(),
}).strict();
type SplitReceipt = z.infer<typeof receiptSchema>;
type Phase = "preview" | "signing" | "broadcasting" | "broadcast-retry" | "confirming" | "done" | "obsolete" | "failed";

function receiptName(profileId: string, network: SignerNetwork) {
  return `funding-split:${profileId}:${network}`;
}

function retryableBroadcast(error: unknown) {
  if (isRetryableEsploraRequest(error)) return true;
  const message = userFacingError(error);
  return /\((?:404|408|425|429|5\d\d)\)/.test(message) || /network|fetch|timeout/i.test(message);
}

export function FundingSplitDialog({
  network,
  policyAsset,
  profileId,
  candidate,
  candidateAmount,
  destination,
  snapshotStatuses,
  disabled,
  refreshFunding,
  onNotice,
}: {
  network: SignerNetwork;
  policyAsset: string;
  profileId: string;
  candidate?: Utxo;
  candidateAmount?: string;
  /** The wallet's one address: both new coins are paid to it. */
  destination: string;
  snapshotStatuses: Array<{ txid: string; vout: number; status: "confirmed" | "unconfirmed" | "spent" | "orphaned" }>;
  disabled?: boolean;
  refreshFunding: () => Promise<{ confirmed: Utxo[]; pending: number }>;
  onNotice?: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>("preview");
  const [receipt, setReceipt] = useState<SplitReceipt>();
  const [error, setError] = useState<string>();
  const [loaded, setLoaded] = useState(false);
  const guard = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const busy = phase === "signing" || phase === "broadcasting";
  const ticker = nativeTicker();
  const sourceAmount = BigInt(candidateAmount ?? receipt?.sourceAmount ?? "0");
  const spendable = sourceAmount - SPLIT_FEE;
  const previewAmounts = [spendable / 2n, spendable - spendable / 2n];
  const key = receiptName(profileId, network);

  useEffect(() => {
    let current = true;
    setLoaded(false);
    void getDraft<unknown>("setup", key).then((stored) => {
      if (!current) return;
      const restored = stored ? receiptSchema.parse(stored) : undefined;
      if (restored && (restored.signerProfileId !== profileId || restored.network !== network)) {
        throw new Error("The saved split belongs to another signer or network.");
      }
      setReceipt(restored);
      setPhase(restored?.phase === "broadcast" ? "confirming" : restored ? "broadcast-retry" : "preview");
      setLoaded(true);
    }).catch((loadError) => {
      if (!current) return;
      setError(`Could not restore the prepared split: ${userFacingError(loadError)}`);
      setPhase("failed");
      setLoaded(true);
    });
    return () => { current = false; };
  }, [key]);

  useEffect(() => {
    const operationKey = `funding-split:${profileId}:${network}`;
    setSignerOperationPending(operationKey, busy);
    return () => setSignerOperationPending(operationKey, false);
  }, [busy, network, profileId]);

  useEffect(() => {
    if (!receipt || receipt.phase !== "broadcast") return;
    const outputs = receipt.outputs.map((output) => snapshotStatuses.find((utxo) => utxo.txid === receipt.txid && utxo.vout === output.vout));
    if (outputs.every((output) => output?.status === "confirmed")) setPhase("done");
    else if (outputs.some((output) => output?.status === "orphaned")) {
      setError("The split transaction was replaced or reorged. Refresh funding and start again.");
      setPhase("failed");
    } else setPhase("confirming");
  }, [receipt, snapshotStatuses]);

  useEffect(() => {
    if (!open) return;
    const first = panelRef.current?.querySelector<HTMLElement>("button:not(:disabled), a[href], [tabindex]:not([tabindex='-1'])");
    (first ?? panelRef.current)?.focus();
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (event.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusable = [...panel.querySelectorAll<HTMLElement>("a[href], button:not(:disabled), [tabindex]:not([tabindex='-1'])")];
      if (!focusable.length) { event.preventDefault(); panel.focus(); return; }
      const firstFocusable = focusable[0]!;
      const lastFocusable = focusable.at(-1)!;
      if (event.shiftKey && (document.activeElement === firstFocusable || !panel.contains(document.activeElement))) {
        event.preventDefault(); lastFocusable.focus();
      } else if (!event.shiftKey && document.activeElement === lastFocusable) {
        event.preventDefault(); firstFocusable.focus();
      }
    };
    document.addEventListener("keydown", keyboard);
    return () => document.removeEventListener("keydown", keyboard);
  }, [busy, open]);

  async function persist(next: SplitReceipt | undefined) {
    setReceipt(next);
    await putDraft("setup", key, next ?? null);
  }

  function validateResult(result: SplitFundingResult) {
    if (!candidate || !candidateAmount) throw new Error("The reviewed split source is no longer available.");
    if (result.fee !== "500" || !/^[0-9a-f]{64}$/.test(result.txid)) throw new Error("Signer returned an invalid split transaction summary.");
    if (result.sourceTxid !== candidate.txid || result.sourceVout !== candidate.vout || result.sourceAmount !== candidateAmount) {
      throw new Error("Signer split a different funding output than the one reviewed.");
    }
    if (result.outputs.length !== 2) throw new Error("Signer returned an invalid split output count.");
    const outputTotal = result.outputs.reduce((total, output) => total + BigInt(output.amount), 0n);
    if (outputTotal + BigInt(result.fee) !== sourceAmount) throw new Error("Signer split values do not conserve the reviewed source amount.");
    if (result.outputs.some((output, index) => output.vout !== index || output.confidentialAddress !== destination)) {
      throw new Error("Signer returned an unexpected split destination.");
    }
  }

  async function broadcastPrepared(prepared: SplitReceipt) {
    setPhase("broadcasting");
    setError(undefined);
    try {
      const txid = await broadcastTransaction({ network }, prepared.transaction);
      if (txid !== prepared.txid) throw new Error("Esplora returned a different split transaction ID.");
      const broadcast = receiptSchema.parse({ ...prepared, phase: "broadcast" });
      await persist(broadcast);
      setPhase("confirming");
      await refreshFunding();
      onNotice?.("Split transaction broadcast. Waiting for one confirmation.");
    } catch (broadcastError) {
      const detail = userFacingError(broadcastError);
      if (/already (?:in (?:the )?mempool|in (?:the )?block ?chain|known)|txn-already-known/i.test(detail)) {
        const broadcast = receiptSchema.parse({ ...prepared, phase: "broadcast" });
        await persist(broadcast);
        setPhase("confirming");
        await refreshFunding();
        onNotice?.("Split transaction is already known. Waiting for one confirmation.");
        return;
      }
      setError(retryableBroadcast(broadcastError)
        ? "Broadcast did not complete. Retry sends the identical signed transaction — it cannot pay the fee twice."
        : detail);
      setPhase(retryableBroadcast(broadcastError) ? "broadcast-retry" : "failed");
    } finally {
      guard.current = false;
    }
  }

  async function signAndBroadcast() {
    if (guard.current || receipt) return;
    guard.current = true;
    setPhase("signing");
    setError(undefined);
    try {
      if (!candidate || !candidateAmount || !destination) throw new Error("Refresh the wallet before splitting.");
      const revision = signerSessionRevision();
      const refreshed = await refreshFunding();
      if (refreshed.confirmed.length >= 2) { setPhase("obsolete"); guard.current = false; return; }
      if (refreshed.pending > 0) {
        setError("Another funding output is already awaiting confirmation. Wait for it instead of splitting.");
        setPhase("obsolete");
        guard.current = false;
        return;
      }
      const source = refreshed.confirmed[0];
      if (!source || source.txid !== candidate.txid || source.vout !== candidate.vout) {
        setError("Funding changed while preparing the split. Review the updated amounts.");
        setPhase("preview");
        guard.current = false;
        return;
      }
      if (signerSessionRevision() !== revision || signerSnapshot().profileId !== profileId) {
        throw new Error("The active wallet changed while preparing the split. Review again.");
      }
      const result = await splitFunding({ network, policyAsset, sourceUtxos: refreshed.confirmed, fee: "500" });
      validateResult(result);
      const prepared = receiptSchema.parse({
        schema: "simplicity-damp-funding-split-receipt-v1",
        signerProfileId: profileId,
        network,
        sourceOutpoint: `${candidate.txid}:${candidate.vout}`,
        sourceAmount: candidateAmount,
        txid: result.txid,
        transaction: result.transaction,
        fee: "500",
        outputs: result.outputs.map(({ vout, amount }) => ({ vout, amount })),
        phase: "signed",
        createdAt: new Date().toISOString(),
      });
      await persist(prepared);
      await broadcastPrepared(prepared);
    } catch (signError) {
      const detail = userFacingError(signError);
      setError(detail.includes("blinding") ? `${detail} Signing uses fresh randomness — try again.` : detail);
      setPhase("preview");
      guard.current = false;
    }
  }

  async function retryBroadcast() {
    if (!receipt || guard.current) return;
    guard.current = true;
    await broadcastPrepared(receipt);
  }

  async function discard() {
    await persist(undefined);
    guard.current = false;
    setError(undefined);
    setPhase("preview");
  }

  async function complete() {
    await discard();
    setOpen(false);
    triggerRef.current?.focus();
    onNotice?.("Two confirmed coins are ready. Continue to the issuance review.");
  }

  const explorer = receipt ? transactionExplorerUrl(network, receipt.txid) : undefined;
  if (loaded && !candidate && !receipt) return null;
  const [sourceTxid = "", sourceVout = "0"] = (receipt?.sourceOutpoint ?? (candidate ? `${candidate.txid}:${candidate.vout}` : ":0")).split(":");
  return (
    <div className="funding-split">
      <div className="notice funding-split-callout">
        <span><strong>Prepare funding: split your {ticker} into two coins.</strong> Issuance spends two coins; this makes them from your one coin.</span>
        <button ref={triggerRef} className="button primary button--sm" type="button" disabled={disabled || !loaded} aria-haspopup="dialog" aria-expanded={open} aria-controls="funding-split-dialog" onClick={() => setOpen(true)}><Fuel size={14} aria-hidden="true" /> {receipt ? "View split" : "Split into two coins"}</button>
      </div>
      {open && <div className="dialog-backdrop" onPointerDown={(event) => { if (!busy && event.target === event.currentTarget) { setOpen(false); triggerRef.current?.focus(); } }}>
        <div ref={panelRef} id="funding-split-dialog" className="funding-split-dialog" role="dialog" aria-modal="true" aria-labelledby="funding-split-title" tabIndex={-1}>
          <div className="dialog-heading"><div><span className="label label--mark">Prepare funding</span><h2 id="funding-split-title" className="h2">Split your {ticker} into two coins</h2></div>{!busy && <button className="icon-button" type="button" aria-label="Close split funding" onClick={() => { setOpen(false); triggerRef.current?.focus(); }}><X size={17} /></button>}</div>
          {phase === "preview" && <><p className="hint">One transaction pays your coin back to your own address as two coins. No second faucet request is needed.</p><dl className="dl dl--review"><div><dt>Your coin</dt><dd>{formatUnits(sourceAmount, 8)} {ticker} · <span title={`${sourceTxid}:${sourceVout}`}>{sourceTxid.slice(0, 10)}…:{sourceVout}</span></dd></div><div><dt>New coin 1</dt><dd>{formatUnits(previewAmounts[0], 8)} {ticker}</dd></div><div><dt>New coin 2</dt><dd>{formatUnits(previewAmounts[1], 8)} {ticker}</dd></div><div><dt>Network fee</dt><dd>{formatUnits(SPLIT_FEE, 8)} {ticker} · {SPLIT_FEE.toString()} sats</dd></div><div><dt>To</dt><dd>Your wallet address</dd></div></dl><p className="hint">The fee is spent even if you don't issue afterwards.</p></>}
          {phase === "signing" && <p role="status" aria-live="polite">Signing the reviewed split…</p>}
          {phase === "broadcasting" && <p role="status" aria-live="polite">Broadcasting the signed split…</p>}
          {phase === "confirming" && <p role="status" aria-live="polite">Waiting for a block… the two new coins appear automatically.</p>}
          {phase === "done" && <p role="status" aria-live="polite">Two confirmed coins are ready. Continue to the issuance review.</p>}
          {phase === "obsolete" && <p role="status">{error ?? "The wallet already has two confirmed coins. Close this and review the issuance."}</p>}
          {error && phase !== "obsolete" && <p className="field-error" role="alert">{error}</p>}
          {explorer && (phase === "confirming" || phase === "done") && <a className="text-link" href={explorer} target="_blank" rel="noreferrer">View split transaction <ExternalLink size={13} /></a>}
          <div className="button-row">
            {phase === "preview" && <button className="button primary" type="button" aria-busy={busy} onClick={() => void signAndBroadcast()}>Sign and split</button>}
            {phase === "broadcast-retry" && <><button className="button secondary" type="button" onClick={() => void discard()}>Discard and start over</button><button className="button primary" type="button" onClick={() => void retryBroadcast()}>Retry broadcast</button></>}
            {phase === "failed" && <button className="button secondary" type="button" onClick={() => void discard()}>Discard and start over</button>}
            {phase === "done" && <button className="button primary" type="button" onClick={() => void complete()}>Continue to the issuance review</button>}
            {phase === "obsolete" && <button className="button primary" type="button" onClick={() => { setOpen(false); triggerRef.current?.focus(); }}>{error ? "Close and wait" : "Close and review issuance"}</button>}
          </div>
        </div>
      </div>}
    </div>
  );
}
