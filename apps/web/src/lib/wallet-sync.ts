import { z } from "zod";

import {
  WALLET_KEY,
  deriveHolderAddress,
  deriveWalletAddress,
  inspectUtxos,
  markSignerWalletReady,
  signerSessionRevision,
  signerSnapshot,
  validateRecipientAddress,
  type DerivedHolderAddress,
  type InspectedUtxo,
  type SignerNetwork,
  type Utxo,
} from "./damp-signer";
import { HASH, SCRIPT, publicManifest, type Deployment } from "./domain";
import { getWalletSyncRecord, listDeployments, putWalletSyncRecord } from "./store";
import { hexToBytes, sha256Hex } from "./bytes";
import { esploraOutspendSchema } from "./esplora-client";
import { esploraUrlForDeployment } from "./esplora";
import { networkSchema } from "./runtime-config";

/**
 * The wallet reads a fixed, small set of scripts from the chain's Esplora API: the wallet's one
 * key (m/86'/1'/0'/0/0) and this wallet's holder covenant in each imported deployment. No address
 * discovery: the signer pays every wallet output (change, splits) to that one key.
 */
export const walletSyncVersion = 5 as const;
const maxUtxosPerScript = 1_000;
const maxHolderScripts = 50;
const maxHistory = 200;
const maxJsonResponseBytes = 2_000_000;
const maxTransactionHexBytes = 2_000_000;
const fetchConcurrency = 6;

const OUTPOINT = (txid: string, vout: number) => `${txid}:${vout}`;
const AMOUNT = /^(0|[1-9][0-9]*)$/;
const TRANSACTION_HEX = /^(?:[0-9a-f]{2})+$/;

const walletAddressSchema = z.object({
  confidentialAddress: z.string().min(20),
  scriptPubkey: z.string().regex(SCRIPT),
}).strict();

const holderScriptSchema = z.object({
  deploymentId: z.string().regex(HASH),
  derivationIndex: z.number().int().min(0).max(0x7fff_ffff),
  ownerPublicKey: z.string().regex(HASH),
  confidentialAddress: z.string().min(20),
  scriptPubkey: z.string().regex(SCRIPT),
}).strict();
export type HolderScript = z.infer<typeof holderScriptSchema>;

const syncedUtxoBaseSchema = z.object({
  txid: z.string().regex(HASH),
  vout: z.number().int().nonnegative(),
  transaction: z.string().regex(TRANSACTION_HEX).max(maxTransactionHexBytes),
  status: z.enum(["confirmed", "unconfirmed", "spent", "orphaned"]),
  blockHeight: z.number().int().nonnegative().optional(),
  blockHash: z.string().regex(HASH).optional(),
  spentBy: z.string().regex(HASH).optional(),
  assetId: z.string().regex(HASH),
  amount: z.string().regex(AMOUNT),
  scriptPubkey: z.string().regex(SCRIPT),
  assetConfidential: z.boolean(),
  valueConfidential: z.boolean(),
});

export const walletSyncUtxoSchema = z.discriminatedUnion("source", [
  syncedUtxoBaseSchema.extend({
    source: z.literal("wallet"),
    walletKey: z.object({ branch: z.literal(0), index: z.literal(0) }).strict(),
  }).strict(),
  syncedUtxoBaseSchema.extend({
    source: z.literal("holder"),
    deploymentId: z.string().regex(HASH),
    holderKey: z.object({
      derivationIndex: z.number().int().min(0).max(0x7fff_ffff),
      ownerPublicKey: z.string().regex(HASH),
    }).strict(),
  }).strict(),
]);
export type WalletSyncUtxo = z.infer<typeof walletSyncUtxoSchema>;

export const walletSyncSnapshotSchema = z.object({
  version: z.literal(walletSyncVersion),
  profileId: z.string().regex(/^wharfedale\/[0-9a-f]{64}:[0-9a-f]{64}$/),
  network: networkSchema,
  tipHeight: z.number().int().nonnegative(),
  syncedAt: z.string().datetime(),
  walletAddress: walletAddressSchema,
  holders: z.array(holderScriptSchema).max(maxHolderScripts),
  utxos: z.array(walletSyncUtxoSchema).max(10_000),
}).strict();
export type WalletSyncSnapshot = z.infer<typeof walletSyncSnapshotSchema>;

