import { useState, type CSSProperties } from "react";
import {
  Bot,
  ClipboardCheck,
  Clock,
  FileText,
  Folder,
  GitFork,
  Globe2,
  Images,
  Network,
  PencilLine,
  Search,
  Send,
  SquarePlay,
  SquareTerminal,
  Wrench,
} from "lucide-react";
import {
  getBrowserToolAction,
  getBrowserToolFavicon,
  getProcessToolAction,
  getSessionTaskAction,
  getToolAction,
} from "./tool-display.js";

/**
 * Single source of truth for transcript tool glyphs: the desktop transcript and
 * the remote/mobile transcript both render this component, so a glyph change
 * reaches both platforms instead of drifting between two copies.
 *
 * Keys mirror `ToolAction` from ./tool-display.js.
 */
const ACTION_GLYPHS = {
  read: FileText,
  "view-image": Images,
  list: Folder,
  search: Search,
  write: PencilLine,
  edit: PencilLine,
  fetch: Globe2,
  fork: GitFork,
  delegate: Bot,
  use: Wrench,
} as const;

/**
 * Lucide sizes are fixed px attributes. Honour the desktop Appearance type scale
 * (`--font-scale`) the same way `components/icons.tsx` does, and fall back to 1
 * on platforms that never define it (the remote/mobile transcript).
 */
function glyphBox(size: number): CSSProperties {
  const box = `calc(${size}px * var(--font-scale, 1))`;
  return { width: box, height: box, flex: "none" };
}


function SiteGlyph({ favicon, size }: { favicon?: string; size: number }) {
  const [failed, setFailed] = useState(false);
  if (!favicon || failed) return <Globe2 size={size} strokeWidth={1.75} aria-hidden style={glyphBox(size)} />;
  return (
    <img
      className="tool-row-site-favicon"
      src={favicon}
      alt=""
      aria-hidden
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

type ToolIconSource = {
  toolName?: string;
  toolArgs?: unknown;
  toolResult?: unknown;
};

export function ToolActionIcon({ tool, size = 15 }: { tool?: ToolIconSource; size?: number }) {
  // Omit the tool for a generic batch glyph; pass it for a concrete operation.
  const glyphSize = size;
  if (!tool) return <Wrench size={glyphSize} strokeWidth={1.75} aria-hidden style={glyphBox(glyphSize)} />;
  const { toolName, toolArgs, toolResult } = tool;
  const action = getToolAction(toolName);
  const processAction = getProcessToolAction(toolName, toolArgs);
  const sessionAction = getSessionTaskAction(toolName, toolArgs);
  if (processAction === "start") return <SquarePlay size={glyphSize} strokeWidth={1.75} aria-hidden style={glyphBox(glyphSize)} />;
  switch (sessionAction) {
    case "wait":
      return <Clock size={glyphSize} strokeWidth={1.75} aria-hidden style={glyphBox(glyphSize)} />;
    case "spawn":
      return <Network size={glyphSize} strokeWidth={1.75} aria-hidden style={glyphBox(glyphSize)} />;
    case "send":
      return <Send size={glyphSize} strokeWidth={1.75} aria-hidden style={glyphBox(glyphSize)} />;
    case "accept":
      return <ClipboardCheck size={glyphSize} strokeWidth={1.75} aria-hidden style={glyphBox(glyphSize)} />;
  }
  const browserAction = getBrowserToolAction(toolName, toolArgs);
  if (browserAction) return <SiteGlyph favicon={getBrowserToolFavicon(toolResult)} size={glyphSize} />;
  /* Lucide like every other action, not a bespoke outline: the hand-drawn box
     only filled 17 of the 24 units where the Lucide glyphs beside it fill 18 to
     20, so the run icon looked a size smaller than the file and search marks in
     the same column even though both were centred. */
  if (action === "run") return <SquareTerminal size={glyphSize} strokeWidth={1.75} aria-hidden style={glyphBox(glyphSize)} />;
  const Glyph = ACTION_GLYPHS[action] ?? Wrench;
  return <Glyph size={glyphSize} strokeWidth={1.75} aria-hidden style={glyphBox(glyphSize)} />;
}
