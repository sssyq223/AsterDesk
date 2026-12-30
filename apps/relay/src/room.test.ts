import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected ctx: DurableObjectState, protected env: unknown) {}
  },
}));

import { hashToken, type PairState } from "./pairing";
import { PairRoom, type RelayEnv } from "./room";

const START = Date.UTC(2026, 11, 1);
const RETENTION = 30 * 24 * 60 * 60 * 1000;
const PAIR_ID = "fixturepair123456";

class Socket {
  messages: (string | ArrayBuffer)[] = [];
  closed: { code?: number; reason?: string } | undefined;
  accept() {}
  send(message: string | ArrayBuffer) { this.messages.push(message); }
  close(code?: number, reason?: string) { this.closed = { code, reason }; }
}

function fixture() {
  const data = new Map<string, unknown>();
  let alarmAt: number | undefined;
  const sockets = new Map<Socket, string[]>();
  const storage = {
    async get<T>(key: string): Promise<T | undefined> { return structuredClone(data.get(key)) as T | undefined; },
    async put(key: string, value: unknown) { data.set(key, structuredClone(value)); },
    async setAlarm(time: number) { alarmAt = time; },
    async deleteAlarm() { alarmAt = undefined; },
    async deleteAll() { data.clear(); alarmAt = undefined; },
  };
  const ctx = {
    storage,
    setWebSocketAutoResponse() {},
    getWebSockets(tag?: string) { return [...sockets].filter(([, tags]) => !tag || tags.includes(tag)).map(([socket]) => socket); },
    getTags(socket: Socket) { return sockets.get(socket) ?? []; },
    acceptWebSocket(socket: Socket, tags: string[]) { sockets.set(socket, tags); },
  };
  const room = new PairRoom(ctx as unknown as DurableObjectState, {} as RelayEnv);
  const request = (path: string, options: { body?: unknown; host?: boolean; cookie?: string; websocket?: boolean } = {}) => room.fetch(new Request(
    "https://relay.internal" + path,
    {
      method: options.body ? "POST" : "GET",
      headers: {
        "x-pair-id": PAIR_ID,
        ...(options.host ? { authorization: "Bearer host-token" } : {}),
        ...(options.cookie ? { cookie: options.cookie } : {}),
        ...(options.websocket ? { upgrade: "websocket" } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    },
  ));
  const claim = () => request("/claim", { body: { guestPublicKey: "g".repeat(43), deviceName: "phone" } });
  const enroll = async (deviceExpiresAt?: number) => {
    expect((await request("/request", { body: { hostPublicKey: "h".repeat(43), hostTokenHash: await hashToken("host-token"), deviceExpiresAt } })).status).toBe(200);
    const response = await claim();
    expect(response.status).toBe(200);
    return response.headers.get("set-cookie")!.split(";")[0]!;
  };
  return { data, storage, room, request, claim, enroll, sockets, alarmAt: () => alarmAt };
}

describe("paired room lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    vi.stubGlobal("WebSocketRequestResponsePair", class {});
    vi.stubGlobal("WebSocketPair", class { 0 = new Socket(); 1 = new Socket(); });
    const NativeResponse = Response;
    vi.stubGlobal("Response", class extends NativeResponse {
      private upgrade: boolean;
      constructor(body?: BodyInit | null, init?: ResponseInit) {
        super(body, init?.status === 101 ? { ...init, status: 200 } : init);
        this.upgrade = init?.status === 101;
      }
      override get status() { return this.upgrade ? 101 : super.status; }
    });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it.each([true, false])("reopens an enrolled phone after 10 minutes, disconnects, and revokes (explicit expiry: %s)", async (explicit) => {
    const f = fixture();
    const cookie = await f.enroll(explicit ? START + RETENTION : undefined);
    expect(f.alarmAt()).toBe(START + RETENTION);
    vi.setSystemTime(START + 11 * 60 * 1000);
    expect((await f.request("/status", { host: true })).status).toBe(200);
    expect((await f.request("/connect", { host: true, websocket: true })).status).toBe(101);
    expect((await f.request("/connect", { cookie, websocket: true })).status).toBe(101);
    expect(f.sockets.size).toBe(2);
    const guest = [...f.sockets].find(([, tags]) => tags.includes("guest"))![0];
    await f.room.webSocketClose(guest as unknown as WebSocket);
    expect(f.alarmAt()).toBe(START + RETENTION);
    await f.room.alarm(); // A stale claim-window alarm must not remove the paired room.
    expect(f.data.has("state")).toBe(true);
    expect(f.alarmAt()).toBe(START + RETENTION);
    expect((await f.request("/connect", { cookie, websocket: true })).status).toBe(101);
    expect((await f.request("/delete", { host: true })).status).toBe(200);
    expect(f.data.has("state")).toBe(false);
    expect([...f.sockets.keys()].every((socket) => socket.closed?.reason === "revoked")).toBe(true);
    expect((await f.request("/status", { host: true })).status).toBe(404);
  });

  it.each(["explicit", "legacy"])("expires %s paired records exactly at the device deadline", async (kind) => {
    const f = fixture();
    await f.enroll(START + RETENTION);
    if (kind === "legacy") {
      const state = f.data.get("state") as PairState;
      delete state.deviceExpiresAt;
      await f.storage.setAlarm(START + 10 * 60 * 1000);
    }
    vi.setSystemTime(START + 11 * 60 * 1000);
    await f.room.alarm();
    expect(f.data.has("state")).toBe(true);
    expect(f.alarmAt()).toBe(START + RETENTION);
    const status = await f.request("/status", { host: true });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ state: "paired", deviceExpiresAt: START + RETENTION });
    vi.setSystemTime(START + RETENTION);
    expect((await f.request("/status", { host: true })).status).toBe(410);
    await f.room.alarm();
    expect(f.data.has("state")).toBe(false);
  });

  it("rejects repeat claims without changing state, cookie, or retention alarm", async () => {
    const f = fixture();
    await f.enroll(START + RETENTION);
    const before = structuredClone(f.data.get("state"));
    vi.setSystemTime(START + 11 * 60 * 1000);
    const duplicate = await f.claim();
    expect(duplicate.status).toBe(409);
    expect(duplicate.headers.has("set-cookie")).toBe(false);
    expect(f.data.get("state")).toEqual(before);
    expect(f.alarmAt()).toBe(START + RETENTION);
  });

  it("still expires unclaimed invitations at their deadline", async () => {
    const f = fixture();
    await f.request("/request", { body: { hostPublicKey: "h".repeat(43), hostTokenHash: await hashToken("host-token") } });
    vi.setSystemTime(START + 10 * 60 * 1000);
    expect((await f.request("/status", { host: true })).status).toBe(410);
    expect((await f.claim()).status).toBe(410);
    await f.room.alarm();
    expect(f.data.has("state")).toBe(false);
  });
});
