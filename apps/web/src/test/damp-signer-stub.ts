// Stand-in for src/generated/damp-signer (wasm-pack output) when it is not built: vitest aliases
// the generated module here (vite.config.ts) so modules that import the signer still load. Tests
// that exercise signer behavior mock the module; anything else fails loudly.
const missing = () => {
  throw new Error("The damp-signer WebAssembly module is not built (src/generated/damp-signer).");
};

export default async function init(): Promise<never> {
  return missing();
}

export class DampSigner {
  constructor() {
    missing();
  }
}

export const inspectPublicTransaction = missing;
export const preparePolicy = missing;
export const validateDeployment = missing;
export const validatePolicySnapshot = missing;
export const buildBlacklist = missing;
export const proveBlacklistNonMembership = missing;
export const deriveKeyIndex = missing;
export const generateMnemonic = missing;
export const verifyAuditReport = missing;
