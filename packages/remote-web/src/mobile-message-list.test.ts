import { describe, expect, it } from "vitest";
import { mobileClientHtml } from "./mobile-client";

describe("mobile message list", () => {
  it.each(["lan", "relay"] as const)("keeps registered assistants out of rows, search, snapshot and count over %s", mode => {
    const script = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode }).match(/<script>([\s\S]*)<\/script>/)![1];
    const list = script.slice(script.indexOf("function messageListSessions("), script.indexOf("function renderDisconnectedHome("));
    const decorate = script.slice(script.indexOf("function decorateSessionRows("), script.indexOf("function bindListSwipe("));
    const count = { textContent: "" };
    const records = [{ id: "ordinary", title: "私人助理" }, { id: "assistant", personalAssistant: true }, { id: "legacy", personalAssistant: false }];
    let rendered: { sessions: typeof records; snapshot: { sessions: string[] }; onSelect: (id: string) => void };
    let selected: unknown;
    const run = new Function("AsterDeskSidebar", "$", "document", "records", "selectSession", `
      const sessions=records,sidebarSnapshot={},currentSession=null;
      const bindListSwipe=()=>{},deleteSession=()=>{};
      ${list}${decorate}
      renderProjects();return sessions;
    `)(
      { renderSidebar(_root: unknown, options: typeof rendered) { rendered = options; } },
      (selector: string) => selector === "#listCount" ? count : null,
      { querySelectorAll: () => [] }, records, (session: unknown) => { selected = session; },
    );
    expect(rendered!.sessions.map(session => session.id)).toEqual(["ordinary", "legacy"]);
    expect(rendered!.snapshot.sessions).toEqual(["ordinary", "legacy"]);
    expect(count.textContent).toBe("2 个会话");
    rendered!.onSelect("ordinary");
    expect(selected).toBe(records[0]);
    expect(run).toBe(records);
    expect(run).toContain(records[1]);
  });
});
