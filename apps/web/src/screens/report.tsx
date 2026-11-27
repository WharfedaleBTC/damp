// The audit report, shown in the console: holders, balances and transfers recovered with this
// wallet's audit key, reconciled against what was issued. Nothing to set up and nothing leaves
// the page; the issuer's signature (its recovery phrase) is the only authorization.
import { useState, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";

import { AppShell, Pill, SectionHeading, TechnicalDetails } from "../components/ui";
import { buildBrowserReport, type BrowserReport, type ReportProgress } from "../lib/browser-report";
import { signerSnapshot, subscribeSigner } from "../lib/damp-signer";
import { useActiveDeployment } from "../lib/deployments";
import { formatUnits, shortHash, userFacingError, type Deployment } from "../lib/domain";
import { downloadBlob } from "../lib/download-json";
import { pageOf } from "../lib/policy-timeline";
import { Pager, issuedByThisWallet, useIssuedTotal, usePolicyTimeline } from "./issuer";

const holderLabel = (script: string) => shortHash(script.replace(/^5120/, ""), 6, 4);

function percent(part: bigint, whole: bigint) {
  if (whole === 0n) return "—";
  return `${(Number((part * 10_000n) / whole) / 100).toFixed(1)}%`;
}

function useReport(deployment: Deployment | null | undefined, dlpUpperBound: number | null) {
  const signer = useSyncExternalStore(subscribeSigner, signerSnapshot, signerSnapshot);
  const timeline = usePolicyTimeline(deployment);
  const [progress, setProgress] = useState<ReportProgress>();
  const report = useQuery({
    queryKey: ["browser-report", deployment?.deploymentId, timeline.data?.live.txid, dlpUpperBound, signer.profileId],
    enabled: Boolean(deployment && timeline.data && signer.connected && issuedByThisWallet(deployment, signer.profileId)),
    staleTime: 60_000,
    queryFn: () => buildBrowserReport(deployment!, timeline.data!, { dlpUpperBound, onProgress: setProgress }),
  });
  return { report, timeline, progress, signer };
}

function reportJson(deployment: Deployment, report: BrowserReport, issued: bigint | undefined) {
  return JSON.stringify({
    schema: "damp-browser-report/v1",
    deploymentId: deployment.deploymentId,
    asset: deployment.regulatedAsset,
    tipHeight: report.tipHeight,
    builtAt: report.builtAt,
    issued: issued?.toString(),
    held: report.held.toString(),
    holders: report.holders.map((holder) => ({ scriptPubkey: holder.scriptPubkey, coins: holder.coins, balance: holder.balance.toString(), unknownCoins: holder.unknown, blockedCoins: holder.blocked })),
    outputs: report.outputs.map((output) => ({ ...output, amount: output.amount?.toString() })),
    transfers: report.transfers.map((transfer) => ({ ...transfer, moved: transfer.moved?.toString() })),
  }, null, 2);
}

function Transfers({ report, deployment }: { report: BrowserReport; deployment: Deployment }) {
  const [page, setPage] = useState(0);
  const view = pageOf(report.transfers, page, 8);
  const label = (script: string) => (script === report.ownScript ? "you" : holderLabel(script));
  if (!report.transfers.length) return <p className="hint">No transfers yet.</p>;
  return (
    <>
      <div className="table-wrap"><table className="table"><caption className="sr-only">Transfers</caption>
        <thead><tr><th scope="col">Block</th><th scope="col">Transaction</th><th scope="col">Moved</th><th scope="col">From</th><th scope="col">To</th></tr></thead>
        <tbody>
          {view.rows.map((transfer) => (
            <tr key={transfer.txid}>
              <td data-label="Block">{transfer.blockHeight?.toLocaleString("en-US") ?? "—"}</td>
              <td data-label="Transaction"><code title={transfer.txid}>{shortHash(transfer.txid, 6, 4)}</code></td>
              <td data-label="Moved" className="num">{transfer.moved !== undefined ? formatUnits(transfer.moved, deployment.asset.precision) : "—"}</td>
              <td data-label="From">{transfer.kind === "issuer" ? <Pill>Issuer</Pill> : transfer.from.map((script) => <code key={script}>{label(script)} </code>)}</td>
              <td data-label="To">{transfer.to.map((script) => <code key={script}>{label(script)} </code>)}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
      <Pager view={view} noun="transfers" onPage={setPage} />
    </>
  );
}

export function InAppReport() {
  const active = useActiveDeployment();
  const deployment = active.data ?? null;
  const [dlpUpperBound, setDlpUpperBound] = useState<number | null>(null);
  const { report, timeline, progress, signer } = useReport(deployment, dlpUpperBound);
  const issued = useIssuedTotal(deployment);
  if (!deployment) return null;
  const { asset } = deployment;
  const r = report.data;
  const reconciled = r && issued.data ? r.unknown === 0 && r.held === issued.data.issued : undefined;
  const recovered = r ? r.outputs.filter((output) => output.amount !== undefined).length : 0;

  return (
    <AppShell
      section={`${asset.ticker} — Report`}
      title="Audit report"
      back={{ to: `/asset/${deployment.deploymentId}`, label: asset.name }}
      lede={`Who holds ${asset.ticker} and how much, recovered from the chain with this wallet's audit key.`}
    >
      <div className="stack-xl">
        {!issuedByThisWallet(deployment, signer.profileId) ? (
          <div className="notice">Open the wallet that issued {asset.name}: its recovery phrase holds the audit key.</div>
        ) : timeline.error ? (
          <div className="notice notice--danger" role="alert">{userFacingError(timeline.error)}</div>
        ) : (
          <>
            <div className="toolbar">
              <span className="row">
                {report.isFetching ? <Pill tone="warn">Building</Pill> : report.error ? <Pill tone="danger">Failed</Pill> : r ? <Pill tone="good">Up to date</Pill> : <Pill>Waiting</Pill>}
                <span className="hint">
                  {report.isFetching && progress ? `${progress.stage} · ${Math.min(progress.done, progress.total)} of ${progress.total}`
                    : r ? `Scanned to block ${r.tipHeight.toLocaleString("en-US")} · ${r.transactions} transactions · ${new Date(r.builtAt).toLocaleTimeString()}`
                    : timeline.isPending ? "Reading the verifier's history…" : ""}
                </span>
              </span>
              <span className="row">
                <button className="button secondary button--sm" type="button" disabled={report.isFetching} onClick={() => void report.refetch()}>Refresh</button>
                <button className="button secondary button--sm" type="button" disabled={!r} onClick={() => r && downloadBlob(new Blob([reportJson(deployment, r, issued.data?.issued)], { type: "application/json" }), `${asset.ticker.toLowerCase()}-report-${r.tipHeight}.json`)}>Download JSON</button>
              </span>
            </div>
            {report.error && <div className="notice notice--danger" role="alert">Couldn't build the report: {userFacingError(report.error)}</div>}
            <dl className="big-figures">
              <div><dt>Issued</dt><dd>{issued.data ? formatUnits(issued.data.issued, asset.precision) : "…"}</dd></div>
              <div><dt>With holders</dt><dd>{r ? formatUnits(r.held, asset.precision) : "…"}</dd></div>
              <div><dt>Reconciled</dt><dd>{reconciled === undefined ? "…" : reconciled ? <>✓ <small>exact</small></> : <>✗ <small>{r!.unknown ? `${r!.unknown} unknown` : "differs"}</small></>}</dd></div>
              <div><dt>Amounts recovered</dt><dd>{r ? <>{recovered} <small>of {r.outputs.length}</small></> : "…"}</dd></div>
            </dl>
            {r && r.issues.length > 0 && <TechnicalDetails label={`${r.issues.length} transfer${r.issues.length === 1 ? "" : "s"} whose amounts couldn't be read`}><ul className="bullets">{r.issues.map((issue) => <li key={issue}><code>{issue}</code></li>)}</ul></TechnicalDetails>}
            {r && r.unknown > 0 && (
              <div className="notice">
                <strong>{r.unknown} unspent coin{r.unknown === 1 ? "" : "s"} without a readable amount.</strong> Their recovery data didn't open; a bounded search can still find amounts up to 1&nbsp;048&nbsp;576 base units.
                <div className="button-row notice__actions"><button className="button secondary button--sm" type="button" disabled={report.isFetching || dlpUpperBound !== null} onClick={() => setDlpUpperBound(1 << 20)}>Search for missing amounts</button></div>
              </div>
            )}
            {r && (
              <section className="stack-md">
                <SectionHeading label="Holders" title={`${r.holders.length} holder${r.holders.length === 1 ? "" : "s"}`} />
                <div className="table-wrap"><table className="table"><caption className="sr-only">Holders and balances</caption>
                  <thead><tr><th scope="col">Holder</th><th scope="col">Coins</th><th scope="col">Balance</th><th scope="col">Share</th><th scope="col">State</th></tr></thead>
                  <tbody>
                    {r.holders.map((holder) => (
                      <tr key={holder.scriptPubkey}>
                        <td data-label="Holder"><code title={holder.scriptPubkey}>{holderLabel(holder.scriptPubkey)}</code>{holder.mine && <span className="hint"> you</span>}</td>
                        <td data-label="Coins">{holder.coins}</td>
                        <td data-label="Balance" className="num">{formatUnits(holder.balance, asset.precision)}{holder.unknown ? ` + ${holder.unknown} unknown` : ""}</td>
                        <td data-label="Share">{percent(holder.balance, r.held)}</td>
                        <td data-label="State">{holder.blocked ? <Pill tone="danger">{holder.blocked} coin{holder.blocked === 1 ? "" : "s"} blocked</Pill> : <Pill>OK</Pill>}</td>
                      </tr>
                    ))}
                    {!r.holders.length && <tr><td className="table-empty" colSpan={5}>No coins are held.</td></tr>}
                  </tbody>
                </table></div>
              </section>
            )}
            {r && (
              <section className="stack-md">
                <SectionHeading label="Transfers" title="Transfers" />
                <Transfers report={r} deployment={deployment} />
              </section>
            )}
            <p className="hint">Amounts come from the recovery data each transfer proves on chain to your audit key; your own issuance outputs open with your holder key. Holder covenants and coins are public; balances are visible only to this wallet. Nothing leaves this page.</p>
          </>
        )}
      </div>
    </AppShell>
  );
}

/** Unspent holder coins from the report, to add to the blacklist draft with one click. */
export function HolderCoinPicker({ deployment, drafted, onBlock }: { deployment: Deployment; drafted: Set<string>; onBlock: (outpoint: string) => void }) {
  const { report } = useReport(deployment, null);
  const [page, setPage] = useState(0);
  const coins = (report.data?.outputs ?? []).filter((output) => !output.spent && !output.blocked);
  const view = pageOf(coins, page, 6);
  return (
    <details className="details">
      <summary>Pick from holder coins</summary>
      <div className="details__body stack-md">
        {report.isPending ? <p className="hint">Reading holder coins with your audit key…</p>
          : report.error ? <p className="hint" role="alert">{userFacingError(report.error)}</p>
          : !coins.length ? <p className="hint">No unspent holder coins.</p>
          : <>
            <div className="table-wrap"><table className="table"><caption className="sr-only">Holder coins</caption>
              <thead><tr><th scope="col">Coin</th><th scope="col">Holder</th><th scope="col">Amount</th><th scope="col"><span className="sr-only">Action</span></th></tr></thead>
              <tbody>
                {view.rows.map((coin) => (
                  <tr key={coin.outpoint}>
                    <td data-label="Coin"><code title={coin.outpoint}>{shortHash(coin.txid, 8, 6)}:{coin.outpoint.split(":")[1]}</code></td>
                    <td data-label="Holder"><code>{coin.scriptPubkey === report.data!.ownScript ? "you" : holderLabel(coin.scriptPubkey)}</code></td>
                    <td data-label="Amount" className="num">{coin.amount !== undefined ? formatUnits(coin.amount, deployment.asset.precision) : "—"}</td>
                    <td data-label="Action">{drafted.has(coin.outpoint) ? <Pill tone="warn">In draft</Pill> : <button className="button secondary button--sm" type="button" onClick={() => onBlock(coin.outpoint)}>Block</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
            <Pager view={view} noun="coins" onPage={setPage} />
          </>}
        <p className="hint">Unspent coins from the audit report, with amounts your audit key recovered.</p>
      </div>
    </details>
  );
}
