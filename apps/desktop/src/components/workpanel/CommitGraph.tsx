import type { GitCommitGraphRow } from "../../lib/git-commit-graph";

/**
 * Commit graph glyph for one row: one vertical lane per live branch, with a
 * curve wherever a lane opens (a merge's second parent) or closes (a branch tip
 * being consumed).
 *
 * Rendering it here rather than inline lets the workspace Git tab and the
 * project details card draw the same graph, instead of the details card falling
 * back to plain text rows.
 */

const LANE_GAP = 12;
const PAD = 8;
export const GRAPH_HEIGHT = 22;
/** Lane colours are assigned by lane index, so a branch keeps its colour even as
 * neighbours open and close. */
export const GRAPH_COLORS = [
  "#3b82f6",
  "#a855f7",
  "#f59e0b",
  "#10b981",
  "#ef4444",
];

export function commitGraphLaneCount(row: GitCommitGraphRow): number {
  return Math.max(1, row.lanesBefore.length, row.lanesAfter.length, row.lane + 1);
}

export function commitGraphWidth(row: GitCommitGraphRow): number {
  return PAD * 2 + commitGraphLaneCount(row) * LANE_GAP;
}

export function CommitGraph({ row }: { row: GitCommitGraphRow }) {
  const width = commitGraphWidth(row);
  const x = (lane: number) => PAD + lane * LANE_GAP;
  const paths: Array<{ d: string; color: string }> = [];

  row.lanesBefore.forEach((id, index) => {
    const destination = row.lanesAfter.indexOf(id);
    const startX = x(index);
    if (destination < 0) {
      // The branch ends here: stop the line at the node.
      paths.push({
        d: `M ${startX} 0 L ${startX} ${GRAPH_HEIGHT / 2}`,
        color: GRAPH_COLORS[index % GRAPH_COLORS.length],
      });
      return;
    }
    const endX = x(destination);
    paths.push({
      d:
        startX === endX
          ? `M ${startX} 0 L ${endX} ${GRAPH_HEIGHT}`
          : `M ${startX} 0 C ${startX} ${GRAPH_HEIGHT / 3} ${endX} ${GRAPH_HEIGHT * 2 / 3} ${endX} ${GRAPH_HEIGHT}`,
      color: GRAPH_COLORS[index % GRAPH_COLORS.length],
    });
  });

  row.lanesAfter.forEach((id, index) => {
    if (row.lanesBefore.includes(id)) return;
    // A lane that only appears after this row is the extra parent of a merge.
    const startX = x(row.lane);
    const endX = x(index);
    paths.push({
      d: `M ${startX} ${GRAPH_HEIGHT / 2} C ${startX} ${GRAPH_HEIGHT * 2 / 3} ${endX} ${GRAPH_HEIGHT * 3 / 4} ${endX} ${GRAPH_HEIGHT}`,
      color: GRAPH_COLORS[index % GRAPH_COLORS.length],
    });
  });

  const nodeColor = GRAPH_COLORS[row.lane % GRAPH_COLORS.length];

  return (
    <svg
      className="git-commit-graph"
      width={width}
      height={GRAPH_HEIGHT}
      viewBox={`0 0 ${width} ${GRAPH_HEIGHT}`}
      aria-hidden="true"
      focusable="false"
    >
      {paths.map((path, index) => (
        <path
          key={`${path.d}:${index}`}
          d={path.d}
          fill="none"
          stroke={path.color}
          strokeWidth="2.5"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      ))}
      <circle cx={x(row.lane)} cy={GRAPH_HEIGHT / 2} r="4.5" fill={nodeColor} />
      {row.isMerge ? (
        <circle
          className="git-commit-graph-merge-ring"
          cx={x(row.lane)}
          cy={GRAPH_HEIGHT / 2}
          r="7"
          fill="none"
          stroke={nodeColor}
          strokeWidth="1.5"
          vectorEffect="non-scaling-stroke"
        />
      ) : null}
    </svg>
  );
}
