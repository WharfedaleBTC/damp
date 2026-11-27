// The issuer's audit report, built in the page. It follows the verifier output from the genesis
// anchor: every regulated coin is created by the issuance, a governance spend or a holder transfer,
// and each of those spends the verifier at input 0. Transfers prove their confidential amounts to
// the audit key on chain ("recover-audit"); the issuer's own issuance outputs open with its holder
// key ("issuer-opening"). The credentials come from the wallet's phrase and never leave the page.
import { exportAuditCredentials, executeAuditCredentials, inspectPublicTransactionView, type PublicTransactionView } from "./damp-signer";
import { publicManifest, type Deployment, type PolicySnapshot } from "./domain";
import { esploraUrlForDeployment } from "./esplora";
import type { PolicyTimeline } from "./policy-timeline";

export type ReportOutput = {
  outpoint: string;
  txid: string;
  scriptPubkey: string;
  amount?: bigint;
  /** How the amount is known: public, recovered from the transfer's proof, or opened by the issuer. */
  source: "explicit" | "recovered" | "recovered-bounded" | "issuer" | "unknown";
  blockHeight?: number;
  spent: boolean;
  blocked: boolean;
};

export type ReportTransfer = {
  txid: string;
  blockHeight?: number;
  kind: "transfer" | "issuer";
  moved?: bigint;
  from: string[];
  to: string[];
};

export type ReportHolder = {
  scriptPubkey: string;
  coins: number;
  balance: bigint;
  unknown: number;
  blocked: number;
  mine: boolean;
};

export type BrowserReport = {
  tipHeight: number;
  builtAt: string;
  transactions: number;
  outputs: ReportOutput[];
  holders: ReportHolder[];
  transfers: ReportTransfer[];
  /** Sum of every unspent regulated output whose amount is known. */
  held: bigint;
  unknown: number;
  ownScript?: string;
  /** Why a transaction's amounts couldn't be read, when they couldn't. */
  issues: string[];
};

type Recovered = { outputs: Array<{ outpoint: string; amount: string | number | null; recoveryStatus: string; scriptPubkey: string }> };

export type ReportProgress = { done: number; total: number; stage: string };

async function text(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`The node answered ${response.status} for ${url.split("/").slice(-3).join("/")}.`);
  return response.text();
}

async function json<T>(url: string): Promise<T> {
  return JSON.parse(await text(url)) as T;
}

