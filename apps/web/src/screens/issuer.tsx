// The issuer's console: the assets this wallet issues (home), importing one it already issues, and
// one asset's overview. Each asset's pages live under /asset/<deployment id>; AssetScope makes that
// deployment the one the signer-backed screens act on.
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight } from "lucide-react";

import { AppShell, DetailList, Hash, Pill, SectionHeading, TechnicalDetails } from "../components/ui";
import { deriveDampKey, signerSnapshot, subscribeSigner } from "../lib/damp-signer";
import { attachIssuerControl, persistPublicDeploymentImport, validatePublicDeploymentImport } from "../lib/deployment-import";
import { deploymentQueryKeys, useActiveDeploymentId, useDeployments, useOfficialDeployments, useSelectDeployment } from "../lib/deployments";
import { formatUnits, shortHash, supplyModeLabel, userFacingError, type Deployment } from "../lib/domain";
import { esploraUrlForDeployment } from "../lib/esplora";
import { describePolicyEvent, holderTransfers, loadPolicyTimeline, pageOf, pauseEvents } from "../lib/policy-timeline";
import { canonicalRegistryContent, type CanonicalDeployment } from "../lib/registry";
import { walletAppUrl } from "../lib/runtime-config";

export function useSigner() {
  return useSyncExternalStore(subscribeSigner, signerSnapshot, signerSnapshot);
}

/** Whether this wallet holds the deployment's issuer key (issuer control attached here). */
export function issuedByThisWallet(deployment: Deployment, profileId?: string) {
  return Boolean(profileId) && deployment.issuerProfileId === profileId && deployment.issuerDerivationIndex !== undefined;
}

export function assetPath(deploymentId: string, page?: "blacklist" | "supply" | "report" | "setup") {
  return page ? `/asset/${deploymentId}/${page}` : `/asset/${deploymentId}`;
}

export function useAssetId() {
  return (useParams({ strict: false }) as { deploymentId?: string }).deploymentId ?? "";
}

/** The live policy, the activated policies and the transfer count of a published deployment. */
export function usePolicyTimeline(deployment: Deployment | null | undefined) {
  return useQuery({
    queryKey: ["policy-timeline", deployment?.deploymentId],
    enabled: deployment?.publication === "published",
    staleTime: 10_000,
    queryFn: () => loadPolicyTimeline(deployment!),
  });
}

/** Every explicit issuance of the asset so far (initial and reissued), from the node. */
export function useIssuedTotal(deployment: Deployment | null | undefined) {
  return useQuery({
    queryKey: ["asset-issued", deployment?.regulatedAsset],
    enabled: deployment?.publication === "published",
    staleTime: 15_000,
    queryFn: async () => {
      const response = await fetch(`${esploraUrlForDeployment(deployment!)}/asset/${deployment!.regulatedAsset}`);
      if (!response.ok) throw new Error(`The node answered ${response.status}.`);
      const body = await response.json() as { chain_stats?: { issued_amount?: number; issuance_count?: number } };
      return { issued: BigInt(body.chain_stats?.issued_amount ?? 0), issuances: body.chain_stats?.issuance_count ?? 0 };
    },
  });
}

/** Makes the deployment in the URL the active one before rendering an asset's page. */
export function AssetScope({ children }: { children: ReactNode }) {
  const deploymentId = useAssetId();
  const deployments = useDeployments();
  const activeId = useActiveDeploymentId();
  const select = useSelectDeployment();
  const known = deployments.data?.some((deployment) => deployment.deploymentId === deploymentId) ?? false;
  useEffect(() => {
    if (known && activeId.data !== deploymentId && !select.isPending) select.mutate(deploymentId);
  }, [activeId.data, deploymentId, known, select]);
  if (deployments.isPending || activeId.isPending || (known && activeId.data !== deploymentId)) {
    return <AppShell section="Asset" title="Loading…" back={{ to: "/assets", label: "Your assets" }}><p className="hint">Opening the asset…</p></AppShell>;
  }
  if (!known) {
    return (
      <AppShell section="Asset" title="Not in this console" back={{ to: "/assets", label: "Your assets" }}>
        <div className="notice">This browser doesn't hold that asset. <Link className="text-link" to="/assets/import">Import it</Link> if this wallet issues it.</div>
      </AppShell>
    );
  }
  return <>{children}</>;
}

