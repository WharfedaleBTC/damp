import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { deploymentFixture, testNativeAssetId, testNetwork } from "../test/fixtures";

const state = vi.hoisted(() => ({
  signer: { connected: false, walletReady: false } as Record<string, unknown>,
  snapshot: undefined as unknown,
  navigate: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, ...props }: { children: ReactNode; to: string }) => <a href={to} {...props}>{children}</a>,
  useNavigate: () => state.navigate,
  useRouterState: () => "/wallet",
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: undefined, error: null, isPending: true, refetch: vi.fn() }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("../lib/store", () => ({
  getDraft: vi.fn(), putDraft: vi.fn(), getWalletSyncRecord: vi.fn(), putWalletSyncRecord: vi.fn(), listDeployments: vi.fn(() => Promise.resolve([])),
  getLatestReceipt: vi.fn(), putTxidKeyedReceipt: vi.fn(), clearLatestReceipt: vi.fn(), putDeployment: vi.fn(), putPolicySnapshot: vi.fn(),
}));
vi.mock("../lib/deployments", () => ({
  deploymentImportState: () => "available",
  deploymentQueryKeys: { all: ["deployments"] },
  useActiveDeployment: () => ({ data: deploymentFixture() }),
  useActiveDeploymentId: () => ({ data: deploymentFixture().deploymentId }),
  useDeployments: () => ({ data: [deploymentFixture({ issuerDerivationIndex: 0, issuerFingerprint: "abcdef01", issuerProfileId: `${testNetwork}:${"aa".repeat(32)}` })], isPending: false }),
  useOfficialDeployments: () => ({ data: [], isPending: false }),
  useSelectDeployment: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("../lib/damp-signer", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/damp-signer")>(),
  generateMnemonic: () => Promise.resolve("abandon ability able about above absent absorb abstract absurd abuse access accident"),
  retryWalletSigner: vi.fn(),
  signTransfer: vi.fn(),
  signerSnapshot: () => state.signer,
  subscribeSigner: () => () => undefined,
  validatePhrase: (text: string) => text.trim().split(/\s+/).length === 12 ? Promise.resolve(text.trim().toLowerCase()) : Promise.reject(new Error("bad")),
}));
vi.mock("../lib/wallet-query", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/wallet-query")>(),
  useWalletSync: () => ({ data: state.snapshot ? { snapshot: state.snapshot } : undefined, error: null, isPending: !state.snapshot, isFetching: false, refetch: vi.fn() }),
}));

import { WalletDashboard } from "./wallet";
import { WalletBackup, WalletImport, WalletNew } from "./wallet-keys";
import { readWallets, resetWalletCache, wallets } from "../lib/wallets";

const phrase = "abandon ability able about above absent absorb abstract absurd abuse access accident";

beforeEach(() => {
  localStorage.clear();
  resetWalletCache();
  state.signer = { connected: false, walletReady: false };
  state.snapshot = undefined;
  state.navigate.mockReset();
});
afterEach(cleanup);

describe("wallet pages", () => {
  it("offers create and import when there is no wallet", () => {
    render(<WalletDashboard />);
    expect(screen.getByRole("heading", { level: 1, name: "Your wallet" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Create a wallet/ })).toHaveAttribute("href", "/wallet/new");
    expect(screen.getByRole("link", { name: /Import a wallet/ })).toHaveAttribute("href", "/wallet/import");
  });

  it("shows WBTC, the assets this wallet issues and one wallet address", () => {
    wallets.add({ name: "alice", phrase });
    state.signer = { connected: true, walletName: "alice", profileId: `${testNetwork}:${"aa".repeat(32)}`, network: testNetwork, walletReady: true };
    state.snapshot = {
      version: 5, profileId: `${testNetwork}:${"aa".repeat(32)}`, network: testNetwork, tipHeight: 5, syncedAt: "2026-11-26T00:00:00.000Z",
      walletAddress: { confidentialAddress: `wfc1${"q".repeat(60)}`, scriptPubkey: "51" }, holders: [],
      utxos: [{ source: "wallet", txid: "ab".repeat(32), vout: 0, transaction: "00", status: "confirmed", assetId: testNativeAssetId, amount: "150000000", scriptPubkey: "51", assetConfidential: true, valueConfidential: true, walletKey: { branch: 0, index: 0 } }],
    };
    render(<WalletDashboard />);
    expect(screen.getByRole("heading", { level: 1, name: "alice" })).toBeInTheDocument();
    expect(screen.getByText("1.5")).toBeInTheDocument();
    expect(screen.getByText(deploymentFixture().asset.name)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Copy WBTC address/ })).toBeInTheDocument();
    expect(screen.getByText(/m\/86′\/1′\/0′\/0\/0/)).toBeInTheDocument();
  });

  it("creates a wallet only after the phrase is confirmed as written down", async () => {
    render(<WalletNew />);
    expect(await screen.findByText("accident")).toBeInTheDocument();
    const create = screen.getByRole("button", { name: /Create wallet/ });
    expect(create).toBeDisabled();
    fireEvent.click(screen.getByLabelText("I wrote the words down in order"));
    fireEvent.click(create);
    expect(readWallets()).toEqual({ active: "my wallet", wallets: [{ name: "my wallet", phrase }] });
    expect(state.navigate).toHaveBeenCalledWith({ to: "/wallet" });
  });

  it("imports a valid recovery phrase only", async () => {
    render(<WalletImport />);
    expect(screen.getByText(/Key files and hex secrets are not supported/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/12 or 24 words/), { target: { value: `  ${phrase.toUpperCase()} ` } });
    await screen.findByText(/checksum valid/);
    fireEvent.click(screen.getByRole("button", { name: /Import/ }));
    await waitFor(() => expect(readWallets().wallets).toEqual([{ name: "imported", phrase }]));
  });

  it("reveals the phrase on request and removes the wallet after confirmation", () => {
    wallets.add({ name: "alice", phrase });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<WalletBackup />);
    expect(screen.queryByText("accident")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reveal phrase" }));
    expect(screen.getByText("accident")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove alice" }));
    expect(confirm).toHaveBeenCalled();
    expect(readWallets().wallets).toEqual([]);
    confirm.mockRestore();
  });
});
