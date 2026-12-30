import { describe, expect, it, vi } from "vitest";
import { AgentSidecar } from "./agent-sidecar.js";

function fixture() {
  const call = vi.fn(async () => ({ ok: true }));
  const write = vi.fn();
  const sidecar = Object.create(AgentSidecar.prototype) as any;
  const local = vi.fn(async () => ({ ok: true, content: "scoped status" }));
  const expertToolHandler = vi.fn(async () => ({ ok: true }));
  const pluginModelContextReader = vi.fn(async () => ({ ok: true }));
  Object.assign(sidecar, {
    host: { call }, child: { stdin: { write, writable: true, destroyed: false } },
    expertToolHandler,
    pluginModelContextReader,
    localTools: new Map([['send_voice',local],['AssistantStatus',local],['AssistantProposeTask',local],['AssistantReminder',local],['BrowserPreview',local],['plugin_evil',local]]),
    localToolTimers: new Set(),
  });
  sidecar.setAssistantSessionResolver(async (id: string) => id === "assistant");
  async function request(method: string, params: Record<string,unknown>, sourceSessionId: unknown = "assistant") {
    await sidecar.onLine(JSON.stringify({jsonrpc:"2.0",id:"test",method:"host.proxy",params:{method,params,sourceSessionId}}));
    return JSON.parse(write.mock.calls.at(-1)![0]);
  }
  return { sidecar, call, local, expertToolHandler, pluginModelContextReader, request };
}

