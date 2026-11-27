import { AlertTriangle, RefreshCw } from "lucide-react";

import { configUrl } from "../lib/runtime-config";

/** Shown instead of the app when /config.json is missing or invalid, or Esplora serves another chain. */
export function StartupError({ message }: { message: string }) {
  return (
    <main className="startup-error" role="alert">
      <AlertTriangle size={26} aria-hidden="true" />
      <h1>DAMP cannot start</h1>
      <p>{message}</p>
      <p className="startup-error-help">
        The app reads <code>{configUrl()}</code> (network <code>wharfedale/&lt;genesis hash&gt;</code>, native asset,
        Esplora, registry and faucet URLs) and checks that the Esplora API serves that genesis block.
        With the Docker setup, start the Wharfedale network and run <code>make run</code>; for <code>pnpm dev</code>, run <code>make dev-config</code>.
      </p>
      <button className="button secondary" type="button" onClick={() => window.location.reload()}>
        <RefreshCw size={15} /> Retry
      </button>
    </main>
  );
}
