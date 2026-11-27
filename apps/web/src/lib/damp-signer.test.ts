import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

import * as signerModule from "../generated/damp-signer/simplicity_damp_signer";
import deploymentFixture from "../../../../registry/fixtures/deployment.valid.json";
import policyFixture from "../../../../registry/fixtures/policy.valid.json";
import policyVectors from "../../../../fixtures/policy-vectors.json";
import { testNetwork } from "../test/fixtures";

// Integration tests of the real wasm-pack output; skipped until src/generated/damp-signer is built.
const wasm = fileURLToPath(new URL(
  ["..", "generated", "damp-signer", "simplicity_damp_signer_bg.wasm"].join("/"),
  import.meta.url,
));
const built = existsSync(wasm);

beforeAll(async () => {
  if (built) await signerModule.default(await readFile(wasm));
});

describe.skipIf(!built)("DAMP signer WebAssembly", () => {
  it("matches every shared Rust policy digest vector", () => {
    for (const vector of policyVectors) {
      expect(signerModule.buildBlacklist(vector.entries, vector.treeDepth)).toEqual(vector);
    }
  });

  it("rejects invalid numeric coordinates without truncating them", () => {
    const signer = new signerModule.DampSigner(
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      testNetwork,
    );
    try {
      for (const depth of [-1, 4.5, 260, 2 ** 32 + 4, NaN, Infinity, "4", undefined]) {
        expect(() => signerModule.buildBlacklist([], depth)).toThrow();
      }
      for (const branch of [-1, 0.5, 2, 256, "0", undefined]) {
        expect(() => signer.deriveWalletAddress(branch, 0)).toThrow();
      }
      for (const index of [-1, 0.5, 2 ** 31, 2 ** 32, "0", undefined]) {
        expect(() => signer.deriveWalletAddress(0, index)).toThrow();
      }
    } finally {
      signer.free();
    }
  });

  it("matches the canonical deployment identity after parsing", () => {
    expect(signerModule.validateDeployment(deploymentFixture)).toBe(policyFixture.deploymentId);
    expect(policyFixture.deploymentId).toBe("fcfcfa9f9ac2229d0ccdc946f69c12d3dc508e9294ba78b105a14ccab3be703b");
  });

  it("derives stable LWK addresses and builds a D4 blacklist", () => {
    const signer = new signerModule.DampSigner(
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      testNetwork,
    );
    const first = signer.deriveWalletAddress(0, 0) as { confidentialAddress: string; scriptPubkey: string };
    const again = signer.deriveWalletAddress(0, 0) as typeof first;
    expect(again).toEqual(first);
    // Confidential P2TR wallet address (blech32 hrp `wfc`), BIP86 m/86'/1'/0'/0/0.
    expect(first.confidentialAddress).toMatch(/^wfc1/);
    expect(first.scriptPubkey).toMatch(/^5120[0-9a-f]{64}$/);

    const built = signerModule.buildBlacklist([], 4) as { entryCount: number; treeDepth: number };
    expect(built).toMatchObject({ entryCount: 0, treeDepth: 4 });
    signer.free();
  });
});

describe("plain JSON from the signer", () => {
  it("turns nested Maps into objects", async () => {
    const { plainJson } = await import("./damp-signer");
    expect(plainJson(new Map<string, unknown>([["outputs", [new Map([["amount", "5"]])]], ["n", 1]]))).toEqual({ outputs: [{ amount: "5" }], n: 1 });
  });
});
