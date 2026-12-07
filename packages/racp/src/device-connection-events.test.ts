import { describe, expect, it } from "vitest";
import { OWNER_TOKEN, VIEWER_TOKEN, flush, harness } from "./test-harness.js";

describe("device transport lifecycle notifications", () => {
  it("reports accepted/released device transports once and ignores normal RPC traffic", async () => {
    const changes: Array<[string, boolean]> = [];
    const h = await harness({ limits: { maxConnectedClients: 1 }, onDeviceConnectionChanged: (id, connected) => changes.push([id, connected]) });
    try {
      const { client } = await h.connect(OWNER_TOKEN);
      expect(changes).toEqual([["dev_owner", true]]);
      for (let index = 0; index < 3; index++) await client.request("connection/ping");
      await expect(h.connect(VIEWER_TOKEN)).rejects.toThrow();
      expect(changes).toEqual([["dev_owner", true]]);
      await client.close();
      h.server.disconnectDevice("dev_owner");
      await flush();
      expect(changes).toEqual([["dev_owner", true], ["dev_owner", false]]);
    } finally { h.server.close(); }
  });

  it("does not treat an invitation-only connection as an authorized device", async () => {
    const changes: string[] = [];
    const h = await harness({ onDeviceConnectionChanged: id => changes.push(id) });
    try {
      const invitation = await h.authenticator.issuePairingToken(60_000);
      const { client } = await h.connect(invitation.token);
      await client.close();
      expect(changes).toEqual([]);
    } finally { h.server.close(); }
  });

  it("keeps authentication and cleanup operational when a lifecycle observer throws", async () => {
    const h = await harness({ onDeviceConnectionChanged: () => { throw new Error("Fixture observer failed"); } });
    try {
      const { client } = await h.connect(OWNER_TOKEN);
      await expect(client.request("connection/ping")).resolves.toBeDefined();
      await client.close();
    } finally { h.server.close(); }
  });
});
