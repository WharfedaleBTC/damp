// Copying text. The Clipboard API exists only on secure origins (HTTPS or localhost) and may
// refuse; on plain HTTP (a server without TLS) fall back to a hidden textarea and
// `execCommand("copy")`, which browsers still support from a click or tap. Throws when neither
// works: the Clipboard API's own error if it refused, otherwise that copying is unavailable.
export async function copyText(text: string): Promise<void> {
  let refused: unknown = null;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch (error) {
      refused = error;
    }
  }
  if (copyWithSelection(text)) return;
  throw refused ?? new Error("Clipboard access is unavailable in this browser.");
}

function copyWithSelection(text: string) {
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.top = "0";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  area.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = typeof document.execCommand === "function" && document.execCommand("copy");
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}
