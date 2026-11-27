import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Served at the web root by nginx next to /config.json, /esplora/, /registry/ and /api/faucet
// (damp/docker/nginx.conf.template). `pnpm dev` proxies those to the running container
// (`make run`; DAMP_WEB_URL overrides it) and serves public/config.json (`make dev-config`).
const upstream = process.env.DAMP_WEB_URL ?? "http://localhost:8091";

// Unit tests run without the wasm-pack output; they then load a stub that fails when called.
const signerModule = fileURLToPath(new URL("./src/generated/damp-signer/simplicity_damp_signer.js", import.meta.url));
const signerStub = fileURLToPath(new URL("./src/test/damp-signer-stub.ts", import.meta.url));
const testAlias = existsSync(signerModule)
  ? []
  : [{ find: /^.*\/generated\/damp-signer\/simplicity_damp_signer(?:\.js)?$/, replacement: signerStub }];

export default defineConfig({
  plugins: [react()],
  base: "/",
  build: { target: "es2022" },
  server: {
    proxy: {
      "/esplora": { target: upstream, changeOrigin: true },
      "/registry": { target: upstream, changeOrigin: true },
      "/api/faucet": { target: upstream, changeOrigin: true },
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: "./src/test/setup.ts",
    alias: testAlias,
  },
});
