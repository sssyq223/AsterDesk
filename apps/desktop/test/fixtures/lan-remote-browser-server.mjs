import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "helpers", "ts-import-hooks.mjs")));

const { createAgentHostBridge } = await import("../../electron/main/agent-host-bridge.ts");
const { startLanRemoteServer } = await import("../../electron/main/lan-remote-server.ts");
const { IPC } = await import("@asterdesk/shared");

const dataDir = await mkdtemp(join(tmpdir(), "asterdesk-lan-browser-"));
const session = {
  id: "browser-test-session",
  title: "手机端布局与历史对话预览",
  mode: "agent",
  permissionMode: "ask",
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
  messages: [
    { id: "u1", role: "user", content: "帮我检查一下今天的项目进度。", createdAt: new Date(0).toISOString(), status: "complete" },
    { id: "a1", role: "assistant", content: "已完成局域网配对、设备去重和数据库兼容修复。手机端页面正在优化中。", createdAt: new Date(1).toISOString(), status: "complete" },
  ],
};
const host = {
  async call(method) {
    if (method === "session.list") return { sessions: [session] };
    if (method === "projects.list") return { projects: [] };
    if (method === "session.get") return { session };
    if (method.startsWith("session.queue")) return { entries: [] };
    if (method === "permissions.pending") return { requests: [] };
    throw new Error(`unexpected host call: ${method}`);
  },
};
const bridge = createAgentHostBridge({
  channels: IPC.invoke,
  getHost: () => host,
  isSessionBusy: () => false,
  log: () => undefined,
  invoke: async (channel) => channel === IPC.invoke.agentPrompt ? { accepted: true, turnId: "rt_browser" } : {},
});

process.env.ASTERDESK_LAN_REMOTE_HOST = "127.0.0.1";
process.env.ASTERDESK_LAN_REMOTE_PORT = "0";
const app = await startLanRemoteServer({ dataDir, bridge, log: () => undefined });
const directPairing = await app.issuePairing({ pairingLifetimeMs: 10 * 60_000, deviceLifetimeMs: 10 * 60_000 });
const manualPairing = await app.issuePairing({ pairingLifetimeMs: 10 * 60_000, deviceLifetimeMs: 10 * 60_000 });
process.stdout.write(`${JSON.stringify({ url: directPairing.url, manualToken: manualPairing.token, port: app.address.port })}\n`);

async function stop() {
  await app.stop();
  await rm(dataDir, { recursive: true, force: true });
}

process.once("SIGINT", () => void stop().finally(() => process.exit(0)));
process.once("SIGTERM", () => void stop().finally(() => process.exit(0)));
await new Promise(() => undefined);
