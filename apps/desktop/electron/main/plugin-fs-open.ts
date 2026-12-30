import { statSync } from "node:fs";
import { extname } from "node:path";

type Audit = { pluginId: string; api: string; ok: boolean; errorCode?: string; ts: number; path: string };
type Dependencies = {
  pluginId: string;
  resolve: (path: string) => Promise<{ full: string; rel: string }>;
  openPath: (path: string) => Promise<void>;
  revealPath?: (path: string) => Promise<void>;
  prepareOpenInBrowser?: () => (path: string) => Promise<void>;
  audit?: (entry: Audit) => void;
};

function failure(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

/** Host-mediated file presentation shares the existing read authorization path. */
export function createPluginFileOpenActions(deps: Dependencies) {
  async function perform(kind: "openDefault" | "reveal" | "openInBrowser", path: string): Promise<void> {
    const openInBrowser = kind === "openInBrowser" ? deps.prepareOpenInBrowser?.() : undefined;
    const { full, rel } = await deps.resolve(path);
    const audit = (ok: boolean, errorCode?: string) => deps.audit?.({
      pluginId: deps.pluginId, api: `fs.${kind}`, ok, ts: Date.now(), path: rel,
      ...(errorCode ? { errorCode } : {}),
    });
    if (!statSync(full).isFile()) {
      audit(false, "INVALID_ARGUMENT");
      const message = kind === "openDefault" ? "only files can be opened with the default app"
        : kind === "reveal" ? "only files can be revealed in the file manager" : "only files can be opened in the Browser";
      throw failure("INVALID_ARGUMENT", message);
    }
    if (kind === "openInBrowser" && ![".html", ".htm", ".xhtml"].includes(extname(full).toLowerCase())) {
      audit(false, "INVALID_ARGUMENT");
      throw failure("INVALID_ARGUMENT", "only HTML files can be opened in the Browser");
    }
    const open = kind === "openDefault" ? deps.openPath : kind === "reveal" ? deps.revealPath : openInBrowser;
    if (!open) {
      audit(false, "UNSUPPORTED");
      throw failure("UNSUPPORTED", kind === "reveal" ? "revealPath service missing" : "Browser preview service missing");
    }
    try {
      await open(full);
    } catch (error) {
      const code = kind === "openInBrowser" && error && typeof error === "object" && "code" in error
        ? String(error.code) : kind === "reveal" ? "REVEAL_FAILED" : "OPEN_FAILED";
      audit(false, code);
      throw failure(code, error instanceof Error ? error.message : String(error));
    }
    audit(true);
  }
  return {
    openDefault: (path: string) => perform("openDefault", path),
    reveal: (path: string) => perform("reveal", path),
    openInBrowser: (path: string) => perform("openInBrowser", path),
  };
}
