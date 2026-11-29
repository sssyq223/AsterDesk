/**
 * Which repository worktrees this conversation has actually touched.
 *
 * The composer chip must answer "where am I working right now", not "where did
 * this session start". Those differ constantly: a session opened from C:\ uses
 * full access to edit repositories on D:\, so `projectPath` carries no useful
 * signal. The only reliable evidence is the file operations in loaded history,
 * and the only authoritative interpreter of that evidence is the filesystem —
 * `.git` being a directory or a file decides main checkout versus linked
 * worktree without anyone having to ask a model.
 *
 * Everything here is derived: the renderer supplies the paths it saw changed,
 * the main process answers with Git metadata. No model output is consulted.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, normalize, parse, resolve } from "node:path";
import type {
  GitProjectWorktree,
  SessionTouchedPath,
  SessionWorkspaceEvidence,
  SessionWorktreeEvidence,
} from "@asterdesk/shared";
import { readGitProjectWorktrees } from "./git-project";

/**
 * A worktree plus the recency the main process needs and the renderer does not.
 * Taking the wire type instead of redeclaring it keeps one definition of the
 * shape the renderer consumes.
 */
type GroupedWorktree = SessionWorktreeEvidence & { lastTouchedAt: number };

/** `.git` as a directory means a main checkout; a file means a linked worktree. */
function dotGitKind(directory: string): "project" | "worktree" | null {
  const candidate = resolve(directory, ".git");
  try {
    const stats = statSync(candidate);
    if (stats.isDirectory()) return "project";
    if (stats.isFile()) return "worktree";
  } catch {
    return null;
  }
  return null;
}

