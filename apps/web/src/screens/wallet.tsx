import { useMemo, useState, useSyncExternalStore } from "react";
import { Link } from "@tanstack/react-router";
import { QRCodeSVG } from "qrcode.react";
import { ArrowRight } from "lucide-react";

import { AppShell, Pill } from "../components/ui";
import { ClipboardCopyButton } from "../components/copyable-address";
import { FaucetButton } from "../components/faucet-button";
import { retryWalletSigner, signerSnapshot, subscribeSigner } from "../lib/damp-signer";
import { useDeployments } from "../lib/deployments";
import { formatUnits, shortHash, supplyModeLabel, type Deployment } from "../lib/domain";
import { nativeAsset, nativeTicker } from "../lib/runtime-config";
import { useWalletSync, walletSyncPresentation } from "../lib/wallet-query";
import { assetBalances, type WalletSyncSnapshot } from "../lib/wallet-sync";
import { useWallets } from "../lib/wallets";

function syncBadge(state: ReturnType<typeof walletSyncPresentation>["state"]) {
  if (state === "synced") return <Pill tone="good">Synced</Pill>;
  if (state === "stale") return <Pill tone="warn">Last good state</Pill>;
  if (state === "error") return <Pill tone="danger">Sync error</Pill>;
  if (state === "loading") return <Pill tone="warn">Syncing</Pill>;
  return <Pill>No wallet</Pill>;
}

/** The wallet's one WBTC address: QR, copy and the faucet. Pays every network fee. */
function WalletAddressCard({ snapshot, onFunded }: { snapshot?: WalletSyncSnapshot; onFunded: () => void }) {
  const [message, setMessage] = useState<string>();
  const address = snapshot?.walletAddress.confidentialAddress;
  return (
    <div className="panel panel--dark on-dark stack-md">
      <div className="row row--between">
        <span className="label label--mark">{nativeTicker()} address</span>
        <span className="badge">confidential</span>
      </div>
      {address ? <>
        <div className="qr-plate qr-plate--small"><QRCodeSVG value={address} size={132} level="M" /></div>
        <p className="mono address-line" title={address}>{shortHash(address, 18, 12)}</p>
        <div className="button-row">
          <ClipboardCopyButton value={address} accessibleLabel={`Copy ${nativeTicker()} address`} idleLabel="Copy address" className="button accent" onNotice={(notice) => setMessage(notice.message)} />
          <FaucetButton address={address} className="button outline-light" onResult={(result) => { setMessage(result.message); if (result.ok) onFunded(); }} />
        </div>
      </> : <p className="hint">The address appears once the wallet is open.</p>}
      {message && <p className="hint" role="status">{message}</p>}
      <p className="hint">Pays network fees. Key m/86′/1′/0′/0/0, the same address as the Wharfedale web wallet.</p>
    </div>
  );
}

function NoWallet() {
  return (
    <ol className="index">
      {([
        ["/wallet/new", "Create a wallet", "A new 12-word recovery phrase. Write it down; it is the only way back in."],
        ["/wallet/import", "Import a wallet", "From a recovery phrase, for example one from the Wharfedale web wallet."],
      ] as const).map(([to, title, text], index) => (
        <li key={to}>
          <Link to={to} className="index__row">
            <span className="index-no">{String(index + 1).padStart(2, "0")}</span>
            <span><span className="index__title">{title}</span><span className="index__text">{text}</span></span>
            <ArrowRight className="index__arrow" size={16} aria-hidden="true" />
          </Link>
        </li>
      ))}
    </ol>
  );
}

/** Whether this wallet holds the deployment's issuer key. */
function issuedByThisWallet(deployment: Deployment, profileId?: string) {
  return Boolean(profileId) && deployment.issuerProfileId === profileId && deployment.issuerDerivationIndex !== undefined;
}

