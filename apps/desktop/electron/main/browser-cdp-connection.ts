import type { WebContents } from "electron";

export const BROWSER_CDP_PROTOCOL = "1.3";

type Client = {
  onMessage(method: string, params: unknown): void;
  onDisconnect(): void;
};

export interface BrowserCdpLease {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  isCurrent(): boolean;
  release(): void;
  initializeAutomation(): Promise<void>;
}

const connections = new WeakMap<WebContents, Connection>();

function disconnected() {
  return Object.assign(new Error("Browser debugger disconnected"), { code: "UNAVAILABLE" });
}

/** One physical debugger generation. Never look up the native getter during disposal. */
class Connection {
  private readonly session: WebContents["debugger"];
  private readonly owned: boolean;
  private readonly clients = new Set<Client>();
  private initialization?: Promise<void>;

  constructor(private readonly wc: WebContents) {
    this.session = wc.debugger;
    this.owned = !this.session.isAttached();
    if (this.owned) this.session.attach(BROWSER_CDP_PROTOCOL);
    this.session.on("message", this.message);
    this.session.on("detach", this.disconnect);
    wc.once("destroyed", this.disconnect);
  }

  current(): boolean {
    return connections.get(this.wc) === this && !this.wc.isDestroyed() && this.session.isAttached();
  }

  private message = (_event: unknown, method: string, params: unknown) => {
    for (const client of [...this.clients]) {
      if (this.clients.has(client)) client.onMessage(method, params);
    }
  };

  disconnect = () => {
    if (connections.get(this.wc) !== this) return;
    connections.delete(this.wc);
    this.session.off("message", this.message);
    this.session.off("detach", this.disconnect);
    this.wc.removeListener("destroyed", this.disconnect);
    const clients = [...this.clients];
    this.clients.clear();
    for (const client of clients) client.onDisconnect();
  };

  private async initialize() {
    // Navigation alone must not opt in to automation or Runtime events.
    for (const method of ["Console.enable", "Page.enable", "DOM.enable", "Accessibility.enable"]) {
      if (!this.current()) throw disconnected();
      await this.session.sendCommand(method);
    }
  }

  acquire(client: Client): BrowserCdpLease {
    this.clients.add(client);
    const isCurrent = () => this.clients.has(client) && this.current();
    return {
      isCurrent,
      initializeAutomation: async () => {
        if (!isCurrent()) throw disconnected();
        this.initialization ??= this.initialize().catch(error => {
          this.initialization = undefined;
          throw error;
        });
        await this.initialization;
        if (!isCurrent()) throw disconnected();
      },
      send: async (method, params) => {
        if (!isCurrent()) throw disconnected();
        const response: unknown = await this.session.sendCommand(method, params);
        if (!isCurrent()) throw disconnected();
        return response;
      },
      release: () => {
        if (!this.clients.delete(client) || this.clients.size) return;
        const detach = this.owned && this.current();
        this.disconnect();
        if (detach) {
          try { this.session.detach(); }
          catch (error) { console.warn("[browser] debugger detach failed", String(error)); }
        }
      },
    };
  }
}

export function acquireBrowserCdp(
  wc: WebContents,
  onMessage: Client["onMessage"],
  onDisconnect: Client["onDisconnect"],
): BrowserCdpLease {
  if (wc.isDestroyed()) throw disconnected();
  let connection = connections.get(wc);
  if (connection && !connection.current()) {
    connection.disconnect();
    connection = connections.get(wc);
  }
  if (!connection) {
    connection = new Connection(wc);
    connections.set(wc, connection);
  }
  return connection.acquire({ onMessage, onDisconnect });
}