function pathKey(target: string): string {
  const path = normalize(target);
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Walk up from a directory until one that participates in Git is found.
 *
 * Shared by both entry points on purpose: a session launched from
 * `<repo>/apps/desktop` is inside a worktree just as much as a file written to
 * `<repo>/apps/desktop/src/x.ts` is, and checking only the directory itself
 * reported such sessions as "non-project" while the file evidence disagreed.
 */
function findDotGitFrom(directory: string): { root: string; kind: "project" | "worktree" } | null {
  if (!isAbsolute(directory)) return null;
  const ceiling = parse(resolve(directory)).root;
  let current = normalize(directory);
  const seen = new Set<string>();
  while (!seen.has(current)) {
    seen.add(current);
    const kind = dotGitKind(current);
    if (kind) return { root: current, kind };
    const parent = dirname(current);
    if (parent === current || current === ceiling) break;
    current = parent;
  }
  return null;
}

/**
 * Walk up from a changed file until a directory that participates in Git is
 * found. Returns null for paths outside any repository, which is normal for
 * scratch files and is not an error.
 */
export function findWorktreeRoot(filePath: string): { root: string; kind: "project" | "worktree" } | null {
  if (!isAbsolute(filePath)) return null;
  return findDotGitFrom(dirname(normalize(filePath)));
}

/**
 * A linked worktree records the main checkout in `gitdir: <main>/.git/worktrees/<name>`.
 * The chip wants a repository identity for grouping, so resolve it back.
 */
function mainCheckoutOf(worktreePath: string): string {
  const gitEntry = resolve(worktreePath, ".git");
  try {
    const content = readFileSync(gitEntry, "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(content.trim());
    if (match) {
      const gitDir = resolve(worktreePath, match[1].trim());
      const worktreesDir = dirname(gitDir);
      if (dirname(worktreesDir).endsWith(".git")) return dirname(dirname(worktreesDir));
    }
  } catch {
    /* Not a linked worktree, or unreadable: fall through to the path itself. */
  }
  return worktreePath;
}

/**
 * How far a checkout is from its upstream.
 *
 * The chip already names the worktree and the branch, so those repeat each
 * other; the useful extra is whether the work is pushed. `git worktree list`
 * carries no remote information at all, so this is a second, bounded call and
 * only for checkouts that actually have an upstream.
 */
async function readUpstreamDivergence(
  worktreePath: string,
): Promise<{ upstream: string; ahead: number; behind: number } | null> {
  const git = (args: string[]) =>
    new Promise<string | null>((resolvePromise) => {
      execFile(
        "git",
        args,
        { cwd: worktreePath, windowsHide: true, timeout: 4000 },
        (error, stdout) => resolvePromise(error ? null : stdout.trim()),
      );
    });

  const upstream = await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  // A branch with no upstream makes git exit non-zero; that is a normal state
  // for a fresh local branch, not a failure to report.
  if (!upstream) return null;
  const counts = await git(["rev-list", "--left-right", "--count", `HEAD...${upstream}`]);
  if (!counts) return null;
  const [ahead, behind] = counts.split(/\s+/).map((value) => Number.parseInt(value, 10));
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return null;
  return { upstream, ahead, behind };
}

function classifyStartup(startupPath?: string): SessionWorkspaceEvidence["startupKind"] {
  if (!startupPath) return "unknown";
  if (!existsSync(startupPath)) return "missing";
  if (!isDirectory(startupPath)) return "non-project";
  // Same upward walk as the file evidence. A launch directory is very often a
  // subdirectory of the checkout, and reporting that as "non-project" made the
  // footer contradict the file list directly above it.
  return findDotGitFrom(startupPath)?.kind ?? "non-project";
}

/**
 * Group the touched paths by owning worktree and enrich the groups with Git
 * metadata. Only worktrees that this session actually wrote to survive; the
 * repository's other worktrees are deliberately excluded, because listing them
 * turns a "what is this session doing" answer into an inventory.
 */
export async function collectSessionWorkspaceEvidence(
  touched: SessionTouchedPath[],
  options: { startupPath?: string } = {},
): Promise<SessionWorkspaceEvidence> {
  const startupKind = classifyStartup(options.startupPath);
  const groups = new Map<string, GroupedWorktree>();

  // Each hint is an already-aggregated file total, not another operation.
  // Keep its latest totals and position without double-counting path aliases.
  const files = new Map<string, { entry: SessionTouchedPath; index: number }>();
  for (const [index, entry] of touched.entries()) {
    if (!isAbsolute(entry.path)) continue;
    const key = pathKey(entry.path);
    const previous = files.get(key);
    files.set(key, { entry: { ...entry, path: previous?.entry.path ?? entry.path }, index });
  }
  for (const { entry, index } of files.values()) {
    const owner = findWorktreeRoot(entry.path);
    if (!owner) continue;
    const existing = groups.get(pathKey(owner.root));
    if (existing) {
      existing.files += 1;
      existing.additions += entry.additions;
      existing.deletions += entry.deletions;
      existing.lastTouchedAt = Math.max(existing.lastTouchedAt, index);
      continue;
    }
    groups.set(pathKey(owner.root), {
      path: owner.root,
      repoRoot: owner.kind === "worktree" ? mainCheckoutOf(owner.root) : owner.root,
      present: isDirectory(owner.root),
      files: 1,
      additions: entry.additions,
      deletions: entry.deletions,
      lastTouchedAt: index,
    });
  }

  // The launch directory may itself be a worktree that has no edits yet. The
  // popover still needs a name and branch for it, so resolve it through the same
  // walk and reuse the listing when it belongs to a repository we already asked
  // about.
  const startupRoot =
    options.startupPath && isDirectory(options.startupPath)
      ? findDotGitFrom(options.startupPath)
      : null;

  // One `git worktree list` per distinct repository is enough: it carries the
  // branch and HEAD for every checkout, including the ones we grouped above.
  const repoRoots = [...new Set([...groups.values()].map((group) => group.repoRoot))];
  if (startupRoot) {
    const startupRepo = startupRoot.kind === "worktree" ? mainCheckoutOf(startupRoot.root) : startupRoot.root;
    if (!repoRoots.some((root) => pathKey(root) === pathKey(startupRepo))) repoRoots.push(startupRepo);
  }
  const listings = new Map<string, GitProjectWorktree[]>();
  await Promise.all(
    repoRoots.map(async (repoRoot) => {
      try {
        listings.set(pathKey(repoRoot), await readGitProjectWorktrees(repoRoot));
      } catch {
        /* A repository that vanished mid-session simply has no metadata. */
      }
    }),
  );

  for (const group of groups.values()) {
    const listing = listings.get(pathKey(group.repoRoot))?.find(
      (worktree) => pathKey(worktree.path) === pathKey(group.path),
    );
    if (!listing) continue;
    group.head = listing.head;
    group.branch = listing.branch;
    group.detached = listing.detached;
  }

  // `git worktree list` has no remote information, so divergence is a second
  // call per checkout — done only for worktrees this session actually touched,
  // and tolerant of a branch without an upstream.
  await Promise.all(
    [...groups.values()].map(async (group) => {
      const divergence = await readUpstreamDivergence(group.path);
      if (!divergence) return;
      group.upstream = divergence.upstream;
      group.ahead = divergence.ahead;
      group.behind = divergence.behind;
    }),
  );

  const startupRepoRoot = startupRoot
    ? startupRoot.kind === "worktree"
      ? mainCheckoutOf(startupRoot.root)
      : startupRoot.root
    : undefined;
  const startupListing = startupRepoRoot
    ? listings
        .get(pathKey(startupRepoRoot))
        ?.find((worktree) => pathKey(worktree.path) === pathKey(startupRoot!.root))
    : undefined;

  return {
    startupPath: options.startupPath,
    startupKind,
    startupWorktreePath: startupRoot?.root,
    startupBranch: startupListing?.branch,
    startupHead: startupListing?.head,
    // `lastTouchedAt` is grouping bookkeeping; it does not belong on the wire.
    worktrees: [...groups.values()]
      .sort((left, right) => right.lastTouchedAt - left.lastTouchedAt)
      .map(({ lastTouchedAt: _recency, ...worktree }) => ({ ...worktree, present: isDirectory(worktree.path) })),
  };
}