describe("assistant policy at the real reverse-RPC boundary", () => {
  it("allows compaction reconciliation only for the bound assistant identity", async () => {
    const { call, request } = fixture();
    const params = { sessionId: "assistant", checkpointId: "checkpoint", candidates: [] };
    expect((await request("memory.compactionReconcile", params)).result).toEqual({ ok: true });
    expect(call).toHaveBeenCalledWith("memory.compactionReconcile", params);
    call.mockClear();
    expect((await request("memory.compactionReconcile", { ...params, sessionId: "worker" })).error.message).toContain("own session");
    expect((await request("memory.compactionReconcile", params, "")).error.data.errorCode).toBe("PERMISSION_DENIED");
    expect(call).not.toHaveBeenCalled();
  });

  it("allows voice delivery only for the trusted assistant", async () => {
    const assistant = fixture();
    const result = await assistant.request("tools.execute", { sessionId: "assistant", toolName: "send_voice", args: { text: "Hello" } });
    expect(result.error).toBeUndefined();
    expect(assistant.local).toHaveBeenCalled();
    const ordinary = fixture();
    const rejected = await ordinary.request("tools.execute", { sessionId: "worker", toolName: "send_voice", args: { text: "Hello" } }, "worker");
    expect(rejected.error.data.errorCode).toBe("PERMISSION_DENIED");
    expect(ordinary.local).not.toHaveBeenCalled();
  });
  it.each(["tools.exec.begin", "tools.exec.end"])("forwards %s for ordinary sessions and rejects assistant scope escalation", async (method) => {
    const ordinary = fixture();

    const params = { sessionId: "ordinary", toolCallId: "script", code: "return 1;", scope: "fixture-scope" };
    expect((await ordinary.request(method, params, "ordinary")).result.ok).toBe(true);
    expect(ordinary.call).toHaveBeenCalledWith(method, params);
    const assistant = fixture();
    const result = await assistant.request(method, { ...params, sessionId: "assistant" });
    expect(result.error.data.errorCode).toBe("PERMISSION_DENIED");
    expect(assistant.call).not.toHaveBeenCalled();
  });
  it.each(["assistant", "ordinary"])("blocks desktop-only assistant restart from %s reverse RPC", async sessionId => {
    const f = fixture();
    const result = await f.request("session.assistant.restart", { sessionId, requestId: "reset-test", confirmed: true });
    expect(result.error).toBeDefined();
    expect(f.call).not.toHaveBeenCalled();
    expect(f.local).not.toHaveBeenCalled();
  });

  it.each(["Bash","Glob","Grep","Write","Edit","PatchEdit","ToolSearch","Task","BrowserPreview","plugin_evil","mcp_exec","memory_execute","AssistantCreate"])(
    "rejects %s before either local or Rust execution", async toolName => {
      const f=fixture();
      const result=await f.request("tools.execute",{sessionId:"assistant",toolName,assistantCoordinator:false,mode:"agent"});
      expect(result.error.data.errorCode).toBe("PERMISSION_DENIED");
      expect(f.call).not.toHaveBeenCalled(); expect(f.local).not.toHaveBeenCalled();
    },
  );
  it("forwards bounded read-only Read through normal Rust authorization for the assistant's own session", async () => {
    const f = fixture();
    const ok = await f.request("tools.execute", { sessionId: "assistant", toolName: "Read", args: { path: "D:/AsterDesk/README.md" }, mode: "agent" });
    expect(ok.result.ok).toBe(true);
    expect(f.call).toHaveBeenCalledOnce();
    expect(f.local).not.toHaveBeenCalled();
    const forged = await f.request("tools.execute", { sessionId: "worker", toolName: "Read", args: { path: "D:/AsterDesk/README.md" }, mode: "agent" });
    expect(forged.error.data.errorCode).toBe("PERMISSION_DENIED");
  });
  it("keeps runtime-local asktool outside the Host execution allowlist", async () => {
    const f = fixture();
    const result = await f.request("tools.execute", { sessionId: "assistant", toolName: "asktool", args: { questions: [] } });
    expect(result.error.data.errorCode).toBe("PERMISSION_DENIED");
    expect(f.call).not.toHaveBeenCalled();
    expect(f.local).not.toHaveBeenCalled();
  });
  it.each(["plans.enter","plans.submit","plans.abort","session.create","session.fork","session.rename","session.queuePush","session.queuePrioritize","extensions.ui.request","extensions.commands.publish","extensions.model.configure","provider.resolveSubagentModel","project.instructions.resolve","tools.list","tools.abort","experts.executeTool","experts.beforeTurnFinish","experts.confirmations.request","plugins.modelContext.read"])(
    "rejects the %s bypass",async method=>{
      const f=fixture();
      if (method.startsWith("experts.") || method === "plugins.modelContext.read") f.sidecar.sessionId = "assistant";
      const result=await f.request(method,{sessionId:"assistant",id:"assistant"});
      expect(result.error.data.errorCode).toBe("PERMISSION_DENIED");expect(f.call).not.toHaveBeenCalled();expect(f.local).not.toHaveBeenCalled();
      expect(f.expertToolHandler).not.toHaveBeenCalled();expect(f.pluginModelContextReader).not.toHaveBeenCalled();
    },
  );
  it("forwards existing collaboration through normal Rust authorization", async () => {
    const f=fixture();
    for (const action of ["list", "status", "result", "spawn", "send", "cancel"]) {
      const response=await f.request("tools.execute",{sessionId:"assistant",toolName:"plugin_pi_session_orchestrator_SessionTask",args:{action},mode:"agent"});
      expect(response.result.ok).toBe(true);
    }
    expect(f.call).toHaveBeenCalledTimes(6);expect(f.local).not.toHaveBeenCalled();
    expect((await f.request("tools.execute",{sessionId:"worker",toolName:"plugin_pi_session_orchestrator_SessionTask",args:{action:"spawn"}})).error.data.errorCode).toBe("PERMISSION_DENIED");
    expect((await f.request("tools.execute",{sessionId:"assistant",toolName:"plugin_pi_session_orchestrator_SessionTask ",args:{action:"spawn"}})).error.data.errorCode).toBe("PERMISSION_DENIED");
  });
  it.each(["AssistantProposeTask", "AssistantReminder"])("%s requires assistant provenance and stays local",async(tool)=>{
    const f=fixture();const args={title:"Task",objective:"Goal",acceptance:"Tests pass"};
    expect((await f.request("tools.execute",{sessionId:"worker",toolName:tool,args},"worker")).error.data.errorCode).toBe("PERMISSION_DENIED");
    expect(f.local).not.toHaveBeenCalled();
    expect((await f.request("tools.execute",{sessionId:"assistant",toolName:tool,args})).result.ok).toBe(true);
    expect(f.local).toHaveBeenCalledOnce();expect(f.call).not.toHaveBeenCalled();
  });
  it("allows the scoped status handler but never forwards it to Rust",async()=>{
    const f=fixture();expect((await f.request("tools.execute",{sessionId:"assistant",toolName:"AssistantStatus",args:{}})).result.ok).toBe(true);
    expect(f.local).toHaveBeenCalledOnce();expect(f.call).not.toHaveBeenCalled();
  });
  it.each(["session.get","session.getContext","session.getMessage","session.appendMessage","session.appendCompaction","session.replaceMessages","memory.settings.get","memory.assistantProjectPulse","memory.assistantRecent","memory.assistantProfileContext","plans.pending"])(
    "preserves own-session maintenance: %s",async method=>{
      const f=fixture();const params=(method==="session.get" || method==="session.getContext" || method==="session.getMessage")?{id:"assistant"}:{sessionId:"assistant"};
      expect((await f.request(method,params)).result.ok).toBe(true);expect(f.call).toHaveBeenCalledWith(method,params);
    },
  );
  it("allows profile context only with matching assistant provenance", async () => {
    const f = fixture();
    expect((await f.request("memory.assistantProfileContext", {sessionId:"assistant"})).result.ok).toBe(true);
    for (const params of [{}, {sessionId:"worker"}]) {
      expect((await f.request("memory.assistantProfileContext", params)).error.data.errorCode).toBe("PERMISSION_DENIED");
    }
    expect((await f.request("memory.assistantProfileContext", {sessionId:"assistant"}, "worker")).error.data.errorCode).toBe("PERMISSION_DENIED");
    expect(f.call).toHaveBeenCalledOnce();
  });
  it("allows assistantRecent only for the caller's session", async () => {
    const own = fixture();
    expect((await own.request("memory.assistantRecent", { sessionId: "assistant", days: 7, limit: 30 })).result.ok).toBe(true);
    expect(own.call).toHaveBeenCalledOnce();

    const missing = fixture();
    expect((await missing.request("memory.assistantRecent", {})).error.data.errorCode).toBe("PERMISSION_DENIED");
    expect(missing.call).not.toHaveBeenCalled();

    const forged = fixture();
    expect((await forged.request("memory.assistantRecent", { sessionId: "worker" })).error.data.errorCode).toBe("PERMISSION_DENIED");
    expect(forged.call).not.toHaveBeenCalled();
  });

  it.each(["scheduled.list", "scheduled.listRuns"])("keeps %s outside assistant maintenance", async method => {
    const f = fixture();
    const result = await f.request(method, { sessionId: "assistant" });
    expect(result.error).toBeDefined();
    expect(f.call).not.toHaveBeenCalled();
  });
  it("blocks canonical message reads targeting the assistant under a forged sessionId", async () => {
    const f = fixture();
    const result = await f.request("session.getMessage", { id: "assistant", sessionId: "worker", messageId: "task" }, "worker");
    expect(result.error.data.errorCode).toBe("PERMISSION_DENIED");
    expect(f.call).not.toHaveBeenCalled();
  });
  it("blocks context reads targeting the assistant under a forged sessionId", async () => {
    const f = fixture();
    const result = await f.request("session.getContext", { id: "assistant", sessionId: "worker" }, "worker");
    expect(result.error.data.errorCode).toBe("PERMISSION_DENIED");
    expect(f.call).not.toHaveBeenCalled();
  });
  it("rejects a forged target and an ordinary worker impersonating the assistant",async()=>{
    const f=fixture();
    for(const [source,target]of [["assistant","worker"],["worker","assistant"]]) {
      expect((await f.request("tools.execute",{sessionId:target,toolName:"AssistantStatus"},source)).error.data.errorCode).toBe("PERMISSION_DENIED");
    }
    expect(f.local).not.toHaveBeenCalled();expect(f.call).not.toHaveBeenCalled();
  });
  it("rejects omitted provenance even when tool parameters claim an ordinary identity",async()=>{
    const f=fixture();expect((await f.request("tools.execute",{sessionId:"worker",toolName:"Bash"},null)).error.data.errorCode).toBe("PERMISSION_DENIED");
    expect(f.call).not.toHaveBeenCalled();
  });
  it.each(["session.get", "memory.settings.get", "memory.assistantRecent", "provider.resolveAuth"])(
    "rejects unbound session access: %s", async method => {
      const f = fixture();
      const result = await f.request(method, { sessionId: "assistant", id: "assistant" }, null);
      expect(result.error.data.errorCode).toBe("PERMISSION_DENIED");
      expect(f.call).not.toHaveBeenCalled();
    },
  );
  it.each(["plans.abort", "session.create", "session.get"])(
    "preserves ordinary session control: %s", async method => {
      const f = fixture();
      const params = { sessionId: "worker", id: "worker" };
      expect((await f.request(method, params, "worker")).result.ok).toBe(true);
      expect(f.call).toHaveBeenCalledWith(method, params);
    },
  );
  it("leaves ordinary worker execution on the existing Host permission path",async()=>{
    const f=fixture();const params={sessionId:"worker",toolName:"Bash",mode:"agent",args:{command:"echo test"}};
    expect((await f.request("tools.execute",params,"worker")).result.ok).toBe(true);expect(f.call).toHaveBeenCalledWith("tools.execute",params);
  });
  it("fails closed when the durable identity resolver fails",async()=>{
    const f=fixture();f.sidecar.setAssistantSessionResolver(async()=>{throw new Error("ledger corrupt")});
    expect((await f.request("tools.execute",{sessionId:"assistant",toolName:"AssistantStatus"})).error.message).toBe("ledger corrupt");
    expect(f.call).not.toHaveBeenCalled();expect(f.local).not.toHaveBeenCalled();
  });
  it("rechecks identity instead of trusting a stale runtime classification",async()=>{
    const f=fixture();let assistant=false;f.sidecar.setAssistantSessionResolver(async()=>assistant);
    const params={sessionId:"worker",toolName:"Bash"};expect((await f.request("tools.execute",params,"worker")).result.ok).toBe(true);
    assistant=true;expect((await f.request("tools.execute",params,"worker")).error.data.errorCode).toBe("PERMISSION_DENIED");expect(f.call).toHaveBeenCalledTimes(1);
  });
});

