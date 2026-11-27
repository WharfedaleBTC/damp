import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { ArrowRight, ClipboardCopy, Download, ExternalLink, Plus, RefreshCw, ShieldCheck } from "lucide-react";

import { AppShell, DetailList, Hash, Pill, SectionHeading, TechnicalDetails } from "../components/ui";
import { BlacklistTable } from "../components/blacklist-table";
import { AdminStatusStrip } from "../components/admin-status-strip";
import { BootstrapRegistryState } from "../components/bootstrap-registry-state";
import { FundingSplitDialog } from "../components/funding-split-dialog";
import { OperationReceiptPanel } from "../components/operation-receipt";
import { RegistryPathRow, RegistryPublishNote } from "../components/registry-path-row";
import { publishWithIssuerKey } from "../lib/registry-publish";
import { SupplyHistory, SupplySummary } from "./supply-history";
import { BlacklistHistory } from "./blacklist-history";
import { HolderCoinPicker } from "./report";
import { FaucetButton } from "../components/faucet-button";
import {
  bootstrap as bootstrapDeployment,
  buildBlacklist,
  deriveWalletAddress,
  pauseScript,
  reissue,
  signerSessionRevision,
  signerSnapshot,
  signPolicyUpdate,
  signResume,
  subscribeSigner,
  validateDeployment,
  validatePolicySnapshot,
  validateRecipientAddress,
} from "../lib/damp-signer";
import {
  broadcastTransaction,
  liveAnchorUtxo,
} from "../lib/chain-wallet";
import {
  deploymentQueryKeys,
  useActiveDeployment,
} from "../lib/deployments";
import {
  blacklistEntrySchema,
  deploymentManifestSchema,
  formatUnits,
  networkLabel,
  localDeploymentSchema,
  policySnapshotSchema,
  protocolId,
  publicationLabel,
  publicManifest,
  requireDeployment,
  requirePublishedDeployment,
  shortHash,
  smallestTreeDepth,
  userFacingError,
  type BlacklistEntry,
  type Deployment,
  type PolicySnapshot,
} from "../lib/domain";
import {
  blacklistDraftName,
  blacklistScope,
  isCurrentBlacklistLoad,
  pendingPolicyDraftName,
  requireCurrentBlacklistScope,
} from "../lib/blacklist-drafts";
import {
  attachIssuerControl,
  persistPublicDeploymentImport,
  validatePublicDeploymentImport,
} from "../lib/deployment-import";
import { AnchorConflictError, esploraUrlForDeployment, isRetryableEsploraRequest, requireFreshAnchor, traverseLiveAnchor } from "../lib/esplora";
import { faucetAvailable, nativeFeeAssetId } from "../lib/faucet";
import { configuredNetwork, nativeTicker } from "../lib/runtime-config";
import {
  canonicalRegistryContent,
  copyCanonicalRegistryFile,
  deploymentRegistryPath,
  downloadCanonicalRegistryFile,
  registryIndexLists,
  registryPathForVerifierScript,
  verifyCanonicalRegistryFile,
} from "../lib/registry";
import { buildSuccessorPolicy, resolvePolicySnapshot, sha256Hex, storedPolicySnapshot } from "../lib/policy-registry";
import { bytesToHex } from "../lib/bytes";
import { downloadBlob } from "../lib/download-json";
import { bootstrapRecoverySchema, displaySupplyToBaseUnits, reissueSchema, setupFormDefaults, setupSchema, type ReissueForm, type SetupForm } from "../lib/form-schemas";
import {
  createOperationReceipt,
  dismissOperationReceipt,
  finishOperation,
  loadOperationReceipt,
  operationReceiptQueryKey,
  saveOperationReceipt,
  tryBeginOperation,
  transactionExplorerUrl,
} from "../lib/operation-receipt";
import {
  createPolicyUpdateReceipt,
  dismissPolicyUpdateReceipt,
  loadPolicyUpdateReceipt,
  policyUpdateReceiptQueryKey,
  savePolicyUpdateReceipt,
  type PolicyUpdateReceipt,
} from "../lib/policy-update-receipt";
import { setSignerOperationPending } from "../lib/signer-operation-state";
import { useWalletSync, walletSyncQueryKeys } from "../lib/wallet-query";
import {
  ensureSignerHolderAddress,
  issuanceFundingPlan,
  selectSpendableUtxos,
  synchronizeWallet,
} from "../lib/wallet-sync";
import {
  getDraft,
  putDeployment,
  putDraft,
  putPolicySnapshot,
  setActiveDeploymentId,
} from "../lib/store";

const entryFormSchema = z.object({
  outpoint: z.string().regex(/^[0-9a-f]{64}:[0-9]+$/, "Use exact lowercase txid:vout format"),
  note: z.string().trim().max(280).optional(),
});
type EntryForm = z.infer<typeof entryFormSchema>;
// Wharfedale fees: the signer requires 100 base units per 1000 vbytes of the final transaction.
// Covenant spends (policy update, reissuance) are tens of thousands of vbytes; this fixed fee
// covers up to 60k vbytes and is checked by the signer against the exact final weight.
const issuerNetworkFee = 6_000n;
// Bootstrap spends two wallet outputs and may need 2 base units of confidential change.
const issuanceFundingMinimum = issuerNetworkFee + 2n;
function issuerNetworkFeeLabel() {
  return `${formatUnits(issuerNetworkFee, 8)} ${nativeTicker()} (${issuerNetworkFee} sats)`;
}

/**
 * The verifier's live output and the policy it holds. While transfers are paused the live output
 * is the pause output, which holds no policy: with `whilePaused`, `policy` is then the last policy
 * before the pause (the one a resume returns to, or the parent of a new one) and `paused` is true.
 */
function useLivePolicy(deployment: Deployment | null | undefined, { whilePaused = false } = {}) {
  const anchor = useQuery({
    queryKey: ["anchor", deployment?.deploymentId],
    enabled: Boolean(deployment),
    queryFn: () => traverseLiveAnchor(requireDeployment(deployment), esploraUrlForDeployment(requireDeployment(deployment))),
  });
  const pause = useQuery({
    queryKey: ["pause-script", deployment?.deploymentId],
    enabled: Boolean(deployment && whilePaused),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: () => pauseScript(publicManifest(requireDeployment(deployment))),
  });
  const paused = Boolean(whilePaused && anchor.data && pause.data && anchor.data.live.scriptPubkey === pause.data);
  const policyScript = paused
    ? [...anchor.data!.hops].reverse().find((hop) => hop.scriptPubkey !== pause.data)?.scriptPubkey
    : anchor.data?.live.scriptPubkey;
  const policy = useQuery({
    queryKey: ["policy", deployment?.deploymentId, policyScript],
    enabled: Boolean(deployment && policyScript && (!whilePaused || pause.data)),
    queryFn: () => resolvePolicySnapshot(requireDeployment(deployment), policyScript!),
  });
  return { anchor, policy, paused };
}

