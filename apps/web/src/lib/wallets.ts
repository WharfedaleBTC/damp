// Test wallets, kept in this browser only (localStorage, unencrypted), as in the Wharfedale web
// app and the lending app: named recovery phrases, one of them active.
import { useSyncExternalStore } from "react";
import { z } from "zod";

export type StoredWallet = { name: string; phrase: string };
export type WalletStore = { active: string | null; wallets: StoredWallet[] };

export const walletStorageKey = "damp.wallets.v1";
const emptyStore: WalletStore = { active: null, wallets: [] };

const storeSchema = z.object({
  active: z.string().nullable(),
  wallets: z.array(z.object({ name: z.string().min(1).max(64), phrase: z.string().min(1).max(512) })).max(50),
});

const listeners = new Set<() => void>();
let cache: WalletStore | undefined;

/** Lowercase words separated by single spaces: the form BIP39 checks and the signer derives from. */
export function normalizePhrase(text: string) {
  return text.trim().split(/\s+/).filter(Boolean).join(" ").toLowerCase();
}

export function normalizeWalletName(name: string) {
  const normalized = name.trim().replace(/\s+/g, " ");
  if (!normalized) throw new Error("Name the wallet.");
  if (normalized.length > 64) throw new Error("Wallet names are limited to 64 characters.");
  return normalized;
}

export function readWallets(): WalletStore {
  if (cache) return cache;
  try {
    const parsed = storeSchema.safeParse(JSON.parse(localStorage.getItem(walletStorageKey) ?? ""));
    cache = parsed.success ? parsed.data : emptyStore;
  } catch {
    cache = emptyStore;
  }
  return cache;
}

function write(store: WalletStore) {
  cache = store;
  try {
    localStorage.setItem(walletStorageKey, JSON.stringify(store));
  } catch {
    // Storage unavailable: keep the wallet for this session only.
  }
  for (const listener of listeners) listener();
}

export function activeWallet(store: WalletStore = readWallets()) {
  return store.wallets.find((wallet) => wallet.name === store.active) ?? null;
}

export const wallets = {
  add(wallet: StoredWallet) {
    const store = readWallets();
    const name = normalizeWalletName(wallet.name);
    if (store.wallets.some((existing) => existing.name === name)) throw new Error(`A wallet named "${name}" exists.`);
    write({ active: name, wallets: [...store.wallets, { name, phrase: normalizePhrase(wallet.phrase) }] });
  },
  remove(name: string) {
    const store = readWallets();
    const rest = store.wallets.filter((wallet) => wallet.name !== name);
    write({ active: store.active === name ? rest[0]?.name ?? null : store.active, wallets: rest });
  },
  select(name: string) {
    const store = readWallets();
    if (!store.wallets.some((wallet) => wallet.name === name)) throw new Error(`No wallet named "${name}".`);
    write({ ...store, active: name });
  },
};

export function subscribeWallets(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Forget the cached store (tests reset localStorage between cases). */
export function resetWalletCache() {
  cache = undefined;
}

export function useWallets() {
  const store = useSyncExternalStore(subscribeWallets, readWallets, readWallets);
  return { store, active: activeWallet(store) };
}

export function suggestedWalletName(store: WalletStore, base = "wallet") {
  if (!store.wallets.length) return "my wallet";
  for (let index = store.wallets.length + 1; ; index += 1) {
    const name = `${base} ${index}`;
    if (!store.wallets.some((wallet) => wallet.name === name)) return name;
  }
}
