import { beforeEach, describe, expect, it } from "vitest";

import { activeWallet, normalizePhrase, readWallets, resetWalletCache, suggestedWalletName, walletStorageKey, wallets } from "./wallets";

const alice = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const bob = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong";

beforeEach(() => {
  localStorage.clear();
  resetWalletCache();
});

describe("browser wallets", () => {
  it("stores named phrases unencrypted under one key, the last added active", () => {
    wallets.add({ name: "alice", phrase: `  ${alice.toUpperCase()}\n` });
    wallets.add({ name: " bob ", phrase: bob });
    expect(JSON.parse(localStorage.getItem(walletStorageKey)!)).toEqual({
      active: "bob",
      wallets: [{ name: "alice", phrase: alice }, { name: "bob", phrase: bob }],
    });
    expect(activeWallet()?.name).toBe("bob");
    expect(() => wallets.add({ name: "alice", phrase: bob })).toThrow(/exists/);
  });

  it("switches and removes wallets, falling back to the first remaining one", () => {
    wallets.add({ name: "alice", phrase: alice });
    wallets.add({ name: "bob", phrase: bob });
    wallets.select("alice");
    expect(activeWallet()?.name).toBe("alice");
    wallets.remove("alice");
    expect(readWallets()).toEqual({ active: "bob", wallets: [{ name: "bob", phrase: bob }] });
    wallets.remove("bob");
    expect(readWallets()).toEqual({ active: null, wallets: [] });
    expect(() => wallets.select("carol")).toThrow(/No wallet/);
  });

  it("ignores malformed storage and old signer profiles", () => {
    localStorage.setItem(walletStorageKey, "{\"wallets\": 3}");
    localStorage.setItem("simplicity-damp:debug-signer-profiles:v2:x", "{}");
    expect(readWallets()).toEqual({ active: null, wallets: [] });
  });

  it("normalizes phrases and suggests free names", () => {
    expect(normalizePhrase(" A  b\tC ")).toBe("a b c");
    expect(suggestedWalletName(readWallets())).toBe("my wallet");
    wallets.add({ name: "my wallet", phrase: alice });
    wallets.add({ name: "wallet 3", phrase: alice });
    expect(suggestedWalletName(readWallets())).toBe("wallet 4");
  });
});
