import "@testing-library/jest-dom/vitest";

import { setRuntimeConfig } from "../lib/runtime-config";
import { testRuntimeConfig } from "./fixtures";

// Every test runs against one synthetic Wharfedale chain; modules read /config.json values lazily.
setRuntimeConfig(testRuntimeConfig);
