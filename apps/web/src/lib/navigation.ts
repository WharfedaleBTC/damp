export type NavItem = { to: string; label: string };
export type NavGroup = { label: string; items: NavItem[] };

/**
 * The issuer's console: their assets (each with its own pages, reached from the list) and the wallet
 * that pays fees. Holders send and receive in the Wharfedale web app.
 */
export const navigation: NavGroup[] = [
  {
    label: "Issuer",
    items: [
      { to: "/assets", label: "Assets" },
      { to: "/wallet", label: "Wallet" },
    ],
  },
];

export function contextualDocumentTitle(title: string) {
  return `${title} · DAMP`;
}

function normalize(pathname: string) {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
}

/** The most specific item that the path is, or is under. */
export function activeNavigationTarget(pathname: string, items: ReadonlyArray<{ to: string }>) {
  // One asset's pages (/asset/…) belong to Assets.
  const path = normalize(pathname).replace(/^\/asset(?=\/|$)/, "/assets");
  return items.reduce<string | undefined>((selected, item) => {
    const matches = path === item.to || path.startsWith(`${item.to}/`);
    if (!matches || (selected && selected.length >= item.to.length)) return selected;
    return item.to;
  }, undefined);
}

export function allNavigationItems() {
  return navigation.flatMap((group) => group.items);
}
