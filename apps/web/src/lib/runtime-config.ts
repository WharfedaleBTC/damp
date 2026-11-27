import { z } from "zod";

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const NETWORK = /^wharfedale\/([0-9a-f]{64})$/;

/** `wharfedale/<genesis hash>`: one network per chain, the hash as Esplora `/block-height/0` returns it. */
export const networkSchema = z.string().regex(NETWORK, "Network must be wharfedale/<64-hex genesis hash>.");
export type Network = z.infer<typeof networkSchema>;

/**
 * `/config.json`, written next to the app at deployment time (docker/damp-config.sh) or copied
 * into public/ for `pnpm dev`. The app refuses to start without it.
 */
export const runtimeConfigSchema = z.object({
  network: networkSchema,
  nativeAsset: z.object({
    id: hash,
    ticker: z.string().trim().min(1).max(12),
    name: z.string().trim().min(1).max(80),
    precision: z.number().int().min(0).max(8),
  }),
  esploraUrl: z.string().trim().min(1),
  registryUrl: z.string().trim().min(1),
  faucetUrl: z.string().trim().min(1).nullable().default(null),
  explorerUrl: z.string().trim().optional(),
  /** The Wharfedale web app, where holders keep, send and receive regulated assets. */
  walletUrl: z.string().trim().min(1).nullable().default(null),
});

export type RuntimeConfigInput = z.input<typeof runtimeConfigSchema>;
export type RuntimeConfig = z.infer<typeof runtimeConfigSchema>;

// Kept on globalThis rather than in a module variable: the configuration is page-global, and a
// re-evaluated module (Vite HMR, test module resets) must still see what main.tsx loaded.
const slot = Symbol.for("simplicity-damp.runtime-config");
type ConfigSlot = { [slot]?: RuntimeConfig };
function stored() {
  return (globalThis as ConfigSlot)[slot];
}
function store(config: RuntimeConfig) {
  (globalThis as ConfigSlot)[slot] = config;
  return config;
}

export class RuntimeConfigError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RuntimeConfigError";
  }
}

export function setRuntimeConfig(config: RuntimeConfigInput): RuntimeConfig {
  return store(runtimeConfigSchema.parse(config));
}

export function runtimeConfig(): RuntimeConfig {
  const current = stored();
  if (!current) throw new RuntimeConfigError("The runtime configuration (/config.json) is not loaded.");
  return current;
}

export function configUrl() {
  return `${import.meta.env.BASE_URL.replace(/\/?$/, "/")}config.json`;
}

/** Fetch and validate `/config.json`. */
export async function loadRuntimeConfig(request: typeof fetch = fetch): Promise<RuntimeConfig> {
  const url = configUrl();
  let response: Response;
  try {
    response = await request(url, { cache: "no-store", headers: { Accept: "application/json" } });
  } catch (error) {
    throw new RuntimeConfigError(`Could not load ${url}.`, { cause: error });
  }
  if (!response.ok) throw new RuntimeConfigError(`Could not load ${url} (HTTP ${response.status}).`);
  let raw: unknown;
  try {
    raw = await response.json();
  } catch (error) {
    throw new RuntimeConfigError(`${url} is not valid JSON.`, { cause: error });
  }
  const parsed = runtimeConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const location = issue?.path.length ? ` at ${issue.path.map(String).join(".")}` : "";
    throw new RuntimeConfigError(`${url} is invalid${location}: ${issue?.message ?? "unknown error"}`);
  }
  return store(parsed.data);
}

/** The chain's Esplora API must serve the configured genesis block. */
export async function verifyConfiguredChain(config: RuntimeConfig = runtimeConfig(), request: typeof fetch = fetch) {
  const url = `${esploraUrl(config)}/block-height/0`;
  let response: Response;
  try {
    response = await request(url, { cache: "no-store", headers: { Accept: "text/plain" } });
  } catch (error) {
    throw new RuntimeConfigError(`The Wharfedale Esplora API at ${esploraUrl(config)} is unreachable.`, { cause: error });
  }
  if (!response.ok) {
    throw new RuntimeConfigError(`The Wharfedale Esplora API at ${esploraUrl(config)} failed (HTTP ${response.status}).`);
  }
  const genesis = (await response.text()).trim();
  if (genesis !== networkGenesisHash(config.network)) {
    throw new RuntimeConfigError(
      `The Esplora API serves another chain (genesis ${genesis.slice(0, 64) || "unknown"}); /config.json expects ${config.network}.`,
    );
  }
  return genesis;
}

export function configuredNetwork(): Network {
  return runtimeConfig().network;
}

export function networkGenesisHash(network: string) {
  const match = NETWORK.exec(network);
  if (!match) throw new Error("Network must be wharfedale/<64-hex genesis hash>.");
  return match[1];
}

/** Reject anything (deployment, signer profile, snapshot) that belongs to another chain. */
export function requireConfiguredNetwork(network: string, subject = "This record") {
  const expected = configuredNetwork();
  if (network !== expected) {
    throw new Error(`${subject} belongs to network ${network}; this app is configured for ${expected}.`);
  }
  return expected;
}

export function networkLabel(network: string) {
  return NETWORK.test(network) ? "Wharfedale" : "Unknown network";
}

export function nativeAsset() {
  return runtimeConfig().nativeAsset;
}

export function nativeTicker() {
  return runtimeConfig().nativeAsset.ticker;
}

export function esploraUrl(config: RuntimeConfig = runtimeConfig()) {
  return config.esploraUrl.replace(/\/+$/, "");
}

/** Absolute base URL of the static registry directory (always with a trailing slash). */
export function registryBaseUrl(config: RuntimeConfig = runtimeConfig()) {
  const base = typeof location === "undefined" ? "http://localhost/" : location.href;
  const url = new URL(config.registryUrl, base);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function faucetUrl(config: RuntimeConfig = runtimeConfig()) {
  return config.faucetUrl ?? undefined;
}

/** The Wharfedale web app's origin (no trailing slash), or undefined when not configured. */
export function walletAppUrl(config: RuntimeConfig = runtimeConfig()) {
  return config.walletUrl?.replace(/\/+$/, "") || undefined;
}

export function transactionExplorerUrl(txid: string, config: RuntimeConfig = runtimeConfig()) {
  const base = config.explorerUrl?.replace(/\/+$/, "");
  if (!base || !/^[0-9a-f]{64}$/.test(txid)) return undefined;
  return `${base}/tx/${txid}`;
}
