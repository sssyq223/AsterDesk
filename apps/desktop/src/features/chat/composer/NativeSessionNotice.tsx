import type { TFunction } from "i18next";

function readOnlyMessage(reason: string | undefined, t: TFunction): string {
  switch (reason) {
    case "legacy-format": return t("chat.nativeReadOnly.legacyFormat");
    case "busy": return t("chat.nativeReadOnly.busy");
    case "changed-externally": return t("chat.nativeReadOnly.changedExternally");
    case "invalid-session": return t("chat.nativeReadOnly.invalidSession");
    case "missing-cwd": return t("chat.nativeReadOnly.missingCwd");
    case "missing-trailing-newline": return t("chat.nativeReadOnly.missingTrailingNewline");
    case "provider-unavailable": return t("chat.nativeReadOnly.providerUnavailable");
    case "project-untrusted": return t("chat.nativeReadOnly.projectUntrusted");
    default: return t("chat.nativeReadOnly.unavailable");
  }
}

export function NativeSessionNotice({ reason, t }: { reason?: string; t: TFunction }) {
  return <div className="composer-status" role="status">{readOnlyMessage(reason, t)}</div>;
}