const listedUtxoSchema = z.object({
  txid: z.string().regex(HASH),
  vout: z.number().int().nonnegative(),
  status: z.object({
    confirmed: z.boolean(),
    block_height: z.number().int().nonnegative().optional(),
    block_hash: z.string().regex(HASH).optional(),
  }),
});
type ListedUtxo = z.infer<typeof listedUtxoSchema>;

export type OutspendResult = { exists: boolean; spent: boolean; txid?: string };

export type WalletSyncDependencies = {
  inspect: (utxos: Utxo[]) => Promise<InspectedUtxo[]>;
  now: () => string;
};

const defaultDependencies: WalletSyncDependencies = {
  inspect: inspectUtxos,
  now: () => new Date().toISOString(),
};

// Transactions never change: their bytes are kept for the tab's lifetime (bounded).
const transactionCache = new Map<string, string>();
// Deriving a holder covenant compiles its program: once per wallet and deployment.
const holderCache = new Map<string, DerivedHolderAddress>();

export function walletSyncStorageKey(profileId: string, network: SignerNetwork) {
  return `${walletSyncVersion}:${profileId}:${network}`;
}

export async function loadWalletSyncSnapshot(profileId: string, network: SignerNetwork) {
  const stored = await getWalletSyncRecord<unknown>(walletSyncStorageKey(profileId, network));
  const parsed = walletSyncSnapshotSchema.safeParse(stored);
  return parsed.success && parsed.data.profileId === profileId && parsed.data.network === network
    ? parsed.data
    : undefined;
}

export async function saveWalletSyncSnapshot(snapshot: WalletSyncSnapshot) {
  const parsed = walletSyncSnapshotSchema.parse(snapshot);
  await putWalletSyncRecord(walletSyncStorageKey(parsed.profileId, parsed.network), parsed);
  return parsed;
}

/**
 * One synchronization: `/scripthash/<hash>/utxo` for each script, `/tx/<txid>/hex` for outputs
 * not seen before (their amounts are unblinded once), and `/tx/<txid>/outspend/<vout>` for
 * outputs that left the listing (spent, also in the mempool, or dropped).
 */
