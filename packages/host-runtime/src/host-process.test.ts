import { describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION } from "@asterdesk/shared";
import { HostProcess } from "./host-process.js";

describe("HostProcess trusted handshake", () => {
  it("identifies the host orchestrator before using private owner-input RPCs", async () => {
    const host = new HostProcess({ binaryPath: "unused-in-unit-test" });
    const call = vi.spyOn(host, "call").mockResolvedValue({ protocolVersion: PROTOCOL_VERSION });
    await host.handshake();
    expect(call).toHaveBeenCalledWith("app.handshake", {
      protocolVersion: PROTOCOL_VERSION,
      clientName: "pi-host",
    });
  });
});