export function AdminDashboard() {
  const deployment = useActiveDeployment();
  const signerState = useSyncExternalStore(subscribeSigner, signerSnapshot, signerSnapshot);
  const { anchor, policy, paused } = useLivePolicy(deployment.data, { whilePaused: true });
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<BlacklistEntry[]>([]);
  const [loadedScope, setLoadedScope] = useState<string>();
  const [workspaceReady, setWorkspaceReady] = useState(false);
  const [pending, setPending] = useState<PolicySnapshot>();
  const [pendingPath, setPendingPath] = useState<string>();
  const [reviewUpdate, setReviewUpdate] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [activationPhase, setActivationPhase] = useState<"validating" | "broadcasting" | "confirming">();
  /** The successor path the registry service accepted in this session. */
  const [pendingPublished, setPendingPublished] = useState<string>();
  const [applying, setApplying] = useState(false);
  const loadToken = useRef<symbol | undefined>(undefined);
  const activeScope = useRef<string | undefined>(undefined);
  const form = useForm<EntryForm>({ resolver: zodResolver(entryFormSchema) });
  const receiptKey = policyUpdateReceiptQueryKey(deployment.data?.deploymentId, signerState.profileId);
  const receiptQuery = useQuery({
    queryKey: receiptKey,
    enabled: Boolean(deployment.data && signerState.profileId),
    queryFn: async () => (await loadPolicyUpdateReceipt(deployment.data!.deploymentId, signerState.profileId!)) ?? null,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const policyUpdateReceipt = receiptQuery.data ?? undefined;

  useEffect(() => {
    const key = `policy-update:${deployment.data?.deploymentId ?? "none"}:${signerState.profileId ?? "locked"}`;
    setSignerOperationPending(key, Boolean(reviewUpdate || busy));
    return () => setSignerOperationPending(key, false);
  }, [busy, deployment.data?.deploymentId, reviewUpdate, signerState.profileId]);

  useEffect(() => {
    const current = policy.data;
    const selected = deployment.data;
    if (!current || !selected) {
      setLoadedScope(undefined);
      activeScope.current = undefined;
      setWorkspaceReady(false);
      setDraft([]);
      setPending(undefined);
      setPendingPath(undefined);
      setReviewUpdate(false);
      return;
    }
    const scope = blacklistScope(selected.deploymentId, current.policyRoot, signerState.profileId);
    const token = Symbol(scope);
    loadToken.current = token;
    activeScope.current = scope;
    setLoadedScope(scope);
    setWorkspaceReady(false);
    setDraft(current.entries);
    setPending(undefined);
    setPendingPath(undefined);
    setReviewUpdate(false);
    setMessage(undefined);
    void Promise.all([
      getDraft<BlacklistEntry[]>(selected.deploymentId, blacklistDraftName(current.policyRoot, signerState.profileId)),
      getDraft<PolicySnapshot>(selected.deploymentId, pendingPolicyDraftName(current.policyRoot, signerState.profileId)),
    ]).then(([stored, storedPending]) => {
      if (!isCurrentBlacklistLoad(loadToken.current, token)) return;
      setDraft(stored ?? current.entries);
      if (storedPending?.parentPolicyRoot === current.policyRoot) {
        setPending(storedPending);
        void registryPathForVerifierScript(selected.deploymentId, storedPending.verifierScriptPubkey).then((path) => {
          if (isCurrentBlacklistLoad(loadToken.current, token)) setPendingPath(path);
        }).catch((error) => {
          if (isCurrentBlacklistLoad(loadToken.current, token)) setMessage(userFacingError(error));
        });
      } else {
        setPending(undefined);
        setPendingPath(undefined);
      }
      setWorkspaceReady(true);
    }).catch((error) => {
      if (!isCurrentBlacklistLoad(loadToken.current, token)) return;
      setWorkspaceReady(false);
      setMessage(`Could not restore this blacklist workspace: ${userFacingError(error)}`);
    });
    return () => {
      if (isCurrentBlacklistLoad(loadToken.current, token)) loadToken.current = undefined;
    };
  }, [deployment.data?.deploymentId, policy.data?.policyRoot, signerState.profileId]);

  useEffect(() => {
    const selected = deployment.data;
    const current = policy.data;
    if (!selected || !current || !workspaceReady) return;
    const scope = blacklistScope(selected.deploymentId, current.policyRoot, signerState.profileId);
    if (loadedScope !== scope) return;
    void putDraft(selected.deploymentId, blacklistDraftName(current.policyRoot, signerState.profileId), draft).catch((error) => {
      if (activeScope.current === scope) setMessage(`Could not save this blacklist draft: ${userFacingError(error)}`);
    });
  }, [deployment.data?.deploymentId, draft, loadedScope, policy.data?.policyRoot, signerState.profileId, workspaceReady]);

  useEffect(() => {
    const selected = deployment.data;
    const live = anchor.data?.live;
    if (!selected || !live) return;
    const activeAnchor = `${live.txid}:0`;
    const confirmations = selected.activeAnchor === activeAnchor
      ? Math.max(selected.confirmations, live.confirmations)
      : live.confirmations;
    if (selected.activeAnchor === activeAnchor && selected.confirmations === confirmations) return;
    void putDeployment({ ...selected, activeAnchor, confirmations })
      .then(() => queryClient.invalidateQueries({ queryKey: deploymentQueryKeys.active }));
  }, [anchor.data?.live, deployment.data, queryClient]);

  const renderedScope = deployment.data && policy.data
    ? blacklistScope(deployment.data.deploymentId, policy.data.policyRoot, signerState.profileId)
    : undefined;
  const scopedDraft = renderedScope && loadedScope === renderedScope
    ? draft
    : policy.data?.entries ?? [];
  const workspaceForCurrentPolicy = Boolean(renderedScope && loadedScope === renderedScope && workspaceReady);
  const scopedPending = workspaceForCurrentPolicy && pending?.parentPolicyRoot === policy.data?.policyRoot
    ? pending
    : undefined;
  const scopedPendingPath = scopedPending ? pendingPath : undefined;
  const depth = smallestTreeDepth(scopedDraft.length);
  const preview = useQuery({
    queryKey: ["policy-preview", deployment.data?.deploymentId, policy.data?.policyRoot, depth, scopedDraft],
    enabled: Boolean(deployment.data),
    queryFn: () => buildBlacklist(scopedDraft, depth),
  });
  const changes = useMemo(() => {
    const key = (entry: BlacklistEntry) => `${entry.txid}:${entry.vout}`;
    const current = new Set((policy.data?.entries ?? []).map(key));
    const next = new Set(scopedDraft.map(key));
    const addedEntries = scopedDraft.filter((entry) => !current.has(key(entry)));
    const removedEntries = (policy.data?.entries ?? []).filter((entry) => !next.has(key(entry)));
    return { added: addedEntries.length, removed: removedEntries.length, addedEntries, removedEntries };
  }, [scopedDraft, policy.data]);

  function addEntry(value: EntryForm) {
    const [txid, output] = value.outpoint.split(":");
    const entry = blacklistEntrySchema.parse({ txid, vout: Number(output), note: value.note || undefined });
    if (!workspaceForCurrentPolicy) return;
    if (scopedDraft.some((candidate) => candidate.txid === entry.txid && candidate.vout === entry.vout)) {
      form.setError("outpoint", { message: "That exact outpoint is already present" });
      return;
    }
    setDraft((entries) => [...entries, entry].sort((left, right) => left.txid.localeCompare(right.txid) || left.vout - right.vout));
    form.reset();
  }





  async function activate(prepared?: PolicySnapshot) {
    let attemptedScope: { deploymentId: string; policyRoot: string; signerProfileId?: string; scope: string } | undefined;
    setBusy(true);
    setActivationPhase("validating");
    try {
      const selected = requirePublishedDeployment(deployment.data);
      const current = policy.data;
      const originalAnchor = anchor.data;
      if (!current || !originalAnchor) throw new Error("Resolve the canonical live policy first.");
      const scope = blacklistScope(selected.deploymentId, current.policyRoot, signerState.profileId);
      attemptedScope = { deploymentId: selected.deploymentId, policyRoot: current.policyRoot, signerProfileId: signerState.profileId, scope };
      const successor = prepared ?? scopedPending ?? await getDraft<PolicySnapshot>(selected.deploymentId, pendingPolicyDraftName(current.policyRoot, signerState.profileId));
      if (!successor) throw new Error("Prepare the new policy first.");
      const path = await registryPathForVerifierScript(selected.deploymentId, successor.verifierScriptPubkey);
      await verifyCanonicalRegistryFile(path, successor);
      requireCurrentBlacklistScope(activeScope.current, scope);
      const esplora = esploraUrlForDeployment(selected);
      await requireFreshAnchor(selected, originalAnchor.live, esplora);
      const signer = signerSnapshot();
      if (!signer.connected || !signer.profileId) throw new Error("Open the issuer's wallet first.");
      const [verifierUtxo, wallet] = await Promise.all([
        liveAnchorUtxo(selected, originalAnchor.live.txid),
        synchronizeWallet({ profileId: signer.profileId, network: selected.network }),
      ]);
      const fees = selectSpendableUtxos(wallet, selected.policyAsset, "wallet");
      await requireFreshAnchor(selected, originalAnchor.live, esplora);
      requireCurrentBlacklistScope(activeScope.current, scope);
      if (selected.issuerDerivationIndex === undefined || selected.issuerProfileId !== signer.profileId) {
        throw new Error("This wallet is not attached as the issuer. Attach issuer control in Setup first.");
      }
      // While paused, the verifier output is the pause output: resuming under the successor puts
      // the new list in force and reopens transfers in the same issuer-signed transaction.
      const result = paused
        ? await signResume({
          deployment: publicManifest(selected),
          policy: successor,
          verifierUtxo,
          feeUtxos: fees,
          fee: issuerNetworkFee.toString(),
          issuerDerivationIndex: selected.issuerDerivationIndex,
        })
        : await signPolicyUpdate({
          deployment: publicManifest(selected),
          currentPolicy: current,
          successorPolicy: successor,
          verifierUtxo,
          feeUtxos: fees,
          fee: issuerNetworkFee.toString(),
          issuerDerivationIndex: selected.issuerDerivationIndex,
        });
      requireCurrentBlacklistScope(activeScope.current, scope);
      if (signerSnapshot().profileId !== signer.profileId) {
        throw new Error("The active wallet changed before broadcast. Review the policy update again.");
      }
      setActivationPhase("broadcasting");
      const broadcastTxid = await broadcastTransaction(selected, result.transaction);
      if (broadcastTxid !== result.txid) throw new Error("Esplora returned a different transaction ID.");
      const diff = policyEntryDiff(current.entries, successor.entries);
      const terminalReceipt = createPolicyUpdateReceipt({
        deployment: selected,
        signerProfileId: signer.profileId,
        txid: result.txid,
        successorSequence: successor.sequence,
        added: diff.added.map(policyOutpoint),
        removed: diff.removed.map(policyOutpoint),
      });
      queryClient.setQueryData(receiptKey, terminalReceipt);
      let receiptWarning: string | undefined;
      try {
        await savePolicyUpdateReceipt(terminalReceipt);
      } catch (error) {
        receiptWarning = ` The broadcast receipt could not be saved for reload: ${userFacingError(error)}`;
      }
      setMessage(`Policy update ${result.txid} broadcast. Waiting for the confirmed successor anchor…${receiptWarning ?? ""}`);
      setActivationPhase("confirming");
      const winning = await waitForAnchor(selected, successor.verifierScriptPubkey);
      await putDeployment({ ...selected, activeAnchor: `${winning.live.txid}:0`, confirmations: winning.live.confirmations });
      await putPolicySnapshot(successor, await sha256Hex(successor.verifierScriptPubkey));
      // Start the new list's workspace from what is now in force. A list the verifier held before
      // would otherwise bring back the draft left at that list.
      await Promise.all([
        putDraft(selected.deploymentId, blacklistDraftName(successor.policyRoot, signer.profileId), successor.entries),
        putDraft(selected.deploymentId, pendingPolicyDraftName(successor.policyRoot, signer.profileId), null),
      ]);
      if (activeScope.current === scope) {
        setPending(undefined);
        setPendingPath(undefined);
        setReviewUpdate(false);
        setLoadedScope(undefined);
        setWorkspaceReady(false);
      }
      await Promise.all([queryClient.invalidateQueries({ queryKey: ["anchor", selected.deploymentId] }), queryClient.invalidateQueries({ queryKey: ["policy", selected.deploymentId] }), queryClient.invalidateQueries({ queryKey: ["policy-timeline", selected.deploymentId] }), queryClient.invalidateQueries({ queryKey: deploymentQueryKeys.active }), queryClient.invalidateQueries({ queryKey: walletSyncQueryKeys.wallet(signer.profileId, selected.network) })]);
      if (activeScope.current === scope) setMessage(`The new blacklist is active at ${winning.live.txid}:0.`);
    } catch (error) {
      if (error instanceof AnchorConflictError && attemptedScope) {
        await putDraft(attemptedScope.deploymentId, pendingPolicyDraftName(attemptedScope.policyRoot, attemptedScope.signerProfileId), null);
        if (activeScope.current === attemptedScope.scope) {
          setPending(undefined);
          setPendingPath(undefined);
          setReviewUpdate(false);
        }
      }
      if (!attemptedScope || activeScope.current === attemptedScope.scope) setMessage(userFacingError(error));
    } finally {
      setBusy(false);
      setActivationPhase(undefined);
    }
  }

  async function applyUpdate() {
    setBusy(true);
    setApplying(true);
    setMessage("Publishing the new blacklist to the registry…");
    let successor: PolicySnapshot;
    try {
      const selected = requirePublishedDeployment(deployment.data);
      const current = policy.data;
      if (!current) throw new Error("Resolve the live policy first.");
      const scope = blacklistScope(selected.deploymentId, current.policyRoot, signerState.profileId);
      const built = await buildSuccessorPolicy(selected, current, scopedDraft);
      // Back to a list the verifier held before: that policy is already in the registry.
      const earlier = await storedPolicySnapshot(selected, built.verifierScriptPubkey);
      successor = earlier ?? built;
      const path = await registryPathForVerifierScript(selected.deploymentId, successor.verifierScriptPubkey);
      requireCurrentBlacklistScope(activeScope.current, scope);
      setPending(successor);
      setPendingPath(path);
      await putDraft(selected.deploymentId, pendingPolicyDraftName(current.policyRoot, signerState.profileId), successor);
      if (!earlier) await publishWithIssuerKey(selected, path, successor);
      setPendingPublished(path);
    } catch (error) {
      setMessage(userFacingError(error));
      setBusy(false);
      setApplying(false);
      return;
    }
    setMessage("Published. Signing the governance transaction…");
    await activate(successor);
    setApplying(false);
  }

  async function dismissPolicyReceipt() {
    if (!deployment.data || !signerState.profileId) return;
    await dismissPolicyUpdateReceipt(deployment.data.deploymentId, signerState.profileId);
    queryClient.setQueryData(receiptKey, null);
  }

  async function discardPolicyDraft() {
    const selected = deployment.data;
    const current = policy.data;
    if (!selected || !current) return;
    await Promise.all([
      putDraft(selected.deploymentId, blacklistDraftName(current.policyRoot, signerState.profileId), current.entries),
      putDraft(selected.deploymentId, pendingPolicyDraftName(current.policyRoot, signerState.profileId), null),
    ]);
    setDraft(current.entries);
    setPending(undefined);
    setPendingPath(undefined);
    setReviewUpdate(false);
    setConfirmDiscard(false);
    setMessage("Draft changes and the prepared successor snapshot were discarded.");
  }

  const selected = deployment.data;
  const changeCount = changes.added + changes.removed;
  return (
    <AppShell section={selected ? `${selected.asset.ticker} — Blacklist` : "Blacklist"} title="Blacklist" back={selected ? { to: `/asset/${selected.deploymentId}`, label: selected.asset.name } : { to: "/assets", label: "Your assets" }} lede="Block exact coins. Holders can't spend a blocked coin until you unblock it; nothing else of theirs is affected.">
      {!selected ? <div className="notice">No deployment selected. <Link className="text-link" to="/assets">Open it from Your assets</Link>.</div> : selected.publication !== "published" ? <div className="notice">The policy is locked until the deployment's registry files are published. <Link className="text-link" to="/assets">Finish its setup</Link></div> : <div className="stack-xl">
        <AdminStatusStrip deploymentName={selected.asset.name} liveAnchorTxid={anchor.data?.live.txid} treeDepth={policy.data?.treeDepth} confirmations={anchor.data?.live.confirmations ?? 0} />
        {paused && <div className="notice" role="status"><strong>Transfers are paused.</strong> You can still block or unblock coins: Apply puts the new list in force and resumes transfers in one transaction. To resume without changes, use Resume transfers on the <Link className="text-link" to="/asset/$deploymentId" params={{ deploymentId: selected.deploymentId }}>asset overview</Link>.</div>}
        {policy.error && <p className="notice" role="alert">Could not resolve the live policy: {userFacingError(policy.error)}</p>}
        <div className="split">
          <div className="split__main stack-lg">
            <SectionHeading label="Entries" title={`${scopedDraft.length} blocked output${scopedDraft.length === 1 ? "" : "s"}`} aside={changeCount ? <Pill tone="warn">{changeCount} unpublished change{changeCount === 1 ? "" : "s"}</Pill> : <Pill>No changes</Pill>} />
            <form className="inline-add-form" onSubmit={form.handleSubmit(addEntry)}>
              <div className="field"><label htmlFor="blacklist-outpoint">Outpoint</label><input id="blacklist-outpoint" className="input input--mono" aria-invalid={Boolean(form.formState.errors.outpoint)} aria-describedby={form.formState.errors.outpoint ? "blacklist-outpoint-error" : undefined} placeholder="txid:vout" spellCheck={false} {...form.register("outpoint")} /></div>
              <div className="field"><label htmlFor="blacklist-note">Note <span className="field-qualifier">public in the registry</span></label><input id="blacklist-note" className="input" aria-invalid={Boolean(form.formState.errors.note)} aria-describedby={form.formState.errors.note ? "blacklist-note-error" : undefined} {...form.register("note")} /></div>
              <button className="button primary" disabled={busy || !workspaceForCurrentPolicy} type="submit"><Plus size={16} aria-hidden="true" /> Add</button>
              {form.formState.errors.outpoint && <small id="blacklist-outpoint-error" className="field-error form-wide">{form.formState.errors.outpoint.message}</small>}
              {form.formState.errors.note && <small id="blacklist-note-error" className="field-error form-wide">{form.formState.errors.note.message}</small>}
            </form>
            <BlacklistTable entries={scopedDraft} activeEntries={policy.data?.entries ?? []} disabled={busy || !workspaceForCurrentPolicy} onRemove={(entry) => setDraft((entries) => entries.filter((candidate) => candidate !== entry))} onUndoRemoval={(entry) => setDraft((entries) => [...entries, entry].sort((left, right) => left.txid.localeCompare(right.txid) || left.vout - right.vout))} />
            <HolderCoinPicker deployment={selected} drafted={new Set(scopedDraft.map((entry) => `${entry.txid}:${entry.vout}`))} onBlock={(outpoint) => {
              const [txid, vout] = outpoint.split(":");
              if (!workspaceForCurrentPolicy || scopedDraft.some((entry) => entry.txid === txid && entry.vout === Number(vout))) return;
              setDraft((entries) => [...entries, blacklistEntrySchema.parse({ txid, vout: Number(vout) })].sort((left, right) => left.txid.localeCompare(right.txid) || left.vout - right.vout));
            }} />
          </div>
          <aside className="split__aside sticky stack-lg">
            <span className="label label--mark">Draft</span>
            <dl className="dl">
              <div><dt>Added</dt><dd>{changes.added}</dd></div>
              <div><dt>Removed</dt><dd>{changes.removed}</dd></div>
              <div><dt>Capacity</dt><dd>D{depth} · {2 ** depth} entries</dd></div>
            </dl>
            <div className="button-row">
              <button className="button primary" disabled={busy || !workspaceForCurrentPolicy || !(changes.added || changes.removed) || !signerState.walletReady} aria-busy={applying} type="button" onClick={() => void applyUpdate()}>{applying ? (activationPhase === "confirming" ? "Confirming…" : "Applying…") : !signerState.walletReady ? "Sync wallet first" : paused ? "Apply and resume" : "Apply update"} <ArrowRight size={15} aria-hidden="true" /></button>
              {confirmDiscard ? null : <button className="button secondary" disabled={busy || !workspaceForCurrentPolicy || !(changes.added || changes.removed || scopedPending)} type="button" onClick={() => setConfirmDiscard(true)}>Discard</button>}
            </div>
            {confirmDiscard && <div className="notice" role="alert">Discard all draft changes?<div className="button-row notice__actions"><button className="button secondary button--sm" type="button" onClick={() => setConfirmDiscard(false)}>Cancel</button><button className="button danger button--sm" type="button" onClick={() => void discardPolicyDraft()}>Discard</button></div></div>}
            <ol className="steps-list steps-list--compact">
              {([
                ["Publish the new policy file", applying && !activationPhase ? "active" : applying ? "done" : "todo"],
                ["Sign the governance transaction", activationPhase === "validating" || activationPhase === "broadcasting" ? "active" : activationPhase === "confirming" ? "done" : "todo"],
                ["Takes effect when it confirms", activationPhase === "confirming" ? "active" : "todo"],
              ] as const).map(([label, state], index) => <li key={label} data-state={state}><span className="index-no">{state === "done" ? "✓" : String(index + 1).padStart(2, "0")}</span><span>{label}</span></li>)}
            </ol>
            <p className="hint">{paused ? "Apply moves the verifier output from the pause output to the new list, so transfers resume under it once it confirms." : "Apply moves the verifier output to the new list. Until it confirms the old list still applies, and transfers built on the old verifier output must be rebuilt."}</p>
          </aside>
        </div>
        {policyUpdateReceipt && <PolicyUpdateReceiptPanel receipt={policyUpdateReceipt} deployment={selected} active={Boolean(anchor.data?.hops.some((hop) => hop.txid === policyUpdateReceipt.txid) && (anchor.data.live.txid !== policyUpdateReceipt.txid || anchor.data.live.confirmations > 0))} onDismiss={() => void dismissPolicyReceipt()} />}
        {selected && <BlacklistHistory deployment={selected} />}
        {message && <p className="notice" role="status" aria-live="polite">{message}</p>}
        <TechnicalDetails label="Policy commitment details">
          <DetailList rows={[
            ["Policy", "Blacklist non-membership only"],
            ["Entry key", "SHA256(consensus_txid ‖ big_endian(vout))"],
            ["Depths", "4, 5, 6"],
            ["Transfer limit", "10 regulated inputs and outputs"],
            ["Policy root", policy.data ? <Hash key="r" value={policy.data.policyRoot} label="policy root" /> : "—"],
            ["Next policy root", preview.data ? <Hash key="n" value={preview.data.policyRoot} label="next policy root" /> : "Calculating…"],
            ["Live anchor", anchor.data ? <Hash key="a" value={`${anchor.data.live.txid}:0`} label="live anchor" /> : "—"],
          ]} />
        </TechnicalDetails>
      </div>}
    </AppShell>
  );
}

function PolicyUpdateReceiptPanel({ receipt, deployment, active, onDismiss }: { receipt: PolicyUpdateReceipt; deployment: Deployment; active: boolean; onDismiss: () => void }) {
  const explorer = transactionExplorerUrl(deployment.network, receipt.txid);
  return <section className="panel stack-md" role="status" aria-live="polite">
    <div className="row row--between"><h2 className="h2">{active ? "Policy active" : "Policy update broadcast"}</h2><Pill tone={active ? "good" : "warn"}>{active ? "Confirmed" : "Pending"}</Pill></div>
    <p className="hint">{receipt.added.length
      ? active ? "The blocked outputs can no longer be spent." : "Blocked outputs become unspendable once the update confirms."
      : active ? "The unblocked outputs can be spent again." : "Unblocked outputs become spendable once the update confirms."}</p>
    <dl className="dl"><div><dt>Blocked</dt><dd>{receipt.added.length}</dd></div><div><dt>Unblocked</dt><dd>{receipt.removed.length}</dd></div><div><dt>Transaction</dt><dd><Hash value={receipt.txid} label="transaction ID" /></dd></div></dl>
    <div className="button-row">{explorer ? <a className="button secondary" href={explorer} target="_blank" rel="noreferrer">View transaction <ExternalLink size={14} aria-hidden="true" /></a> : null}<button className="button secondary" type="button" onClick={onDismiss}>Dismiss</button></div>
  </section>;
}

function policyOutpoint(entry: BlacklistEntry) {
  return `${entry.txid}:${entry.vout}`;
}

function policyEntryDiff(current: BlacklistEntry[], successor: BlacklistEntry[]) {
  const currentOutpoints = new Set(current.map(policyOutpoint));
  const successorOutpoints = new Set(successor.map(policyOutpoint));
  return {
    added: successor.filter((entry) => !currentOutpoints.has(policyOutpoint(entry))),
    removed: current.filter((entry) => !successorOutpoints.has(policyOutpoint(entry))),
  };
}

async function waitForAnchor(deployment: Deployment, expectedScript: string) {
  const deadline = Date.now() + 15 * 60_000;
  while (Date.now() < deadline) {
    try {
      const anchor = await traverseLiveAnchor(deployment, esploraUrlForDeployment(deployment));
      if (anchor.live.scriptPubkey === expectedScript && anchor.live.confirmations > 0) return anchor;
    } catch (error) {
      if (!isRetryableEsploraRequest(error)) throw error;
    }
    await new Promise((resolve) => window.setTimeout(resolve, 5_000));
  }
  throw new Error("Timed out waiting for the confirmed successor anchor.");
}

type BootstrapConfiguration = SetupForm & { policyAsset: string };
type BootstrapState = { deployment: Deployment; snapshot: PolicySnapshot };
type BootstrapRegistryFiles = { manifestPath: string; snapshotPath: string };

export function AdminSetup({ fresh = false }: { fresh?: boolean } = {}) {
  const queryClient = useQueryClient();
  const signer = useSyncExternalStore(subscribeSigner, signerSnapshot, signerSnapshot);
  const activeDeployment = useActiveDeployment();
  const [mode, setMode] = useState<"choose" | "create" | "import">("create");
  const [configuration, setConfiguration] = useState<BootstrapConfiguration>();
  const [salt, setSalt] = useState<string>();
  const [bootstrapped, setBootstrapped] = useState<BootstrapState>();
  const [registryFiles, setRegistryFiles] = useState<BootstrapRegistryFiles>();
  const [importValue, setImportValue] = useState("");
  const [importedDeployment, setImportedDeployment] = useState<Deployment>();
  const [importError, setImportError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [busyAction, setBusyAction] = useState<"prepare" | "issue" | "confirm" | "registry" | "publish" | "verify" | "import" | "attach">();
  const [reviewIssuance, setReviewIssuance] = useState(false);
  const previousSetupSigner = useRef(signer.profileId);
  const importFieldRef = useRef<HTMLTextAreaElement>(null);
  const form = useForm<SetupForm>({ resolver: zodResolver(setupSchema), defaultValues: setupFormDefaults() });
  const pendingBootstrap = useQuery({
    queryKey: ["bootstrap-pending", activeDeployment.data?.deploymentId],
    enabled: !fresh && activeDeployment.data?.publication === "pending",
    queryFn: () => getDraft<BootstrapState | null>(activeDeployment.data!.deploymentId, "bootstrap-state"),
  });
  const preparedRecovery = useQuery({
    queryKey: ["bootstrap-recovery", signer.profileId],
    enabled: Boolean(signer.connected && signer.profileId && activeDeployment.isFetched && (fresh || !activeDeployment.data)),
    queryFn: async () => {
      const raw = await getDraft<unknown>("setup", `recovery:${signer.profileId}`);
      if (!raw) return null;
      const saved = bootstrapRecoverySchema.parse(raw);
      const address = await deriveWalletAddress(saved.network);
      if (address.confidentialAddress !== saved.fundingAddresses[0]) {
        throw new Error("The saved issuance belongs to another wallet.");
      }
      const { deploymentSalt, fundingAddresses: _fundingAddresses, protocol: _protocol, ...configuration } = saved;
      return { configuration, deploymentSalt };
    },
    staleTime: Number.POSITIVE_INFINITY,
  });
  const fundingWallet = useWalletSync();
  const fundingSnapshot = fundingWallet.data?.snapshot;
  const confirmedFunding = configuration && fundingSnapshot ? selectSpendableUtxos(fundingSnapshot, configuration.policyAsset, "wallet") : [];
  const fundingPlan = issuanceFundingPlan({
    snapshot: fundingSnapshot,
    assetId: configuration?.policyAsset ?? nativeFeeAssetId(configuredNetwork()),
    requiredAmount: issuanceFundingMinimum,
  });
  const confirmedFundingBalance = fundingPlan.confirmedBalance;
  const pendingFunding = fundingPlan.pendingOutputs;
  const fundingReady = fundingPlan.ready;
  const faucetOutputCount = fundingPlan.faucetOutputs;
  const fundingAddress = fundingSnapshot?.walletAddress.confidentialAddress;
  const fundingSyncError = fundingWallet.data?.syncError ?? (fundingWallet.error instanceof Error ? fundingWallet.error.message : undefined);
  const fundingPending = !fundingReady && fundingPlan.projectedReady;
  const showFundingActions = Boolean(fundingSnapshot && !fundingSyncError && !fundingWallet.isFetching && faucetOutputCount > 0);
  const splitTooSmall = fundingPlan.confirmedOutputs === 1
    && fundingPlan.pendingOutputs === 0
    && fundingPlan.confirmedBalance < 5_000n;
  const splitCandidate = fundingPlan.splitCandidate
    ? confirmedFunding.find((utxo) => utxo.txid === fundingPlan.splitCandidate?.txid && utxo.vout === fundingPlan.splitCandidate.vout)
    : undefined;

  async function refreshSplitFunding() {
    if (!configuration || !signer.profileId) return { confirmed: [], pending: 0 };
    const snapshot = await synchronizeWallet({ profileId: signer.profileId, network: configuration.network });
    await queryClient.invalidateQueries({ queryKey: walletSyncQueryKeys.wallet(signer.profileId, configuration.network) });
    return {
      confirmed: selectSpendableUtxos(snapshot, configuration.policyAsset, "wallet"),
      pending: snapshot.utxos.filter((utxo) => utxo.source === "wallet" && utxo.assetId === configuration.policyAsset && utxo.status === "unconfirmed").length,
    };
  }

  useEffect(() => {
    if (previousSetupSigner.current === signer.profileId) return;
    previousSetupSigner.current = signer.profileId;
    setConfiguration(undefined);
    setSalt(undefined);
    setReviewIssuance(false);
    setMessage(undefined);
  }, [form, signer.network, signer.profileId]);

  useEffect(() => {
    const key = `bootstrap:${activeDeployment.data?.deploymentId ?? "new"}:${signer.profileId ?? "locked"}`;
    setSignerOperationPending(key, Boolean(reviewIssuance || busyAction));
    return () => setSignerOperationPending(key, false);
  }, [activeDeployment.data?.deploymentId, busyAction, reviewIssuance, signer.profileId]);

  useEffect(() => {
    if (!pendingBootstrap.data || bootstrapped) return;
    setBootstrapped(pendingBootstrap.data);
    setMode("create");
    setMessage(`Restored the pending ${networkLabel(pendingBootstrap.data.deployment.network)} issuance. Check confirmation, then prepare its registry files.`);
  }, [bootstrapped, pendingBootstrap.data]);

  useEffect(() => {
    if (!preparedRecovery.data || configuration || bootstrapped) return;
    setConfiguration(preparedRecovery.data.configuration);
    setSalt(preparedRecovery.data.deploymentSalt);
    form.reset(preparedRecovery.data.configuration);
    setMode("create");
    setMessage("Restored the prepared issuance for this wallet. Check funding, review and broadcast when ready.");
  }, [bootstrapped, configuration, form, preparedRecovery.data]);

  useEffect(() => {
    if (bootstrapped && message === "Restored the prepared issuance for this wallet. Check funding, review and broadcast when ready.") {
      setMessage(`Restored the pending ${networkLabel(bootstrapped.deployment.network)} issuance. Check confirmation, then finish canonical registry publication.`);
    }
  }, [bootstrapped, message]);

  useEffect(() => {
    if (preparedRecovery.error) setMessage(userFacingError(preparedRecovery.error));
  }, [preparedRecovery.error]);

  async function preview(value: SetupForm) {
    setBusyAction("prepare");
    setMessage("Preparing the issuance…");
    try {
      const activeSigner = signerSnapshot();
      if (!activeSigner.connected || !activeSigner.fingerprint || !activeSigner.profileId) throw new Error("Open a wallet first.");
      const signerRevision = signerSessionRevision();
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      const deploymentSalt = bytesToHex(bytes);
      const policyAsset = nativeFeeAssetId(value.network);
      const address = await deriveWalletAddress(value.network);
      if (signerSessionRevision() !== signerRevision || signerSnapshot().profileId !== activeSigner.profileId) {
        throw new Error("The active wallet changed while preparing the issuance. Start again.");
      }
      const prepared = { ...value, policyAsset };
      setConfiguration(prepared);
      setSalt(deploymentSalt);
      setReviewIssuance(false);
      await putDraft("setup", `recovery:${activeSigner.profileId}`, {
        protocol: protocolId,
        deploymentSalt,
        ...prepared,
        fundingAddresses: [address.confidentialAddress],
      });
      setMessage("Issuance prepared. It spends two WBTC coins from this wallet.");
    } catch (error) {
      setMessage(userFacingError(error));
    } finally {
      setBusyAction(undefined);
    }
  }

  function downloadRecovery() {
    if (!configuration || !salt) return;
    const content = canonicalRegistryContent({ schema: "simplicity-damp-recovery-v1", protocol: protocolId, deploymentSalt: salt, ...configuration });
    downloadBlob(content, `damp-${configuration.ticker.toLowerCase()}-recovery.json`);
  }

  async function bootstrap() {
    setBusyAction("issue");
    setMessage("Refreshing wallet funding and validating issuance inputs…");
    try {
      if (!configuration || !salt) throw new Error("Prepare and save recovery data first.");
      const signerState = signerSnapshot();
      if (!signerState.connected || !signerState.fingerprint || !signerState.profileId) throw new Error("Open a wallet first.");
      const wallet = await synchronizeWallet({ profileId: signerState.profileId, network: configuration.network });
      const policyUtxos = selectSpendableUtxos(wallet, configuration.policyAsset, "wallet");
      const pending = wallet.utxos.filter((utxo) => utxo.source === "wallet" && utxo.assetId === configuration.policyAsset && utxo.status === "unconfirmed").length;
      if (policyUtxos.length < 2) {
        throw new Error(`Issuance needs two confirmed ${nativeTicker()} coins; this wallet has ${policyUtxos.length} confirmed and ${pending} pending.`);
      }
      const result = await bootstrapDeployment({
        network: configuration.network,
        policyAsset: configuration.policyAsset,
        deploymentSalt: salt,
        asset: { name: configuration.name, ticker: configuration.ticker, precision: configuration.precision },
        issuedSupply: displaySupplyToBaseUnits(configuration.supply, configuration.precision).toString(),
        supplyMode: configuration.supplyMode,
        policyUtxos,
        fee: issuerNetworkFee.toString(),
        requiredConfirmations: 1,
      });
      // Validate every signer-returned public artifact before the irreversible
      // broadcast. If local validation fails, the prepared transaction never
      // leaves the browser and the two funding outputs remain untouched.
      const manifest = deploymentManifestSchema.parse(result.deployment);
      const deploymentId = await validateDeployment(manifest);
      if (deploymentId !== result.deploymentId) throw new Error("Signer returned a mismatched deployment ID.");
      const snapshot = policySnapshotSchema.parse(result.initialPolicy);
      await validatePolicySnapshot(snapshot);
      if (snapshot.treeDepth !== 4 || snapshot.entryCount !== 0) throw new Error("Bootstrap must use an empty depth-4 blacklist.");
      const initialHolderAddress = result.initialHolderAddress;
      const initialOwner = await validateRecipientAddress(manifest, initialHolderAddress.confidentialAddress);
      if (initialOwner !== initialHolderAddress.ownerPublicKey) throw new Error("Signer returned a mismatched holder address owner.");
      const local = localDeploymentSchema.parse({ ...manifest, deploymentId, confirmations: 0, activeAnchor: manifest.genesisAnchor, issuerDerivationIndex: result.issuerDerivationIndex, issuerFingerprint: signerState.fingerprint, issuerProfileId: signerState.profileId, publication: "pending" });
      if (signerSnapshot().profileId !== signerState.profileId) {
        throw new Error("The active wallet changed before broadcast. Review the issuance again.");
      }
      setMessage(`Artifacts validated. Broadcasting the reviewed ${networkLabel(configuration.network)} issuance…`);
      const broadcastTxid = await broadcastTransaction(configuration, result.transaction);
      if (broadcastTxid !== result.txid) throw new Error("Esplora returned a different bootstrap transaction ID.");
      await queryClient.invalidateQueries({ queryKey: walletSyncQueryKeys.wallet(signerState.profileId, configuration.network) });
      await putDeployment(local);
      await setActiveDeploymentId(deploymentId);
      await putPolicySnapshot(snapshot, await sha256Hex(snapshot.verifierScriptPubkey));
      await putDraft(deploymentId, "bootstrap-state", { deployment: local, snapshot } satisfies BootstrapState);
      setBootstrapped({ deployment: local, snapshot });
      setRegistryFiles(undefined);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: deploymentQueryKeys.all }),
        queryClient.invalidateQueries({ queryKey: deploymentQueryKeys.activeId }),
        queryClient.invalidateQueries({ queryKey: deploymentQueryKeys.active }),
      ]);
      setMessage(`Asset ${manifest.regulatedAsset} issued in ${result.txid}. Confirm it before publishing.`);
    } catch (error) {
      setMessage(userFacingError(error));
    } finally {
      setBusyAction(undefined);
    }
  }

  // After the issuance, finish without clicks: poll for its confirmation, prepare the registry
  // files, then publish them once. A failed publish leaves the button for a manual retry.
  const autoPublish = useRef(true);
  useEffect(() => {
    if (!bootstrapped || bootstrapped.deployment.publication === "published" || busyAction || !signer.connected) return;
    const confirmed = bootstrapped.deployment.confirmations > 0;
    if (confirmed && registryFiles && !autoPublish.current) return;
    const timer = window.setTimeout(() => {
      if (!confirmed) void checkBootstrapConfirmation();
      else if (!registryFiles) void prepareBootstrapRegistry();
      else {
        autoPublish.current = false;
        void publishBootstrapRegistry();
      }
    }, confirmed && registryFiles ? 200 : 4000);
    return () => window.clearTimeout(timer);
    // The step functions read the latest state when the timer fires.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bootstrapped, busyAction, registryFiles, signer.connected]);

  async function checkBootstrapConfirmation() {
    setBusyAction("confirm");
    setMessage("Checking the issuance transaction for a Wharfedale block confirmation…");
    try {
      if (!bootstrapped) throw new Error("Bootstrap a deployment first.");
      const anchor = await traverseLiveAnchor(bootstrapped.deployment, esploraUrlForDeployment(bootstrapped.deployment));
      if (anchor.live.confirmations < 1) {
        setMessage("The issuance transaction is still unconfirmed. Wait for a Wharfedale block, then check again.");
        return;
      }
      const confirmedDeployment = localDeploymentSchema.parse({
        ...bootstrapped.deployment,
        activeAnchor: `${anchor.live.txid}:0`,
        confirmations: anchor.live.confirmations,
      });
      const confirmedBootstrap = { ...bootstrapped, deployment: confirmedDeployment };
      await putDeployment(confirmedDeployment);
      await putDraft(confirmedDeployment.deploymentId, "bootstrap-state", confirmedBootstrap);
      setBootstrapped(confirmedBootstrap);
      await queryClient.invalidateQueries({ queryKey: deploymentQueryKeys.active });
      setMessage("Issuance confirmation verified. You can now prepare the canonical registry files.");
    } catch (error) {
      setMessage(userFacingError(error));
    } finally {
      setBusyAction(undefined);
    }
  }

  async function prepareBootstrapRegistry() {
    setBusyAction("registry");
    setMessage("Rechecking confirmation and preparing canonical registry paths…");
    try {
      if (!bootstrapped || bootstrapped.deployment.confirmations < 1) throw new Error("Verify the issuance confirmation first.");
      const anchor = await traverseLiveAnchor(bootstrapped.deployment, esploraUrlForDeployment(bootstrapped.deployment));
      if (anchor.live.confirmations < 1) throw new Error("The issuance confirmation is no longer present. Check confirmation again before publishing.");
      const confirmedDeployment = localDeploymentSchema.parse({
        ...bootstrapped.deployment,
        activeAnchor: `${anchor.live.txid}:0`,
        confirmations: anchor.live.confirmations,
      });
      const snapshotPath = await registryPathForVerifierScript(confirmedDeployment.deploymentId, bootstrapped.snapshot.verifierScriptPubkey);
      const manifestPath = deploymentRegistryPath(confirmedDeployment.deploymentId);
      const confirmedBootstrap = { ...bootstrapped, deployment: confirmedDeployment };
      await putDeployment(confirmedDeployment);
      await putDraft(confirmedDeployment.deploymentId, "bootstrap-state", confirmedBootstrap);
      setBootstrapped(confirmedBootstrap);
      setRegistryFiles({ manifestPath, snapshotPath });
      await queryClient.invalidateQueries({ queryKey: deploymentQueryKeys.active });
      setMessage("Bootstrap confirmed. Download both files and place them in the registry directory at the exact paths shown.");
    } catch (error) {
      setMessage(userFacingError(error));
    } finally {
      setBusyAction(undefined);
    }
  }

  function downloadBootstrapManifest() {
    if (!bootstrapped || !registryFiles) return;
    downloadCanonicalRegistryFile(registryFiles.manifestPath, publicManifest(bootstrapped.deployment));
  }

  function downloadBootstrapSnapshot() {
    if (!bootstrapped || !registryFiles) return;
    downloadCanonicalRegistryFile(registryFiles.snapshotPath, bootstrapped.snapshot);
  }

  async function copyBootstrapRegistryFile(kind: "manifest" | "snapshot") {
    if (!bootstrapped || !registryFiles) return;
    const [path, content] = kind === "manifest"
      ? [registryFiles.manifestPath, publicManifest(bootstrapped.deployment)]
      : [registryFiles.snapshotPath, bootstrapped.snapshot];
    try {
      await copyCanonicalRegistryFile(path, content);
      setMessage(`Copied the canonical ${kind} bytes for ${path}.`);
    } catch (error) {
      setMessage(userFacingError(error));
    }
  }

  async function verifyBootstrapRegistry() {
    setBusyAction("verify");
    setMessage("Verifying the published manifest, policy snapshot, registry index and live anchor…");
    try {
      if (!bootstrapped || !registryFiles) throw new Error("Prepare the manual registry files first.");
      const manifest = publicManifest(bootstrapped.deployment);
      const [anchor, , , listed] = await Promise.all([
        traverseLiveAnchor(bootstrapped.deployment, esploraUrlForDeployment(bootstrapped.deployment)),
        verifyCanonicalRegistryFile(registryFiles.manifestPath, manifest),
        verifyCanonicalRegistryFile(registryFiles.snapshotPath, bootstrapped.snapshot),
        registryIndexLists(bootstrapped.deployment.deploymentId),
      ]);
      if (anchor.live.confirmations < 1) throw new Error("Bootstrap is not confirmed yet.");
      if (!listed) throw new Error(`Add "${bootstrapped.deployment.deploymentId}" to deployments/index.json in the registry directory, then verify again.`);
      const published = localDeploymentSchema.parse({
        ...bootstrapped.deployment,
        activeAnchor: `${anchor.live.txid}:0`,
        confirmations: anchor.live.confirmations,
        publication: "published",
      });
      await putDeployment(published);
      await putDraft(published.deploymentId, "bootstrap-state", null);
      setBootstrapped({ ...bootstrapped, deployment: published });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: deploymentQueryKeys.all }),
        queryClient.invalidateQueries({ queryKey: deploymentQueryKeys.active }),
      ]);
      setMessage("The published manifest and D4 snapshot match exactly. This deployment is ready for transfers and policy updates.");
    } catch (error) {
      setMessage(userFacingError(error));
    } finally {
      setBusyAction(undefined);
    }
  }

  /** Signs both registry files with the issuer key, sends them to the registry, then verifies. */
  async function publishBootstrapRegistry() {
    setBusyAction("publish");
    setMessage("Signing the registry files with the issuer key and sending them to the registry…");
    try {
      if (!bootstrapped || !registryFiles) throw new Error("Prepare the registry files first.");
      await publishWithIssuerKey(bootstrapped.deployment, registryFiles.manifestPath, publicManifest(bootstrapped.deployment));
      await publishWithIssuerKey(bootstrapped.deployment, registryFiles.snapshotPath, bootstrapped.snapshot);
    } catch (error) {
      setMessage(userFacingError(error));
      setBusyAction(undefined);
      return;
    }
    setBusyAction(undefined);
    await verifyBootstrapRegistry();
  }

  async function importDeployment() {
    setBusyAction("import");
    setImportError(undefined);
    setMessage("Validating the exact canonical manifest, live policy, and confirmed chain anchor…");
    try {
      const result = await validatePublicDeploymentImport(importValue);
      const local = await persistPublicDeploymentImport(result);
      setImportedDeployment(local);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: deploymentQueryKeys.all }),
        queryClient.invalidateQueries({ queryKey: deploymentQueryKeys.activeId }),
        queryClient.invalidateQueries({ queryKey: deploymentQueryKeys.active }),
      ]);
      setMessage(`Public deployment ${shortHash(local.deploymentId)} imported and canonically verified. Holder use is ready; issuer control remains unattached.`);
    } catch (error) {
      const detail = userFacingError(error);
      setImportError(detail);
      setMessage(detail);
      requestAnimationFrame(() => importFieldRef.current?.focus());
    } finally {
      setBusyAction(undefined);
    }
  }

  async function attachImportedIssuerControl() {
    setBusyAction("attach");
    setMessage("Proving that the connected signer controls the manifest issuer key…");
    try {
      const selected = importedDeployment ?? requireDeployment(activeDeployment.data);
      const attached = await attachIssuerControl(selected);
      setImportedDeployment(attached);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: deploymentQueryKeys.all }),
        queryClient.invalidateQueries({ queryKey: deploymentQueryKeys.active }),
      ]);
      setMessage("Issuer control attached locally. The public manifest was not changed.");
    } catch (error) {
      setMessage(userFacingError(error));
    } finally {
      setBusyAction(undefined);
    }
  }

  const needsIssuerAttachment = Boolean(activeDeployment.data && (activeDeployment.data.issuerProfileId !== signer.profileId || activeDeployment.data.issuerDerivationIndex === undefined));
  const ticker = nativeTicker();
  const setupSteps: Array<[string, boolean]> = [
    ["Describe the asset", Boolean(configuration || bootstrapped)],
    [`Fund: two ${ticker} coins`, Boolean(bootstrapped || fundingReady)],
    ["Sign the issuance", Boolean(bootstrapped)],
    ["Publish the registry files", bootstrapped?.deployment.publication === "published"],
  ];
  const currentStep = setupSteps.findIndex(([, done]) => !done);
  const fundingBadge = fundingReady ? <Pill tone="good">Ready</Pill> : fundingPending ? <Pill tone="warn">Confirming</Pill> : fundingSyncError ? <Pill tone="danger">Sync error</Pill> : <Pill tone="warn">{fundingPlan.confirmedOutputs} of 2 coins</Pill>;
  return (
    <AppShell section="Issuer — Create" title={bootstrapped ? bootstrapped.deployment.asset.name : "Create a regulated asset"} back={{ to: "/assets", label: "Your assets" }} lede={bootstrapped ? "Issued. Once the issuance confirms, the asset is published to the registry and holders can use it." : "Issue the asset and the verifier that enforces its blacklist. Holders can send it as soon as it is published."}>
      {mode === "choose" && <div className="stack-lg">
        <ol className="index">
          <li><button className="index__row" type="button" onClick={() => setMode("create")}><span className="index-no">01</span><span><span className="index__title">Create a deployment</span><span className="index__text">Issue the asset, an optional reissuance token and the verifier from this wallet.</span></span><ArrowRight className="index__arrow" size={16} aria-hidden="true" /></button></li>
          <li><button className="index__row" type="button" onClick={() => setMode("import")}><span className="index-no">02</span><span><span className="index__title">Import a deployment</span><span className="index__text">Verify public deployment data from the registry, then attach issuer control.</span></span><ArrowRight className="index__arrow" size={16} aria-hidden="true" /></button></li>
        </ol>
        {needsIssuerAttachment && <div className="notice"><strong>{activeDeployment.data!.asset.name}: issuer control not attached.</strong> If this wallet issued it, prove control locally.<div className="button-row notice__actions"><button className="button secondary button--sm" disabled={Boolean(busyAction) || !signer.connected} type="button" aria-busy={busyAction === "attach"} onClick={() => void attachImportedIssuerControl()}>{busyAction === "attach" ? "Proving control…" : !signer.connected ? "Open a wallet first" : "Attach issuer control"}</button></div></div>}
        {message && <p className="notice" role="status" aria-live="polite">{message}</p>}
      </div>}
      {mode === "create" && (
        <div className="split">
          <div className="split__main stack-xl">
            <form className="form-stack" onSubmit={form.handleSubmit(preview)}>
              <SectionHeading label="01" title="Asset" />
              <div className="grid2">
                <div className="field"><label htmlFor="setup-name">Asset name</label><input id="setup-name" className="input" aria-invalid={Boolean(form.formState.errors.name)} aria-describedby={form.formState.errors.name ? "setup-name-error" : undefined} {...form.register("name")} />{form.formState.errors.name && <small id="setup-name-error" className="field-error">{form.formState.errors.name.message}</small>}</div>
                <div className="field"><label htmlFor="setup-ticker">Ticker</label><input id="setup-ticker" className="input" aria-invalid={Boolean(form.formState.errors.ticker)} aria-describedby={form.formState.errors.ticker ? "setup-ticker-error" : undefined} {...form.register("ticker")} />{form.formState.errors.ticker && <small id="setup-ticker-error" className="field-error">{form.formState.errors.ticker.message}</small>}</div>
                <div className="field"><label htmlFor="setup-precision">Precision <span className="field-qualifier">0–8 decimals</span></label><input id="setup-precision" className="input" aria-invalid={Boolean(form.formState.errors.precision)} aria-describedby={form.formState.errors.precision ? "setup-precision-error" : undefined} min={0} max={8} step={1} type="number" {...form.register("precision", { valueAsNumber: true })} />{form.formState.errors.precision && <small id="setup-precision-error" className="field-error">{form.formState.errors.precision.message}</small>}</div>
                <div className="field"><label htmlFor="setup-supply">Initial supply <span className="field-qualifier">display units</span></label><input id="setup-supply" className="input" aria-invalid={Boolean(form.formState.errors.supply)} aria-describedby={form.formState.errors.supply ? "setup-supply-error" : undefined} inputMode="numeric" {...form.register("supply")} />{form.formState.errors.supply && <small id="setup-supply-error" className="field-error">{form.formState.errors.supply.message}</small>}</div>
              </div>
              <fieldset className="choice-group">
                <legend className="field__label">Supply</legend>
                <label className="radio-card"><input type="radio" value="fixed" {...form.register("supplyMode")} /><span><strong>Fixed</strong><small>The reissuance token is destroyed.</small></span></label>
                <label className="radio-card"><input type="radio" value="issuer-managed" {...form.register("supplyMode")} /><span><strong>Issuer managed</strong><small>This wallet keeps the reissuance token.</small></span></label>
              </fieldset>
              <button className="button primary" disabled={Boolean(busyAction) || Boolean(bootstrapped)} type="submit" aria-busy={busyAction === "prepare"}>{bootstrapped ? "Issuance complete" : configuration ? "Prepare again" : "Prepare issuance"}</button>
            </form>
            {configuration && salt && !bootstrapped && (
              <section className="stack-lg" aria-label="Funding and issuance">
                <SectionHeading label="02" title="Fund and sign" aside={fundingBadge} />
                <div className="row row--between">
                  <span className="hint">{fundingReady ? `${confirmedFunding.length} confirmed coins, ${formatUnits(confirmedFundingBalance, 8)} ${ticker}.` : fundingPending ? `${pendingFunding} coin${pendingFunding === 1 ? " is" : "s are"} confirming.` : fundingSyncError ? "The wallet failed to synchronize." : !signer.connected ? "Open a wallet to see its funding." : `Issuance spends two ${ticker} coins; this wallet has ${fundingPlan.confirmedOutputs} confirmed (${formatUnits(confirmedFundingBalance, 8)} ${ticker}).`}</span>
                  <button className="icon-button" disabled={!signer.connected || fundingWallet.isFetching} type="button" aria-label="Refresh funding" onClick={() => void fundingWallet.refetch()}><RefreshCw size={15} aria-hidden="true" /></button>
                </div>
                {signer.profileId && fundingAddress && <FundingSplitDialog network={configuration.network} policyAsset={configuration.policyAsset} profileId={signer.profileId} candidate={splitCandidate} candidateAmount={fundingPlan.splitCandidate?.amount} destination={fundingAddress} snapshotStatuses={(fundingSnapshot?.utxos ?? []).map(({ txid, vout, status }) => ({ txid, vout, status }))} disabled={Boolean(busyAction) || !signer.walletReady || Boolean(fundingSyncError)} refreshFunding={refreshSplitFunding} onNotice={setMessage} />}
                {splitTooSmall && <p className="notice" role="status">Your one coin is too small to split (it needs {formatUnits(5_000n, 8)} {ticker}). {faucetAvailable() ? "Request one more from the faucet." : `Send one more ${ticker} coin to your wallet address.`}</p>}
                {showFundingActions && fundingAddress && <div className="funding-need">
                  <span className="label">{faucetOutputCount === 1 ? "One more coin needed" : `${faucetOutputCount} more coins needed`}</span>
                  <Hash value={fundingAddress} label={`${ticker} address`} start={14} end={10} />
                  {faucetAvailable() ? <FaucetButton address={fundingAddress} onResult={(result) => { setMessage(result.message); if (result.ok) void fundingWallet.refetch(); }} /> : <span className="hint">Send {formatUnits(issuanceFundingMinimum, 8)} {ticker} or more to this address{faucetOutputCount > 1 ? ", in separate payments" : ""}.</span>}
                </div>}
                {fundingSyncError && <p className="field-error">{fundingSyncError}</p>}
                <div className="button-row">
                  <button className="button secondary" disabled={Boolean(busyAction)} type="button" onClick={downloadRecovery}><Download size={16} aria-hidden="true" /> Save recovery file</button>
                  <button className="button primary" disabled={Boolean(busyAction) || !signer.connected || !signer.walletReady || !fundingReady} type="button" onClick={() => setReviewIssuance(true)}>Review issuance <ArrowRight size={16} aria-hidden="true" /></button>
                </div>
                {reviewIssuance && <div className="panel stack-md" aria-label="Issuance review">
                  <dl className="dl dl--review">
                    <div><dt>Asset</dt><dd>{configuration.name} · {configuration.ticker}</dd></div>
                    <div><dt>Issued supply</dt><dd>{configuration.supply} {configuration.ticker} · {displaySupplyToBaseUnits(configuration.supply, configuration.precision).toString()} base units</dd></div>
                    <div><dt>Goes to</dt><dd>Your holder address{configuration.supplyMode === "issuer-managed" ? " + reissuance token to this wallet" : ""}</dd></div>
                    <div><dt>Funding</dt><dd>{fundingPlan.confirmedOutputs} coins · {formatUnits(fundingPlan.confirmedBalance, 8)} {ticker}</dd></div>
                    <div><dt>Network fee</dt><dd>{issuerNetworkFeeLabel()}</dd></div>
                    <div><dt>Network</dt><dd>{networkLabel(configuration.network)}</dd></div>
                  </dl>
                  <div className="button-row"><button className="button secondary" disabled={Boolean(busyAction)} type="button" onClick={() => setReviewIssuance(false)}>Back</button><button className="button primary" disabled={Boolean(busyAction) || Boolean(bootstrapped) || !signer.walletReady || !fundingReady} aria-busy={busyAction === "issue"} type="button" onClick={bootstrap}>{busyAction === "issue" ? "Validating and signing…" : !signer.walletReady ? "Sync wallet before signing" : "Sign and broadcast"}</button></div>
                </div>}
                <TechnicalDetails label="Prepared configuration"><pre className="pre">{canonicalRegistryContent({ deploymentSalt: salt, ...configuration, fundingAddresses: fundingAddress ? [fundingAddress] : [] })}</pre></TechnicalDetails>
              </section>
            )}
            {bootstrapped && <section className="stack-lg" aria-label="Registry publication">
              <SectionHeading label="03" title="Publish the registry files" aside={<Pill tone={bootstrapped.deployment.publication === "published" ? "good" : "warn"}>{publicationLabel(bootstrapped.deployment.publication)}</Pill>} />
              <BootstrapRegistryState network={bootstrapped.deployment.network} txid={bootstrapped.deployment.genesisAnchor.split(":")[0]} assetId={bootstrapped.deployment.regulatedAsset} confirmations={bootstrapped.deployment.confirmations} publication={bootstrapped.deployment.publication} filesReady={Boolean(registryFiles)} busyAction={busyAction === "confirm" || busyAction === "registry" ? busyAction : undefined} onCheckConfirmation={() => void checkBootstrapConfirmation()} onPrepareRegistry={() => void prepareBootstrapRegistry()} />
              {registryFiles && bootstrapped.deployment.publication !== "published" && <div className="stack-lg">
                <p className="hint">The registry service checks the issuer's signature and the chain, then stores the deployment manifest and its first policy, where wallets read them.</p>
                <div className="button-row"><button className="button primary" disabled={Boolean(busyAction)} aria-busy={busyAction === "publish" || busyAction === "verify"} type="button" onClick={() => void publishBootstrapRegistry()}><ShieldCheck size={15} aria-hidden="true" /> {busyAction === "publish" ? "Publishing…" : busyAction === "verify" ? "Verifying…" : "Publish to the registry"}</button></div>
                <TechnicalDetails label="Publish by hand">
                  <div className="stack-lg">
                    <div className="registry-file"><span className="label">Deployment manifest</span><RegistryPathRow label="Deployment manifest" path={registryFiles.manifestPath} onNotice={(notice) => setMessage(notice.message)} actions={<><button className="button secondary button--sm" type="button" onClick={() => void copyBootstrapRegistryFile("manifest")}><ClipboardCopy size={14} aria-hidden="true" /> Copy JSON</button><button className="button secondary button--sm" type="button" onClick={downloadBootstrapManifest}><Download size={14} aria-hidden="true" /> Download</button></>} /></div>
                    <div className="registry-file"><span className="label">Initial policy (D4)</span><RegistryPathRow label="Initial D4 policy" path={registryFiles.snapshotPath} onNotice={(notice) => setMessage(notice.message)} actions={<><button className="button secondary button--sm" type="button" onClick={() => void copyBootstrapRegistryFile("snapshot")}><ClipboardCopy size={14} aria-hidden="true" /> Copy JSON</button><button className="button secondary button--sm" type="button" onClick={downloadBootstrapSnapshot}><Download size={14} aria-hidden="true" /> Download</button></>} /></div>
                    <RegistryPublishNote deployment />
                    <div className="button-row"><button className="button secondary" disabled={Boolean(busyAction)} aria-busy={busyAction === "verify"} type="button" onClick={verifyBootstrapRegistry}><ShieldCheck size={15} aria-hidden="true" /> {busyAction === "verify" ? "Verifying…" : "Verify and complete publication"}</button></div>
                  </div>
                </TechnicalDetails>
              </div>}
            </section>}
            {bootstrapped?.deployment.publication === "published" && <div className="notice notice--ok" role="status"><strong>{bootstrapped.deployment.asset.name} is live.</strong> Published to the registry; holders can add and send it. <Link className="text-link" to="/asset/$deploymentId" params={{ deploymentId: bootstrapped.deployment.deploymentId }}>Open the asset</Link></div>}
            {message && bootstrapped?.deployment.publication !== "published" && <p className="notice" role="status">{message}</p>}
          </div>
          <aside className="split__aside sticky stack-lg">
            <span className="label label--mark">Steps</span>
            <ol className="steps-list steps-list--compact">{setupSteps.map(([label, done], index) => <li key={label} data-state={done ? "done" : index === currentStep ? "active" : "todo"}><span className="index-no">{done ? "✓" : String(index + 1).padStart(2, "0")}</span><span>{label}</span></li>)}</ol>
            <p className="hint">Every deployment starts with a depth-4 verifier; governance grows it when the blacklist fills.</p>
          </aside>
        </div>
      )}
      {mode === "import" && <div className="split">
        <div className="split__main stack-lg">
          <div className="field"><label htmlFor="setup-import-source">Manifest JSON, deployment ID or URL</label><textarea id="setup-import-source" className="textarea" ref={importFieldRef} aria-invalid={Boolean(importError)} aria-describedby={importError ? "setup-import-error" : "setup-import-help"} rows={10} value={importValue} onChange={(event) => { setImportValue(event.target.value); setImportError(undefined); }} />{importError ? <small id="setup-import-error" className="field-error">{importError}</small> : <small id="setup-import-help" className="hint">It must match the registry's published bytes.</small>}</div>
          <div className="button-row"><button className="button primary" disabled={Boolean(busyAction) || !importValue.trim()} aria-busy={busyAction === "import"} type="button" onClick={importDeployment}><ShieldCheck size={16} aria-hidden="true" /> {busyAction === "import" ? "Verifying…" : "Import deployment"}</button></div>
          {importedDeployment && <div className="notice notice--ok"><strong>Imported.</strong> {importedDeployment.issuerProfileId === signer.profileId && importedDeployment.issuerDerivationIndex !== undefined ? "Issuer control is attached to this wallet." : "No issuer control is attached to this wallet."}{(importedDeployment.issuerProfileId !== signer.profileId || importedDeployment.issuerDerivationIndex === undefined) && <div className="button-row notice__actions"><button className="button secondary button--sm" disabled={Boolean(busyAction) || !signer.connected} aria-busy={busyAction === "attach"} type="button" onClick={() => void attachImportedIssuerControl()}>{busyAction === "attach" ? "Proving control…" : !signer.connected ? "Open a wallet first" : "Attach issuer control"}</button></div>}</div>}
          {message && <p className="notice" role="status" aria-live="polite">{message}</p>}
        </div>
        <aside className="split__aside sticky stack-lg">
          <span className="label label--mark">Role-neutral</span>
          <p className="hint">Holding needs only public data. Policy updates and reissuance stay locked until this wallet proves the issuer key.</p>
        </aside>
      </div>}
    </AppShell>
  );
}