export async function buildBrowserReport(
  deployment: Deployment,
  timeline: PolicyTimeline,
  options: { dlpUpperBound?: number | null; onProgress?: (progress: ReportProgress) => void } = {},
): Promise<BrowserReport> {
  const base = esploraUrlForDeployment(deployment).replace(/\/$/, "");
  const manifest = publicManifest(deployment);
  const asset = deployment.regulatedAsset;
  const policies = new Map<string, PolicySnapshot>(timeline.events.map((event) => [event.snapshot.verifierScriptPubkey, event.snapshot]));
  const hops = timeline.hops;
  const progress = (done: number, stage: string) => options.onProgress?.({ done, total: hops.length, stage });

  // Every transaction on the verifier's path, as raw hex and as public data.
  const hex = new Map<string, string>();
  const views = new Map<string, PublicTransactionView>();
  async function load(txid: string) {
    if (!hex.has(txid)) {
      const raw = (await text(`${base}/tx/${txid}/hex`)).trim();
      hex.set(txid, raw);
      views.set(txid, await inspectPublicTransactionView(raw));
    }
    return { raw: hex.get(txid)!, view: views.get(txid)! };
  }
  for (const [index, hop] of hops.entries()) {
    progress(index, "Reading the verifier's transactions");
    await load(hop.txid);
  }

  // Credentials for this deployment, derived from the wallet's phrase; issuer outputs open with them.
  const credentials = exportAuditCredentials(manifest, hops.map((hop) => hex.get(hop.txid)!));
  const own = await executeAuditCredentials<{ scriptPubkey?: string }>(credentials, "holder-address", manifest);

  const outputs: ReportOutput[] = [];
  const transfers: ReportTransfer[] = [];
  const issues: string[] = [];

  async function issuerOutputs(txid: string, blockHeight: number | undefined) {
    const { raw, view } = await load(txid);
    for (const [index, output] of view.outputs.entries()) {
      if (output.asset !== asset) continue;
      let amount: bigint | undefined;
      let source: ReportOutput["source"] = "unknown";
      if (output.amount !== null) {
        amount = BigInt(output.amount);
        source = "explicit";
      } else {
        try {
          amount = BigInt((await executeAuditCredentials<{ amount: string }>(credentials, "issuer-opening", { transaction: raw, index })).amount);
          source = "issuer";
        } catch {
          source = "unknown";
        }
      }
      outputs.push({ outpoint: output.outpoint, txid, scriptPubkey: output.scriptPubkey, amount, source, blockHeight, spent: false, blocked: false });
    }
  }

  await issuerOutputs(hops[0].txid, hops[0].blockHeight);
  for (let index = 1; index < hops.length; index += 1) {
    progress(index, "Recovering amounts");
    const hop = hops[index];
    const { raw, view } = await load(hop.txid);
    const parents = [...new Set(view.inputs.map((input) => input.outpoint.split(":")[0]))];
    const parentViews = await Promise.all(parents.map(load));
    const policy = policies.get(hops[index - 1].scriptPubkey);
    let recovered: Recovered | undefined;
    if (policy) {
      try {
        recovered = await executeAuditCredentials<Recovered>(credentials, "recover-audit", {
          deployment: manifest,
          policy,
          transaction: raw,
          previousTransactions: parentViews.map((parent) => parent.raw),
          // 0 reads only the authenticated recovery data; a positive bound also searches.
          dlpUpperBound: options.dlpUpperBound ?? 0,
        });
      } catch (error) {
        recovered = undefined;
        // Governance spends (a new script, or an issuance) carry no audit records by design; a
        // failure elsewhere is a transfer whose amounts couldn't be read, worth showing.
        const governance = hop.scriptPubkey !== hops[index - 1].scriptPubkey || view.inputs.some((input) => input.issuance);
        if (!governance) issues.push(`${hop.txid.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const spentScripts = view.inputs.slice(1).flatMap((input) => {
      const [parentTxid, vout] = input.outpoint.split(":");
      const parent = views.get(parentTxid)?.outputs[Number(vout)];
      return parent && parent.asset === asset ? [parent.scriptPubkey] : [];
    });
    if (recovered) {
      // A holder transfer: the covenant checked an audit proof for each regulated output.
      const rows = recovered.outputs.map((row) => ({
        outpoint: row.outpoint,
        txid: hop.txid,
        scriptPubkey: row.scriptPubkey,
        amount: row.amount === null ? undefined : BigInt(row.amount),
        source: (row.amount === null ? "unknown" : row.recoveryStatus === "recovered" ? "recovered" : "recovered-bounded") as ReportOutput["source"],
        blockHeight: hop.blockHeight,
        spent: false,
        blocked: false,
      }));
      // Explicit regulated outputs carry no record; their amount is public.
      for (const output of view.outputs) {
        if (output.asset === asset && output.amount !== null && !rows.some((row) => row.outpoint === output.outpoint)) {
          rows.push({ outpoint: output.outpoint, txid: hop.txid, scriptPubkey: output.scriptPubkey, amount: BigInt(output.amount), source: "explicit", blockHeight: hop.blockHeight, spent: false, blocked: false });
        }
      }
      outputs.push(...rows);
      const senders = new Set(spentScripts);
      const payments = rows.filter((row) => !senders.has(row.scriptPubkey));
      transfers.push({
        txid: hop.txid,
        blockHeight: hop.blockHeight,
        kind: "transfer",
        moved: payments.every((row) => row.amount !== undefined) ? payments.reduce((sum, row) => sum + row.amount!, 0n) : undefined,
        from: [...senders],
        to: [...new Set(payments.map((row) => row.scriptPubkey))],
      });
    } else {
      // A governance spend: a policy change, a reissuance or a pause. Its regulated outputs are the issuer's.
      const before = outputs.length;
      await issuerOutputs(hop.txid, hop.blockHeight);
      if (outputs.length > before) {
        transfers.push({ txid: hop.txid, blockHeight: hop.blockHeight, kind: "issuer", moved: outputs.slice(before).reduce((sum, row) => sum + (row.amount ?? 0n), 0n), from: [], to: [...new Set(outputs.slice(before).map((row) => row.scriptPubkey))] });
      }
    }
  }

  // Spent or not, from each transaction's outspends; blocked by the live blacklist.
  progress(hops.length, "Checking which coins are spent");
  const blocked = new Set((timeline.policy?.entries ?? []).map((entry) => `${entry.txid}:${entry.vout}`));
  const byTx = new Map<string, ReportOutput[]>();
  for (const output of outputs) byTx.set(output.txid, [...(byTx.get(output.txid) ?? []), output]);
  for (const [txid, rows] of byTx) {
    const spends = await json<Array<{ spent: boolean }>>(`${base}/tx/${txid}/outspends`);
    for (const row of rows) {
      row.spent = spends[Number(row.outpoint.split(":")[1])]?.spent ?? false;
      row.blocked = blocked.has(row.outpoint);
    }
  }

  const holders = new Map<string, ReportHolder>();
  for (const output of outputs) {
    if (output.spent) continue;
    const holder = holders.get(output.scriptPubkey) ?? { scriptPubkey: output.scriptPubkey, coins: 0, balance: 0n, unknown: 0, blocked: 0, mine: output.scriptPubkey === own.scriptPubkey };
    holder.coins += 1;
    if (output.amount === undefined) holder.unknown += 1;
    else holder.balance += output.amount;
    if (output.blocked) holder.blocked += 1;
    holders.set(output.scriptPubkey, holder);
  }
  const unspent = outputs.filter((output) => !output.spent);
  return {
    tipHeight: timeline.tipHeight,
    builtAt: new Date().toISOString(),
    transactions: hops.length,
    outputs,
    holders: [...holders.values()].sort((left, right) => (right.balance > left.balance ? 1 : right.balance < left.balance ? -1 : 0)),
    transfers: transfers.reverse(),
    held: unspent.reduce((sum, output) => sum + (output.amount ?? 0n), 0n),
    unknown: unspent.filter((output) => output.amount === undefined).length,
    ownScript: own.scriptPubkey,
    issues,
  };
}
