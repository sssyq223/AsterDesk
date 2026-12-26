import { catalogs, resolveLocale } from "@asterdesk/i18n";
import type { PluginSummary } from "@asterdesk/shared";
import type { MessageBoxOptions } from "electron";
import type { HostProcess } from "../host-process";
import { explicitSessionGrants } from "../plugin-session-history-access";

type Review = { id: string; version: string; permissions: string[]; shasum?: string };
type Install = { result: { plugin: PluginSummary } };
type Method = "plugins.installFromPackage" | "plugins.installFromPath";

/** Only the native picker selects the source. No renderer-provided grant, identity or digest. */
export function createLocalPluginInstaller(
  getHost: () => HostProcess | null,
  locale: () => string,
  prompt: (options: MessageBoxOptions) => Promise<{ response: number }>,
) {
  return async (method: Method, path: string): Promise<Install | null> => {
    const host = getHost();
    if (!host) throw new Error("Host unavailable");
    const { review } = await host.call<{ review: Review }>(method, { path, reviewOnly: true });
    const strings = catalogs[resolveLocale(locale())].plugins;
    const grants = [...explicitSessionGrants].filter(key => review.permissions.includes(key));
    const archive = method === "plugins.installFromPackage";
    if (archive && !/^[a-f0-9]{64}$/i.test(review.shasum ?? "")) throw new Error("Invalid package digest");
    for (const grant of grants) {
      if (getHost() !== host) throw new Error("Host changed during permission review");
      const key = grant as keyof typeof strings.permissionHelp;
      const { response } = await prompt({
        type: "warning", noLink: true, defaultId: 0, cancelId: 0,
        title: strings.permissionReview,
        message: `${strings.riskHigh}: ${strings.permissions[key]}`,
        detail: `${review.id} @ ${review.version}\n\n${strings.permissionHelp[key]}\n\n${grant}`,
        buttons: [strings.cancel, strings.acceptInstall],
      });
      if (response !== 1) return null;
    }
    if (getHost() !== host) throw new Error("Host changed during permission review");
    // Without an explicit review, leave the legacy grant path intact. Rust will
    // refuse a directory changed to request any new history grant in the interim.
    return host.call<Install>(method, {
      path, enable: true, expectedPluginId: review.id, expectedVersion: review.version,
      ...(archive ? { expectedShasum: review.shasum } : {}),
      ...(grants.length ? { grantedPermissions: review.permissions } : {}),
    });
  };
}
