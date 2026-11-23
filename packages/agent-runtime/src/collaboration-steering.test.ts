import { describe, expect, it, vi } from "vitest";
import { formatSessionMessage, type UiMessage, type SessionMessageOrigin } from "@asterdesk/shared";
import { DesktopAgentRuntime } from "./runtime";

// Exercise the actual steering implementation without a provider or filesystem.
function fixture() {
  const runtime = Object.create(DesktopAgentRuntime.prototype) as any;
  Object.assign(runtime, {
    steeringReceipts: new Map(), pendingSteering: new Map(),
    steeringToolWaits: new Set(), yieldOnlyWaits: new Set(), yieldSteering: new Set(),
    turnId: "turn", acceptingSteering: true, model: {input: ["text"]},
    getStatus: () => ({isRunning:true}), agent: {steer:vi.fn()}, emit:vi.fn(),
  });
  return runtime;
}
const origin: SessionMessageOrigin = {messageId:"receipt", sourceSessionId:"source", kind:"message", sourceTitle:"Source", targetSessionId:"target"};
const row: UiMessage = {id:"receipt", role:"user", content:"Add marker", status:"complete", createdAt:"2026-10-30T00:00:00Z", steering:true, sessionMessage:origin};
describe("authenticated collaboration steering", () => {
  it("wraps model input but persists original content and provenance, once", () => {
    const runtime=fixture();
    expect(runtime.steer({text:row.content},"turn",row)).toEqual({accepted:true,turnId:"turn"});
    expect(runtime.agent.steer.mock.calls[0][0].content).toEqual(formatSessionMessage(row.content,origin));
    expect(runtime.emit).toHaveBeenCalledWith({type:"message_end",message:row});
    runtime.steer({text:row.content},"turn",row);
    expect(runtime.agent.steer).toHaveBeenCalledTimes(1);
    expect(runtime.emit).toHaveBeenCalledTimes(2);
  });
  it("does not reinterpret ordinary human steering as collaboration", () => {
    const runtime=fixture();
    runtime.steer({text:"Human correction"},"turn",{...row,content:"Human correction",sessionMessage:undefined});
    expect(runtime.agent.steer.mock.calls[0][0].content).toEqual("Human correction");
  });
  it("rejects stale or approval-blocked turns before queueing or persistence", () => {
    for (const mode of ["stale","approval"]) {
      const runtime=fixture();
      if(mode==="approval") runtime.planningState="awaiting_approval";
      expect(()=>runtime.steer({text:row.content},mode==="stale"?"old":"turn",row)).toThrow("no longer accepting input");
      expect(runtime.agent.steer).not.toHaveBeenCalled();
      expect(runtime.emit).not.toHaveBeenCalled();
    }
  });
});
