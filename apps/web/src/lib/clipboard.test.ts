import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText } from "./clipboard";

describe("copyText", () => {
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  afterEach(() => {
    if (original) Object.defineProperty(navigator, "clipboard", original);
    else delete (navigator as { clipboard?: unknown }).clipboard;
    vi.restoreAllMocks();
  });

  function withoutClipboardApi() {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  }

  it("falls back to a selection copy when the Clipboard API is missing (plain HTTP)", async () => {
    withoutClipboardApi();
    let copied = "";
    document.execCommand = vi.fn(() => {
      copied = (document.activeElement as HTMLTextAreaElement | null)?.value ?? document.querySelector("textarea")!.value;
      return true;
    });
    await copyText("tlq1abc");
    expect(document.execCommand).toHaveBeenCalledWith("copy");
    expect(copied).toBe("tlq1abc");
    expect(document.querySelector("textarea")).toBeNull();
  });

  it("reports that copying is unavailable when neither way works", async () => {
    withoutClipboardApi();
    document.execCommand = vi.fn(() => false);
    await expect(copyText("x")).rejects.toThrow("Clipboard access is unavailable in this browser.");
  });
});
