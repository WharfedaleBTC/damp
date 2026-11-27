import { userFacingError } from "./domain";
import type {
  DampSigner as WasmDampSigner,
} from "../generated/damp-signer/simplicity_damp_signer";

import type {
  BlacklistEntry,
  DeploymentManifest,
  PolicySnapshot,
  TreeDepth,
} from "./domain";
import { hexToBytes, sha256Hex } from "./bytes";
import { configuredNetwork, type Network } from "./runtime-config";
import { activeWallet, normalizePhrase, subscribeWallets } from "./wallets";

type SignerModule = typeof import("../generated/damp-signer/simplicity_damp_signer");
export type SignerNetwork = Network;

export type WalletKeyLocator = { branch: number; index: number };
/**
 * The wallet's one key, m/86'/1'/0'/0/0: the same key and address as the Wharfedale web wallet
 * for the same phrase. The signer pays every wallet output (change, splits) to it.
 */
export const WALLET_KEY: WalletKeyLocator = Object.freeze({ branch: 0, index: 0 });
export type HolderKeyLocator = { derivationIndex: number; ownerPublicKey: string };
export type Utxo = {
  txid: string;
  vout: number;
  transaction: string;
  spendable: boolean;
  walletKey?: WalletKeyLocator;
  holderKey?: HolderKeyLocator;
};

export type InspectedUtxo = {
  txid: string;
  vout: number;
  assetId: string;
  amount: string;
  scriptPubkey: string;
  assetConfidential: boolean;
  valueConfidential: boolean;
};

export type SignedOperation = {
  sdk: string;
  operation: "transfer" | "policy-update" | "reissuance";
  pset: string;
  transaction: string;
  txid: string;
  review: OperationReview;
};

export type OperationReview = {
  deploymentId: string;
  operation: string;
  regulatedAmount: string;
  fee: string;
  inputCount: number;
  outputCount: number;
  currentDepth: TreeDepth;
  successorDepth?: TreeDepth;
  recipients: string[];
};

export type BootstrapResult = {
  sdk: string;
  operation: "bootstrap";
  pset: string;
  transaction: string;
  txid: string;
  review: OperationReview;
  deployment: DeploymentManifest;
  deploymentId: string;
  initialPolicy: PolicySnapshot;
  initialHolderAddress: DerivedHolderAddress;
  issuerDerivationIndex: number;
  holderDerivationIndex: number;
  requiredConfirmations: number;
};

export type SplitFundingResult = {
  sdk: string;
  operation: "funding-split";
  pset: string;
  transaction: string;
  txid: string;
  sourceTxid: string;
  sourceVout: number;
  sourceAmount: string;
  fee: string;
  outputs: Array<{
    vout: number;
    amount: string;
    confidentialAddress: string;
    walletKey: WalletKeyLocator;
  }>;
};

export type DerivedHolderAddress = {
  sdk: string;
  derivationIndex: number;
  ownerPublicKey: string;
  scriptPubkey: string;
  confidentialAddress: string;
};

export type DerivedWalletAddress = {
  sdk: string;
  branch: number;
  index: number;
  derivationPath: string;
  confidentialAddress: string;
  scriptPubkey: string;
};

/**
 * The signer of the active browser wallet. `profileId` is a collision-resistant public identity
 * of the wallet (network and wallet script), keying receipts, drafts and wallet snapshots.
 */
export type SignerState = {
  connected: boolean;
  /** The active wallet's name; set while it is being opened too. */
  walletName?: string;
  fingerprint?: string;
  network?: SignerNetwork;
  profileId?: string;
  walletReady: boolean;
  opening?: boolean;
  error?: string;
};

const profileIdPattern = /^wharfedale\/[0-9a-f]{64}:[0-9a-f]{64}$/;

/**
 * Where the signer finds the active wallet: DAMP's own browser store by default, or a host app's
 * (the Wharfedale web app hands over its phrase wallets). `active()` is a wallet with a phrase,
 * or null; `subscribe` fires whenever it may have changed.
 */
export type SignerWalletSource = {
  active(): { name: string; phrase: string } | null;
  subscribe(listener: () => void): () => void;
};

let walletSource: SignerWalletSource = { active: () => activeWallet(), subscribe: subscribeWallets };

/** Use a host app's wallets. Call before `startWalletSigner`. */
export function setSignerWalletSource(source: SignerWalletSource) {
  walletSource = source;
}

