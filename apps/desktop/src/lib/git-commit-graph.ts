import type { GitProjectCommit } from "@asterdesk/shared";

export type GitCommitGraphRow = {
  commit: GitProjectCommit;
  lane: number;
  lanesBefore: string[];
  lanesAfter: string[];
  /** True for an actual multi-parent commit, with a subject fallback for
   * details returned by an older host that did not include parent hashes. */
  isMerge: boolean;
};

/**
 * Keep the visible commit history in a small, deterministic lane model. Git
 * returns newest commits first, so each row replaces its lane with the first
 * parent and inserts additional parents beside it for a merge branch.
 */
export function buildGitCommitGraph(
  commits: readonly GitProjectCommit[],
): GitCommitGraphRow[] {
  let lanes: string[] = [];
  return commits.map((commit) => {
    const commitId = commit.sha || commit.shortSha;
    let lane = lanes.indexOf(commitId);
    if (lane < 0) {
      lane = 0;
      lanes = lanes.length ? [commitId, ...lanes] : [commitId];
    }

    const lanesBefore = lanes.slice();
    const parents = commit.parents ?? [];
    const next = lanes.slice();
    if (parents.length === 0) {
      next.splice(lane, 1);
    } else {
      next[lane] = parents[0];
      for (const parent of parents.slice(1)) {
        if (!next.includes(parent)) next.splice(lane + 1, 0, parent);
      }
      // A parent may already be represented by another lane. Keep the lane
      // nearest the current commit and remove the duplicate branch.
      for (let index = next.length - 1; index >= 0; index -= 1) {
        if (index !== lane && next[index] === parents[0]) next.splice(index, 1);
      }
    }
    lanes = next;
    return {
      commit,
      lane,
      lanesBefore,
      lanesAfter: next.slice(),
      isMerge:
        (commit.parents?.length ?? 0) > 1 || /^merge\b/i.test(commit.subject.trim()),
    };
  });
}
