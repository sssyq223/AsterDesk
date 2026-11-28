import { describe, expect, it } from "vitest";
import { mobileDiagnosticsScript } from "./mobile-diagnostics";

function harness(search = "?mobile-diagnostics=1") {
  const scope: any = {}, logs: string[] = [];
  new Function("globalThis", "location", "document", "setInterval", "console", mobileDiagnosticsScript)(scope, {search}, {addEventListener() {}}, () => 0, {info: (line: string) => logs.push(line)});
  return {trace: scope.__asterdeskMobileDiagnostics, logs};
}

describe("mobile timing diagnostics", () => {
  it("is disabled unless explicitly enabled", () => {
    expect(harness("").trace).toBeUndefined();
    expect(harness("?mobile-diagnostics=0").logs).toEqual([]);
  });
  it("retains session transitions and clocks without message, image or draft content", () => {
    const {trace} = harness();
    trace.record("view-change", {previousView:"chat", view:"list", sessionId:"old", turnId:"old-turn", startedAt:1000, text:"private message"});
    trace.record("select-session", {previousSessionId:"old", sessionId:"new", previousTurnId:"old-turn", previousStartedAt:1000, draft:"private draft"});
    trace.record("snapshot-applied", {sessionId:"new", turnId:"new-turn", previousStartedAt:0, startedAt:5000, dataUrl:"private image", count:12});
    const rows = trace.snapshot();
    expect(rows.slice(-3)).toMatchObject([
      {event:"view-change",sessionId:"old",turnId:"old-turn",startedAt:1000,view:"list"},
      {event:"select-session",previousSessionId:"old",sessionId:"new",previousStartedAt:1000},
      {event:"snapshot-applied",sessionId:"new",turnId:"new-turn",startedAt:5000,count:12},
    ]);
    expect(JSON.stringify(rows)).not.toContain("private");
  });
  it("bounds retained records and returns independent snapshots", () => {
    const {trace} = harness();
    for (let n=0;n<5000;n++) trace.record("transcript-render",{count:n});
    const rows = trace.snapshot();expect(rows).toHaveLength(4096);expect(rows[0].count).toBe(904);
    rows[0].count=-1;expect(trace.snapshot()[0].count).toBe(904);
  });
});