export async function discoverWalletSnapshot(input: {
  profileId: string;
  network: SignerNetwork;
  esploraUrl: string;
  walletAddress: z.infer<typeof walletAddressSchema>;
  holders: HolderScript[];
  previous?: WalletSyncSnapshot;
  signal?: AbortSignal;
  request?: typeof fetch;
  dependencies?: Partial<WalletSyncDependencies>;
}): Promise<WalletSyncSnapshot> {
  const base = input.esploraUrl.replace(/\/$/, "");
  const request = input.request ?? fetch;
  const dependencies = { ...defaultDependencies, ...input.dependencies };
  const get = (path: string, accept: string) => request(`${base}${path}`, { cache: "no-store", headers: { Accept: accept }, signal: input.signal });
  const walletAddress = walletAddressSchema.parse(input.walletAddress);
  const holders = z.array(holderScriptSchema).max(maxHolderScripts).parse(input.holders);
  const previous = input.previous && walletSyncSnapshotSchema.parse(input.previous);

  type Owner = { source: "wallet" } | { source: "holder"; holder: HolderScript };
  const scripts: Array<{ scriptPubkey: string; owner: Owner }> = [
    { scriptPubkey: walletAddress.scriptPubkey, owner: { source: "wallet" } },
    ...holders.map((holder) => ({ scriptPubkey: holder.scriptPubkey, owner: { source: "holder", holder } as Owner })),
  ];
  const listings = await mapConcurrent(scripts, fetchConcurrency, async ({ scriptPubkey }) => {
    const response = await get(`/scripthash/${await esploraScriptHash(scriptPubkey)}/utxo`, "application/json");
    if (!response.ok) throw new Error(`Esplora UTXO listing failed (${response.status}).`);
    return z.array(listedUtxoSchema).max(maxUtxosPerScript).parse(await readJson(response));
  });

  const listed = new Map<string, { utxo: ListedUtxo; scriptPubkey: string; owner: Owner }>();
  scripts.forEach((script, index) => {
    for (const utxo of listings[index]!) {
      const key = OUTPOINT(utxo.txid, utxo.vout);
      if (listed.has(key)) throw new Error(`Esplora listed ${key} under two wallet scripts.`);
      listed.set(key, { utxo, ...script });
    }
  });

  // Amounts of outputs already known are reused; only new outputs are fetched and unblinded.
  const known = new Map((previous?.utxos ?? []).map((utxo) => [OUTPOINT(utxo.txid, utxo.vout), utxo]));
  const fresh = [...listed.entries()].filter(([key, { scriptPubkey }]) => known.get(key)?.scriptPubkey !== scriptPubkey);
  const freshTxids = [...new Set(fresh.map(([, { utxo }]) => utxo.txid))];
  await mapConcurrent(freshTxids, fetchConcurrency, async (txid) => {
    if (transactionCache.has(txid)) return;
    const response = await get(`/tx/${txid}/hex`, "text/plain");
    if (!response.ok) throw new Error(`Esplora transaction fetch failed (${response.status}).`);
    const hex = (await readText(response, maxTransactionHexBytes)).trim();
    if (!TRANSACTION_HEX.test(hex)) throw new Error("Esplora returned invalid transaction bytes.");
    if (transactionCache.size > 500) transactionCache.delete(transactionCache.keys().next().value!);
    transactionCache.set(txid, hex);
  });
  const locator = (owner: Owner) => owner.source === "wallet"
    ? { walletKey: { ...WALLET_KEY } }
    : { holderKey: { derivationIndex: owner.holder.derivationIndex, ownerPublicKey: owner.holder.ownerPublicKey } };
  const inspected = fresh.length
    ? await dependencies.inspect(fresh.map(([, { utxo, owner }]) => ({
      txid: utxo.txid,
      vout: utxo.vout,
      transaction: transactionCache.get(utxo.txid)!,
      spendable: utxo.status.confirmed,
      ...locator(owner),
    })))
    : [];
  const inspections = new Map(inspected.map((value) => [OUTPOINT(value.txid, value.vout), value]));
  if (inspections.size !== fresh.length) throw new Error("The signer did not inspect every wallet output.");

  const current = [...listed.entries()].map(([key, { utxo, scriptPubkey, owner }]): WalletSyncUtxo => {
    const before = known.get(key);
    const reused = before?.scriptPubkey === scriptPubkey ? before : undefined;
    const inspection = reused ?? inspections.get(key);
    if (!inspection) throw new Error(`The signer omitted ${key}.`);
    if (inspection.scriptPubkey !== scriptPubkey) throw new Error(`The signer inspected ${key} under another script.`);
    const common = {
      txid: utxo.txid,
      vout: utxo.vout,
      transaction: reused?.transaction ?? transactionCache.get(utxo.txid)!,
      status: utxo.status.confirmed ? "confirmed" as const : "unconfirmed" as const,
      blockHeight: utxo.status.block_height,
      blockHash: utxo.status.block_hash,
      assetId: inspection.assetId,
      amount: inspection.amount,
      scriptPubkey,
      assetConfidential: inspection.assetConfidential,
      valueConfidential: inspection.valueConfidential,
    };
    return walletSyncUtxoSchema.parse(owner.source === "wallet"
      ? { ...common, source: "wallet", walletKey: { ...WALLET_KEY } }
      : { ...common, source: "holder", deploymentId: owner.holder.deploymentId, holderKey: { derivationIndex: owner.holder.derivationIndex, ownerPublicKey: owner.holder.ownerPublicKey } });
  });

  // An output that left the listing was spent (perhaps only in the mempool) or dropped.
  const trackedScripts = new Set(scripts.map((script) => script.scriptPubkey));
  const missing = (previous?.utxos ?? []).filter((utxo) =>
    !listed.has(OUTPOINT(utxo.txid, utxo.vout))
    && (utxo.status === "confirmed" || utxo.status === "unconfirmed")
    && trackedScripts.has(utxo.scriptPubkey)
  );
  const reconciled = await mapConcurrent(missing, fetchConcurrency, async (utxo): Promise<WalletSyncUtxo> => {
    const outspend = await fetchOutspend(get, utxo.txid, utxo.vout);
    if (!outspend.exists) return { ...utxo, status: "orphaned", blockHeight: undefined, blockHash: undefined, spentBy: undefined };
    if (!outspend.spent || !outspend.txid) {
      // Not listed yet not spent: an indexing race. Keep the last known state.
      return utxo;
    }
    return { ...utxo, status: "spent", spentBy: outspend.txid };
  });
  const historical = (previous?.utxos ?? [])
    .filter((utxo) => !listed.has(OUTPOINT(utxo.txid, utxo.vout)) && (utxo.status === "spent" || utxo.status === "orphaned"))
    .slice(-maxHistory);

  const tip = await get("/blocks/tip/height", "text/plain");
  if (!tip.ok) throw new Error(`Esplora tip fetch failed (${tip.status}).`);
  const tipHeight = Number((await readText(tip, 32)).trim());
  if (!Number.isSafeInteger(tipHeight) || tipHeight < 0) throw new Error("Esplora returned an invalid chain height.");

  const byOutpoint = new Map<string, WalletSyncUtxo>();
  for (const utxo of [...historical, ...reconciled, ...current]) byOutpoint.set(OUTPOINT(utxo.txid, utxo.vout), utxo);
  return walletSyncSnapshotSchema.parse({
    version: walletSyncVersion,
    profileId: input.profileId,
    network: input.network,
    tipHeight,
    syncedAt: dependencies.now(),
    walletAddress,
    holders,
    utxos: [...byOutpoint.values()].sort(compareUtxos),
  });
}

