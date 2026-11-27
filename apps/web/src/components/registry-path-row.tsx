import type { ReactNode } from "react";

import { ClipboardCopyButton, type ClipboardNotice } from "./copyable-address";

/** A registry destination: the full path on its own line, its actions below it. */
export function RegistryPathRow({
  label,
  path,
  actions,
  onNotice,
}: {
  label: string;
  path: string;
  actions?: ReactNode;
  onNotice?: (notice: ClipboardNotice) => void;
}) {
  return (
    <div className="registry-path-row">
      <code className="registry-path" title={path}>{path}</code>
      <div className="registry-path-row__actions">
        <ClipboardCopyButton
          value={path}
          resetKey={path}
          accessibleLabel={`Copy destination path for ${label}`}
          idleLabel="Copy path"
          copiedLabel="Path copied"
          className="button secondary button--sm"
          onNotice={onNotice}
        />
        {actions}
      </div>
    </div>
  );
}

/** How to publish a downloaded registry file: the registry is a static directory next to the app. */
export function RegistryPublishNote({ filename, path, deployment = false }: { filename?: string; path?: string; deployment?: boolean }) {
  return (
    <p className="registry-publish-note hint">
      Place the file in the registry directory at that path, byte for byte{deployment ? ", and list the deployment ID in deployments/index.json" : ""}. With the Docker setup:{" "}
      <code>make publish FILE={filename ? `~/Downloads/${filename}` : "<downloaded file>"} TO={path ?? "<path>"}</code>
      {deployment ? " (it updates the index too)." : "."}
    </p>
  );
}
