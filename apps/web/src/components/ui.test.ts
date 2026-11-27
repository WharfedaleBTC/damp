import { describe, expect, it } from "vitest";

import { activeNavigationTarget, allNavigationItems, contextualDocumentTitle, navigation } from "../lib/navigation";

const items = allNavigationItems();

describe("header navigation", () => {
  it("has the issuer's assets and wallet", () => {
    expect(navigation.map((group) => [group.label, group.items.map((item) => item.label)])).toEqual([
      ["Issuer", ["Assets", "Wallet"]],
    ]);
  });

  it.each([
    ["/wallet", "/wallet"],
    ["/wallet/", "/wallet"],
    ["/wallet/new", "/wallet"],
    ["/assets", "/assets"],
    ["/assets/new///", "/assets"],
    ["/asset/" + "ab".repeat(32), "/assets"],
    ["/asset/" + "ab".repeat(32) + "/blacklist", "/assets"],
  ])("marks the most specific item for %s", (pathname, expected) => {
    expect(activeNavigationTarget(pathname, items)).toBe(expected);
  });

  it("selects nothing for unrelated paths", () => {
    expect(activeNavigationTarget("/wallets", items)).toBeUndefined();
    expect(activeNavigationTarget("/assetsx", items)).toBeUndefined();
  });

  it("keeps each route identifiable in browser history and tabs", () => {
    expect(contextualDocumentTitle("Supply")).toBe("Supply · DAMP");
  });
});
