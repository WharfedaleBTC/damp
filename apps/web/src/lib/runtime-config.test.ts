import { afterEach, describe, expect, it, vi } from "vitest";

import {
  esploraUrl,
  loadRuntimeConfig,
  networkGenesisHash,
  registryBaseUrl,
  requireConfiguredNetwork,
  runtimeConfigSchema,
  setRuntimeConfig,
  transactionExplorerUrl,
  verifyConfiguredChain,
} from "./runtime-config";
import { testGenesisHash, testNetwork, testRuntimeConfig } from "../test/fixtures";

const dockerConfig = {
  network: testNetwork,
  nativeAsset: { id: "01".repeat(32), ticker: "WBTC", name: "Wrapped Bitcoin", precision: 8 },
  esploraUrl: "/esplora",
  registryUrl: "/registry/",
  faucetUrl: "/api/faucet",
  explorerUrl: "http://localhost:8080/",
};

describe("runtime configuration", () => {
  afterEach(() => setRuntimeConfig(testRuntimeConfig));

  it("loads /config.json as written by the Docker entrypoint", async () => {
    const request = vi.fn(async () => Response.json(dockerConfig)) as unknown as typeof fetch;
    const config = await loadRuntimeConfig(request);
    expect(request).toHaveBeenCalledWith("/config.json", expect.objectContaining({ cache: "no-store" }));
    expect(config.network).toBe(testNetwork);
    expect(esploraUrl()).toBe("/esplora");
    expect(registryBaseUrl()).toBe(`${location.origin}/registry/`);
    expect(transactionExplorerUrl("cd".repeat(32))).toBe(`http://localhost:8080/tx/${"cd".repeat(32)}`);
  });

  it("fails clearly when the file is missing or invalid", async () => {
    await expect(loadRuntimeConfig((async () => new Response("", { status: 404 })) as typeof fetch))
      .rejects.toThrow("Could not load /config.json (HTTP 404).");
    await expect(loadRuntimeConfig((async () => new Response("<html>")) as typeof fetch))
      .rejects.toThrow("/config.json is not valid JSON.");
    await expect(loadRuntimeConfig((async () => Response.json({ ...dockerConfig, network: "liquid-testnet" })) as typeof fetch))
      .rejects.toThrow(/invalid at network/);
  });

  it("accepts a null faucet and omits explorer links without an explorer", () => {
    const config = runtimeConfigSchema.parse({ ...dockerConfig, faucetUrl: null, explorerUrl: undefined });
    expect(config.faucetUrl).toBeNull();
    expect(transactionExplorerUrl("cd".repeat(32), config)).toBeUndefined();
  });

  it("requires Esplora to serve the configured genesis block", async () => {
    const config = setRuntimeConfig(testRuntimeConfig);
    const good = vi.fn(async () => new Response(`${testGenesisHash}\n`)) as unknown as typeof fetch;
    await expect(verifyConfiguredChain(config, good)).resolves.toBe(testGenesisHash);
    expect(good).toHaveBeenCalledWith("http://esplora.test/esplora/block-height/0", expect.anything());
    const other = (async () => new Response("03".repeat(32))) as typeof fetch;
    await expect(verifyConfiguredChain(config, other)).rejects.toThrow(/serves another chain/);
  });

  it("rejects records of another chain", () => {
    expect(networkGenesisHash(testNetwork)).toBe(testGenesisHash);
    expect(requireConfiguredNetwork(testNetwork)).toBe(testNetwork);
    expect(() => requireConfiguredNetwork(`wharfedale/${"03".repeat(32)}`, "This deployment"))
      .toThrow(`This deployment belongs to network wharfedale/${"03".repeat(32)}; this app is configured for ${testNetwork}.`);
  });
});