/** The holder covenant scripts of this wallet in every imported deployment of the network. */
async function holderScripts(profileId: string, network: SignerNetwork) {
  const deployments = (await listDeployments()).filter((deployment) => deployment.network === network);
  const holders: HolderScript[] = [];
  for (const deployment of deployments.slice(0, maxHolderScripts)) {
    let derived: DerivedHolderAddress;
    try {
      derived = await ensureSignerHolderAddress(deployment, profileId);
    } catch (error) {
      // One unusable deployment record must not stop the wallet; its covenant is simply not read.
      if (/active wallet changed/.test(String(error))) throw error;
      console.warn(`Skipping the holder covenant of ${deployment.deploymentId}:`, error);
      continue;
    }
    holders.push({
      deploymentId: deployment.deploymentId,
      derivationIndex: derived.derivationIndex,
      ownerPublicKey: derived.ownerPublicKey,
      confidentialAddress: derived.confidentialAddress,
      scriptPubkey: derived.scriptPubkey,
    });
  }
  return holders.sort((left, right) => left.deploymentId.localeCompare(right.deploymentId));
}

/** Synchronizes the active wallet and saves the snapshot; the first success marks it ready to sign. */
export async function synchronizeWallet(input: {
  profileId: string;
  network: SignerNetwork;
  signal?: AbortSignal;
  request?: typeof fetch;
  dependencies?: Partial<WalletSyncDependencies>;
}) {
  const revision = requireSignerIdentity(input.profileId, input.network);
  const [walletAddress, holders, previous] = await Promise.all([
    deriveWalletAddress(input.network),
    holderScripts(input.profileId, input.network),
    loadWalletSyncSnapshot(input.profileId, input.network),
  ]);
  const snapshot = await discoverWalletSnapshot({
    ...input,
    esploraUrl: esploraUrlForDeployment({ network: input.network }),
    walletAddress: { confidentialAddress: walletAddress.confidentialAddress, scriptPubkey: walletAddress.scriptPubkey },
    holders,
    previous,
  });
  requireSignerIdentity(input.profileId, input.network, revision);
  const saved = await saveWalletSyncSnapshot(snapshot);
  requireSignerIdentity(input.profileId, input.network, revision);
  markSignerWalletReady(input.profileId, input.network);
  return saved;
}

