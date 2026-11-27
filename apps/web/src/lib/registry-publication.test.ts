import { describe, expect, it, vi } from "vitest";

import { canonicalRegistryContent, publishRegistryFile } from "./registry";

const path = `deployments/${"ab".repeat(32)}.json`;
const content = { schema: "simplicity-damp-registry-v1", asset: { name: "X" } };

function reply(status: number, body: unknown) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
}

describe("publishing through the registry service", () => {
  it("posts the path, the canonical bytes and the signature", async () => {
    const request = reply(200, { path, stored: true });
    await expect(publishRegistryFile(path, content, "aa".repeat(64), request)).resolves.toEqual({ path, stored: true });
    const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/registry\/publish$/);
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ path, content: canonicalRegistryContent(content), signature: "aa".repeat(64) });
  });

  it("reports the service's refusal", async () => {
    const request = reply(403, { error: "the signature is not the issuer's" });
    await expect(publishRegistryFile(path, content, "00", request)).rejects.toThrow(/refused .*the signature is not the issuer's/);
  });

  it("refuses paths outside the registry layout before sending", async () => {
    const request = reply(200, {});
    await expect(publishRegistryFile("../index.html", content, "00", request)).rejects.toThrow(/registry path/);
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects an answer for another path", async () => {
    const request = reply(200, { path: "deployments/other.json", stored: true });
    await expect(publishRegistryFile(path, content, "00", request)).rejects.toThrow(/unexpected answer/);
  });
});
