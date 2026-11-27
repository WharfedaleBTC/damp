import { useState } from "react";
import { useQuery } from "@tanstack/react-query";

import { Pill, SectionHeading } from "../components/ui";
import { formatUnits, shortHash, supplyModeLabel, userFacingError, type Deployment } from "../lib/domain";
import { loadIssuances } from "../lib/issuance-history";
import { pageOf } from "../lib/policy-timeline";
import { Pager } from "./issuer";

export function useIssuances(deployment: Deployment) {
  return useQuery({
    queryKey: ["issuances", deployment.deploymentId],
    staleTime: 15_000,
    queryFn: () => loadIssuances(deployment),
  });
}

/** Issued, supply mode and where the reissuance token is. */
export function SupplySummary({ deployment }: { deployment: Deployment }) {
  const issuances = useIssuances(deployment);
  const issued = issuances.data?.issuances[0]?.totalAfter;
  const { asset } = deployment;
  return (
    <dl className="big-figures">
      <div><dt>Issued</dt><dd>{issued !== undefined ? formatUnits(issued, asset.precision) : "…"} <small>{asset.ticker}</small></dd></div>
      <div><dt>Issuances</dt><dd>{issuances.data ? issuances.data.issuances.length : "…"}</dd></div>
      <div><dt>Supply</dt><dd>{supplyModeLabel(deployment.supplyMode)}</dd></div>
      <div><dt>Reissuance token</dt><dd>{deployment.supplyMode === "issuer-managed" ? "In this wallet" : "Destroyed"}</dd></div>
    </dl>
  );
}

export function SupplyHistory({ deployment }: { deployment: Deployment }) {
  const issuances = useIssuances(deployment);
  const [page, setPage] = useState(0);
  const { asset } = deployment;
  return (
    <section className="stack-md">
      <SectionHeading label="History" title="Issuances" />
      {issuances.isPending ? <p className="hint">Reading the asset's history…</p>
        : issuances.error ? <div className="notice notice--danger" role="alert">{userFacingError(issuances.error)}</div>
        : (() => {
          const view = pageOf(issuances.data!.issuances, page, 5);
          return (
            <>
              <div className="table-wrap"><table className="table"><caption className="sr-only">Issuance history</caption>
                <thead><tr><th scope="col">Block</th><th scope="col">Event</th><th scope="col">Amount</th><th scope="col">Total after</th><th scope="col">Transaction</th></tr></thead>
                <tbody>
                  {view.rows.map((issuance) => (
                    <tr key={issuance.txid}>
                      <td data-label="Block">{issuance.blockHeight?.toLocaleString("en-US") ?? "—"}</td>
                      <td data-label="Event">{issuance.reissuance ? "Reissuance" : <>Initial issuance <Pill>genesis</Pill></>}</td>
                      <td data-label="Amount" className="num">{formatUnits(issuance.amount, asset.precision)}</td>
                      <td data-label="Total after" className="num">{formatUnits(issuance.totalAfter, asset.precision)}</td>
                      <td data-label="Transaction"><code title={issuance.txid}>{shortHash(issuance.txid, 10, 6)}</code></td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
              {!issuances.data!.complete && <p className="hint">Showing the most recent part of a long history.</p>}
              <Pager view={view} noun="issuances" onPage={setPage} />
            </>
          );
        })()}
    </section>
  );
}
