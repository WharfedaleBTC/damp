import {
  deriveDampKey,
  signerSessionRevision,
  signerSnapshot,
  validateDeployment,
} from "./damp-signer";
import {
  deploymentManifestSchema,
  localDeploymentSchema,
  type Deployment,
  type DeploymentManifest,
  type PolicySnapshot,
} from "./domain";
import { esploraUrlForDeployment, traverseLiveAnchor } from "./esplora";
import { deploymentRegistryPath, verifyCanonicalRegistryFile } from "./registry";
import { resolvePolicySnapshot, sha256Hex } from "./policy-registry";
import { registryFileUrl } from "./registry";
import { requireConfiguredNetwork } from "./runtime-config";
import {
  getDeployment,
  putDeployment,
  putPolicySnapshot,
  setActiveDeploymentId,
} from "./store";

const MAX_MANIFEST_BYTES = 256 * 1024;

export type PublicDeploymentImport = {
  deployment: Deployment;
  snapshot: PolicySnapshot;
};

export type PublicImportDependencies = {
  request: typeof fetch;
  validateDeployment: typeof validateDeployment;
  verifyCanonicalManifest: typeof verifyCanonicalRegistryFile;
  traverseAnchor: typeof traverseLiveAnchor;
  resolvePolicy: typeof resolvePolicySnapshot;
};

const defaultDependencies: PublicImportDependencies = {
  request: fetch,
  validateDeployment,
  verifyCanonicalManifest: verifyCanonicalRegistryFile,
  traverseAnchor: traverseLiveAnchor,
  resolvePolicy: resolvePolicySnapshot,
};

/**
 * A manifest is pasted JSON, a 64-hex deployment ID (read from the registry), or a URL.
 * Whatever the source, import still requires the exact bytes in the configured registry.
 */
export async function readPublicManifestSource(value: string, request: typeof fetch = fetch) {
  const source = value.trim();
  if (!source) throw new Error("Paste a deployment manifest, deployment ID or URL.");
  if (source.startsWith("{")) return JSON.parse(source) as unknown;

  let url: URL;
  if (/^[0-9a-f]{64}$/.test(source)) {
    // The configured registry directory (from /config.json).
    url = new URL(registryFileUrl(deploymentRegistryPath(source)));
  } else {
    try {
      url = new URL(source, typeof location === "undefined" ? undefined : location.href);
    } catch {
      throw new Error("Paste a deployment manifest, deployment ID or URL.");
    }
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    const sameOrigin = typeof location !== "undefined" && url.origin === location.origin;
    if (url.protocol !== "https:" && !sameOrigin && !(url.protocol === "http:" && loopback)) {
      throw new Error("Deployment URLs must be same-origin, HTTPS, or loopback HTTP.");
    }
  }
  const response = await request(url, {
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Deployment manifest request failed (${response.status}).`);
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_MANIFEST_BYTES) {
    throw new Error("Deployment manifest exceeds 256 KiB.");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_MANIFEST_BYTES) throw new Error("Deployment manifest exceeds 256 KiB.");
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

export async function validatePublicDeploymentImport(
  value: string,
  dependencies: Partial<PublicImportDependencies> = {},
): Promise<PublicDeploymentImport> {
  const deps = { ...defaultDependencies, ...dependencies };
  const raw = await readPublicManifestSource(value, deps.request);
  if (raw && typeof raw === "object" && "network" in raw && typeof raw.network === "string") {
    requireConfiguredNetwork(raw.network, "This deployment");
  }
  const manifest = deploymentManifestSchema.parse(raw);
  const deploymentId = await deps.validateDeployment(manifest);
  await deps.verifyCanonicalManifest(deploymentRegistryPath(deploymentId), manifest);

  // Public import deliberately creates no issuer-key locator. The temporary
  // published state is used only to resolve and validate the canonical policy;
  // nothing is persisted until all checks below succeed.
  const temporary = localDeploymentSchema.parse({
    ...manifest,
    deploymentId,
    confirmations: 0,
    publication: "published",
  });
  const anchor = await deps.traverseAnchor(temporary, esploraUrlForDeployment(temporary));
  if (anchor.live.confirmations < 1) throw new Error("Live anchor must be confirmed before import.");
  const snapshot = await deps.resolvePolicy(temporary, anchor.live.scriptPubkey);
  const deployment = localDeploymentSchema.parse({
    ...temporary,
    confirmations: anchor.live.confirmations,
    activeAnchor: `${anchor.live.txid}:0`,
  });
  return { deployment, snapshot };
}

export async function persistPublicDeploymentImport(result: PublicDeploymentImport) {
  const {
    issuerDerivationIndex: _untrustedIssuerDerivationIndex,
    issuerFingerprint: _untrustedIssuerFingerprint,
    issuerProfileId: _untrustedIssuerProfileId,
    ...publicIncoming
  } = result.deployment;
  const incoming = localDeploymentSchema.parse(publicIncoming);
  const existing = await getDeployment(incoming.deploymentId);
  // A public import can retain authority already attached locally, but can
  // never create or replace it from public data.
  const deployment = localDeploymentSchema.parse({
    ...incoming,
    issuerDerivationIndex: existing?.issuerProfileId ? existing.issuerDerivationIndex : undefined,
    issuerFingerprint: existing?.issuerProfileId && existing.issuerDerivationIndex !== undefined ? existing.issuerFingerprint : undefined,
    issuerProfileId: existing?.issuerDerivationIndex !== undefined ? existing.issuerProfileId : undefined,
  });
  await putDeployment(deployment);
  await setActiveDeploymentId(deployment.deploymentId);
  await putPolicySnapshot(result.snapshot, await sha256Hex(result.snapshot.verifierScriptPubkey));
  return deployment;
}

export async function attachIssuerControl(deployment: Deployment) {
  const selected = localDeploymentSchema.parse(deployment);
  const signer = signerSnapshot();
  if (!signer.connected || !signer.fingerprint || !signer.profileId) throw new Error("Open a wallet first.");
  if (signer.network !== selected.network) {
    throw new Error(`Reconnect the DAMP signer for ${selected.network}.`);
  }
  const revision = signerSessionRevision();
  const issuer = await deriveDampKey(selected.deploymentSalt, "issuer", selected.network);
  const current = signerSnapshot();
  if (signerSessionRevision() !== revision || current.profileId !== signer.profileId) {
    throw new Error("The active wallet changed while attaching issuer control. Try again.");
  }
  if (issuer.publicKey !== selected.issuerPublicKey) {
    throw new Error("This wallet does not hold this deployment's issuer key.");
  }
  const attached = localDeploymentSchema.parse({
    ...selected,
    issuerDerivationIndex: issuer.derivationIndex,
    issuerFingerprint: signer.fingerprint,
    issuerProfileId: signer.profileId,
  });
  await putDeployment(attached);
  return attached;
}

export function publicImportHasIssuerAuthority(deployment: DeploymentManifest | Deployment) {
  return "issuerDerivationIndex" in deployment
    && deployment.issuerDerivationIndex !== undefined
    && "issuerFingerprint" in deployment
    && deployment.issuerFingerprint !== undefined
    && "issuerProfileId" in deployment
    && deployment.issuerProfileId !== undefined;
}
