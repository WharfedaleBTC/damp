import { describe, expect, it } from "vitest";

import { issuancesFromTransactions, withTotals } from "./issuance-history";

const asset = "ab".repeat(32);
const tx = (n: number, height: number, issuance?: object) => ({
  txid: n.toString(16).padStart(64, "0"),
  status: { confirmed: true, block_height: height },
  vin: [{ issuance: issuance ?? null }, { issuance: null }],
});

describe("issuance history", () => {
  it("keeps the regulated asset's explicit issuances, newest first, with running totals", () => {
    const found = issuancesFromTransactions(asset, [
      tx(3, 30, { asset_id: asset, is_reissuance: true, assetamount: 500 }),
      tx(2, 20),
      tx(4, 25, { asset_id: "cd".repeat(32), is_reissuance: false, assetamount: 7 }),
      tx(1, 10, { asset_id: asset, is_reissuance: false, assetamount: 1000 }),
    ]);
    expect(withTotals(found).map((i) => [i.blockHeight, i.amount, i.reissuance, i.totalAfter])).toEqual([
      [30, 500n, true, 1500n],
      [10, 1000n, false, 1000n],
    ]);
  });
});