export function AdminReissue() {
  const deployment = useActiveDeployment();
  const signerState = useSyncExternalStore(subscribeSigner, signerSnapshot, signerSnapshot);
  const { anchor, policy } = useLivePolicy(deployment.data);
  const queryClient = useQueryClient();
  const [review, setReview] = useState<ReissueForm>();
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [reissuePhase, setReissuePhase] = useState<"validating" | "broadcasting">();
  const form = useForm<ReissueForm>({ resolver: zodResolver(reissueSchema) });
  const receiptKey = operationReceiptQueryKey(deployment.data?.deploymentId, "reissuance", signerState.profileId);
  const receiptQuery = useQuery({
    queryKey: receiptKey,
    enabled: Boolean(deployment.data && signerState.connected && signerState.profileId),
    queryFn: async () => (await loadOperationReceipt(deployment.data!.deploymentId, "reissuance", signerState.profileId!)) ?? null,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const receipt = receiptQuery.data ?? undefined;
  const broadcastInFlight = useRef(false);
  const activeDeploymentId = useRef(deployment.data?.deploymentId);
  activeDeploymentId.current = deployment.data?.deploymentId;

  useEffect(() => {
    setReview(undefined);
    setMessage(undefined);
    form.reset({ amount: "" });
  }, [deployment.data?.deploymentId, form, signerState.profileId]);

  useEffect(() => {
    const key = `reissuance:${deployment.data?.deploymentId ?? "none"}:${signerState.profileId ?? "locked"}`;
    setSignerOperationPending(key, Boolean(review || busy));
    return () => setSignerOperationPending(key, false);
  }, [busy, deployment.data?.deploymentId, review, signerState.profileId]);

  async function authorize() {
    if (!tryBeginOperation(broadcastInFlight, receipt)) return;
    setBusy(true);
    setReissuePhase("validating");
    setMessage("Refreshing the live anchor, wallet funds, and reissuance token…");
    try {
      const selected = requirePublishedDeployment(deployment.data);
      if (selected.supplyMode !== "issuer-managed") throw new Error("This deployment has fixed supply.");
      if (!anchor.data || !policy.data) throw new Error("Resolve the live anchor and policy first.");
      if (!review) throw new Error("Review the reissuance first.");
      const esplora = esploraUrlForDeployment(selected);
      await requireFreshAnchor(selected, anchor.data.live, esplora);
      const signer = signerSnapshot();
      if (!signer.connected || !signer.profileId) throw new Error("Open the issuer's wallet first.");
      if (selected.issuerDerivationIndex === undefined || selected.issuerProfileId !== signer.profileId) {
        throw new Error("This wallet is not attached as the issuer. Attach issuer control in Setup first.");
      }
      const [wallet, verifierUtxo, recipient] = await Promise.all([
        synchronizeWallet({ profileId: signer.profileId, network: selected.network }),
        liveAnchorUtxo(selected, anchor.data.live.txid),
        ensureSignerHolderAddress(selected, signer.profileId),
      ]);
      const fees = selectSpendableUtxos(wallet, selected.policyAsset, "wallet");
      const tokenUtxo = selectSpendableUtxos(wallet, selected.reissuanceToken!, "wallet")[0];
      if (!tokenUtxo) throw new Error("This wallet has no confirmed reissuance token.");
      await requireFreshAnchor(selected, anchor.data.live, esplora);
      const result = await reissue({
        deployment: publicManifest(selected),
        currentPolicy: policy.data,
        verifierUtxo,
        tokenUtxo,
        feeUtxos: fees,
        recipientAddress: recipient.confidentialAddress,
        amount: review.amount,
        fee: issuerNetworkFee.toString(),
        issuerDerivationIndex: selected.issuerDerivationIndex,
      });
      if (signerSnapshot().profileId !== signer.profileId) {
        throw new Error("The active wallet changed before broadcast. Review the reissuance again.");
      }
      if (activeDeploymentId.current !== selected.deploymentId) {
        throw new Error("The active deployment changed before broadcast. Review the reissuance again.");
      }
      setReissuePhase("broadcasting");
      const broadcastTxid = await broadcastTransaction(selected, result.transaction);
      if (broadcastTxid !== result.txid) throw new Error("Esplora returned a different transaction ID.");
      const terminalReceipt = createOperationReceipt({
        deployment: selected,
        operation: "reissuance",
        txid: result.txid,
        amount: review.amount,
        signerProfileId: signer.profileId,
      });
      // Enter the terminal in-memory state before durable persistence. A local
      // storage failure must never re-enable the just-broadcast action.
      queryClient.setQueryData(receiptKey, terminalReceipt);
      let receiptWarning: string | undefined;
      try {
        await saveOperationReceipt(terminalReceipt);
      } catch (error) {
        receiptWarning = ` The receipt could not be saved for reload: ${userFacingError(error)}`;
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: walletSyncQueryKeys.wallet(signer.profileId, selected.network) }),
        queryClient.invalidateQueries({ queryKey: ["anchor", selected.deploymentId] }),
        queryClient.invalidateQueries({ queryKey: ["policy", selected.deploymentId] }),
        queryClient.invalidateQueries({ queryKey: ["issuances", selected.deploymentId] }),
        queryClient.invalidateQueries({ queryKey: ["asset-issued", selected.regulatedAsset] }),
        queryClient.invalidateQueries({ queryKey: ["policy-timeline", selected.deploymentId] }),
        queryClient.invalidateQueries({ queryKey: deploymentQueryKeys.all }),
        queryClient.invalidateQueries({ queryKey: deploymentQueryKeys.active }),
      ]);
      setMessage(`Reissuance broadcast. The wallet updates within a few seconds.${receiptWarning ?? ""}`);
    } catch (error) {
      setMessage(userFacingError(error));
    } finally {
      finishOperation(broadcastInFlight);
      setBusy(false);
      setReissuePhase(undefined);
    }
  }

  async function startNewReissuance() {
    const selected = requireDeployment(deployment.data);
    if (!signerState.profileId) throw new Error("Open the wallet that made this reissuance.");
    await dismissOperationReceipt(selected.deploymentId, "reissuance", signerState.profileId);
    queryClient.setQueryData(receiptKey, null);
    setReview(undefined);
    setMessage(undefined);
    form.reset({ amount: "" });
  }

  const selected = deployment.data;
  return (
    <AppShell section={selected ? `${selected.asset.ticker} — Supply` : "Supply"} title={receipt ? "Reissuance sent" : review ? "Review the reissuance" : "Supply"} back={selected ? { to: `/asset/${selected.deploymentId}`, label: selected.asset.name } : { to: "/assets", label: "Your assets" }} lede="Issued amounts are public on chain. Mint more while this wallet holds the reissuance token.">
      {!selected ? <div className="notice">No deployment selected. <Link className="text-link" to="/assets">Open it from Your assets</Link>.</div>
        : selected.publication !== "published" ? <div className="notice">Reissuance starts once the registry files are published. <Link className="text-link" to="/assets">Finish its setup</Link></div>
        : <div className="stack-xl"><SupplySummary deployment={selected} />{selected.supplyMode !== "issuer-managed" ? <div className="notice">{selected.asset.name} has a fixed supply: the reissuance token was destroyed at issuance, so nobody can mint more.</div>
        : <div className="split">
          <div className="split__main stack-lg">
            {receipt ? <OperationReceiptPanel receipt={receipt} network={selected.network} amountLabel={`${receipt.amount} ${receipt.ticker} base units`} resetLabel="Start a new reissuance" tone="issuer" onReset={() => void startNewReissuance()} />
              : !review ? <form className="form-stack" onSubmit={form.handleSubmit(setReview)}>
                <div className="field"><label htmlFor="reissue-amount">New units <span className="field-qualifier">base units</span></label><input id="reissue-amount" className="input input--mono" aria-invalid={Boolean(form.formState.errors.amount)} aria-describedby={form.formState.errors.amount ? "reissue-amount-error" : "reissue-amount-help"} inputMode="numeric" {...form.register("amount")} />{form.formState.errors.amount ? <small id="reissue-amount-error" className="field-error">{form.formState.errors.amount.message}</small> : <small id="reissue-amount-help" className="hint">{selected.asset.ticker} has {selected.asset.precision} decimals; enter the amount in base units, at most 2100000000000000 per reissuance.</small>}</div>
                <button className="button primary" type="submit">Review reissuance <ArrowRight size={16} aria-hidden="true" /></button>
              </form>
              : <div className="stack-md">
                <dl className="dl dl--review">
                  <div><dt>New units</dt><dd>{review.amount} base units · {formatUnits(review.amount, selected.asset.precision)} {selected.asset.ticker}</dd></div>
                  <div><dt>Goes to</dt><dd>Your holder address</dd></div>
                  <div><dt>Verifier</dt><dd>Same script, governance spend</dd></div>
                  <div><dt>Network fee</dt><dd>{issuerNetworkFeeLabel()}</dd></div>
                </dl>
                <p className="hint">Signing broadcasts a reissuance that creates new regulated units.</p>
                <div className="button-row"><button className="button secondary" disabled={busy} type="button" onClick={() => setReview(undefined)}>Edit</button><button className="button primary" aria-busy={busy} disabled={busy || receiptQuery.isPending || !signerState.walletReady} type="button" onClick={authorize}>{reissuePhase === "validating" ? "Validating…" : reissuePhase === "broadcasting" ? "Signing and broadcasting…" : !signerState.walletReady ? "Sync wallet before signing" : "Sign and broadcast"} <ArrowRight size={16} aria-hidden="true" /></button></div>
              </div>}
            {message && <p className="notice" role="status" aria-live="polite">{message}</p>}
          </div>
          <aside className="split__aside sticky stack-lg">
            <span className="label label--mark">Issuer authority</span>
            <ul className="checks">
              <li><span>Issuer control</span>{selected.issuerProfileId === signerState.profileId && selected.issuerDerivationIndex !== undefined ? <Pill tone="good">Attached</Pill> : <Pill tone="danger">Not attached</Pill>}</li>
              <li><span>Live anchor</span>{anchor.data ? <Pill tone="good">{anchor.data.live.confirmations} conf.</Pill> : anchor.error ? <Pill tone="danger">Failed</Pill> : <Pill tone="warn">Checking</Pill>}</li>
            </ul>
            <TechnicalDetails label="What the signer checks"><ul className="bullets"><li>A fresh winning anchor</li><li>The reissuance token returns to this wallet</li><li>The same verifier script</li><li>New supply goes only to a holder covenant</li></ul></TechnicalDetails>
          </aside>
        </div>}<SupplyHistory deployment={selected} /></div>}
    </AppShell>
  );
}