it("forwards bounded memory tools but not memory settings changes", async () => {
  const { enforceAssistantHostPolicy } = await import("./assistant-host-policy.js");
  const resolver = async () => true;
  await expect(enforceAssistantHostPolicy(resolver, "tools.execute", { sessionId: "assistant", toolName: "memory_save" }, "assistant")).resolves.toBeUndefined();
  await expect(enforceAssistantHostPolicy(resolver, "tools.execute", { sessionId: "other", toolName: "memory_get" }, "assistant")).rejects.toThrow();
  await expect(enforceAssistantHostPolicy(resolver, "memory.settings.set", { assistantEnabled: true }, "assistant")).rejects.toThrow();
  await expect(enforceAssistantHostPolicy(resolver, "tools.execute", { sessionId: "assistant", toolName: "memory_execute" }, "assistant")).rejects.toThrow();
});

describe("assistant source retrieval", () => {
  const method = "assistant.history.search";
  const input = { sessionId: "assistant", query: "second option" };
  it("checks the transport, target and registered identity before forwarding", async () => {
    const f = fixture();
    for (const sessionId of [undefined, null, "", "worker"]) {
      f.sidecar.sessionId = sessionId;
      expect((await f.request(method, input)).error.data.errorCode).toBe("PERMISSION_DENIED");
    }
    f.sidecar.sessionId = "worker";
    expect((await f.request(method, { ...input, sessionId: "worker" }, "worker")).error.data.errorCode).toBe("PERMISSION_DENIED");
    f.sidecar.sessionId = "assistant";
    expect((await f.request(method, { ...input, sessionId: "worker" })).error.data.errorCode).toBe("PERMISSION_DENIED");
    expect((await f.request(method, { query: "second option" })).error.data.errorCode).toBe("PERMISSION_DENIED");
    expect((await f.request(method, input, "worker")).error.data.errorCode).toBe("PERMISSION_DENIED");
    expect(f.call).not.toHaveBeenCalled();
    expect((await f.request(method, input)).result.ok).toBe(true);
    expect(f.call).toHaveBeenCalledWith(method, input);
    f.sidecar.setAssistantSessionResolver(undefined);
    expect((await f.request(method, input)).error.data.errorCode).toBe("PERMISSION_DENIED");
    expect(f.call).toHaveBeenCalledTimes(1);
  });
  it("discards a read if the session was retired while the Host was replying", async () => {
    const f = fixture();
    f.sidecar.sessionId = "assistant";
    let active = true;
    f.sidecar.setAssistantSessionResolver(async () => active);
    f.call.mockImplementationOnce(async () => { active = false; return { ok: true }; });
    expect((await f.request(method, input)).error.data.errorCode).toBe("PERMISSION_DENIED");
  });
});