let modulePromise: Promise<SignerModule> | undefined;
let signer: WasmDampSigner | undefined;
let signerPhrase: string | undefined;
let state: SignerState = { connected: false, walletReady: false };
let signerRevision = 0;
let activationRevision = 0;
const listeners = new Set<() => void>();

async function loadModule() {
  modulePromise ??= import("../generated/damp-signer/simplicity_damp_signer")
    .then(async (module) => {
      await module.default();
      return module;
    })
    .catch((error: unknown) => {
      // A transient asset/network failure must not poison every later signer attempt in this tab.
      // Clearing the rejected promise lets an explicit retry load a fresh WASM module instance.
      modulePromise = undefined;
      const reason = userFacingError(error);
      throw new Error(`The DAMP signer module could not be initialized: ${reason}`);
    });
  return modulePromise;
}

function publish(next: SignerState, sessionChanged = true) {
  if (sessionChanged) signerRevision += 1;
  state = next;
  for (const listener of listeners) listener();
}

export function signerSnapshot() {
  return state;
}

export function signerSessionRevision() {
  return signerRevision;
}

export function subscribeSigner(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The wallet's public identity: SHA-256 over a domain tag, the network and the wallet script.
 * The BIP32 fingerprint is only a display hint.
 */
export async function deriveSignerPublicIdentity(scriptPubkey: string, network: SignerNetwork) {
  if (!/^(?:[0-9a-f]{2})+$/.test(scriptPubkey)) {
    throw new Error("Signer returned an invalid public wallet script.");
  }
  const domain = new TextEncoder().encode(`simplicity-damp/signer-profile/v1\0${network}\0`);
  const script = hexToBytes(scriptPubkey);
  const material = new Uint8Array(domain.byteLength + script.byteLength);
  material.set(domain);
  material.set(script, domain.byteLength);
  return sha256Hex(material);
}

export function signerProfileId(publicIdentity: string, network: SignerNetwork) {
  const id = `${network}:${publicIdentity}`;
  if (!profileIdPattern.test(id)) throw new Error("Invalid wallet identity.");
  return id;
}

const phraseLengths = new Set([12, 15, 18, 21, 24]);

/**
 * Checks a BIP39 recovery phrase (word count, word list and checksum) with the signer and
 * returns it normalized. DAMP derives its wallet, holder and issuer keys from the phrase.
 */
export async function validatePhrase(text: string) {
  const phrase = normalizePhrase(text);
  if (!phrase) throw new Error("Enter a recovery phrase.");
  if (!phraseLengths.has(phrase.split(" ").length)) throw new Error("A recovery phrase has 12, 15, 18, 21 or 24 words.");
  const module = await loadModule();
  let candidate: WasmDampSigner;
  try {
    candidate = new module.DampSigner(phrase, configuredNetwork());
  } catch {
    throw new Error("Not a valid recovery phrase: check the words and their order.");
  }
  candidate.free();
  return phrase;
}

async function openSigner(phrase: string, network: SignerNetwork) {
  const module = await loadModule();
  const candidate = new module.DampSigner(phrase, network);
  try {
    const info = candidate.info() as { fingerprint: string };
    const address = candidate.deriveWalletAddress(WALLET_KEY.branch, WALLET_KEY.index) as DerivedWalletAddress;
    const profileId = signerProfileId(await deriveSignerPublicIdentity(address.scriptPubkey, network), network);
    return { candidate, info, profileId };
  } catch (error) {
    candidate.free();
    throw error;
  }
}

/** Opens a signer for the active browser wallet, replacing the previous one. */
async function openActiveWallet() {
  const wallet = walletSource.active();
  const request = ++activationRevision;
  if (!wallet) {
    signer?.free();
    signer = undefined;
    signerPhrase = undefined;
    if (state.connected || state.walletName || state.error) publish({ connected: false, walletReady: false });
    return;
  }
  if (signer && signerPhrase === wallet.phrase) {
    if (state.walletName !== wallet.name) publish({ ...state, walletName: wallet.name }, false);
    return;
  }
  signer?.free();
  signer = undefined;
  signerPhrase = undefined;
  publish({ connected: false, walletReady: false, walletName: wallet.name, opening: true });
  const network = configuredNetwork();
  try {
    const opened = await openSigner(wallet.phrase, network);
    if (request !== activationRevision) {
      opened.candidate.free();
      return;
    }
    signer = opened.candidate;
    signerPhrase = wallet.phrase;
    publish({
      connected: true,
      walletName: wallet.name,
      fingerprint: opened.info.fingerprint,
      network,
      profileId: opened.profileId,
      walletReady: false,
    });
  } catch (error) {
    if (request !== activationRevision) return;
    publish({ connected: false, walletReady: false, walletName: wallet.name, error: userFacingError(error) });
  }
}

/** Opens the active wallet now, and again whenever the stored wallets change. */
export function startWalletSigner() {
  void openActiveWallet();
  return walletSource.subscribe(() => void openActiveWallet());
}

/** Retry opening the active wallet after a failure (for example the signer module failed to load). */
export function retryWalletSigner() {
  signerPhrase = undefined;
  void openActiveWallet();
}

export function markSignerWalletReady(profileId: string, network: SignerNetwork) {
  if (!state.connected || state.profileId !== profileId || state.network !== network || state.walletReady) return false;
  publish({ ...state, walletReady: true }, false);
  return true;
}

/** A fresh 12-word BIP39 phrase. */
export async function generateMnemonic() {
  return (await loadModule()).generateMnemonic();
}

export function requireSigner(network?: SignerNetwork) {
  if (!signer) throw new Error("Open a wallet first.");
  if (network && state.network !== network) {
    throw new Error(`This wallet is open for another network; it needs ${network}.`);
  }
  return signer;
}

export function exportAuditCredentials(deployment: DeploymentManifest, issuerTransactions: string[]): string {
  return requireSigner(deployment.network).exportAuditCredentials({ deployment, issuerTransactions });
}

/**
 * One audit operation with credentials from `exportAuditCredentials`, which stay in this page:
 * `recover-audit` (a transfer's confidential amounts), `issuer-opening` (an issuer output) or
 * `holder-address` (the issuer's own holder covenant).
 */
export async function executeAuditCredentials<T>(credentials: string, operation: string, request: unknown): Promise<T> {
  const module = await loadModule() as unknown as { executeAuditCredentials: (credentials: string, operation: string, request: unknown) => unknown };
  return plainJson(module.executeAuditCredentials(credentials, operation, request)) as T;
}

/** serde-wasm-bindgen returns JSON objects as `Map`s; turn them into plain objects. */
export function plainJson(value: unknown): unknown {
  if (value instanceof Map) return Object.fromEntries([...value].map(([key, item]) => [key, plainJson(item)]));
  if (Array.isArray(value)) return value.map(plainJson);
  return value;
}

/** Inputs and outputs as public chain data, with any explicit amounts. */
export type PublicTransactionView = {
  txid: string;
  inputs: Array<{ outpoint: string; issuance: { asset: string; reissuance: boolean } | null; leaf: string | null }>;
  outputs: Array<{ outpoint: string; asset: string | null; amount: string | null; scriptPubkey: string; unspendable: boolean }>;
};

export async function inspectPublicTransactionView(transaction: string): Promise<PublicTransactionView> {
  return (await loadModule()).inspectPublicTransaction(transaction) as PublicTransactionView;
}

export async function inspectPublicTransaction(transaction: string): Promise<{
  txid: string;
  inputs: Array<{ issuance: { asset: string; reissuance: boolean } | null }>;
}> {
  return (await loadModule()).inspectPublicTransaction(transaction);
}

function requireReadySigner(network?: SignerNetwork) {
  const active = requireSigner(network);
  if (!state.walletReady) {
    throw new Error("Wait for the wallet to finish synchronizing before signing.");
  }
  return active;
}

/** The wallet's one address (m/86'/1'/0'/0/0, confidential `wfc1…`): fees, change and faucet funds. */
export async function deriveWalletAddress(network?: SignerNetwork) {
  return requireSigner(network).deriveWalletAddress(WALLET_KEY.branch, WALLET_KEY.index) as DerivedWalletAddress;
}

export async function deriveDampKey(
  deploymentSalt: string,
  role: "holder" | "issuer",
  network?: SignerNetwork,
) {
  return requireSigner(network).deriveDampKey(deploymentSalt, role) as {
    sdk: string;
    derivationIndex: number;
    derivationPath: string;
    publicKey: string;
    role: string;
  };
}

export async function inspectUtxos(utxos: Utxo[]) {
  return requireSigner().inspectUtxos(utxos) as InspectedUtxo[];
}

export async function deriveHolderAddress(deployment: DeploymentManifest) {
  return requireSigner(deployment.network).deriveHolderAddress(deployment) as DerivedHolderAddress;
}

export async function validateRecipientAddress(deployment: DeploymentManifest, address: string) {
  return requireSigner(deployment.network).validateRecipientAddress(deployment, address) as string;
}

/**
 * The issuer's signature over a registry file (its path and canonical bytes), which the registry
 * service requires to publish it. Fails unless the active wallet holds the deployment's issuer key.
 */
export async function signRegistryPublication(input: {
  deployment: DeploymentManifest;
  issuerDerivationIndex: number;
  path: string;
  content: string;
}) {
  return requireSigner(input.deployment.network).signRegistryPublication(input);
}

export async function bootstrap(input: {
  network: SignerNetwork;
  policyAsset: string;
  deploymentSalt: string;
  asset: { name: string; ticker: string; precision: number };
  issuedSupply: string;
  supplyMode: "fixed" | "issuer-managed";
  policyUtxos: Utxo[];
  fee: string;
  requiredConfirmations: number;
}) {
  return requireReadySigner(input.network).bootstrap(input) as BootstrapResult;
}

export async function splitFunding(input: {
  network: SignerNetwork;
  policyAsset: string;
  sourceUtxos: Utxo[];
  fee: string;
}) {
  return requireReadySigner(input.network).splitFunding(input) as SplitFundingResult;
}

export async function signTransfer(input: {
  deployment: DeploymentManifest;
  currentPolicy: PolicySnapshot;
  verifierUtxo: Utxo;
  regulatedUtxos: Utxo[];
  feeUtxos: Utxo[];
  recipientAddress: string;
  amount: string;
  fee: string;
}) {
  return requireReadySigner(input.deployment.network).signTransfer(input) as SignedOperation;
}

export async function signPolicyUpdate(input: {
  deployment: DeploymentManifest;
  currentPolicy: PolicySnapshot;
  successorPolicy: PolicySnapshot;
  verifierUtxo: Utxo;
  feeUtxos: Utxo[];
  fee: string;
  issuerDerivationIndex: number;
}) {
  return requireReadySigner(input.deployment.network).signPolicyUpdate(input) as SignedOperation;
}

/** Moves the verifier output from `currentPolicy`'s verifier to the pause output. */
export async function signPause(input: {
  deployment: DeploymentManifest;
  currentPolicy: PolicySnapshot;
  verifierUtxo: Utxo;
  feeUtxos: Utxo[];
  fee: string;
  issuerDerivationIndex: number;
}) {
  return (requireReadySigner(input.deployment.network) as unknown as { signPause(value: unknown): unknown }).signPause(input) as SignedOperation;
}

/** Moves the verifier output from the pause output back under `policy`. */
export async function signResume(input: {
  deployment: DeploymentManifest;
  policy: PolicySnapshot;
  verifierUtxo: Utxo;
  feeUtxos: Utxo[];
  fee: string;
  issuerDerivationIndex: number;
}) {
  return (requireReadySigner(input.deployment.network) as unknown as { signResume(value: unknown): unknown }).signResume(input) as SignedOperation;
}

/** The deployment's pause output script, hex. */
export async function pauseScript(deployment: DeploymentManifest): Promise<string> {
  const module = await loadModule() as unknown as { pauseScript(deployment: unknown): string };
  return module.pauseScript(deployment);
}

export async function reissue(input: {
  deployment: DeploymentManifest;
  currentPolicy: PolicySnapshot;
  verifierUtxo: Utxo;
  tokenUtxo: Utxo;
  feeUtxos: Utxo[];
  recipientAddress: string;
  amount: string;
  fee: string;
  issuerDerivationIndex: number;
}) {
  return requireReadySigner(input.deployment.network).reissue(input) as SignedOperation;
}

export async function buildBlacklist(entries: BlacklistEntry[], depth: TreeDepth) {
  return (await loadModule()).buildBlacklist(entries, depth) as {
    treeDepth: TreeDepth;
    policyRoot: string;
    setRoot: string;
    entryCount: number;
    entries: BlacklistEntry[];
  };
}

export async function preparePolicy(input: {
  deployment: DeploymentManifest;
  treeDepth: TreeDepth;
  setRoot: string;
  entryCount: number;
}) {
  return (await loadModule()).preparePolicy(input) as {
    sdk: string;
    policyRoot: string;
    verifierProgramHash: string;
    verifierScriptPubkey: string;
  };
}

export async function validateDeployment(deployment: DeploymentManifest) {
  return (await loadModule()).validateDeployment(deployment);
}

export async function validatePolicySnapshot(snapshot: PolicySnapshot) {
  return (await loadModule()).validatePolicySnapshot(snapshot);
}

export async function verifyAuditReport(reportJson: string, signature: string, issuerPublicKey: string) {
  const module = await loadModule();
  module.verifyAuditReport(reportJson, signature, issuerPublicKey);
}