/** The issuer's wallet: WBTC for fees, the wallet's own balance of each asset it issues, the address. */
export function WalletDashboard() {
  const { store, active } = useWallets();
  const deployments = useDeployments();
  const signer = useSyncExternalStore(subscribeSigner, signerSnapshot, signerSnapshot);
  const wallet = useWalletSync();
  const snapshot = wallet.data?.snapshot;
  const balances = useMemo(() => new Map(assetBalances(snapshot).map((balance) => [balance.assetId, balance])), [snapshot]);
  const presentation = walletSyncPresentation({
    connected: signer.connected,
    snapshot,
    pending: wallet.isPending,
    error: signer.error ? new Error(signer.error) : wallet.error,
    syncError: wallet.data?.syncError,
  });
  const native = nativeAsset();
  const nativeBalance = balances.get(native.id);
  const mine = (deployments.data ?? []).filter((deployment) => deployment.publication === "published" && issuedByThisWallet(deployment, signer.profileId));

  if (!active) {
    return (
      <AppShell section="Issuer — Wallet" title="Your wallet" lede="The issuer's wallet: a recovery phrase and its WBTC for fees. Keys are made and kept in this browser; the same phrase opens the same wallet in the Wharfedale web app.">
        <NoWallet />
        <p className="hint page-hint">Test network only: wallets are stored unencrypted.</p>
      </AppShell>
    );
  }

  return (
    <AppShell
      section="Issuer — Wallet"
      title={active.name}
      lede={`${nativeTicker()} pays the fees of issuer transactions. Your own balances of the assets you issue are listed below; send them from the Wharfedale wallet.`}
      aside={<div className="stack-md">
        <div className="row">{syncBadge(presentation.state)}{snapshot && <span className="data">Updated {new Date(snapshot.syncedAt).toLocaleTimeString()}</span>}</div>
        <nav aria-label="Wallet actions" className="row row--links">
          <Link to="/wallet/new" className="text-button">New</Link>
          <Link to="/wallet/import" className="text-button">Import</Link>
          <Link to="/wallet/backup" className="text-button">Back up</Link>
          {store.wallets.length > 1 && <span className="data">{store.wallets.length} wallets · switch in the header</span>}
        </nav>
      </div>}
    >
      <div className="split">
        <div className="split__main stack-lg">
          {presentation.message && <div className="notice notice--danger" role="alert">{presentation.state === "stale" ? "Showing the last good state. " : ""}{presentation.message} <button className="text-link" type="button" onClick={() => signer.error ? retryWalletSigner() : void wallet.refetch()}>Retry</button></div>}
          <div>
            <h2 className="label label--mark">Assets</h2>
            <ul className="asset-list">
              <li className="asset-row">
                <div className="asset-row__name"><span className="index__title">{native.name}</span><span className="data">{native.ticker} · native · pays fees</span></div>
                <div className="asset-row__amount">{snapshot ? formatUnits(nativeBalance?.confirmed ?? 0n, native.precision) : "—"}<span className="amount__unit">{native.ticker}</span>{nativeBalance?.pending ? <span className="data">+{formatUnits(nativeBalance.pending, native.precision)} pending</span> : null}</div>
              </li>
              {mine.map((deployment) => {
                const balance = balances.get(deployment.regulatedAsset);
                return (
                  <li className="asset-row" key={deployment.deploymentId}>
                    <div className="asset-row__name">
                      <span className="row"><Link className="index__title" to="/asset/$deploymentId" params={{ deploymentId: deployment.deploymentId }}>{deployment.asset.name}</Link><span className="badge">regulated</span></span>
                      <span className="data">{deployment.asset.ticker} · {supplyModeLabel(deployment.supplyMode).toLowerCase()} · {shortHash(deployment.regulatedAsset, 8, 4)}</span>
                    </div>
                    <div className="asset-row__amount">{snapshot ? formatUnits(balance?.confirmed ?? 0n, deployment.asset.precision) : "—"}<span className="amount__unit">{deployment.asset.ticker}</span>{balance?.pending ? <span className="data">+{formatUnits(balance.pending, deployment.asset.precision)} pending</span> : null}</div>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
        <aside className="split__aside sticky stack-lg">
          <WalletAddressCard snapshot={snapshot} onFunded={() => void wallet.refetch()} />
        </aside>
      </div>
    </AppShell>
  );
}
