import type { CSSProperties } from "react";
import type { GitProjectCommit } from "@asterdesk/shared";
import { buildGitCommitGraph } from "../../lib/git-commit-graph";
import { CommitGraph, commitGraphWidth } from "./CommitGraph";

/** One shared, gapless history layout for the Git workspace and project panel. */
export function CommitHistory({ commits }: { commits: GitProjectCommit[] }) {
  const rows = buildGitCommitGraph(commits);
  const graphWidth = Math.max(28, ...rows.map(commitGraphWidth));
  return (
    <div className="projects-git-list git-graph-list" role="list"
      style={{ "--git-graph-width": `${graphWidth}px` } as CSSProperties}>
      {rows.map((row) => (
        <div role="listitem" className={`projects-git-list-row git-graph-row${row.isMerge ? " is-merge" : ""}`}
          key={row.commit.sha} title={`${row.commit.subject}\n${row.commit.author} · ${row.commit.sha}`}>
          <CommitGraph row={row} />
          <span className="git-graph-description">
            <span className="git-graph-subject">{row.commit.subject}</span>
            <span className="git-graph-author">{row.commit.author}</span>
          </span>
          <code className="git-graph-hash">{row.commit.shortSha}</code>
        </div>
      ))}
    </div>
  );
}
