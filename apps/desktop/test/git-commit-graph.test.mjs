import assert from "node:assert/strict";
import test from "node:test";
import { buildGitCommitGraph } from "../src/lib/git-commit-graph.ts";

const commit = (sha, parents = []) => ({
  sha,
  shortSha: sha.slice(0, 7),
  subject: sha,
  author: "test",
  authoredAt: "2026-10-19T00:00:00Z",
  parents,
});

test("git graph keeps ordinary commits on one lane", () => {
  const rows = buildGitCommitGraph([
    commit("c", ["b"]),
    commit("b", ["a"]),
    commit("a"),
  ]);
  assert.deepEqual(rows.map((row) => row.lane), [0, 0, 0]);
  assert.deepEqual(rows.map((row) => row.isMerge), [false, false, false]);
  assert.deepEqual(rows.at(0)?.lanesAfter, ["b"]);
  assert.deepEqual(rows.at(2)?.lanesAfter, []);
});

test("git graph inserts a second lane for a merge commit and collapses it later", () => {
  const rows = buildGitCommitGraph([
    commit("merge", ["main", "feature"]),
    commit("feature", ["base"]),
    commit("main", ["base"]),
    commit("base"),
  ]);
  assert.equal(rows[0].lanesAfter.length, 2);
  assert.equal(rows[0].lanesAfter[0], "main");
  assert.equal(rows[0].lanesAfter[1], "feature");
  assert.equal(rows[0].isMerge, true);
  assert.equal(rows.at(-1)?.lanesAfter.length, 0);
});

test("git graph marks merge subjects when parent metadata is unavailable", () => {
  const rows = buildGitCommitGraph([
    commit("merge", []),
    commit("base"),
  ]);
  assert.equal(rows[0].isMerge, true);
});
