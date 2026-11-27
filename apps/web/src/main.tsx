import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { StartupError } from "./components/startup-error";
import { userFacingError } from "./lib/domain";
import { loadRuntimeConfig, verifyConfiguredChain } from "./lib/runtime-config";
import "./styles.css";

const root = createRoot(document.getElementById("root")!);

async function start() {
  try {
    const config = await loadRuntimeConfig();
    await verifyConfiguredChain(config);
  } catch (error) {
    root.render(<StartupError message={userFacingError(error)} />);
    return;
  }
  // The app modules read the runtime configuration, so they load only after it is in place.
  const { App } = await import("./app");
  root.render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void start();
