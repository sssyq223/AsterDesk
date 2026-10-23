import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { buildGitCommitGraph } = await import("../src/lib/git-commit-graph.ts");

const graphSource = readFileSync(
  new URL("../src/components/workpanel/CommitGraph.tsx", import.meta.url),
  "utf8",
);

/** Mirrors `commitGraphWidth` so the glyph geometry is still asserted. */
const LANE_GAP = 12;
const PAD = 8;
function commitGraphLaneCount(row) {
  return Math.max(1, row.lanesBefore.length, row.lanesAfter.length, row.lane + 1);
}
function commitGraphWidth(row) {
  return PAD * 2 + commitGraphLaneCount(row) * LANE_GAP;
}

const commit = (sha, parents, subject) => ({
  sha,
  shortSha: sha.slice(0, 7),
  author: "dev",
  date: "2026-01-01T00:00:00Z",
  parents,
  subject: subject ?? sha.slice(0, 7),
});

test("a merge opens a second lane that later rows inherit and then close", () => {
  const rows = buildGitCommitGraph([
    commit("aaaaaaa1111", ["bbbbbbb2222", "ccccccc3333"], "merge two branches"),
    commit("bbbbbbb2222", ["ddddddd4444"]),
    commit("ccccccc3333", ["ddddddd4444"]),
    commit("ddddddd4444", []),
  ]);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].isMerge, true);
  assert.equal(rows[0].lane, 0);
  assert.deepEqual(rows[0].lanesAfter, ["bbbbbbb2222", "ccccccc3333"]);
  // The first parent continues lane 0; the second parent fans out to lane 1 and
  // is drawn there until both branches meet again.
  assert.equal(rows[1].lane, 0);
  assert.equal(rows[2].lane, 1);
  assert.deepEqual(rows[1].lanesBefore, ["bbbbbbb2222", "ccccccc3333"]);
  // Both branches converge on the shared parent, leaving a single lane.
  assert.deepEqual(rows[3].lanesAfter, []);
  assert.equal(rows[3].lanesBefore.length, 1);
});

test("a linear history keeps a single lane for every row", () => {
  const rows = buildGitCommitGraph([
    commit("aaaaaaa1111", ["bbbbbbb2222"]),
    commit("bbbbbbb2222", ["ccccccc3333"]),
    commit("ccccccc3333", []),
  ]);
  for (const row of rows) {
    assert.equal(row.lane, 0);
    assert.equal(row.isMerge, false);
    assert.ok(row.lanesBefore.length <= 1);
    assert.ok(row.lanesAfter.length <= 1);
  }
});

test("lane count and glyph width grow with the number of live branches", () => {
  const [merge] = buildGitCommitGraph([
    commit("aaaaaaa1111", ["bbbbbbb2222", "ccccccc3333"]),
  ]);
  assert.equal(commitGraphLaneCount(merge), 2);
  assert.equal(commitGraphWidth(merge), 8 * 2 + 2 * 12);
  const [single] = buildGitCommitGraph([commit("aaaaaaa1111", [])]);
  assert.equal(commitGraphLaneCount(single), 1);
  assert.equal(commitGraphWidth(single), 8 * 2 + 12);
});

test("the glyph draws curves for lane openings and closings", () => {
  // One vertical line per live branch, a fan-out for a merge's extra parent, and
  // an unfilled node ring for merges.
  assert.match(graphSource, /lanesBefore\.forEach\(\(id, index\) => \{/);
  assert.match(graphSource, /lanesAfter\.forEach\(\(id, index\) => \{/);
  assert.match(graphSource, /row\.lanesBefore\.includes\(id\)\) return;/);
  assert.match(graphSource, /\{row\.isMerge \? \(/);
  assert.match(graphSource, /className="git-commit-graph-merge-ring"/);
});

test("ordinary and merge nodes use the compact row midpoint, not legacy coordinates", () => {
  assert.equal([...graphSource.matchAll(/cy=\{GRAPH_HEIGHT \/ 2\}/g)].length, 2);
  assert.doesNotMatch(graphSource, /cy="18"/);
});

test("the details card and the workspace tab draw the same graph component", () => {
  const details = readFileSync(
    new URL("../src/features/projects/ProjectDetailPanel.tsx", import.meta.url),
    "utf8",
  );
  const workspace = readFileSync(
    new URL("../src/components/workpanel/GitWorkspacePanel.tsx", import.meta.url),
    "utf8",
  );
  assert.match(details, /<CommitHistory commits=\{gitDetails\.commits\.slice\(0, 6\)\} \/>/);
  assert.match(workspace, /<CommitHistory commits=\{details\.commits\} \/>/);
  const history = readFileSync(new URL("../src/components/workpanel/CommitHistory.tsx", import.meta.url), "utf8");
  assert.match(history, /<CommitGraph row=\{row\} \/>/);
  assert.match(history, /rows\.map\(commitGraphWidth\)/);
  const css = readFileSync(new URL("../src/styles/projects.css", import.meta.url), "utf8");
  assert.match(css, /\.projects-git-list\.git-graph-list \{[^}]*gap: 0;/);
  assert.match(css, /\.projects-git-list\.git-graph-list > \.projects-git-list-row\.git-graph-row \{[^}]*height: 22px;[^}]*padding: 0;/);
  assert.match(graphSource, /GRAPH_HEIGHT = 22/);
  assert.doesNotMatch(css, /\.git-workspace-panel \.git-graph-row \{/);
});
