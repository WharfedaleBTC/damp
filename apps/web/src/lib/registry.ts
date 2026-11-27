import { deploymentManifestSchema, HASH, type DeploymentManifest } from "./domain";
import { sha256Hex } from "./bytes";
import { downloadBlob } from "./download-json";
import { configuredNetwork, registryBaseUrl } from "./runtime-config";
import { copyText } from "./clipboard";

/**
 * The registry is a static directory served next to the app (`registryUrl` in /config.json):
 *
 *   deployments/index.json                       JSON array of deployment IDs
 *   deployments/<deploymentId>.json              canonical deployment manifests
 *   policies/<deploymentId>/<scriptHash>.json    canonical policy snapshots
 *
 * Paths below are relative to that directory. The registry service (crates/damp-registry) is its
 * one writer: `POST <registry>/publish` with the canonical bytes and the issuer's signature over
 * path and bytes; it checks them against the chain, stores the file and lists a new deployment in
 * deployments/index.json. Files can also be put in by hand (`make publish`).
 */
const MAX_CATALOG_RESPONSE_BYTES = 1024 * 1024;
const MAX_MANIFEST_RESPONSE_BYTES = 256 * 1024;
const MAX_CANONICAL_DEPLOYMENTS = 128;
const MANIFEST_FETCH_BATCH_SIZE = 4;
export const registryIndexPath = "deployments/index.json";

export type CanonicalDeployment = {
  deploymentId: string;
  manifest: DeploymentManifest;
};

function assertRegistryPath(path: string) {
  if (!/^(?:deployments\/[0-9a-f]{64}\.json|policies\/[0-9a-f]{64}\/[0-9a-f]{64}\.json)$/.test(path)) {
    throw new Error("Invalid canonical registry path.");
  }
}

async function boundedResponseText(response: Response, maximum: number, label: string) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maximum) throw new Error(`${label} exceeds its size limit.`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maximum) throw new Error(`${label} exceeds its size limit.`);
  return new TextDecoder().decode(bytes);
}

function parseCanonicalManifest(deploymentId: string, text: string) {
  const raw = JSON.parse(text) as unknown;
  // A registry directory may outlive a chain reset; other chains' manifests are not listed.
  if (raw && typeof raw === "object" && "network" in raw && raw.network !== configuredNetwork()) return undefined;
  const manifest = deploymentManifestSchema.parse(raw);
  if (canonicalRegistryContent(manifest) !== text) {
    throw new Error(`Registry manifest ${deploymentId} is not encoded as canonical bytes.`);
  }
  return manifest;
}

export function canonicalRegistryContent(content: unknown) {
  return `${JSON.stringify(content, null, 2)}\n`;
}

/** Absolute URL of a registry file, for display and links. */
export function registryFileUrl(path: string) {
  return new URL(path, registryBaseUrl()).toString();
}

export function deploymentRegistryPath(deploymentId: string) {
  if (!/^[0-9a-f]{64}$/.test(deploymentId)) throw new Error("Deployment ID must be 32-byte lowercase hex.");
  return `deployments/${deploymentId}.json`;
}

export async function registryPathForVerifierScript(deploymentId: string, scriptPubkey: string) {
  if (!/^(?:[0-9a-f]{2})+$/.test(scriptPubkey)) throw new Error("Verifier script must be lowercase hex.");
  return registryPathForVerifierScriptHash(deploymentId, await sha256Hex(scriptPubkey));
}

export function registryPathForVerifierScriptHash(deploymentId: string, scriptHash: string) {
  const path = `policies/${deploymentId}/${scriptHash}.json`;
  assertRegistryPath(path);
  return path;
}

