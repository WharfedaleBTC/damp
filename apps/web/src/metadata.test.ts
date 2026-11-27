import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const html = readFileSync(resolve("index.html"), "utf8");
const manifest = JSON.parse(readFileSync(resolve("public/site.webmanifest"), "utf8")) as Record<string, string>;

describe("public DAMP metadata", () => {
  it("does not pin a hosted origin: each Wharfedale deployment serves the app itself", () => {
    expect(html).not.toContain('rel="canonical"');
    expect(html).not.toContain("og:url");
    expect(html).not.toMatch(/github\.io|blockstream\.info|liquidtestnet/);
  });

  it("uses DAMP consistently in public page and app labels", () => {
    expect(html).toContain('<meta name="application-name" content="DAMP"');
    expect(html).toContain('<meta property="og:site_name" content="DAMP"');
    expect(html).not.toMatch(/\bAMP\b/);
    expect(manifest.short_name).toBe("DAMP");
    expect(manifest.name).toMatch(/^DAMP\b/);
    expect(JSON.stringify(manifest)).not.toMatch(/\bAMP\b/);
  });
});
