import { afterEach, describe, expect, it, vi } from "vitest";

import { faucetAvailable, nativeFeeAssetId, requestFaucetFunds } from "./faucet";
import { setRuntimeConfig } from "./runtime-config";
import { testNativeAssetId, testNetwork, testRuntimeConfig } from "../test/fixtures";

const address = `wfc1${"q".repeat(70)}`;
const txid = "ab".repeat(32);

describe("native asset and faucet", () => {
  afterEach(() => setRuntimeConfig(testRuntimeConfig));

  it("uses the configured native fee asset and rejects another chain", () => {
    expect(nativeFeeAssetId(testNetwork)).toBe(testNativeAssetId);
    expect(() => nativeFeeAssetId(`wharfedale/${"03".repeat(32)}`)).toThrow(/configured for/);
  });

  it("POSTs the exact address as JSON and returns the faucet txid", async () => {
    const request = vi.fn(async () => Response.json({ txid })) as unknown as typeof fetch;
    await expect(requestFaucetFunds(` ${address} `, request)).resolves.toBe(txid);
    expect(request).toHaveBeenCalledWith("/api/faucet", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ address }),
      headers: expect.objectContaining({ "Content-Type": "application/json" }),
    }));
  });

  it("reports a disabled faucet, a failure and an invalid answer", async () => {
    await expect(requestFaucetFunds(address, (async () => new Response("", { status: 404 })) as typeof fetch))
      .rejects.toThrow(/disabled/);
    await expect(requestFaucetFunds(address, (async () => new Response("rate limited", { status: 429 })) as typeof fetch))
      .rejects.toThrow(/HTTP 429.*rate limited/);
    await expect(requestFaucetFunds(address, (async () => Response.json({ txid: "nope" })) as typeof fetch))
      .rejects.toThrow(/invalid response/);
  });

  it("is hidden and never called when the configuration has no faucet", async () => {
    setRuntimeConfig({ ...testRuntimeConfig, faucetUrl: null });
    expect(faucetAvailable()).toBe(false);
    const request = vi.fn() as unknown as typeof fetch;
    await expect(requestFaucetFunds(address, request)).rejects.toThrow(/no faucet/);
    expect(request).not.toHaveBeenCalled();
  });
});
