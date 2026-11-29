import { describe, expect, it } from "vitest";
import { instructionFileTargets } from "./instruction-file-targets.js";

// Rust char::is_whitespace uses Unicode White_Space. Newlines separate ops;
// every other member can separate MV from its destination on the same line.
const separators = [
  0x0009, 0x000b, 0x000c, 0x000d, 0x0020, 0x0085, 0x00a0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007,
  0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
];

describe("Edit instruction targets", () => {
  it.each(separators)("includes the destination after Rust whitespace U+%i", (code) => {
    const whitespace = String.fromCodePoint(code);
    const params = { path: "/repo-a/source.ts", ops: `MV${whitespace}/repo-b/destination.ts` };
    expect(instructionFileTargets("Edit", params)).toEqual([
      "/repo-a/source.ts", "/repo-b/destination.ts",
    ]);
    expect(params.ops).toBe(`MV${whitespace}/repo-b/destination.ts`);
  });

  it("trims destination whitespace with the host's Unicode semantics", () => {
    expect(instructionFileTargets("Edit", {
      path: "/repo-a/source.ts",
      ops: "MV\u0085'/repo-b/with spaces.ts'\u0085",
    })).toEqual(["/repo-a/source.ts", "/repo-b/with spaces.ts"]);
  });

  it("retains a BOM in a destination because Rust does not trim it", () => {
    expect(instructionFileTargets("Edit", {
      path: "/repo-a/source.ts", ops: "MV /repo-b/destination.ts\ufeff",
    })).toEqual(["/repo-a/source.ts", "/repo-b/destination.ts\ufeff"]);
  });

  it("collects source and quoted destinations without duplicates", () => {
    expect(instructionFileTargets("Edit", {
      path: "/repo-a/source.ts",
      ops: 'MV "/repo-b/new file.ts"\r\nMV "/repo-b/new file.ts"',
    })).toEqual(["/repo-a/source.ts", "/repo-b/new file.ts"]);
  });

  it("does not interpret inserted text or another tool's ops as a move", () => {
    expect(instructionFileTargets("Edit", {
      path: "/repo-a/source.ts", ops: "PUT >$:\n+MV /repo-b/destination.ts",
    })).toEqual(["/repo-a/source.ts"]);
    expect(instructionFileTargets("Write", {
      path: "/repo-a/source.ts", ops: "MV /repo-b/destination.ts",
    })).toEqual(["/repo-a/source.ts"]);
  });
});
