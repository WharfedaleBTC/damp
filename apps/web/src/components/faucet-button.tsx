import { Droplets } from "lucide-react";
import { useState } from "react";

import { shortHash, userFacingError } from "../lib/domain";
import { faucetAvailable, requestFaucetFunds } from "../lib/faucet";
import { nativeTicker } from "../lib/runtime-config";

/**
 * Requests native-asset (fee) funds from the chain's faucet for one exact wallet address.
 * Renders nothing when `/config.json` has no faucet.
 */
export function FaucetButton({
  address,
  disabled = false,
  className = "button secondary",
  onResult,
}: {
  address: string;
  disabled?: boolean;
  className?: string;
  onResult?: (result: { ok: true; txid: string; message: string } | { ok: false; message: string }) => void;
}) {
  const [busy, setBusy] = useState(false);
  if (!faucetAvailable()) return null;
  const ticker = nativeTicker();

  async function request() {
    setBusy(true);
    try {
      const txid = await requestFaucetFunds(address);
      onResult?.({ ok: true, txid, message: `The faucet sent ${ticker} in ${shortHash(txid)}. It appears after the next wallet refresh.` });
    } catch (error) {
      onResult?.({ ok: false, message: userFacingError(error) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <button className={className} type="button" disabled={disabled || busy} aria-busy={busy} onClick={() => void request()}>
      <Droplets size={14} /> {busy ? "Requesting…" : `Request ${ticker} from faucet`}
    </button>
  );
}
