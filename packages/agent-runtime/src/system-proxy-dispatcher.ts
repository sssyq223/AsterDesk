import { Agent, type Dispatcher } from "undici";

/** Chromium evaluates OS proxy settings, including PAC and bypass rules. */
export type SystemProxyResolver = (url: string) => Promise<string>;

export function systemProxyUrl(result: string): string | null {
  for (const entry of result.split(";")) {
    const [kind, address] = entry.trim().split(/\s+/);
    if (kind === "DIRECT") return null;
    const scheme = ({ PROXY: "http", HTTPS: "https", SOCKS5: "socks5" } as Record<string, string>)[kind];
    if (!scheme || !address) continue;
    const url = new URL(`${scheme}://${address}`);
    if (!url.hostname || url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
      throw new Error("Invalid system proxy address");
    }
    return url.href;
  }
  // A failed/unsupported PAC result must not silently bypass the user's proxy.
  throw new Error("System proxy resolution returned no supported route");
}

/** Resolve every request; reuse connections, never cache PAC decisions by host. */
export function createSystemProxyDispatcher(
  resolve: SystemProxyResolver,
  createProxy: (url: string) => Dispatcher,
): { dispatcher: Dispatcher; close: () => Promise<void> } {
  const direct = new Agent();
  const proxies = new Map<string, Dispatcher>();
  const pending = new Set<Promise<void>>();
  let closing = false;
  const dispatcher = direct.compose(() => (options, handler) => {
    if (closing) {
      handler.onError?.(new Error("System proxy dispatcher is closing"));
      return false;
    }
    const request = (async () => {
      try {
        const target = new URL(options.path, String(options.origin));
        const proxy = systemProxyUrl(await resolve(target.href));
        let route: Dispatcher = direct;
        if (proxy) {
          route = proxies.get(proxy) ?? createProxy(proxy);
          proxies.set(proxy, route);
        }
        route.dispatch(options, handler);
      } catch (error) {
        handler.onError?.(error instanceof Error ? error : new Error(String(error)));
      }
    })();
    pending.add(request);
    void request.finally(() => pending.delete(request));
    return true;
  });
  return {
    dispatcher,
    async close() {
      closing = true;
      await Promise.allSettled(pending);
      await Promise.all([direct, ...proxies.values()].map((route) => route.close()));
    },
  };
}
