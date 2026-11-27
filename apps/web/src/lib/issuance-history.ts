import { z } from "zod";

import type { Deployment } from "./domain";
import { esploraUrlForDeployment } from "./esplora";

const PAGE = 25;
const MAX_PAGES = 80;

const assetTxSchema = z.object({
  txid: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.object({ confirmed: z.boolean(), block_height: z.number().int().nonnegative().optional() }).passthrough(),
  vin: z.array(z.object({
    issuance: z.object({
      asset_id: z.string(),
      is_reissuance: z.boolean(),
      assetamount: z.number().int().nonnegative().optional(),
    }).passthrough().nullable().optional(),
  }).passthrough()),
}).passthrough();

/** One explicit issuance of the regulated asset: the initial one or a reissuance. */
export type Issuance = {
  txid: string;
  blockHeight?: number;
  amount: bigint;
  reissuance: boolean;
  /** Everything issued up to and including this one. */
  totalAfter: bigint;
};

/** Issuances found in the asset's confirmed transactions, newest first, from Esplora's asset history. */
export function issuancesFromTransactions(assetId: string, transactions: unknown[]): Omit<Issuance, "totalAfter">[] {
  const found: Omit<Issuance, "totalAfter">[] = [];
  for (const raw of transactions) {
    const tx = assetTxSchema.parse(raw);
    for (const input of tx.vin) {
      const issuance = input.issuance;
      if (!issuance || issuance.asset_id !== assetId || issuance.assetamount === undefined) continue;
      found.push({ txid: tx.txid, blockHeight: tx.status.block_height, amount: BigInt(issuance.assetamount), reissuance: issuance.is_reissuance });
    }
  }
  return found;
}

/** Running totals for issuances given newest first. */
export function withTotals(issuances: Omit<Issuance, "totalAfter">[]): Issuance[] {
  let total = 0n;
  return [...issuances].reverse().map((issuance) => {
    total += issuance.amount;
    return { ...issuance, totalAfter: total };
  }).reverse();
}

export async function loadIssuances(deployment: Deployment, request: typeof fetch = fetch) {
  const base = `${esploraUrlForDeployment(deployment).replace(/\/$/, "")}/asset/${deployment.regulatedAsset}/txs/chain`;
  const transactions: unknown[] = [];
  let last: string | undefined;
  let complete = false;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = await request(last ? `${base}/${last}` : base);
    if (!response.ok) throw new Error(`The node answered ${response.status} for the asset's history.`);
    const batch = await response.json() as Array<{ txid: string }>;
    transactions.push(...batch);
    if (batch.length < PAGE) {
      complete = true;
      break;
    }
    last = batch[batch.length - 1].txid;
  }
  return { issuances: withTotals(issuancesFromTransactions(deployment.regulatedAsset, transactions)), complete };
}
