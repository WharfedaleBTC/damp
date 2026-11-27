import { z } from "zod";

import { faucetUrl, nativeAsset, requireConfiguredNetwork } from "./runtime-config";
import type { SignerNetwork } from "./damp-signer";

const faucetResponseSchema = z.object({ txid: z.string().regex(/^[0-9a-f]{64}$/) });

/** The chain's native (fee) asset, from `/config.json`. */
export function nativeFeeAssetId(network: SignerNetwork) {
  requireConfiguredNetwork(network, "This signer network");
  return nativeAsset().id;
}

/** Whether the chain offers a faucet (`faucetUrl` is null when it is disabled). */
export function faucetAvailable() {
  return faucetUrl() !== undefined;
}

export class FaucetError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "FaucetError";
  }
}

/** POST `{address}` to the Wharfedale web app's faucet; it answers `{txid}`. */
export async function requestFaucetFunds(confidentialAddress: string, request: typeof fetch = fetch) {
  const url = faucetUrl();
  if (!url) throw new FaucetError("This chain has no faucet.");
  const address = confidentialAddress.trim();
  if (address.length < 20 || /\s/.test(address)) throw new FaucetError("Invalid funding address.");
  let response: Response;
  try {
    response = await request(url, {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ address }),
    });
  } catch {
    throw new FaucetError("The faucet is unreachable. Try again later.");
  }
  if (response.status === 404) throw new FaucetError("The faucet is disabled on this chain.", 404);
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).trim().replace(/[^\x20-\x7e]/g, " ").slice(0, 200);
    throw new FaucetError(`The faucet request failed (HTTP ${response.status})${detail ? `: ${detail}` : "."}`, response.status);
  }
  const parsed = faucetResponseSchema.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) throw new FaucetError("The faucet returned an invalid response.");
  return parsed.data.txid;
}
