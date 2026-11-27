import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bytesToHex, hexToBytes, sha256, sha256Hex } from "./bytes";

describe("byte encoding", () => {
  it("round-trips bytes including leading zeros and empty arrays", () => {
    expect(bytesToHex(hexToBytes("00017fff"))).toBe("00017fff");
    expect(bytesToHex(hexToBytes(""))).toBe("");
  });

  it.each(["0", "AB", "gg", "00 01"])("rejects noncanonical hex %s", (value) => {
    expect(() => hexToBytes(value)).toThrow("Expected lowercase hexadecimal bytes.");
  });

  it("hashes decoded bytes using the SHA-256 abc test vector", async () => {
    const expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect(await sha256Hex("616263")).toBe(expected);
    expect(await sha256Hex(new TextEncoder().encode("abc"))).toBe(expected);
    await expect(sha256Hex("")).rejects.toThrow("Expected lowercase hexadecimal bytes.");
  });

  it("matches the FIPS 180-4 vectors without Web Crypto", () => {
    const text = (value: string) => bytesToHex(sha256(new TextEncoder().encode(value)));
    expect(text("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(text("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
    expect(text("a".repeat(1_000_000))).toBe("cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
  });

  it("agrees with Node's SHA-256 across every padding boundary", () => {
    for (let length = 0; length <= 200; length += 1) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 31 + length) & 0xff);
      expect(bytesToHex(sha256(bytes))).toBe(createHash("sha256").update(bytes).digest("hex"));
    }
  });
});
