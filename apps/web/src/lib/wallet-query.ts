import { useQuery } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import { markSignerWalletReady, signerSnapshot, subscribeSigner, type SignerNetwork } from "./damp-signer";
import { userFacingError } from "./domain";
import { useDeployments } from "./deployments";
import { loadWalletSyncSnapshot, synchronizeWallet, type WalletSyncSnapshot } from "./wallet-sync";

/** The wallet refreshes every few seconds, like the Wharfedale web wallet. */
export const walletRefreshMs = 3_000;

export const walletSyncQueryKeys = {
  all: ["wallet-sync"] as const,
  wallet: (profileId: string, network: SignerNetwork) => ["wallet-sync", profileId, network] as const,
  persisted: (profileId: string, network: SignerNetwork) => ["wallet-sync-persisted", profileId, network] as const,
};

export type WalletSyncResult = { snapshot: WalletSyncSnapshot; syncError?: string };

export type WalletSyncPresentation = {
  state: "disconnected" | "loading" | "synced" | "stale" | "error";
  hasSnapshot: boolean;
  message?: string;
};

export function shouldShowPolicyBalanceChecking(input: {
  signerConnected: boolean;
  deploymentPublished: boolean;
  policyPending: boolean;
  hasPolicy: boolean;
}) {
  return input.signerConnected
    && input.deploymentPublished
    && input.policyPending
    && !input.hasPolicy;
}

/** Background refreshes keep the last snapshot on screen: only the first load shows progress. */
export function walletSyncPresentation(input: {
  connected: boolean;
  snapshot?: WalletSyncSnapshot;
  pending?: boolean;
  error?: unknown;
  syncError?: string;
}): WalletSyncPresentation {
  if (!input.connected) return { state: "disconnected", hasSnapshot: false };
  const hasSnapshot = Boolean(input.snapshot);
  const message = input.syncError
    ?? (input.error instanceof Error ? input.error.message : input.error ? String(input.error) : undefined);
  if (message) return { state: hasSnapshot ? "stale" : "error", hasSnapshot, message };
  if (!hasSnapshot && input.pending) return { state: "loading", hasSnapshot: false };
  if (!hasSnapshot) return { state: "error", hasSnapshot: false, message: "Wallet synchronization returned no snapshot." };
  return { state: "synced", hasSnapshot: true };
}

/**
 * The active wallet's coins: its WBTC key and its holder covenant in every imported deployment.
 * The deployment set is part of the key, so importing or creating one resynchronizes at once.
 */
export function useWalletSync() {
  const signer = useSyncExternalStore(subscribeSigner, signerSnapshot, signerSnapshot);
  const deployments = useDeployments();
  const profileId = signer.connected ? signer.profileId : undefined;
  const network = signer.network;
  const enabled = Boolean(profileId && network);
  const deploymentIds = (deployments.data ?? []).map((deployment) => deployment.deploymentId).sort().join(",");
  const persisted = useQuery({
    queryKey: walletSyncQueryKeys.persisted(profileId ?? "none", network ?? "none"),
    enabled,
    // React Query reserves `undefined` for a missing result: a first visit has no snapshot yet.
    queryFn: async () => (await loadWalletSyncSnapshot(profileId!, network!)) ?? null,
    staleTime: Number.POSITIVE_INFINITY,
  });
  return useQuery({
    queryKey: [...walletSyncQueryKeys.wallet(profileId ?? "none", network ?? "none"), deploymentIds],
    enabled: enabled && persisted.isFetched && !deployments.isPending,
    queryFn: ({ signal }) => refreshWallet(profileId!, network!, signal),
    placeholderData: (previous) => previous ?? (persisted.data ? { snapshot: persisted.data } : undefined),
    refetchInterval: walletRefreshMs,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
}

/** A failed refresh keeps showing the prior snapshot; cancellation still propagates. */
export async function refreshWallet(profileId: string, network: SignerNetwork, signal?: AbortSignal): Promise<WalletSyncResult> {
  try {
    const snapshot = await synchronizeWallet({ profileId, network, signal });
    markSignerWalletReady(profileId, network);
    return { snapshot };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    const previous = await loadWalletSyncSnapshot(profileId, network);
    if (!previous) throw error;
    return { snapshot: previous, syncError: userFacingError(error) };
  }
}
