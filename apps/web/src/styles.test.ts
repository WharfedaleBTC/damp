import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const stylesheet = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "styles.css"), "utf8");

describe("Wharfedale design language", () => {
  it("defines the signal green, the accent and the two type faces", () => {
    expect(stylesheet).toContain("--signal: #072a1d;");
    expect(stylesheet).toContain("--accent: #cdeb3f;");
    expect(stylesheet).toMatch(/--font-sans: 'Archivo'/);
    expect(stylesheet).toMatch(/--font-mono: 'IBM Plex Mono'/);
  });

  it("uses square corners everywhere", () => {
    expect(stylesheet).not.toMatch(/border-radius:\s*[1-9]/);
  });

  it("draws primary actions in signal green and keeps outline buttons readable on dark plates", () => {
    expect(stylesheet).toMatch(/\.button\.primary \{ background: var\(--signal\); color: #fff; \}/);
    expect(stylesheet).toMatch(/\.button\.outline-light \{ color: #fff; border-color: var\(--paper-30\); \}/);
  });

  it("stacks table rows on phones", () => {
    expect(stylesheet).toMatch(/@media \(width < 48rem\) \{\s*\.table-wrap \{ overflow: visible; \}/);
    expect(stylesheet).toContain("content: attr(data-label)");
  });
});
