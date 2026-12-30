import { describe, expect, it, vi } from "vitest";
import { version } from "../../../package.json";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
vi.mock("@asterdesk/remote-web", () => ({
  mobileClientHtml: (options: { appVersion: string; mode: string }) =>
    JSON.stringify(options),
}));

import worker from "./index";
import type { RelayEnv } from "./room";

describe("relay mobile page", () => {
  it("serves uncached HTML with the current root build version", async () => {
    const response = await worker.fetch(new Request("https://relay.test/"), {} as RelayEnv);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(JSON.parse(await response.text())).toMatchObject({ appVersion: version, mode: "relay" });
  });
});
