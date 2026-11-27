import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { deploymentFixture, testNetwork } from "../test/fixtures";

const stable = vi.hoisted(() => ({ signer: undefined as unknown, deployment: undefined as unknown, active: undefined as unknown }));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, ...props }: { children: ReactNode; to: string }) => <a href={to} {...props}>{children}</a>,
  useNavigate: () => vi.fn(),
  useRouterState: () => "/admin/setup",
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: undefined, error: null, isPending: true, isFetched: false, refetch: vi.fn() }),
  useQueryClient: () => ({ invalidateQueries: vi.fn(), setQueryData: vi.fn() }),
}));
vi.mock("../lib/store", () => ({
  getDraft: vi.fn(() => Promise.resolve(undefined)), putDraft: vi.fn(), getWalletSyncRecord: vi.fn(), putWalletSyncRecord: vi.fn(), listDeployments: vi.fn(() => Promise.resolve([])),
  getLatestReceipt: vi.fn(), putTxidKeyedReceipt: vi.fn(), clearLatestReceipt: vi.fn(), putDeployment: vi.fn(), putPolicySnapshot: vi.fn(), setActiveDeploymentId: vi.fn(),
}));
vi.mock("../lib/deployments", () => ({
  deploymentQueryKeys: { all: ["deployments"], active: ["active"], activeId: ["active-id"] },
  useActiveDeployment: () => (stable.active ??= { data: deploymentFixture({ supplyMode: "issuer-managed" }), isFetched: true }),
  useActiveDeploymentId: () => ({ data: deploymentFixture().deploymentId }),
  useDeployments: () => ({ data: [deploymentFixture()], isPending: false }),
  useSelectDeployment: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("../lib/damp-signer", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/damp-signer")>(),
  signerSnapshot: () => (stable.signer ??= { connected: true, walletName: "issuer", profileId: `${testNetwork}:${"aa".repeat(32)}`, network: testNetwork, walletReady: true }),
  subscribeSigner: () => () => undefined,
}));
vi.mock("../lib/wallet-query", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/wallet-query")>(),
  useWalletSync: () => ({ data: undefined, error: null, isPending: true, isFetching: false, refetch: vi.fn() }),
}));

import { AdminDashboard, AdminReissue, AdminSetup } from "./admin";

afterEach(cleanup);

describe("issuer pages", () => {
  it("opens straight on the create form with its steps", () => {
    render(<AdminSetup fresh />);
    expect(screen.getByRole("heading", { level: 1, name: "Create a regulated asset" })).toBeInTheDocument();
    expect(screen.getByLabelText("Asset name")).toBeInTheDocument();
    expect(screen.getByText("Fund: two WBTC coins")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Your assets/ })).toHaveAttribute("href", "/assets");
  });

  it("renders the blacklist and supply pages while chain data loads", () => {
    render(<AdminDashboard />);
    expect(screen.getByRole("heading", { level: 1, name: "Blacklist" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Apply update/ })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Active deployment status" })).toHaveTextContent("Resolving…");
    cleanup();
    render(<AdminReissue />);
    expect(screen.getByRole("heading", { level: 1, name: "Supply" })).toBeInTheDocument();
    expect(screen.getByLabelText(/New units/)).toBeInTheDocument();
  });
});