export type AssetBalance = {
  assetId: string;
  confirmed: bigint;
  pending: bigint;
  confirmedUtxos: number;
  pendingUtxos: number;
};

export function assetBalances(snapshot: WalletSyncSnapshot | undefined): AssetBalance[] {
  const balances = new Map<string, AssetBalance>();
  for (const utxo of snapshot?.utxos ?? []) {
    if (utxo.status !== "confirmed" && utxo.status !== "unconfirmed") continue;
    const balance = balances.get(utxo.assetId) ?? { assetId: utxo.assetId, confirmed: 0n, pending: 0n, confirmedUtxos: 0, pendingUtxos: 0 };
    if (utxo.status === "confirmed") {
      balance.confirmed += BigInt(utxo.amount);
      balance.confirmedUtxos += 1;
    } else {
      balance.pending += BigInt(utxo.amount);
      balance.pendingUtxos += 1;
    }
    balances.set(utxo.assetId, balance);
  }
  return [...balances.values()].sort((left, right) => left.assetId.localeCompare(right.assetId));
}

export function selectSpendableUtxos(
  snapshot: WalletSyncSnapshot,
  assetId: string,
  source?: WalletSyncUtxo["source"],
): Utxo[] {
  return snapshot.utxos
    .filter((utxo) => utxo.status === "confirmed" && utxo.assetId === assetId && (!source || utxo.source === source))
    .sort(compareUtxos)
    .map((utxo): Utxo => ({
      txid: utxo.txid,
      vout: utxo.vout,
      transaction: utxo.transaction,
      spendable: true,
      ...(utxo.source === "wallet" ? { walletKey: utxo.walletKey } : { holderKey: utxo.holderKey }),
    }));
}

export type FeeFundingState = "loading" | "ready" | "pending" | "unfunded" | "error";

export function feeFundingState(input: {
  snapshot?: WalletSyncSnapshot;
  assetId: string;
  minimum?: bigint;
  syncError?: string;
}): FeeFundingState {
  if (input.syncError) return "error";
  if (!input.snapshot) return "loading";
  const minimum = input.minimum ?? 1n;
  const wallet = input.snapshot.utxos.filter((utxo) => utxo.source === "wallet" && utxo.assetId === input.assetId);
  if (wallet.some((utxo) => utxo.status === "confirmed" && BigInt(utxo.amount) >= minimum)) return "ready";
  if (wallet.some((utxo) => utxo.status === "unconfirmed" && BigInt(utxo.amount) >= minimum)) return "pending";
  return "unfunded";
}

export type IssuanceFundingPlan = {
  confirmedOutputs: number;
  pendingOutputs: number;
  confirmedBalance: bigint;
  pendingBalance: bigint;
  ready: boolean;
  projectedReady: boolean;
  faucetOutputs: number;
  splitOffer: boolean;
  splitCandidate?: Pick<WalletSyncUtxo, "txid" | "vout" | "amount">;
};

export const SPLIT_FUNDING_MINIMUM = 5_000n;

/**
 * Summarizes the exact funding shape required by bootstrap. Issuance consumes
 * two distinct native-asset inputs, so a single large output is not sufficient. A
 * pending output is included only when deciding whether another faucet request
 * would be redundant; it never makes the signer-ready state true.
 */
