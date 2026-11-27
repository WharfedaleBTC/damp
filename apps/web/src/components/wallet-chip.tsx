import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link } from "@tanstack/react-router";
import { ChevronDown } from "lucide-react";

import { retryWalletSigner, signerSnapshot, subscribeSigner } from "../lib/damp-signer";
import { formatUnits, shortHash } from "../lib/domain";
import { nativeAsset, nativeTicker } from "../lib/runtime-config";
import { hasPendingSignerOperation } from "../lib/signer-operation-state";
import { useWalletSync, walletSyncPresentation } from "../lib/wallet-query";
import { assetBalances } from "../lib/wallet-sync";
import { useWallets, wallets } from "../lib/wallets";

export type WalletChipState = "none" | "opening" | "error" | "loading" | "synced" | "stale";

export function walletChipState(input: {
  hasWallet: boolean;
  opening?: boolean;
  openError?: string;
  sync: ReturnType<typeof walletSyncPresentation>["state"];
}): WalletChipState {
  if (!input.hasWallet) return "none";
  if (input.openError) return "error";
  if (input.opening) return "opening";
  if (input.sync === "error") return "error";
  if (input.sync === "stale") return "stale";
  if (input.sync === "synced") return "synced";
  return "loading";
}

const stateLabel: Record<WalletChipState, string> = {
  none: "No wallet",
  opening: "Opening",
  error: "Sync error",
  loading: "Syncing",
  synced: "Synced",
  stale: "Last good state",
};

/** The header's wallet chip: the active wallet, its WBTC, and switching between browser wallets. */
export function WalletChip() {
  const { store, active } = useWallets();
  const signer = useSyncExternalStore(subscribeSigner, signerSnapshot, signerSnapshot);
  const wallet = useWalletSync();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const snapshot = wallet.data?.snapshot;
  const presentation = walletSyncPresentation({
    connected: signer.connected,
    snapshot,
    pending: wallet.isPending,
    error: wallet.error,
    syncError: wallet.data?.syncError,
  });
  const state = walletChipState({ hasWallet: Boolean(active), opening: signer.opening, openError: signer.error, sync: presentation.state });
  const native = assetBalances(snapshot).find((balance) => balance.assetId === nativeAsset().id);
  const ticker = nativeTicker();

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const keyboard = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", keyboard);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", keyboard);
    };
  }, [open]);

  function switchTo(name: string) {
    if (name === active?.name) return;
    if (hasPendingSignerOperation() && !window.confirm("A reviewed operation is still open. Switch wallets and discard it?")) return;
    wallets.select(name);
    setOpen(false);
  }

  return (
    <div className="wallet-chip" ref={containerRef}>
      <button
        id="wallet-chip-trigger"
        ref={triggerRef}
        type="button"
        className="wallet-chip__trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="wallet-chip-panel"
        aria-label={active ? `Wallet ${active.name}, ${stateLabel[state]}` : "Open or create a wallet"}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={`status-dot status-dot--${state}`} aria-hidden="true" />
        <span className="wallet-chip__name">{active?.name ?? "No wallet"}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div id="wallet-chip-panel" className="wallet-chip__panel" role="dialog" aria-label="Wallets">
          {active ? (
            <div className="wallet-chip__summary">
              <span className="label">Active wallet · {stateLabel[state]}</span>
              <strong className="wallet-chip__balance">
                {snapshot ? formatUnits(native?.confirmed ?? 0n, 8) : "—"} <small>{ticker}</small>
              </strong>
              {native?.pending ? <span className="data">+{formatUnits(native.pending, 8)} pending</span> : null}
              {snapshot && <span className="data" title={snapshot.walletAddress.confidentialAddress}>{shortHash(snapshot.walletAddress.confidentialAddress, 10, 6)}</span>}
              {signer.error && <p className="notice notice--danger">{signer.error} <button type="button" className="text-link" onClick={retryWalletSigner}>Retry</button></p>}
              {!signer.error && wallet.data?.syncError && <p className="hint">{wallet.data.syncError}</p>}
            </div>
          ) : (
            <p className="hint">Create a wallet or import one with its recovery phrase. It stays in this browser.</p>
          )}
          {store.wallets.length > 1 && (
            <div className="wallet-chip__list" role="group" aria-label="Switch wallet">
              <span className="label">Switch wallet</span>
              {store.wallets.map((candidate) => (
                <button key={candidate.name} type="button" className="wallet-chip__option" aria-pressed={candidate.name === active?.name} onClick={() => switchTo(candidate.name)}>
                  {candidate.name}
                </button>
              ))}
            </div>
          )}
          <nav className="wallet-chip__links" aria-label="Wallet actions">
            <Link to="/wallet" className="text-button" onClick={() => setOpen(false)}>Overview</Link>
            <Link to="/wallet/new" className="text-button" onClick={() => setOpen(false)}>New</Link>
            <Link to="/wallet/import" className="text-button" onClick={() => setOpen(false)}>Import</Link>
            {active && <Link to="/wallet/backup" className="text-button" onClick={() => setOpen(false)}>Back up</Link>}
          </nav>
        </div>
      )}
    </div>
  );
}
