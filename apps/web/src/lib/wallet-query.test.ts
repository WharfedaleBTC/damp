import { describe, expect, it, vi } from "vitest";

vi.mock("./deployments", () => ({ useDeployments: vi.fn() }));

vi.mock("./wallet-sync", () => ({
  loadWalletSyncSnapshot: vi.fn(),
  synchronizeWallet: vi.fn(),
}));

import { shouldShowPolicyBalanceChecking, walletSyncPresentation } from "./wallet-query";
import type { WalletSyncSnapshot } from "./wallet-sync";

const snapshot = { utxos: [], holders: [] } as unknown as WalletSyncSnapshot;

describe("wallet synchronization presentation", () => {
  it("shows policy balance progress only for an open wallet", () => {
    const pending = { signerConnected: true, deploymentPublished: true, policyPending: true, hasPolicy: false };
    expect(shouldShowPolicyBalanceChecking(pending)).toBe(true);
    expect(shouldShowPolicyBalanceChecking({ ...pending, signerConnected: false })).toBe(false);
    expect(shouldShowPolicyBalanceChecking({ ...pending, hasPolicy: true })).toBe(false);
  });

  it("never presents a first-sync failure as a healthy zero or last-good state", () => {
    expect(walletSyncPresentation({ connected: true, error: new Error("Esplora unavailable") })).toEqual({
      state: "error",
      hasSnapshot: false,
      message: "Esplora unavailable",
    });
  });

  it("uses last-good wording only when a snapshot actually exists", () => {
    expect(walletSyncPresentation({ connected: true, snapshot, syncError: "offline" })).toEqual({
      state: "stale",
      hasSnapshot: true,
      message: "offline",
    });
  });

  it("keeps background refreshes calm: only the first load shows progress", () => {
    expect(walletSyncPresentation({ connected: false }).state).toBe("disconnected");
    expect(walletSyncPresentation({ connected: true, pending: true }).state).toBe("loading");
    expect(walletSyncPresentation({ connected: true, snapshot, pending: true }).state).toBe("synced");
    expect(walletSyncPresentation({ connected: true, snapshot }).state).toBe("synced");
  });
});
