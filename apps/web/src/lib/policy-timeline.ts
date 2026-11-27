import { pauseScript } from "./damp-signer";
import { publicManifest, type BlacklistEntry, type Deployment, type PolicySnapshot } from "./domain";
import { esploraUrlForDeployment, traverseLiveAnchor, type AnchorHop, type AnchorPoint } from "./esplora";
import { resolvePolicyHistory, resolvePolicySnapshot } from "./policy-registry";

/** One activated policy: when the governance spend put it on chain, and what it changed. */
export type PolicyEvent = {
  snapshot: PolicySnapshot;
  txid?: string;
  blockHeight?: number;
  added: BlacklistEntry[];
  removed: BlacklistEntry[];
  active: boolean;
};

export type PolicyTimeline = {
  live: AnchorPoint;
  tipHeight: number;
  /** The live policy, or null while transfers are paused (the verifier output holds no policy). */
  policy: PolicySnapshot | null;
  /** Activated policies, newest first. */
  events: PolicyEvent[];
  paused: boolean;
  pauseScript: string;
  /** Holder transfers: verifier spends that kept the same script. */
  transfers: number;
  hops: AnchorHop[];
};

export const entryKey = (entry: Pick<BlacklistEntry, "txid" | "vout">) => `${entry.txid}:${entry.vout}`;

/** Where each policy of `history` (oldest first) took effect, and its change from the previous one. */
export function policyEvents(history: PolicySnapshot[], hops: AnchorHop[], liveScript: string): PolicyEvent[] {
  const events = history.map((snapshot, index) => {
    const previous = index > 0 ? history[index - 1].entries : [];
    const before = new Set(previous.map(entryKey));
    const after = new Set(snapshot.entries.map(entryKey));
    // The first spend into this script activated it; a resume after a pause returns to it later.
    const hop = hops.find((candidate) => candidate.scriptPubkey === snapshot.verifierScriptPubkey);
    return {
      snapshot,
      txid: hop?.txid,
      blockHeight: hop?.blockHeight,
      added: snapshot.entries.filter((entry) => !before.has(entryKey(entry))),
      removed: previous.filter((entry) => !after.has(entryKey(entry))),
      active: snapshot.verifierScriptPubkey === liveScript,
    };
  });
  return events.reverse();
}

/** The verifier's path on chain, its live policy (null while paused) and the activated policies. */
export async function loadPolicyTimeline(deployment: Deployment): Promise<PolicyTimeline> {
  const traversal = await traverseLiveAnchor(deployment, esploraUrlForDeployment(deployment));
  const pause = await pauseScript(publicManifest(deployment));
  const transfers = traversal.hops.filter((hop, index) => index > 0 && hop.scriptPubkey !== pause && hop.scriptPubkey === traversal.hops[index - 1].scriptPubkey).length;
  const paused = traversal.live.scriptPubkey === pause;
  // While paused, the history continues from the policy the verifier left.
  const lastPolicyScript = [...traversal.hops].reverse().find((hop) => hop.scriptPubkey !== pause)?.scriptPubkey;
  const latest = lastPolicyScript ? await resolvePolicySnapshot(deployment, lastPolicyScript) : null;
  const history = latest ? await resolvePolicyHistory(deployment, latest) : [];
  return {
    live: traversal.live,
    tipHeight: traversal.tipHeight,
    policy: paused ? null : latest,
    paused,
    pauseScript: pause,
    events: policyEvents(history, traversal.hops, traversal.live.scriptPubkey),
    transfers,
    hops: traversal.hops,
  };
}

/** Rows `page` (0-based) of `items`, `size` per page. */
export function pageOf<T>(items: readonly T[], page: number, size: number) {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const current = Math.min(Math.max(0, page), pages - 1);
  return { rows: items.slice(current * size, current * size + size), page: current, pages, from: items.length ? current * size + 1 : 0, to: Math.min(items.length, current * size + size), total: items.length };
}

const coins = (n: number) => `${n} coin${n === 1 ? "" : "s"}`;

/** "Blocked 1 coin", "Unblocked 2 coins", "Initial policy: no blocked coins", … */
export function describePolicyEvent(event: Pick<PolicyEvent, "snapshot" | "added" | "removed">) {
  if (event.snapshot.sequence === 0) {
    return event.snapshot.entryCount ? `Initial policy: ${coins(event.snapshot.entryCount)} blocked` : "Initial policy: no blocked coins";
  }
  const parts = [];
  if (event.added.length) parts.push(`blocked ${coins(event.added.length)}`);
  if (event.removed.length) parts.push(`unblocked ${coins(event.removed.length)}`);
  const text = parts.join(", ") || "same blacklist, new verifier";
  return text[0].toUpperCase() + text.slice(1);
}

/** The policy sequence (1-based, as shown) in which each blocked coin was last added. */
export function blockedSince(events: PolicyEvent[]): Map<string, number> {
  const since = new Map<string, number>();
  for (const event of [...events].reverse()) {
    for (const entry of event.removed) since.delete(entryKey(entry));
    for (const entry of event.added) since.set(entryKey(entry), event.snapshot.sequence + 1);
  }
  return since;
}

/** When the issuer paused (moved the verifier to its pause output) and resumed, newest first. */
export function pauseEvents(hops: AnchorHop[], pauseScript: string) {
  const events: Array<{ kind: "paused" | "resumed"; txid: string; blockHeight?: number }> = [];
  hops.forEach((hop, index) => {
    if (index === 0) return;
    const was = hops[index - 1].scriptPubkey === pauseScript;
    const is = hop.scriptPubkey === pauseScript;
    if (!was && is) events.push({ kind: "paused", txid: hop.txid, blockHeight: hop.blockHeight });
    if (was && !is) events.push({ kind: "resumed", txid: hop.txid, blockHeight: hop.blockHeight });
  });
  return events.reverse();
}

/** Holder transfers among same-script verifier spends; reissuances also keep the script. */
export function holderTransfers(timeline: Pick<PolicyTimeline, "transfers">, issuances?: number) {
  return Math.max(0, timeline.transfers - Math.max(0, (issuances ?? 1) - 1));
}
