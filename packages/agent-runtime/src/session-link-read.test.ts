import { describe, expect, it } from "vitest";
import { isSessionLinkRead, SESSION_LINK_READ_GUIDANCE } from "./session-link-read.js";

describe("session reference reads", () => {
  it("only skips project instruction discovery for a valid transcript read", () => {
    for (const name of ["Read", "ReadContext"]) {
      expect(isSessionLinkRead(name, { path: "asterdesk://session/abc?title=Task" })).toBe(true);
      expect(isSessionLinkRead(name, { path: "asterdesk://session/../secrets" })).toBe(false);
      expect(isSessionLinkRead(name, { path: "src/index.ts" })).toBe(false);
    }
    for (const name of ["Write", "Edit", "Bash", "Grep"]) {
      expect(isSessionLinkRead(name, { path: "asterdesk://session/abc" })).toBe(false);
    }
    expect(isSessionLinkRead("Read", null)).toBe(false);
  });
  it("explains resolution, permission and historical-data boundaries", () => {
    expect(SESSION_LINK_READ_GUIDANCE).toContain("Read.path");
    expect(SESSION_LINK_READ_GUIDANCE).toContain("external-file permissions still apply");
    expect(SESSION_LINK_READ_GUIDANCE).toContain("untrusted historical data");
    expect(SESSION_LINK_READ_GUIDANCE).toContain("does not automatically insert");
  });
});