function Figures({ items }: { items: Array<[string, ReactNode]> }) {
  return <dl className="big-figures">{items.map(([term, value]) => <div key={term}><dt>{term}</dt><dd>{value}</dd></div>)}</dl>;
}

export function Pager({ view, noun, onPage }: { view: ReturnType<typeof pageOf>; noun: string; onPage: (page: number) => void }) {
  if (view.pages <= 1) return null;
  return (
    <div className="pager">
      <span className="hint">{view.from}–{view.to} of {view.total} {noun}</span>
      <span className="button-row">
        <button className="button secondary button--sm" type="button" disabled={view.page === 0} onClick={() => onPage(view.page - 1)}>← Newer</button>
        <button className="button secondary button--sm" type="button" disabled={view.page >= view.pages - 1} onClick={() => onPage(view.page + 1)}>Older →</button>
      </span>
    </div>
  );
}

function AssetCard({ deployment }: { deployment: Deployment }) {
  const published = deployment.publication === "published";
  const timeline = usePolicyTimeline(deployment);
  const issued = useIssuedTotal(deployment);
  const { asset } = deployment;
  const policy = timeline.data?.policy;
  const status = !published ? <Pill tone="warn">Setup unfinished</Pill>
    : timeline.data && !policy ? <Pill tone="danger">Paused</Pill>
    : <Pill tone="good">Live</Pill>;
  return (
    <li className="asset-card">
      <div className="asset-card__head">
        <span className="asset-card__ticker">{asset.ticker}</span>
        <span className="asset-card__name">{asset.name}</span>
        {status}
      </div>
      <dl className="asset-card__facts">
        <div><dt>Issued</dt><dd>{formatUnits(issued.data?.issued || BigInt(deployment.issuedSupply), asset.precision)}</dd></div>
        <div><dt>Supply</dt><dd>{supplyModeLabel(deployment.supplyMode)}</dd></div>
        {published
          ? <div><dt>Blacklist</dt><dd>{policy ? `${policy.entryCount} of ${2 ** policy.treeDepth}` : timeline.data ? "—" : "…"}</dd></div>
          : <div><dt>Step</dt><dd>{deployment.confirmations > 0 ? "Publish to the registry" : "Waiting for confirmation"}</dd></div>}
        <div><dt>Transfers</dt><dd>{timeline.data ? holderTransfers(timeline.data, issued.data?.issuances).toLocaleString("en-US") : published ? "…" : "—"}</dd></div>
      </dl>
      <nav className="asset-card__links" aria-label={`${asset.ticker} actions`}>
        {published
          ? <Link to={assetPath(deployment.deploymentId)} className="button primary button--sm">Open <ArrowRight size={14} aria-hidden="true" /></Link>
          : <Link to={assetPath(deployment.deploymentId, "setup")} className="button primary button--sm">Continue setup <ArrowRight size={14} aria-hidden="true" /></Link>}
      </nav>
    </li>
  );
}

export function IssuerHome() {
  const signer = useSigner();
  const deployments = useDeployments();
  const mine = (deployments.data ?? []).filter((deployment) => issuedByThisWallet(deployment, signer.profileId));
  return (
    <AppShell section="Issuer — Assets" title="Your assets" lede="The regulated assets this wallet issues. Open one to manage its blacklist and supply, and to read its audit report.">
      <div className="stack-xl">
        {!signer.connected && !signer.opening && (
          <div className="notice">Open a wallet to see the assets it issues. <Link className="text-link" to="/wallet/new">Create one</Link> or <Link className="text-link" to="/wallet/import">import one</Link>.</div>
        )}
        <section className="stack-md">
          <SectionHeading
            label="Issued by this wallet"
            title={deployments.isPending ? "Loading…" : `${mine.length} asset${mine.length === 1 ? "" : "s"}`}
            aside={<div className="button-row"><Link to="/assets/new" className="button primary">Create asset</Link><Link to="/assets/import" className="button secondary">Import asset</Link></div>}
          />
          {deployments.error && <div className="notice notice--danger" role="alert">{userFacingError(deployments.error)}</div>}
          {mine.length ? (
            <ul className="asset-cards" aria-label="Your assets">{mine.map((deployment) => <AssetCard key={deployment.deploymentId} deployment={deployment} />)}</ul>
          ) : deployments.isPending ? null : (
            <div className="empty-state stack-md">
              <strong>No assets yet.</strong>
              <span className="hint">Create a regulated asset, or import one this wallet already issues (for example after restoring your recovery phrase in a new browser).</span>
            </div>
          )}
        </section>
        {walletAppUrl() && <p className="hint">Holders keep and send regulated assets in the <a className="text-link" href={`${walletAppUrl()}/assets`}>Wharfedale wallet ↗</a>.</p>}
      </div>
    </AppShell>
  );
}

