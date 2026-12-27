/** Only selectTab accepts the exact opaque ID returned by the session-local tab list. */
export function validateBrowserTabSelection(args: Record<string, unknown>): void {
  if (args.action === "selectTab") {
    if (typeof args.tabId !== "string" || !args.tabId || args.tabId.trim() !== args.tabId) {
      throw new Error("selectTab requires an exact non-empty tabId from tabs.");
    }
  } else if (Object.prototype.hasOwnProperty.call(args, "tabId")) {
    throw new Error("tabId is only allowed for selectTab.");
  }
}