export function issuanceFundingPlan(input: {
  snapshot?: WalletSyncSnapshot;
  assetId: string;
  requiredOutputs?: number;
  requiredAmount?: bigint;
}): IssuanceFundingPlan {
  const requiredOutputs = input.requiredOutputs ?? 2;
  const requiredAmount = input.requiredAmount ?? 2_000n;
  if (!Number.isSafeInteger(requiredOutputs) || requiredOutputs < 1) {
    throw new Error("Issuance requires at least one funding output.");
  }
  if (requiredAmount < 0n) throw new Error("Issuance funding amount cannot be negative.");

  const funding = (input.snapshot?.utxos ?? []).filter((utxo) =>
    utxo.source === "wallet" && utxo.assetId === input.assetId
  );
  const confirmed = funding.filter((utxo) => utxo.status === "confirmed");
  const pending = funding.filter((utxo) => utxo.status === "unconfirmed");
  const confirmedBalance = confirmed.reduce((total, utxo) => total + BigInt(utxo.amount), 0n);
  const pendingBalance = pending.reduce((total, utxo) => total + BigInt(utxo.amount), 0n);
  const ready = confirmed.length >= requiredOutputs && confirmedBalance >= requiredAmount;
  const projectedOutputs = confirmed.length + pending.length;
  const projectedBalance = confirmedBalance + pendingBalance;
  const projectedReady = projectedOutputs >= requiredOutputs && projectedBalance >= requiredAmount;
  const faucetOutputs = projectedReady
    ? 0
    : Math.max(
      Math.max(0, requiredOutputs - projectedOutputs),
      projectedBalance < requiredAmount ? 1 : 0,
    );
  const splitOffer = confirmed.length === 1
    && pending.length === 0
    && BigInt(confirmed[0].amount) >= SPLIT_FUNDING_MINIMUM;
  const splitCandidate = splitOffer
    ? { txid: confirmed[0].txid, vout: confirmed[0].vout, amount: confirmed[0].amount }
    : undefined;

  return {
    confirmedOutputs: confirmed.length,
    pendingOutputs: pending.length,
    confirmedBalance,
    pendingBalance,
    ready,
    projectedReady,
    faucetOutputs,
    splitOffer,
    splitCandidate,
  };
}

export async function ensureSignerHolderAddress(deployment: Deployment, profileId: string) {
  const revision = requireSignerIdentity(profileId, deployment.network);
  const key = `${profileId}:${deployment.deploymentId}`;
  let derived = holderCache.get(key);
  if (!derived) {
    derived = await deriveHolderAddress(publicManifest(deployment));
    const owner = await validateRecipientAddress(publicManifest(deployment), derived.confidentialAddress);
    if (owner !== derived.ownerPublicKey) throw new Error("Derived holder address owner mismatch.");
  }
  requireSignerIdentity(profileId, deployment.network, revision);
  holderCache.set(key, derived);
  return derived;
}

function requireSignerIdentity(
  profileId: string,
  network: SignerNetwork,
  revision = signerSessionRevision(),
) {
  const current = signerSnapshot();
  if (!current.connected || current.profileId !== profileId || current.network !== network || signerSessionRevision() !== revision) {
    throw new Error("The active wallet changed; synchronize again.");
  }
  return revision;
}

/**
 * Wharfedale's Esplora scripthash is SHA-256(scriptPubKey) in digest byte order. Unlike
 * Electrum-style indexers, it is not reversed.
 */
export async function esploraScriptHash(scriptPubkey: string) {
  if (!SCRIPT.test(scriptPubkey)) throw new Error("Invalid wallet scriptPubKey hex.");
  return sha256Hex(hexToBytes(scriptPubkey));
}

async function fetchOutspend(
  get: (path: string, accept: string) => Promise<Response>,
  txid: string,
  vout: number,
): Promise<OutspendResult> {
  const response = await get(`/tx/${txid}/outspend/${vout}`, "application/json");
  if (response.status === 404) return { exists: false, spent: false };
  if (!response.ok) throw new Error(`Esplora outspend fetch failed (${response.status}).`);
  const parsed = esploraOutspendSchema.passthrough().parse(await readJson(response));
  return { exists: true, spent: parsed.spent, txid: parsed.txid };
}

async function readJson(response: Response) {
  const text = await readText(response, maxJsonResponseBytes);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("Esplora returned invalid JSON.");
  }
}

async function readText(response: Response, maxBytes: number) {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) throw new Error("Esplora response is too large.");
  const text = await response.text();
  if (text.length > maxBytes) throw new Error("Esplora response is too large.");
  return text;
}

async function mapConcurrent<T, R>(values: T[], concurrency: number, mapper: (value: T, index: number) => Promise<R>) {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (nextIndex < values.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(values[index]!, index);
    }
  }));
  return results;
}

function compareUtxos(left: Pick<WalletSyncUtxo, "txid" | "vout">, right: Pick<WalletSyncUtxo, "txid" | "vout">) {
  return left.txid.localeCompare(right.txid) || left.vout - right.vout;
}
