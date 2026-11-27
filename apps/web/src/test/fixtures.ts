import manifest from "../../../../registry/fixtures/deployment.valid.json";
import policy from "../../../../registry/fixtures/policy.valid.json";
import {
  protocolId, registrySchema,
  type Deployment, type DeploymentManifest,
} from "../lib/domain";
import type { RuntimeConfigInput } from "../lib/runtime-config";

/** The chain of registry/fixtures: genesis 02…02, native (fee) asset 01…01. */
export const testGenesisHash = "02".repeat(32);
export const testNetwork = `wharfedale/${testGenesisHash}`;
export const testNativeAssetId = "01".repeat(32);
export const testRuntimeConfig: RuntimeConfigInput = {
  network: testNetwork,
  nativeAsset: { id: testNativeAssetId, ticker: "WBTC", name: "Wrapped Bitcoin", precision: 8 },
  esploraUrl: "http://esplora.test/esplora",
  registryUrl: "http://registry.test/registry/",
  faucetUrl: "/api/faucet",
  explorerUrl: "http://explorer.test",
};

// Shared synthetic inputs for Rust, registry-schema and web tests.
export function manifestFixture(overrides: Partial<DeploymentManifest> = {}): DeploymentManifest {
  return {
    ...manifest,
    schema: registrySchema,
    protocol: protocolId,
    verifierAssetAmount: 1,
    network: testNetwork,
    supplyMode: "fixed",
    ...overrides,
  };
}

export function deploymentFixture(overrides: Partial<Deployment> = {}): Deployment {
  return {
    ...manifestFixture(),
    deploymentId: policy.deploymentId,
    confirmations: 2,
    publication: "published",
    ...overrides,
  };
}
