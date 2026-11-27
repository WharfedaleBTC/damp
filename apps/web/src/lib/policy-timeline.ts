import { pauseScript } from "./damp-signer";
import { publicManifest, type BlacklistEntry, type Deployment, type PolicySnapshot } from "./domain";
import { esploraUrlForDeployment, traverseLiveAnchor, type AnchorHop, type AnchorPoint } from "./esplora";
import { resolvePolicySnapshot } from "./policy-registry";

/** One activated policy: when the governance spend put it on chain, and what it changed. */
export type PolicyEvent = {
  /** 1-based, oldest first: the number the console shows ("Blacklist update #2"). */
  number: number;
  /** The deployment's first policy, set by the issuance. */
  initial: boolean;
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

/**
 * Every policy activation, newest first, read from the verifier's path on chain: each spend that
 * moved it into another policy's script (not a holder transfer, which keeps the script, and not a
 * pause; a resume to the policy it left isn't a new activation). A list the verifier held before
 * (block a coin, then unblock it) returns to that earlier policy's script and counts again.
 */
export function policyEvents(
  snapshots: ReadonlyMap<string, PolicySnapshot>,
  hops: AnchorHop[],
  liveScript: string,
  pauseScript?: string,
): PolicyEvent[] {
  const events: PolicyEvent[] = [];
  let lastScript: string | undefined;
  let previous: PolicySnapshot | undefined;
  for (const hop of hops) {
    if (hop.scriptPubkey === pauseScript || hop.scriptPubkey === lastScript) continue;
    const snapshot = snapshots.get(hop.scriptPubkey);
    if (!snapshot) throw new Error(`No policy is known for the verifier script ${hop.scriptPubkey.slice(0, 16)}….`);
    const before = new Set((previous?.entries ?? []).map(entryKey));
    const after = new Set(snapshot.entries.map(entryKey));
    events.push({
      number: events.length + 1,
      initial: events.length === 0,
      snapshot,
      txid: hop.txid,
      blockHeight: hop.blockHeight,
      added: snapshot.entries.filter((entry) => !before.has(entryKey(entry))),
      removed: (previous?.entries ?? []).filter((entry) => !after.has(entryKey(entry))),
      active: false,
    });
    lastScript = hop.scriptPubkey;
    previous = snapshot;
  }
  const latest = events[events.length - 1];
  if (latest && latest.snapshot.verifierScriptPubkey === liveScript) latest.active = true;
  return events.reverse();
}

/** The verifier's path on chain, its live policy (null while paused) and the activated policies. */
export async function loadPolicyTimeline(deployment: Deployment): Promise<PolicyTimeline> {
  const traversal = await traverseLiveAnchor(deployment, esploraUrlForDeployment(deployment));
  const pause = await pauseScript(publicManifest(deployment));
  const transfers = traversal.hops.filter((hop, index) => index > 0 && hop.scriptPubkey !== pause && hop.scriptPubkey === traversal.hops[index - 1].scriptPubkey).length;
  const paused = traversal.live.scriptPubkey === pause;
  const scripts = [...new Set(traversal.hops.map((hop) => hop.scriptPubkey).filter((script) => script !== pause))];
  const snapshots = new Map(await Promise.all(scripts.map(async (script) => [script, await resolvePolicySnapshot(deployment, script)] as const)));
  const events = policyEvents(snapshots, traversal.hops, traversal.live.scriptPubkey, pause);
  return {
    live: traversal.live,
    tipHeight: traversal.tipHeight,
    // While paused, `events[0]` is still the policy the verifier left (the one a resume returns to).
    policy: paused ? null : events[0]?.snapshot ?? null,
    paused,
    pauseScript: pause,
    events,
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
export function describePolicyEvent(event: Pick<PolicyEvent, "initial" | "snapshot" | "added" | "removed">) {
  if (event.initial) {
    return event.snapshot.entryCount ? `Initial policy: ${coins(event.snapshot.entryCount)} blocked` : "Initial policy: no blocked coins";
  }
  const parts = [];
  if (event.added.length) parts.push(`blocked ${coins(event.added.length)}`);
  if (event.removed.length) parts.push(`unblocked ${coins(event.removed.length)}`);
  const text = parts.join(", ") || "same blacklist, new verifier";
  return text[0].toUpperCase() + text.slice(1);
}

/** The update number (as shown) in which each blocked coin was last added. */
export function blockedSince(events: PolicyEvent[]): Map<string, number> {
  const since = new Map<string, number>();
  for (const event of [...events].reverse()) {
    for (const entry of event.removed) since.delete(entryKey(entry));
    for (const entry of event.added) since.set(entryKey(entry), event.number);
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