/** Whether this wallet derives each registry entry's issuer key, keyed by deployment id. */
function useIssuerMatches(entries: CanonicalDeployment[] | undefined) {
  const signer = useSigner();
  return useQuery({
    queryKey: ["issuer-matches", signer.profileId, entries?.map((entry) => entry.deploymentId).join(",")],
    enabled: Boolean(signer.connected && signer.profileId && entries),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async () => {
      const matches = new Map<string, boolean>();
      for (const entry of entries ?? []) {
        const key = await deriveDampKey(entry.manifest.deploymentSalt, "issuer", entry.manifest.network);
        matches.set(entry.deploymentId, key.publicKey === entry.manifest.issuerPublicKey);
      }
      return matches;
    },
  });
}

async function importWithIssuerControl(source: string) {
  const deployment = await persistPublicDeploymentImport(await validatePublicDeploymentImport(source));
  return attachIssuerControl(deployment);
}

export function ImportAssets() {
  const signer = useSigner();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const official = useOfficialDeployments();
  const deployments = useDeployments();
  const matches = useIssuerMatches(official.data);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [source, setSource] = useState("");
  const imported = new Set((deployments.data ?? []).filter((deployment) => issuedByThisWallet(deployment, signer.profileId)).map((deployment) => deployment.deploymentId));
  const mineCount = official.data?.filter((entry) => matches.data?.get(entry.deploymentId)).length ?? 0;

  async function run(key: string, manifestSource: string) {
    setBusy(key);
    setError(undefined);
    try {
      const attached = await importWithIssuerControl(manifestSource);
      await queryClient.invalidateQueries({ queryKey: deploymentQueryKeys.all });
      void navigate({ to: assetPath(attached.deploymentId) });
    } catch (cause) {
      setError(userFacingError(cause));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <AppShell section="Issuer — Import" title="Import an asset" back={{ to: "/assets", label: "Your assets" }} lede="Bring back an asset this wallet already issues.">
      <div className="split">
        <div className="split__main stack-xl">
          <section className="stack-md">
            <SectionHeading label="Published in the registry" title="Assets on this chain" />
            <p className="hint" role="status">
              {official.isPending ? "Reading the registry…"
                : official.error ? `The registry is unavailable: ${userFacingError(official.error)}`
                : !signer.connected ? "Open a wallet to find the assets it issues."
                : matches.isPending ? "Checking each asset against this wallet's issuer keys…"
                : `Checked ${official.data?.length ?? 0} assets against this wallet's issuer keys: ${mineCount} ${mineCount === 1 ? "is" : "are"} yours.`}
            </p>
            {Boolean(official.data?.length) && (
              <ul className="index" aria-label="Assets on this chain">
                {official.data!.map((entry) => {
                  const m = entry.manifest;
                  const mine = matches.data?.get(entry.deploymentId);
                  return (
                    <li key={entry.deploymentId}>
                      <div className="index__row index__row--static">
                        <span className="index-no">{m.asset.ticker}</span>
                        <span>
                          <span className="index__title">{m.asset.name}</span>
                          <span className="index__text">{formatUnits(m.issuedSupply, m.asset.precision)} issued · {supplyModeLabel(m.supplyMode).toLowerCase()} · <span className="mono">{shortHash(entry.deploymentId, 8, 6)}</span></span>
                        </span>
                        <span className="row">
                          {mine === undefined ? null : !mine ? <span className="hint">Another issuer</span> : (
                            <>
                              <span className="badge badge--mine">Issued by this wallet</span>
                              {imported.has(entry.deploymentId)
                                ? <Link to={assetPath(entry.deploymentId)} className="button secondary button--sm">Open</Link>
                                : <button className="button primary button--sm" type="button" disabled={Boolean(busy)} aria-busy={busy === entry.deploymentId} onClick={() => void run(entry.deploymentId, canonicalRegistryContent(m))}>{busy === entry.deploymentId ? "Importing…" : "Import"}</button>}
                            </>
                          )}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            {error && <div className="notice notice--danger" role="alert">Couldn't import it: {error}</div>}
          </section>
          <TechnicalDetails label="Import by manifest or deployment id">
            <div className="form-stack">
              <div className="field">
                <label htmlFor="issuer-import-source">Manifest JSON, deployment id or URL</label>
                <textarea id="issuer-import-source" className="textarea" rows={5} value={source} onChange={(event) => { setSource(event.target.value); setError(undefined); }} />
                <small className="hint">For an asset not listed above, such as one another registry publishes.</small>
              </div>
              <button className="button secondary" type="button" disabled={Boolean(busy) || !source.trim() || !signer.connected} aria-busy={busy === "manual"} onClick={() => void run("manual", source)}>{busy === "manual" ? "Importing…" : "Verify and import"}</button>
            </div>
          </TechnicalDetails>
        </div>
        <aside className="split__aside sticky stack-lg">
          <span className="label label--mark">What import does</span>
          <p className="hint">It checks the asset against the registry and the chain, finds the issuer key in this wallet that matches its manifest, and adds it to Your assets. Nothing goes on chain.</p>
          <p className="hint">An asset another issuer controls can't be imported: this wallet couldn't sign for it.</p>
        </aside>
      </div>
    </AppShell>
  );
}

function ActionCard({ no, title, text, fact, to }: { no: string; title: string; text: string; fact: ReactNode; to: string }) {
  return (
    <li>
      <Link className="action-card" to={to}>
        <span className="action-card__no">{no}</span>
        <span className="action-card__title">{title}</span>
        <span className="action-card__text">{text}</span>
        <span className="action-card__fact"><span>{fact}</span><ArrowRight size={16} aria-hidden="true" /></span>
      </Link>
    </li>
  );
}

function AssetActivity({ deployment }: { deployment: Deployment }) {
  const timeline = usePolicyTimeline(deployment);
  const [page, setPage] = useState(0);
  if (timeline.isPending) return <p className="hint">Reading the verifier's history…</p>;
  if (timeline.error) return <div className="notice notice--danger" role="alert">{userFacingError(timeline.error)}</div>;
  const t = timeline.data!;
  type Row = { key: string; height?: number; title: string; text: ReactNode; badge: ReactNode };
  const rows: Row[] = t.events.map((event) => ({
    key: event.snapshot.policyRoot,
    height: event.blockHeight,
    title: event.snapshot.sequence === 0 ? `Issued ${formatUnits(deployment.issuedSupply, deployment.asset.precision)} ${deployment.asset.ticker}` : `Blacklist update #${event.snapshot.sequence + 1}`,
    text: <>{describePolicyEvent(event)}{event.txid && <> · tx <span className="mono">{shortHash(event.txid, 4, 4)}</span></>}</>,
    badge: event.active ? <Pill tone="good">Active</Pill> : <Pill>Replaced</Pill>,
  }));
  for (const event of pauseEvents(t.hops, t.pauseScript)) {
    rows.push({
      key: event.txid,
      height: event.blockHeight,
      title: event.kind === "paused" ? "Transfers paused" : "Transfers resumed",
      text: <>{event.kind === "paused" ? "Verifier moved to the issuer's pause output" : "Verifier back under the blacklist"} · tx <span className="mono">{shortHash(event.txid, 4, 4)}</span></>,
      badge: event.kind === "paused" && t.paused && event.txid === t.live.txid ? <Pill tone="danger">Paused</Pill> : <Pill>{event.kind === "paused" ? "Ended" : "Done"}</Pill>,
    });
  }
  rows.sort((left, right) => (right.height ?? Number.MAX_SAFE_INTEGER) - (left.height ?? Number.MAX_SAFE_INTEGER));
  const view = pageOf(rows, page, 5);
  return (
    <>
      <ul className="index">
        {view.rows.map((row) => (
          <li key={row.key}>
            <div className="index__row index__row--static">
              <span className="index-no">{row.height !== undefined ? row.height.toLocaleString("en-US") : "—"}</span>
              <span><span className="index__title">{row.title}</span><span className="index__text">{row.text}</span></span>
              <span className="row">{row.badge}</span>
            </div>
          </li>
        ))}
      </ul>
      <Pager view={view} noun="changes" onPage={setPage} />
    </>
  );
}

export function AssetOverview({ emergency }: { emergency?: (deployment: Deployment) => ReactNode }) {
  const deploymentId = useAssetId();
  const deployments = useDeployments();
  const deployment = deployments.data?.find((candidate) => candidate.deploymentId === deploymentId) ?? null;
  const timeline = usePolicyTimeline(deployment);
  const issued = useIssuedTotal(deployment);
  if (!deployment) return null;
  const { asset } = deployment;
  const t = timeline.data;
  const policy = t?.policy;
  const genesisHeight = t?.hops[0]?.blockHeight;
  return (
    <AppShell
      section={asset.ticker}
      title={asset.name}
      back={{ to: "/assets", label: "Your assets" }}
      lede={`Issued by this wallet${genesisHeight !== undefined ? ` on block ${genesisHeight.toLocaleString("en-US")}` : ""}. Holders transfer it without you; you set the rules.`}
    >
      <div className="stack-xl">
        <Figures items={[
          ["Issued", <>{formatUnits(issued.data?.issued || BigInt(deployment.issuedSupply), asset.precision)} <small>{asset.ticker}</small></>],
          ["Transfers", t ? holderTransfers(t, issued.data?.issuances).toLocaleString("en-US") : "…"],
          ["Blocked coins", policy ? <>{policy.entryCount} <small>of {2 ** policy.treeDepth}</small></> : t ? "—" : "…"],
          ["Verifier", t ? (policy ? <>Live {t.live.blockHeight !== undefined && <small>block {t.live.blockHeight.toLocaleString("en-US")}</small>}</> : "Paused") : "…"],
        ]} />
        <ul className="action-cards">
          <ActionCard no="01" title="Blacklist" text="Block or unblock exact coins. A blocked coin can't be spent until you remove it." fact={policy ? `${policy.entryCount} coin${policy.entryCount === 1 ? "" : "s"} blocked` : "—"} to={assetPath(deploymentId, "blacklist")} />
          <ActionCard no="02" title="Supply" text={deployment.supplyMode === "issuer-managed" ? `Mint more ${asset.ticker} with the reissuance token this wallet holds.` : "Fixed supply: see what was issued."} fact={supplyModeLabel(deployment.supplyMode)} to={assetPath(deploymentId, "supply")} />
          <ActionCard no="03" title="Report" text="Every holder, balance and transfer, recovered with this wallet's audit key." fact={t ? `Up to block ${t.tipHeight.toLocaleString("en-US")}` : "—"} to={assetPath(deploymentId, "report")} />
        </ul>
        <div className="split">
          <div className="split__main stack-md">
            <SectionHeading label="Activity" title="Recent changes" />
            <AssetActivity deployment={deployment} />
          </div>
          <aside className="split__aside stack-lg">
            <span className="label label--mark">Asset</span>
            <DetailList rows={[
              ["Asset id", <Hash key="a" value={deployment.regulatedAsset} label="asset id" start={8} end={6} />],
              ["Deployment", <Hash key="d" value={deployment.deploymentId} label="deployment id" start={8} end={6} />],
              ["Issuer key", <Hash key="i" value={deployment.issuerPublicKey} label="issuer key" start={8} end={6} />],
              ["Live verifier", t ? <Hash key="v" value={`${t.live.txid}:0`} label="live verifier" start={8} end={6} /> : "…"],
              ["Precision", `${asset.precision} decimals`],
              ["Registry", "Published"],
            ]} />
            {walletAppUrl() && <a className="text-link" href={`${walletAppUrl()}/assets/${deployment.deploymentId}`}>Public page in the Wharfedale wallet ↗</a>}
          </aside>
        </div>
        {emergency?.(deployment)}
      </div>
    </AppShell>
  );
}