/** Read one registry file; `undefined` when it is not published (HTTP 404). */
export async function fetchCanonicalRegistryFile(path: string, request: typeof fetch = fetch) {
  assertRegistryPath(path);
  const response = await request(registryFileUrl(path), {
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`Registry request for ${path} failed (${response.status}).`);
  return boundedResponseText(response, MAX_MANIFEST_RESPONSE_BYTES, "Registry file");
}

async function loadCatalogManifests(
  deploymentIds: string[],
  load: (path: string) => Promise<string | undefined>,
): Promise<CanonicalDeployment[]> {
  const catalog: CanonicalDeployment[] = [];
  for (let offset = 0; offset < deploymentIds.length; offset += MANIFEST_FETCH_BATCH_SIZE) {
    const batch = await Promise.all(deploymentIds.slice(offset, offset + MANIFEST_FETCH_BATCH_SIZE).map(async (deploymentId) => {
      const path = deploymentRegistryPath(deploymentId);
      const text = await load(path);
      if (text === undefined) throw new Error(`Registry deployment ${deploymentId} was listed, but its manifest is missing at ${path}. Refresh the registry.`);
      const manifest = parseCanonicalManifest(deploymentId, text);
      return manifest ? { deploymentId, manifest } : undefined;
    }));
    catalog.push(...batch.filter((entry): entry is CanonicalDeployment => entry !== undefined));
  }
  return catalog;
}

/** List deployments/index.json and check every listed manifest's canonical bytes. */
export async function fetchCanonicalDeploymentCatalog(request: typeof fetch = fetch): Promise<CanonicalDeployment[]> {
  const response = await request(registryFileUrl(registryIndexPath), {
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
  // A registry directory without an index has no published deployments yet.
  if (response.status === 404) return [];
  if (!response.ok) throw new Error(`Registry deployment index failed (${response.status}).`);
  let raw: unknown;
  try {
    raw = JSON.parse(await boundedResponseText(response, MAX_CATALOG_RESPONSE_BYTES, "Registry deployment index"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`${registryIndexPath} is not valid JSON.`);
    throw error;
  }
  if (!Array.isArray(raw) || raw.length > MAX_CANONICAL_DEPLOYMENTS || raw.some((id) => typeof id !== "string" || !HASH.test(id))) {
    throw new Error(`${registryIndexPath} must be a JSON array of at most ${MAX_CANONICAL_DEPLOYMENTS} deployment IDs.`);
  }
  const uniqueIds = [...new Set(raw as string[])].sort();
  if (uniqueIds.length !== raw.length) throw new Error(`${registryIndexPath} contains duplicate IDs.`);
  return loadCatalogManifests(uniqueIds, (path) => fetchCanonicalRegistryFile(path, request));
}

export async function verifyCanonicalRegistryFile(
  path: string,
  content: unknown,
  request: typeof fetch = fetch,
) {
  const published = await fetchCanonicalRegistryFile(path, request);
  if (published === undefined) throw new Error(`Registry file is not available at ${path}.`);
  if (published !== canonicalRegistryContent(content)) {
    throw new Error(`Registry file at ${path} does not match the downloaded canonical bytes.`);
  }
  return published;
}

/** Whether deployments/index.json already lists a deployment. */
export async function registryIndexLists(deploymentId: string, request: typeof fetch = fetch) {
  const response = await request(registryFileUrl(registryIndexPath), {
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`Registry deployment index failed (${response.status}).`);
  const raw = JSON.parse(await boundedResponseText(response, MAX_CATALOG_RESPONSE_BYTES, "Registry deployment index")) as unknown;
  return Array.isArray(raw) && raw.includes(deploymentId);
}

export function downloadCanonicalRegistryFile(path: string, content: unknown) {
  const filename = path.split("/").at(-1);
  if (!filename) throw new Error("Invalid registry path.");
  downloadBlob(canonicalRegistryContent(content), filename);
  return { filename, path };
}

export async function copyCanonicalRegistryFile(path: string, content: unknown) {
  assertRegistryPath(path);
  await copyText(canonicalRegistryContent(content));
  return { path };
}

/** The registry service's answer: `stored` is false when it already held exactly these bytes. */
export type RegistryPublication = { path: string; stored: boolean };

/**
 * Sends one registry file to the registry service. `signature` is the issuer's BIP340 signature
 * over the path and the canonical bytes (`signRegistryPublication`).
 */
export async function publishRegistryFile(path: string, content: unknown, signature: string, request: typeof fetch = fetch): Promise<RegistryPublication> {
  assertRegistryPath(path);
  let response: Response;
  try {
    response = await request(new URL("publish", registryBaseUrl()).toString(), {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ path, content: canonicalRegistryContent(content), signature }),
    });
  } catch (error) {
    throw new Error("The registry service is unreachable.", { cause: error });
  }
  const body = await response.json().catch(() => ({})) as { error?: unknown; path?: unknown; stored?: unknown };
  if (!response.ok) {
    throw new Error(`The registry refused ${path}: ${typeof body.error === "string" ? body.error : `HTTP ${response.status}`}`);
  }
  if (body.path !== path || typeof body.stored !== "boolean") throw new Error("The registry service gave an unexpected answer.");
  return { path, stored: body.stored };
}
