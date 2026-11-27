import {
  Outlet,
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
  redirect,
} from "@tanstack/react-router";
import type { ComponentType } from "react";
import { AdminDashboard, AdminReissue, AdminSetup } from "./screens/admin";
import { InAppReport } from "./screens/report";
import { AssetOverview, AssetScope, ImportAssets, IssuerHome } from "./screens/issuer";
import { PauseControl } from "./screens/pause";
import { WalletDashboard } from "./screens/wallet";
import { WalletBackup, WalletImport, WalletNew } from "./screens/wallet-keys";

const rootRoute = createRootRoute({ component: Outlet });

const toAssets = () => {
  throw redirect({ to: "/assets" });
};

const inScope = (Screen: ComponentType) => function Scoped() {
  return <AssetScope><Screen /></AssetScope>;
};

const routes = [
  createRoute({ getParentRoute: () => rootRoute, path: "/", beforeLoad: toAssets }),
  createRoute({ getParentRoute: () => rootRoute, path: "/assets", component: IssuerHome }),
  createRoute({ getParentRoute: () => rootRoute, path: "/assets/new", component: () => <AdminSetup fresh /> }),
  createRoute({ getParentRoute: () => rootRoute, path: "/assets/import", component: ImportAssets }),
  createRoute({ getParentRoute: () => rootRoute, path: "/asset/$deploymentId", component: inScope(() => <AssetOverview emergency={(deployment) => <PauseControl deployment={deployment} />} />) }),
  createRoute({ getParentRoute: () => rootRoute, path: "/asset/$deploymentId/setup", component: inScope(() => <AdminSetup />) }),
  createRoute({ getParentRoute: () => rootRoute, path: "/asset/$deploymentId/blacklist", component: inScope(AdminDashboard) }),
  createRoute({ getParentRoute: () => rootRoute, path: "/asset/$deploymentId/supply", component: inScope(AdminReissue) }),
  createRoute({ getParentRoute: () => rootRoute, path: "/asset/$deploymentId/report", component: inScope(InAppReport) }),
  createRoute({ getParentRoute: () => rootRoute, path: "/wallet", component: WalletDashboard }),
  createRoute({ getParentRoute: () => rootRoute, path: "/wallet/new", component: WalletNew }),
  createRoute({ getParentRoute: () => rootRoute, path: "/wallet/import", component: WalletImport }),
  createRoute({ getParentRoute: () => rootRoute, path: "/wallet/backup", component: WalletBackup }),
  // Earlier addresses: holders send and receive in the Wharfedale web app; the issuer pages moved
  // under each asset.
  ...["/wallet/send", "/wallet/receive", "/wallet/deployments", "/admin", "/admin/setup", "/admin/blacklist", "/admin/reissue", "/admin/holders", "/admin/report"]
    .map((path) => createRoute({ getParentRoute: () => rootRoute, path, beforeLoad: toAssets })),
];

const routeTree = rootRoute.addChildren(routes);

export const router = createRouter({
  routeTree,
  history: createHashHistory(),
  defaultPreload: "intent",
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
