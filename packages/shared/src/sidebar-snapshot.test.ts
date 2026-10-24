import { describe, expect, it } from "vitest";
import { filterSidebarSnapshot, isSidebarSnapshot, type SidebarSnapshot } from "./sidebar-snapshot.js";
const view: SidebarSnapshot = { version: 1, pinned: ["pinned"], projects: [{ key: "opaque-project", name: "Goal", pinned: false, sessionIds: ["visible", "deleted"] }], sessions: ["loose"] };
describe("sidebar presentation snapshot", () => {
  it("validates strictly and rejects unbounded/unexpected data", () => {
    expect(isSidebarSnapshot(view)).toBe(true);
    expect(isSidebarSnapshot({ ...view, secret: "never forward" })).toBe(false);
    expect(isSidebarSnapshot({ ...view, projects: [{...view.projects[0], name: "x".repeat(241)}] })).toBe(false);
    expect(isSidebarSnapshot({ ...view, version: 2 })).toBe(false);
  });
  it("filters deleted/inaccessible identities without rebuilding closed projects", () => {
    const result = filterSidebarSnapshot(view, new Set(["visible", "loose", "old-project-session"]));
    expect(result.pinned).toEqual([]);
    expect(result.projects).toEqual([{...view.projects[0], sessionIds: ["visible"]}]);
    expect(result.sessions).toEqual(["loose"]);
    expect(view.projects[0].sessionIds).toEqual(["visible", "deleted"]);
  });
  it("keeps an intentionally empty desktop sidebar empty", () => {
    expect(filterSidebarSnapshot({version: 1, pinned: [], projects: [], sessions: []}, new Set(["old"]))).toEqual({version: 1, pinned: [], projects: [], sessions: []});
  });
});
