import { useState } from "react";

import { Pill, SectionHeading } from "../components/ui";
import { shortHash, userFacingError, type Deployment } from "../lib/domain";
import { describePolicyEvent, pageOf } from "../lib/policy-timeline";
import { Pager, usePolicyTimeline } from "./issuer";

/** Every activated blacklist, newest first, five per page. */
export function BlacklistHistory({ deployment }: { deployment: Deployment }) {
  const timeline = usePolicyTimeline(deployment);
  const [page, setPage] = useState(0);
  return (
    <section className="stack-md">
      <SectionHeading label="History" title="Blacklist updates" />
      {timeline.isPending ? <p className="hint">Reading the verifier's history…</p>
        : timeline.error ? <div className="notice notice--danger" role="alert">{userFacingError(timeline.error)}</div>
        : (() => {
          const view = pageOf(timeline.data!.events, page, 5);
          return (
            <>
              <div className="table-wrap"><table className="table"><caption className="sr-only">Blacklist update history</caption>
                <thead><tr><th scope="col">Policy</th><th scope="col">Block</th><th scope="col">Change</th><th scope="col">After</th><th scope="col">Transaction</th></tr></thead>
                <tbody>
                  {view.rows.map((event) => (
                    <tr key={event.snapshot.policyRoot}>
                      <td data-label="Policy">#{event.snapshot.sequence + 1} {event.active && <Pill tone="good">Active</Pill>}</td>
                      <td data-label="Block">{event.blockHeight?.toLocaleString("en-US") ?? "—"}</td>
                      <td data-label="Change">{describePolicyEvent(event)}</td>
                      <td data-label="After">{event.snapshot.entryCount} of {2 ** event.snapshot.treeDepth}</td>
                      <td data-label="Transaction">{event.txid ? <code title={event.txid}>{shortHash(event.txid, 8, 6)}</code> : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
              <Pager view={view} noun="policies" onPage={setPage} />
            </>
          );
        })()}
    </section>
  );
}
