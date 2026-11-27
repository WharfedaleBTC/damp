import { signRegistryPublication } from "./damp-signer";
import { publicManifest, type Deployment } from "./domain";
import { canonicalRegistryContent, publishRegistryFile } from "./registry";

/**
 * Publishes one registry file of `deployment` through the registry service: the active wallet
 * signs the path and canonical bytes with the deployment's issuer key, and the service checks
 * the signature and the chain before it stores the file.
 */
export async function publishWithIssuerKey(deployment: Deployment, path: string, content: unknown) {
  if (deployment.issuerDerivationIndex === undefined) {
    throw new Error("This wallet holds no issuer control for this deployment. Attach it first.");
  }
  const signature = await signRegistryPublication({
    deployment: publicManifest(deployment),
    issuerDerivationIndex: deployment.issuerDerivationIndex,
    path,
    content: canonicalRegistryContent(content),
  });
  return publishRegistryFile(path, content, signature);
}
