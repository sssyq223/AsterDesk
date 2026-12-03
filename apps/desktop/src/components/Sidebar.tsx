import { SidebarSection, SidebarSectionHeader, SidebarSectionToggle, SidebarSectionBody, SidebarProjectContent, SidebarSessionContent, ScrollingThreadTitle } from "@asterdesk/chat-ui";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type AnimationEventHandler as ReactAnimationEventHandler,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { TooltipButton, cx } from "./ui";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { api } from "../lib/api";
import { assistantIdentityIds, ordinarySidebarSessions } from "../lib/sidebar-assistant-identity";
import { hasRunningAssistantWork } from "../lib/assistant-work-links";
import { unreadAssistantReports } from "../lib/notification-inbox";
import { SessionHoverCard } from "../features/sessions/SessionHoverCard";
import { visibleAfterSessionDeletion } from "../lib/session-deletion";
import { useSessionHoverCard } from "../features/sessions/useSessionHoverCard";
import { isDefaultSessionTitle, useAppStore } from "../stores/app-store";
import {
  getGlobalPinnedSessions,
  groupSidebarSessionsByTime,
  normalizeProjectPath,
  sessionArchived,
  sessionPinned,
} from "../lib/sidebar-session-groups";
import {
  composerDropItems,
  hasComposerFileDrag,
} from "../lib/composer-drop";
import {
  projectGroupKeyFromPoint,
  projectReorderInsertAfter,
  projectReorderShouldArm,
  sameProjectReorderBucket,
} from "../lib/sidebar-project-reorder";
import {
  sidebarSessionStatus,
  type SidebarSessionStatus,
} from "../lib/sidebar-session-status";
import { ErrorCodes } from "@asterdesk/shared";
import type { GroupChatRole, SessionSummary } from "@asterdesk/shared";
import type {
  ProjectMeta,
  ProjectSort,
  SessionMeta,
  SessionSort,
} from "../lib/sidebar-preferences";
import {
  clampSidebarWidth,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
} from "../lib/sidebar-preferences";
import {
  SIDEBAR_RESIZE_STEP,
  sidebarPointerResize,
  sidebarResetWidth,
} from "../lib/sidebar-resize";
import { NotificationCenter } from "./NotificationCenter";
import { ProjectEditDialog } from "./ProjectEditDialog";
import { useArmedDelete } from "../hooks/use-armed-delete";
import { ProjectDeleteDialog } from "./ProjectDeleteDialog";
import { NewGroupChatDialog } from "./NewGroupChatDialog";
import { SessionRenameDialog } from "./SessionRenameDialog";
import { MemoryManagerDialog } from "./MemoryManagerDialog";
import { AssistantMenu } from "./AssistantMenu";
import {
  IconArchive,
  IconArchiveRestore,
  IconArrowUpDown,
  IconBranch,
  IconChevronLeft,
  IconCheck,
  IconCopy,
  IconCircleAlert,
  IconChat,
  IconChevronRight,
  IconNewSession,
  IconFolder,
  IconMore,
  IconNewProject,
  IconPlus,
  IconPin,
  IconPencil,
  IconLightbulb,
  IconSearch,
  IconSidebar,
  IconSettings,
  IconSun,
  IconMoon,
  IconSparkles,
  IconStar,
  IconTrash,
  IconX,
} from "./icons";


type ProjectEntry = {
  path: string;
  key: string;
  name: string;
  sessions: SessionSummary[];
  open: boolean;
  active: boolean;
  meta: ProjectMeta;
  /** Best-effort git branch from the project workspace, if known. */
  branch?: string;
};

const VIEWPORT_PADDING = 8;

type SidebarSection = "pinned" | "projects" | "sessions";
type SidebarSectionState = Record<SidebarSection, boolean>;
const SIDEBAR_SECTION_STATE_KEY = "asterdesk.sidebar.section-collapse";

function readSidebarSectionState(): SidebarSectionState {
  const defaults: SidebarSectionState = { pinned: false, projects: false, sessions: false };
  try {
    const raw = localStorage.getItem(SIDEBAR_SECTION_STATE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<SidebarSectionState>;
    return {
      pinned: parsed.pinned === true,
      projects: parsed.projects === true,
      sessions: parsed.sessions === true,
    };
  } catch {
    return defaults;
  }
}

function writeSidebarSectionState(state: SidebarSectionState): void {
  try {
    localStorage.setItem(SIDEBAR_SECTION_STATE_KEY, JSON.stringify(state));
  } catch {
    // Sidebar presentation preferences are best effort.
  }
}

/** Private MIME so a sidebar session drag is never mistaken for an OS file drop. */
const SESSION_DRAG_MIME = "application/x-asterdesk-session";

type SidebarResizeState = {
  pointerId: number;
  startX: number;
  startWidth: number;
  currentWidth: number;
  frame: number;
  handle: HTMLDivElement;
};

type ProjectReorderPointerState = {
  pointerId: number;
  projectKey: string;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  armed: boolean;
  dropKey: string | null;
  dropTop: number;
  dropHeight: number;
  insertAfter: boolean;
  onMove: (event: PointerEvent) => void;
  onUp: (event: PointerEvent) => void;
  onCancel: (event: PointerEvent) => void;
};

function clearSidebarResizeStyles(): void {
  document.documentElement.removeAttribute("data-sidebar-resizing");
}

function projectName(path: string, fallback?: string) {
  if (fallback?.trim()) return fallback.trim();
  const clean = path.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || path;
}

function timestamp(value?: string) {
  const parsed = value ? Date.parse(value) : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}

function optionalTimestamp(value?: string): number | null {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function projectMetaFor(
  path: string,
  projectMeta: Record<string, ProjectMeta>,
): ProjectMeta {
  return projectMeta[normalizeProjectPath(path) || path] ?? projectMeta[path] ?? {};
}

function projectDomId(path: string): string {
  let hash = 2166136261;
  for (let index = 0; index < path.length; index += 1) {
    hash ^= path.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `sidebar-project-${(hash >>> 0).toString(36)}`;
}

function firstSessionDate(
  sessions: SessionSummary[],
  field: "createdAt" | "updatedAt",
): number | null {
  const values = sessions
    .map((session) => timestamp(session[field]))
    .filter((value) => value > 0);
  return values.length ? Math.min(...values) : null;
}

function lastSessionDate(
  sessions: SessionSummary[],
  field: "createdAt" | "updatedAt",
): number | null {
  const values = sessions
    .map((session) => timestamp(session[field]))
    .filter((value) => value > 0);
  return values.length ? Math.max(...values) : null;
}

function compareOptionalDate(
  a: number | null,
  b: number | null,
  descending: boolean,
): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return descending ? b - a : a - b;
}

export function Sidebar({
  onToggleSidebar,
  onNewTask,
  onOpenSearch,
  sidebarToggleShortcut,
  sidebarWidth,
  widthMax = SIDEBAR_WIDTH_MAX,
  onWidthChange,
  onWidthCommit,
  onResizeCollapse,
  className,
  onAnimationEnd,
}: {
  onToggleSidebar: () => void;
  onNewTask: () => void;
  onOpenSearch: () => void;
  sidebarToggleShortcut: string;
  sidebarWidth: number;
  widthMax?: number;
  onWidthChange: (width: number) => void;
  onWidthCommit: (width: number) => void;
  onResizeCollapse: () => void;
  className?: string;
  onAnimationEnd?: ReactAnimationEventHandler<HTMLElement>;
}) {
  const { t } = useTranslation();
  const allSessions = useAppStore((s) => s.sessions);
  const sessionDeletionStates = useAppStore((s) => s.sessionDeletionStates);
  const sessions = useMemo(() => visibleAfterSessionDeletion(allSessions, sessionDeletionStates), [allSessions, sessionDeletionStates]);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const selectingSessionId = useAppStore((s) => s.selectingSessionId);
  const workspace = useAppStore((s) => s.workspace);
  const activeSession = sessions.find((session) => session.id === activeSessionId);
  const openProjects = useAppStore((s) => s.openProjects);
  const openProjectPathsState = useAppStore((s) => s.openProjectPaths);
  const activeProjectPathState = useAppStore((s) => s.activeProjectPath);
  const projectMeta = useAppStore((s) => s.projectMeta);
  const projectCollapsed = useAppStore((s) => s.projectCollapsed);
  const sessionMeta = useAppStore((s) => s.sessionMeta);
  const openSideAskPanel = useAppStore((s) => s.openSideAskPanel);
  const sessionView = useAppStore((s) => s.sessionView);
  const projectSort = useAppStore((s) => s.projectSort);
  const runningSessions = useAppStore((s) => s.runningSessions);
  const sessionOutcomes = useAppStore((s) => s.sessionOutcomes);
  const notifications = useAppStore((s) => s.notifications);
  const openAssistantSession = useAppStore((s) => s.openAssistantSession);
  const pendingPermissions = useAppStore((s) => s.pendingPermissions);
  const pendingAsks = useAppStore((s) => s.pendingAsks);
  const setPage = useAppStore((s) => s.setPage);
  const page = useAppStore((s) => s.page);
  const settings = useAppStore((s) => s.settings);
  const prefetchSession = useAppStore((s) => s.prefetchSession);

  const [assistantOpening, setAssistantOpening] = useState(false);
  const [assistantSessionId, setAssistantSessionId] = useState<string>();
  const [assistantSessionIds, setAssistantSessionIds] = useState<ReadonlySet<string>>(() => new Set());
  const [assistantTaskRunning, setAssistantTaskRunning] = useState(false);
  const assistantReportCount = useMemo(
    () => unreadAssistantReports(notifications, assistantSessionIds).length,
    [notifications, assistantSessionIds],
  );
  useEffect(() => {
    let disposed = false;
    let revision = 0;
    const refresh = async () => {
      const request = ++revision;
      try {
        const snapshot = await api.assistantSnapshot();
        if (!disposed && request === revision) {
          setAssistantSessionId(snapshot.primarySessionId);
          setAssistantSessionIds(assistantIdentityIds(snapshot));
          setAssistantTaskRunning(hasRunningAssistantWork(undefined, {}, snapshot.tasks));
        }
      } catch { /* Status lookup must not interrupt navigation. */ }
    };
    void refresh();
    const off = api.onAssistantTasksChanged(() => { void refresh(); });
    return () => { disposed = true; off(); };
  }, []);
  const assistantDelegatedRunning = useAppStore((s) =>
    assistantSessionId
      ? hasRunningAssistantWork(
          s.activeSessionId === assistantSessionId
            ? s.messages
            : s.retainedTranscripts[assistantSessionId],
          s.runningSessions,
        )
      : false,
  );
  const assistantOpeningRef = useRef(false);
  const [assistantEntryError, setAssistantEntryError] = useState("");
  const selectSession = useAppStore((s) => s.selectSession);
  const navigateTranscript = useAppStore((s) => s.navigateTranscript);
  const newSession = useAppStore((s) => s.newSession);
  const forkSessionAction = useAppStore((s) => s.forkSession);
  const pendingForkSessionIds = useAppStore((s) => s.pendingForkSessionIds);
  const openProject = useAppStore((s) => s.openProject);
  const refreshProject = useAppStore((s) => s.refreshProject);
  const clearProject = useAppStore((s) => s.clearProject);
  const activateProject = useAppStore((s) => s.activateProject);
  const closeProjectAction = useAppStore((s) => s.closeProject);
  const renameProject = useAppStore((s) => s.renameProject);
  const toggleSessionPinned = useAppStore((s) => s.toggleSessionPinned);
  const archiveSessionAction = useAppStore((s) => s.archiveSession);
  const restoreSession = useAppStore((s) => s.restoreSession);
  const renameSession = useAppStore((s) => s.renameSession);
  const deleteSessionAction = useAppStore((s) => s.deleteSession);
  const deleteProjectAction = useAppStore((s) => s.deleteProject);
  const setSessionSort = useAppStore((s) => s.setSessionSort);
  const moveSessionProject = useAppStore((s) => s.moveSessionProject);
  const setSessionArchiveVisibility = useAppStore((s) => s.setSessionArchiveVisibility);
  const toggleProjectPinned = useAppStore((s) => s.toggleProjectPinned);
  const archiveProjectAction = useAppStore((s) => s.archiveProject);
  const restoreProject = useAppStore((s) => s.restoreProject);
  const setProjectCollapsed = useAppStore((s) => s.setProjectCollapsed);
  const setProjectSort = useAppStore((s) => s.setProjectSort);
  const reorderProjects = useAppStore((s) => s.reorderProjects);
  const showToast = useAppStore((s) => s.showToast);

  const [sortOpen, setSortOpen] = useState(false);
  const [collapsedSections, setCollapsedSections] = useState<SidebarSectionState>(
    readSidebarSectionState,
  );
  const [sessionMenu, setSessionMenu] = useState<string | null>(null);
  const [memoryFor, setMemoryFor] = useState<string | null>(null);
  const [renameFor, setRenameFor] = useState<SessionSummary | null>(null);
  const [editProjectFor, setEditProjectFor] = useState<ProjectEntry | null>(null);
  const [newGroupChatOpen, setNewGroupChatOpen] = useState(false);
  const [deleteProjectFor, setDeleteProjectFor] = useState<ProjectEntry | null>(null);
  // Which row menu item is armed for its second, confirming click.
  const { armed: armedDelete, setArmed: setArmedDelete } = useArmedDelete();
  const [projectMenu, setProjectMenu] = useState<string | null>(null);
  const [sectionMenu, setSectionMenu] = useState<"sessions" | "projects" | null>(null);
  const [menuPosition, setMenuPosition] = useState<{
    top: number;
    left: number;
  } | null>(null);
  const {
    card: sessionHoverCard,
    show: revealSessionHoverCard,
    hide: hideSessionHoverCard,
    scheduleHide: scheduleSessionHoverCardHide,
    keepVisible: keepSessionHoverCardVisible,
  } = useSessionHoverCard();
  const [draggingSessionId, setDraggingSessionId] = useState<string | null>(null);
  const [dropProjectKey, setDropProjectKey] = useState<string | null>(null);
  const [projectsDropActive, setProjectsDropActive] = useState(false);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const [draggingProjectKey, setDraggingProjectKey] = useState<string | null>(null);
  const [dropIndicator, setDropIndicator] = useState<{ key: string; insertAfter: boolean } | null>(null);
  const [windowFocused, setWindowFocused] = useState(true);

  const toggleSidebarSection = useCallback((section: SidebarSection) => {
    setCollapsedSections((current) => {
      const next = { ...current, [section]: !current[section] };
      writeSidebarSectionState(next);
      return next;
    });
  }, []);

  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuFirstItemRef = useRef<HTMLButtonElement | null>(null);
  const sessionPrefetchTimerRef = useRef<number | undefined>(undefined);
  const sidebarResizeRef = useRef<SidebarResizeState | null>(null);
  const projectReorderRef = useRef<ProjectReorderPointerState | null>(null);
  const suppressProjectTitleClickRef = useRef(false);
  const projectEntriesRef = useRef<ProjectEntry[]>([]);
  const reorderProjectEntriesRef = useRef<(
    sourceKey: string,
    targetKey: string,
    insertAfter: boolean,
  ) => void>(() => {});

  const finishSidebarResize = useCallback((cancelled: boolean, collapse = false) => {
    const state = sidebarResizeRef.current;
    if (!state) return;
    if (collapse) {
      // Keep the previewed width for the exit animation and persist nothing:
      // the shell restores the preferred expanded width on reopen.
    } else if (cancelled) {
      onWidthChange(state.startWidth);
    } else {
      onWidthChange(state.currentWidth);
      onWidthCommit(state.currentWidth);
    }
    sidebarResizeRef.current = null;
    if (state.frame) cancelAnimationFrame(state.frame);
    clearSidebarResizeStyles();
    if (state.handle.hasPointerCapture(state.pointerId)) {
      state.handle.releasePointerCapture(state.pointerId);
    }
    setSidebarResizing(false);
    if (collapse) onResizeCollapse();
  }, [onResizeCollapse, onWidthChange, onWidthCommit]);

  const startSidebarResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || sidebarResizeRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.focus({ preventScroll: true });
    // Anchor to the rendered width so pressing the handle never resizes the
    // column; the live budget only limits where the gesture may land.
    const startWidth = clampSidebarWidth(sidebarWidth);
    sidebarResizeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth,
      currentWidth: startWidth,
      frame: 0,
      handle: event.currentTarget,
    };
    setSidebarResizing(true);
    document.documentElement.setAttribute("data-sidebar-resizing", "true");
    event.currentTarget.setPointerCapture(event.pointerId);
  }, [sidebarWidth, widthMax]);

  const moveSidebarResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const state = sidebarResizeRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    const result = sidebarPointerResize({
      startWidth: state.startWidth,
      deltaX: event.clientX - state.startX,
      maxWidth: widthMax,
    });
    if (result.type === "collapse") {
      finishSidebarResize(true, true);
      return;
    }
    state.currentWidth = result.width;
    if (state.frame) return;
    state.frame = requestAnimationFrame(() => {
      if (sidebarResizeRef.current !== state) return;
      state.frame = 0;
      onWidthChange(state.currentWidth);
    });
  }, [finishSidebarResize, onWidthChange, widthMax]);

  const endSidebarResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (sidebarResizeRef.current?.pointerId !== event.pointerId) return;
    finishSidebarResize(false);
  }, [finishSidebarResize]);

  const cancelSidebarResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (sidebarResizeRef.current?.pointerId !== event.pointerId) return;
    finishSidebarResize(true);
  }, [finishSidebarResize]);

  const handleSidebarResizeKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const currentWidth = clampSidebarWidth(sidebarWidth, widthMax);
    const nextWidth = event.key === "Home"
      ? SIDEBAR_WIDTH_MIN
      : event.key === "End"
        ? clampSidebarWidth(widthMax, widthMax)
        : clampSidebarWidth(
            currentWidth + (event.key === "ArrowRight" ? SIDEBAR_RESIZE_STEP : -SIDEBAR_RESIZE_STEP),
            widthMax,
          );
    if (nextWidth === currentWidth) return;
    onWidthCommit(nextWidth);
  }, [onWidthCommit, sidebarWidth, widthMax]);

  /**
   * Double-click reset: the shell's default width, clamped by the live
   * three-column budget. A pointer gesture that is somehow still open is
   * dropped first so its release cannot overwrite the reset.
   */
  const resetSidebarWidth = useCallback(() => {
    if (sidebarResizeRef.current) finishSidebarResize(true);
    onWidthCommit(sidebarResetWidth(widthMax));
  }, [finishSidebarResize, onWidthCommit, widthMax]);

  useEffect(() => {
    if (!sidebarResizing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      finishSidebarResize(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [finishSidebarResize, sidebarResizing]);

  useEffect(() => {
    return () => {
      const state = sidebarResizeRef.current;
      if (!state) return;
      if (state.frame) cancelAnimationFrame(state.frame);
      onWidthChange(state.startWidth);
      clearSidebarResizeStyles();
      sidebarResizeRef.current = null;
    };
  }, [onWidthChange]);

  // Mirror window focus onto the sidebar; a blurred window can keep CSS :hover
  // latched on the row under the cursor.
  useEffect(() => {
    const onWindowFocus = () => setWindowFocused(document.hasFocus());
    const onWindowBlur = () => setWindowFocused(false);
    window.addEventListener("focus", onWindowFocus);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("focus", onWindowFocus);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, []);

  const showArchived = sessionView.archived;
  const sessionSort = sessionView.sort;
  const displaySessionSort: Exclude<SessionSort, "manual"> =
    sessionSort === "manual" ? "recent" : sessionSort;
  const displayProjectSort: ProjectSort = projectSort;
  const activeProjectPath = normalizeProjectPath(activeProjectPathState ?? workspace?.path);
  const selectedSessionId = selectingSessionId ?? activeSessionId;
  const openProjectPaths = useMemo(
    () =>
      openProjectPathsState
        .map((path) => normalizeProjectPath(path))
        .filter((path): path is string => Boolean(path)),
    [openProjectPathsState],
  );

  const openAssistantChat = async () => {
    if (assistantOpeningRef.current) return;
    assistantOpeningRef.current = true; setAssistantOpening(true); setAssistantEntryError("");
    try {
      const sessionId = await openAssistantSession();
      if (!sessionId) return;
      setAssistantSessionId(sessionId);
      setAssistantSessionIds(ids => new Set([...ids, sessionId]));
    } catch (error) { setAssistantEntryError(error instanceof Error ? error.message : String(error)); }
    finally { assistantOpeningRef.current = false; setAssistantOpening(false); }
  };

  const closeMenus = useCallback((restoreFocus = true) => {
    const trigger = menuTriggerRef.current;
    setSortOpen(false);
    setSessionMenu(null);
    setProjectMenu(null);
    setSectionMenu(null);
    setMenuPosition(null);
    // `preventScroll` for the same reason the resize handle asks for it: the
    // trigger sits above the fold once a long session list is expanded, and a
    // bare `focus()` makes the browser scroll it back into view - which reads
    // as the Projects section jumping the instant a menu closes.
    if (restoreFocus && trigger) {
      requestAnimationFrame(() => trigger.focus({ preventScroll: true }));
    }
  }, []);

  const placeMenu = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    setMenuPosition({
      top: Math.max(
        VIEWPORT_PADDING,
        Math.min(rect.bottom + 4, window.innerHeight - 220),
      ),
      left: Math.max(VIEWPORT_PADDING, rect.right + 4),
    });
  }, []);

  // Body-level sidebar menus always anchor their left edge to the right side
  // of the trigger or pointer; they never flip to the left at the viewport edge.
  const placeMenuAtPoint = useCallback((x: number, y: number) => {
    setMenuPosition({
      top: Math.max(
        VIEWPORT_PADDING,
        Math.min(y + 4, window.innerHeight - 220),
      ),
      left: Math.max(VIEWPORT_PADDING, x + 4),
    });
  }, []);

  const openSessionRowMenu = useCallback(
    (sessionId: string, trigger: HTMLButtonElement | null) => {
      menuTriggerRef.current = trigger;
      setSortOpen(false);
      setProjectMenu(null);
      setSectionMenu(null);
      hideSessionHoverCard();
      setSessionMenu(sessionId);
    },
    [hideSessionHoverCard],
  );

  const openProjectRowMenu = useCallback(
    (projectKey: string, trigger: HTMLButtonElement | null) => {
      menuTriggerRef.current = trigger;
      setSortOpen(false);
      setSessionMenu(null);
      setSectionMenu(null);
      setProjectMenu(projectKey);
    },
    [],
  );

  const openSectionMenu = useCallback(
    (section: "sessions" | "projects", x: number, y: number) => {
      menuTriggerRef.current = null;
      setSortOpen(false);
      setSessionMenu(null);
      setProjectMenu(null);
      placeMenuAtPoint(x, y);
      setSectionMenu(section);
    },
    [placeMenuAtPoint],
  );

  useEffect(() => {
    if (!sortOpen && !sessionMenu && !projectMenu && !sectionMenu) return;
    const onPointer = (e: PointerEvent) => {
      // Right-click must not dismiss first; contextmenu handlers reopen create menus.
      if (e.button === 2 || (e.pointerType === "mouse" && e.buttons === 2)) return;
      const target = e.target as Node;
      if ((target as Element)?.closest?.(
        ".sidebar-popover, .sidebar-row-menu, .notification-popover-portaled",
      )) return;
      closeMenus(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      closeMenus();
    };
    const onViewportChange = () => closeMenus(false);
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onViewportChange);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onViewportChange);
    };
  }, [sortOpen, sessionMenu, projectMenu, sectionMenu, closeMenus]);

  useEffect(() => {
    if (!sessionMenu && !projectMenu && !sectionMenu && !sortOpen) return;
    requestAnimationFrame(() => menuFirstItemRef.current?.focus());
  }, [sessionMenu, projectMenu, sectionMenu, sortOpen]);

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeMenus();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role^="menuitem"]:not(:disabled)',
      ),
    );
    if (!items.length) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : (Math.max(current, 0) + (event.key === "ArrowDown" ? 1 : -1) + items.length) %
            items.length;
    items[next]?.focus();
  };

  const taskTitle = useCallback((title?: string | null) => {
    const value = (title || "").trim();
    return isDefaultSessionTitle(value) ? t("chat.untitledTask") : value;
  }, [t]);

  const filtered = useMemo(() => {
    const ordinary = ordinarySidebarSessions(sessions, assistantSessionIds);
    const candidates = showArchived
      ? ordinary
      : ordinary.filter(
          (session) => !sessionArchived(session, sessionMeta[session.id]),
        );
    // SideAsk branches are anchored in the source transcript and should not
    // become duplicate top-level conversations in the ordinary history.
    // Older branches may have been created before sideAskParent was persisted,
    // so keep a title-prefix fallback for those records after a restart.
    const sideAskTitlePrefix = t("chat.sideAskTitle", { title: "" })
      .replace(/\s+$/, "")
      .toLocaleLowerCase();
    const visible = candidates.filter((session) => {
      if (session.sideAskParent || sessionMeta[session.id]?.sideAskParent) return false;
      const title = (session.title || "").trim().toLocaleLowerCase();
      return !(
        (sideAskTitlePrefix && title.startsWith(sideAskTitlePrefix)) ||
        /^(?:sideask|侧问)\s*[·:]/i.test(session.title || "")
      );
    });
    // Empty sessions are durable sidebar rows now. Their message count, not
    // their title, controls New Task reuse, so a manual rename never changes
    // the empty-slot behavior.
    return visible;
  }, [sessions, assistantSessionIds, showArchived, sessionMeta, t]);

  const compareSessions = useCallback((a: SessionSummary, b: SessionSummary) => {
    const aMeta = sessionMeta[a.id] ?? {};
    const bMeta = sessionMeta[b.id] ?? {};
    const archiveOrder = Number(sessionArchived(a, aMeta)) - Number(sessionArchived(b, bMeta));
    if (archiveOrder !== 0) return archiveOrder;
    const pinOrder = Number(sessionPinned(b, bMeta)) - Number(sessionPinned(a, aMeta));
    if (pinOrder !== 0) return pinOrder;
    if (displaySessionSort === "name") {
      const byName = taskTitle(a.title).localeCompare(taskTitle(b.title), undefined, {
        sensitivity: "base",
      });
      if (byName !== 0) return byName;
    } else if (displaySessionSort === "oldest") {
      const byCreated = compareOptionalDate(
        optionalTimestamp(a.createdAt),
        optionalTimestamp(b.createdAt),
        false,
      );
      if (byCreated !== 0) return byCreated;
    } else if (displaySessionSort === "created") {
      const byCreated = compareOptionalDate(
        optionalTimestamp(a.createdAt),
        optionalTimestamp(b.createdAt),
        true,
      );
      if (byCreated !== 0) return byCreated;
    } else {
      const byRecent = compareOptionalDate(
        optionalTimestamp(a.updatedAt),
        optionalTimestamp(b.updatedAt),
        true,
      );
      if (byRecent !== 0) return byRecent;
    }
    return a.id.localeCompare(b.id);
  }, [displaySessionSort, sessionMeta, taskTitle]);

  const pinnedSessions = useMemo(
    () => getGlobalPinnedSessions(filtered, sessionMeta, projectMeta, showArchived)
      .sort(compareSessions),
    [filtered, sessionMeta, projectMeta, showArchived, compareSessions],
  );
  const pinnedSessionIds = useMemo(
    () => new Set(pinnedSessions.map((session) => session.id)),
    [pinnedSessions],
  );

  const projectEntries = useMemo(() => {
    const byPath = new Map<string, ProjectEntry>();
    const add = (rawPath: string, name?: string, branch?: string, open = false) => {
      const normalized = normalizeProjectPath(rawPath);
      if (!normalized) return;
      const existing = byPath.get(normalized);
      if (existing) {
        existing.open ||= open;
        if (name && existing.name === projectName(existing.path)) existing.name = name;
        if (branch && !existing.branch) existing.branch = branch;
        return;
      }
      const meta = projectMetaFor(rawPath, projectMeta);
      byPath.set(normalized, {
        path: rawPath,
        key: normalized,
        name: projectName(rawPath, meta.name ?? name),
        sessions: [],
        open,
        active: normalized === activeProjectPath,
        meta,
        branch,
      });
    };
    for (const path of openProjectPaths) {
      const record = openProjects.find(
        (project) => normalizeProjectPath(project.path) === path,
      );
      add(path, record?.name, record?.branch, true);
    }
    if (workspace?.path) add(workspace.path, workspace.name, workspace.branch, true);
    for (const session of filtered) {
      const sessionPath = normalizeProjectPath(session.projectPath);
      if (!sessionPath) continue;
      // A closed project remains discoverable in Projects, but its historical
      // sessions must not recreate a sidebar tab that the user just closed.
      const entry = byPath.get(sessionPath);
      if (entry) entry.sessions.push(session);
    }
    const result = [...byPath.values()].filter(
      (entry) => showArchived || !entry.meta.archived,
    );
    for (const entry of result) entry.sessions.sort(compareSessions);
    result.sort((a, b) => {
      const archiveOrder = Number(!!a.meta.archived) - Number(!!b.meta.archived);
      if (archiveOrder !== 0) return archiveOrder;
      const pinOrder = Number(!!b.meta.pinned) - Number(!!a.meta.pinned);
      if (pinOrder !== 0) return pinOrder;
      if (displayProjectSort === "manual") {
        const byOrder =
          (a.meta.order ?? Number.MAX_SAFE_INTEGER) -
          (b.meta.order ?? Number.MAX_SAFE_INTEGER);
        if (byOrder !== 0) return byOrder;
      } else if (displayProjectSort === "name") {
        const byName = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
        if (byName !== 0) return byName;
      } else if (
        displayProjectSort === "oldest" ||
        displayProjectSort === "created"
      ) {
        const dateForProject =
          displayProjectSort === "oldest" ? firstSessionDate : lastSessionDate;
        const aCreated = dateForProject(a.sessions, "createdAt");
        const bCreated = dateForProject(b.sessions, "createdAt");
        const byCreated = compareOptionalDate(
          aCreated,
          bCreated,
          displayProjectSort === "created",
        );
        if (byCreated !== 0) return byCreated;
      } else {
        const aRecent = lastSessionDate(a.sessions, "updatedAt");
        const bRecent = lastSessionDate(b.sessions, "updatedAt");
        const byRecent = compareOptionalDate(aRecent, bRecent, true);
        if (byRecent !== 0) return byRecent;
      }
      return a.key.localeCompare(b.key);
    });
    return result;
  }, [
    filtered,
    openProjectPaths,
    openProjects,
    workspace,
    activeProjectPath,
    projectMeta,
    showArchived,
    displayProjectSort,
    sessionMeta,
    compareSessions,
  ]);

  // Look up project entries by normalized path so session rows can fetch the
  // workspace name (and any other project metadata) for the hover card.
  const projectEntriesByPath = useMemo(() => {
    const map = new Map<string, ProjectEntry>();
    for (const entry of projectEntries) map.set(entry.key, entry);
    return map;
  }, [projectEntries]);

  // Pinned projects live in the global pin section, just like pinned
  // sessions. Keep them out of the ordinary Projects list so pinning actually
  // changes their position instead of only changing the row icon.
  const pinnedProjectEntries = useMemo(
    () => projectEntries.filter((entry) => entry.meta.pinned),
    [projectEntries],
  );
  const unpinnedProjectEntries = useMemo(
    () => projectEntries.filter((entry) => !entry.meta.pinned),
    [projectEntries],
  );

  projectEntriesRef.current = projectEntries;

  const finishProjectReorderPress = useCallback((opts?: { keepClickSuppressed?: boolean }) => {
    const state = projectReorderRef.current;
    if (state) {
      window.removeEventListener("pointermove", state.onMove, true);
      window.removeEventListener("pointerup", state.onUp, true);
      window.removeEventListener("pointercancel", state.onCancel, true);
      projectReorderRef.current = null;
    }
    if (!opts?.keepClickSuppressed) suppressProjectTitleClickRef.current = false;
    setDraggingProjectKey(null);
    setDropIndicator(null);
    document.documentElement.removeAttribute("data-project-reordering");
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (!projectReorderRef.current) return;
      event.preventDefault();
      finishProjectReorderPress();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      finishProjectReorderPress();
    };
  }, [finishProjectReorderPress]);

  const reorderProjectEntries = useCallback(
    (sourceKey: string, targetKey: string, insertAfter: boolean) => {
      if (!sourceKey || !targetKey || sourceKey === targetKey) return;
      const keys = projectEntries.map((entry) => entry.key);
      const sourceIndex = keys.indexOf(sourceKey);
      const targetIndex = keys.indexOf(targetKey);
      if (sourceIndex < 0 || targetIndex < 0) return;
      const source = projectEntries[sourceIndex];
      const target = projectEntries[targetIndex];
      if (!sameProjectReorderBucket(source.meta, target.meta)) {
        return;
      }
      keys.splice(sourceIndex, 1);
      const nextTargetIndex = keys.indexOf(targetKey) + (insertAfter ? 1 : 0);
      keys.splice(nextTargetIndex, 0, sourceKey);
      reorderProjects(keys);
    },
    [projectEntries, reorderProjects],
  );
  reorderProjectEntriesRef.current = reorderProjectEntries;

  const beginProjectReorderPress = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>, projectKey: string) => {
      if (event.button !== 0 || event.pointerType === "touch" || projectReorderRef.current) {
        return;
      }

      const onMove = (moveEvent: PointerEvent) => {
        const current = projectReorderRef.current;
        if (!current || current.pointerId !== moveEvent.pointerId) return;
        current.lastX = moveEvent.clientX;
        current.lastY = moveEvent.clientY;
        if (!current.armed) {
          if (
            !projectReorderShouldArm(
              moveEvent.clientX - current.startX,
              moveEvent.clientY - current.startY,
            )
          ) {
            return;
          }
          current.armed = true;
          suppressProjectTitleClickRef.current = true;
          document.documentElement.setAttribute("data-project-reordering", "true");
          setDraggingProjectKey(current.projectKey);
        }
        moveEvent.preventDefault();
        const target = projectGroupKeyFromPoint(moveEvent.clientX, moveEvent.clientY);
        const source = projectEntriesRef.current.find((entry) => entry.key === current.projectKey);
        const destination = target
          ? projectEntriesRef.current.find((entry) => entry.key === target.key)
          : undefined;
        if (
          target &&
          source &&
          destination &&
          target.key !== current.projectKey &&
          sameProjectReorderBucket(source.meta, destination.meta)
        ) {
          const insertAfter = projectReorderInsertAfter(
            moveEvent.clientY,
            target.top,
            target.height,
          );
          current.dropKey = target.key;
          current.dropTop = target.top;
          current.dropHeight = target.height;
          current.insertAfter = insertAfter;
          setDropIndicator({ key: target.key, insertAfter });
        } else {
          current.dropKey = null;
          setDropIndicator(null);
        }
      };

      const onUp = (upEvent: PointerEvent) => {
        const current = projectReorderRef.current;
        if (!current || current.pointerId !== upEvent.pointerId) return;
        if (current.armed) {
          upEvent.preventDefault();
          if (current.dropKey) {
            reorderProjectEntriesRef.current(
              current.projectKey,
              current.dropKey,
              current.insertAfter,
            );
          }
          finishProjectReorderPress({ keepClickSuppressed: true });
          return;
        }
        finishProjectReorderPress();
      };

      const onCancel = (cancelEvent: PointerEvent) => {
        const current = projectReorderRef.current;
        if (!current || current.pointerId !== cancelEvent.pointerId) return;
        finishProjectReorderPress();
      };

      const state: ProjectReorderPointerState = {
        pointerId: event.pointerId,
        projectKey,
        startX: event.clientX,
        startY: event.clientY,
        lastX: event.clientX,
        lastY: event.clientY,
        armed: false,
        dropKey: null,
        dropTop: 0,
        dropHeight: 0,
        insertAfter: false,
        onMove,
        onUp,
        onCancel,
      };
      projectReorderRef.current = state;
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onCancel, true);
    },
    [finishProjectReorderPress],
  );

  const moveProjectWithKeyboard = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, projectKey: string) => {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      const index = projectEntries.findIndex((entry) => entry.key === projectKey);
      const target = projectEntries[index + (event.key === "ArrowUp" ? -1 : 1)];
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      reorderProjectEntries(projectKey, target.key, event.key === "ArrowDown");
    },
    [projectEntries, reorderProjectEntries],
  );

  const showSessionHoverCard = useCallback((
    session: SessionSummary,
    target: HTMLElement,
    temporary: boolean,
  ) => {
    const projectPath = session.projectPath ?? "";
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const entry = projectEntriesByPath.get(normalizedProjectPath ?? "");
    revealSessionHoverCard({
      session: { ...session, title: taskTitle(session.title) },
      target,
      temporary,
      space: temporary ? t("nav.hoverCardTemporarySpace") : entry?.name ?? projectName(projectPath),
      branch: entry?.branch,
    });
  }, [projectEntriesByPath, revealSessionHoverCard, t, taskTitle]);

  const temporarySessions = useMemo(
    () => filtered
      .filter((session) => !normalizeProjectPath(session.projectPath))
      .sort(compareSessions),
    [filtered, compareSessions],
  );
  const temporarySessionHistory = useMemo(
    () => temporarySessions.filter((session) => !pinnedSessionIds.has(session.id)),
    [temporarySessions, pinnedSessionIds],
  );
  const sidebarReady = useAppStore(state => state.ready);
  const publishedSidebar = JSON.stringify({
    version: 1,
    pinned: pinnedSessions.map(session => session.id),
    projects: projectEntries.map(entry => ({ key: entry.key, name: entry.name,
      pinned: Boolean(entry.meta.pinned), sessionIds: entry.sessions.filter(session => !pinnedSessionIds.has(session.id)).map(session => session.id) })),
    sessions: temporarySessionHistory.map(session => session.id),
  });
  useEffect(() => {
    // Debounce transient store hydration and bursty title updates. Never publish an unready store.
    const timer = window.setTimeout(() => {
      if (sidebarReady) void api.publishSidebar(JSON.parse(publishedSidebar)).catch(error => console.warn("Sidebar sync failed", error));
    }, 200);
    return () => window.clearTimeout(timer);
  }, [publishedSidebar, sidebarReady]);

  const assistantStatus = assistantSessionId ? sidebarSessionStatus({
    running: Boolean(runningSessions[assistantSessionId] || assistantDelegatedRunning || assistantTaskRunning),
    selected: page === "chat" && Boolean(assistantSessionId) && activeSessionId === assistantSessionId,
    outcome: sessionOutcomes[assistantSessionId],
    hasPendingPermission: (pendingPermissions[assistantSessionId]?.length ?? 0) > 0,
    hasPendingAsk: (pendingAsks[assistantSessionId]?.length ?? 0) > 0,
  }) : null;

  const renderSessionStatus = (status: SidebarSessionStatus) => {
    if (status === "confirmation" || status === "permission") {
      const label = t("nav.sessionAwaitingConfirmation", { defaultValue: "Pending confirmation" });
      return <span className="thread-item-confirmation" aria-label={label} title={label}>{label}</span>;
    }
    const labelKey =
      status === "running"
        ? "nav.sessionRunning"
        : status === "selected"
          ? "nav.sessionSelected"
          : status === "completed"
            ? "nav.sessionCompleted"
            : status === "failed"
              ? "nav.sessionFailed"
              : "nav.sessionPermission";
    const fallback =
      status === "running"
        ? "In progress"
        : status === "selected"
          ? "Selected"
          : status === "completed"
            ? "Completed"
            : status === "failed"
              ? "Failed"
              : "Permission required";
    const label = t(labelKey, { defaultValue: fallback });
    return (
      <span className={`thread-item-status ${status}`} aria-label={label} title={label}>
        {status === "completed" ? <IconCheck size={10} aria-hidden /> : null}
        {status === "failed" ? <IconCircleAlert size={11} aria-hidden /> : null}
      </span>
    );
  };

  const reportError = useCallback(
    (error: unknown) => {
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    },
    [showToast],
  );

  const focusComposer = useCallback(() => {
    requestAnimationFrame(() => {
      document.querySelector<HTMLTextAreaElement>(".composer-input")?.focus();
    });
  }, []);

  const selectProject = async (path: string): Promise<boolean> => {
    const normalized = normalizeProjectPath(path);
    if (!normalized) return false;
    if (normalized === activeProjectPath) return true;
    try {
      return Boolean(await activateProject(path));
    } catch (error) {
      reportError(error);
      return false;
    }
  };

  const selectSessionRow = async (session: SessionSummary): Promise<boolean> => {
    try {
      const parent = sessionMeta[session.id]?.sideAskParent;
      if (parent?.sessionId && parent.messageId) {
        await selectSession(parent.sessionId);
        openSideAskPanel(parent.messageId, {
          childId: session.id,
          question: parent.question,
          displayQuestion: parent.displayQuestion,
          selectedText: parent.selectedText,
        });
        return true;
      }
      // A revisit of the active row does not change the draft owner.
      if (useAppStore.getState().activeSessionId === session.id) {
        document.querySelector<HTMLElement>('.chat-surface .composer-input[contenteditable="true"]')?.focus({ preventScroll: true });
      }
      await selectSession(session.id);
      return true;
    } catch (error) {
      reportError(error);
      return false;
    }
  };

  const selectProjectSession = async (session: SessionSummary): Promise<boolean> => {
    return selectSessionRow(session);
  };

  const selectTemporarySession = async (sessionId: string) => {
    const session = sessions.find((item) => item.id === sessionId);
    if (session) await selectSessionRow(session);
  };

  const openSideAskSource = async (meta: SessionMeta | undefined) => {
    const parent = meta?.sideAskParent;
    if (!parent?.sessionId) return;
    closeMenus(false);
    try {
      await selectSession(parent.sessionId);
      await navigateTranscript({
        sessionId: parent.sessionId,
        messageId: parent.messageId,
        query: "",
      });
      focusComposer();
    } catch (error) {
      reportError(error);
    }
  };

  const scheduleSessionPrefetch = (sessionId: string) => {
    window.clearTimeout(sessionPrefetchTimerRef.current);
    sessionPrefetchTimerRef.current = window.setTimeout(() => {
      void prefetchSession(sessionId).catch(() => undefined);
    }, 120);
  };

  const cancelSessionPrefetch = () => {
    window.clearTimeout(sessionPrefetchTimerRef.current);
    sessionPrefetchTimerRef.current = undefined;
  };

  const openSessionFromHover = useCallback(async (sessionId: string) => {
    cancelSessionPrefetch();
    hideSessionHoverCard();
    try {
      // A dead reference must fail visibly instead of selecting an empty chat.
      // The store's session list is the cheapest complete existence signal; an
      // unknown id still gets one detail read so a stale list cannot block a
      // session that really exists.
      const known = useAppStore.getState().sessions.some((session) => session.id === sessionId);
      if (!known) {
        const detail = await api.getSession(sessionId, {
          conversationLimit: 10, contentLimit: 64 * 1024,
          toolContentLimit: 4096,
        });
        if (!detail.session) {
          reportError(new Error(t("sessionCollaboration.sessionMissing")));
          return;
        }
      }
      await selectSession(sessionId);
      focusComposer();
    } catch (error) {
      reportError(error);
    }
  }, [focusComposer, hideSessionHoverCard, reportError, selectSession, t]);

  useEffect(() => cancelSessionPrefetch, []);

  const setCollapsed = (path: string, value: boolean) => {
    const normalized = normalizeProjectPath(path) || path;
    setProjectCollapsed(normalized, value);
  };

  const setSort = (next: SessionSort) => {
    setSessionSort(next);
    setProjectSort(next);
    closeMenus();
  };

  const toggleShowArchived = () => {
    const next = !showArchived;
    setSessionArchiveVisibility(next);
    closeMenus();
  };


  const toggleSessionPin = (session: SessionSummary) => {
    toggleSessionPinned(session.id);
    closeMenus(false);
    // Pinning moves a row between lists, replacing its previous DOM node.
    requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(
        `[data-sidebar-session-row="${CSS.escape(session.id)}"] [data-action="session-menu"]`,
      );
      const target = row && !row.closest('[aria-hidden="true"]')
        ? row
        : document.querySelector<HTMLElement>('[data-action="session-sort"]');
      target?.focus();
    });
  };

  const archiveSession = async (session: SessionSummary) => {
    const archived = sessionArchived(session, sessionMeta[session.id]);
    const wasActive = activeSessionId === session.id;
    const next =
      !archived && wasActive
        ? session.projectPath
          ? projectEntries
              .find((entry) => entry.key === normalizeProjectPath(session.projectPath))
              ?.sessions.find(
                (item) =>
                  item.id !== session.id &&
                  !sessionArchived(item, sessionMeta[item.id]),
              )
          : temporarySessions.find(
              (item) =>
                item.id !== session.id &&
                !sessionArchived(item, sessionMeta[item.id]),
            )
        : undefined;
    try {
      closeMenus();
      if (archived) {
        restoreSession(session.id);
        return;
      }
      if (wasActive && next) {
        if (!(await selectProjectSession(next))) return;
        archiveSessionAction(session.id);
        return;
      }
      if (wasActive) {
        // Archive first so an empty active slot is not reused as its own
        // replacement. Restore it if creating the fallback slot fails.
        archiveSessionAction(session.id);
        try {
          await newSession({ projectPath: session.projectPath ?? null });
        } catch (error) {
          restoreSession(session.id);
          throw error;
        }
        return;
      }
      archiveSessionAction(session.id);
    } catch (error) {
      reportError(error);
    }
  };

  const deleteSession = async (session: SessionSummary) => {
    closeMenus();
    if (assistantSessionIds.has(session.id)) return;
    const wasActive = activeSessionId === session.id;
    const sameScope = session.projectPath
      ? projectEntries.find(
          (entry) => entry.key === normalizeProjectPath(session.projectPath),
        )?.sessions ?? []
      : temporarySessions;
    const next = wasActive
      ? sameScope.find(
          (item) =>
            item.id !== session.id &&
            !sessionArchived(item, sessionMeta[item.id]),
        ) ?? projectEntries
          .flatMap((entry) => entry.sessions)
          .find(
            (item) =>
              item.id !== session.id &&
              !sessionArchived(item, sessionMeta[item.id]),
          )
      : undefined;
    try {
      await deleteSessionAction(session.id);
      const current = useAppStore.getState();
      // A slow cleanup must not navigate away from a conversation the user
      // opened while the deletion was pending.
      if (wasActive && !current.activeSessionId && !current.selectingSessionId && current.page === "chat") {
        if (next) await selectProjectSession(next);
        else await newSession({ projectPath: session.projectPath ?? null });
      }
    } catch (error) {
      reportError(error);
    }
  };

  /**
   * Two-step delete for one row's menu item. The first click arms the item and
   * relabels it; only the second click runs the delete, and the arm expires on
   * its own. The menu stays open between the two clicks.
   */
  const requestDeleteSession = (session: SessionSummary) => {
    if (assistantSessionIds.has(session.id)) { closeMenus(); return; }
    if (armedDelete !== session.id) {
      setArmedDelete(session.id);
      return;
    }
    setArmedDelete(null);
    void deleteSession(session);
  };

  /** Menu items of different surfaces never share an armed key. */
  const projectDeleteKey = (entry: ProjectEntry) => `project:${entry.key}`;

  /**
   * Two-step delete for a project row that keeps the running-task safety. The
   * second click deletes an idle project straight away; a project whose turn is
   * still live opens the dialog that names those sessions and stops them.
   */
  const requestDeleteProject = async (entry: ProjectEntry) => {
    const key = projectDeleteKey(entry);
    if (armedDelete !== key) {
      setArmedDelete(key);
      return;
    }
    setArmedDelete(null);
    closeMenus(false);
    if (entry.sessions.some((session) => runningSessions[session.id] === true)) {
      setDeleteProjectFor(entry);
      return;
    }
    try {
      await deleteProjectAction(entry.path);
      showToast(t("project.deleted", { name: entry.name }), { variant: "success" });
    } catch (error) {
      // The host refuses a project whose task started after this render.
      reportError(
        (error as { errorCode?: unknown } | null)?.errorCode === ErrorCodes.CONFLICT
          ? new Error(t("project.deleteRunningBlocked"))
          : error,
      );
    }
  };

  const openProjectFolder = async (entry: ProjectEntry) => {
    closeMenus(false);
    try {
      await api.openProjectFolder(entry.path);
    } catch (error) {
      reportError(error);
    }
  };

  const editProjectEntry = (entry: ProjectEntry, name: string) => {
    renameProject(entry.path, name);
  };

  const forkSession = async (session: SessionSummary) => {
    closeMenus(false);
    // The store owns feedback and navigation; do not steal focus after a slow fork.
    await forkSessionAction(session.id);
  };

  const copyConversationId = async (session: SessionSummary) => {
    try {
      await navigator.clipboard.writeText(session.id);
      showToast(t("chat.copied"));
    } catch (error) {
      reportError(error);
    }
    closeMenus();
  };

  const openSessionPath = async (session: SessionSummary) => {
    closeMenus(false);
    try {
      await api.openSessionScratchPath(session.id);
    } catch (error) {
      reportError(error);
    }
  };

  const toggleProjectPin = (entry: ProjectEntry) => {
    toggleProjectPinned(entry.path);
    closeMenus();
  };

  const archiveProject = async (entry: ProjectEntry) => {
    const archived = Boolean(entry.meta.archived);
    const wasActive = entry.active;
    const next = !archived
      ? projectEntries.find(
          (candidate) =>
            candidate.key !== entry.key && !candidate.meta.archived,
        )
      : undefined;
    try {
      closeMenus();
      if (archived) {
        restoreProject(entry.path);
        return;
      }
      // Move the visible context before hiding the active project. This
      // prevents an archived, invisible project from remaining active.
      if (wasActive) {
        if (next) {
          if (!(await selectProject(next.path))) return;
        } else {
          await clearProject();
        }
      }
      archiveProjectAction(entry.path);
    } catch (error) {
      reportError(error);
    }
  };

  const closeProject = async (entry: ProjectEntry) => {
    closeMenus();
    try {
      await closeProjectAction(entry.path);
    } catch (error) {
      reportError(error);
    }
  };

  const createSession = async (options?: { projectPath?: string | null; conversationKind?: "direct" | "group"; groupRoles?: GroupChatRole[] }) => {
    try {
      await newSession(options);
      focusComposer();
    } catch (error) {
      reportError(error);
    }
  };

  const createGroupChat = async (groupRoles: GroupChatRole[]) => {
    await newSession({
      projectPath: workspace?.path ?? null,
      conversationKind: "group",
      groupRoles,
    });
    focusComposer();
  };

  const createProjectSession = async (path: string) => {
    await createSession({ projectPath: path });
  };

  const openProjectPicker = async () => {
    try {
      await openProject();
    } catch (error) {
      reportError(error);
    }
  };

  const moveSessionToProject = useCallback(
    async (sessionId: string, projectPath: string, projectName: string) => {
      // A running turn owns the current project's instructions, tools, and
      // working directory; the host rejects the move as well.
      if (runningSessions[sessionId]) {
        showToast(
          t("nav.moveRunningSessionBlocked", {
            defaultValue: "Stop the running session before moving it.",
          }),
          { variant: "warning" },
        );
        return;
      }
      try {
        const moved = await moveSessionProject(sessionId, projectPath);
        if (!moved) {
          showToast(
            t("nav.moveSessionUnavailable", {
              defaultValue: "This session cannot move to that project.",
            }),
            { variant: "warning" },
          );
          return;
        }
        showToast(
          t("nav.sessionMoved", {
            name: projectName,
            defaultValue: "Moved to " + projectName,
          }),
          { variant: "success" },
        );
      } catch (error) {
        reportError(error);
      }
    },
    [moveSessionProject, reportError, runningSessions, showToast, t],
  );

  const beginSessionDrag = useCallback(
    (event: ReactDragEvent<HTMLDivElement>, sessionId: string) => {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(SESSION_DRAG_MIME, sessionId);
      event.dataTransfer.setData("text/plain", sessionId);
      setDraggingSessionId(sessionId);
    },
    [],
  );

  const endSessionDrag = useCallback(() => {
    setDraggingSessionId(null);
    setDropProjectKey(null);
  }, []);

  // A dragged row can unmount before its own `dragend` fires (sort refresh,
  // archive, delete), which would otherwise leave the drag session and the
  // group highlight active for the next, unrelated drag.
  useEffect(() => {
    if (!draggingSessionId) return;
    const clearDragState = () => {
      setDraggingSessionId(null);
      setDropProjectKey(null);
    };
    window.addEventListener("dragend", clearDragState);
    window.addEventListener("drop", clearDragState, true);
    return () => {
      window.removeEventListener("dragend", clearDragState);
      window.removeEventListener("drop", clearDragState, true);
    };
  }, [draggingSessionId]);

  const sessionIdFromDrag = (dataTransfer: DataTransfer): string | null => {
    try {
      return dataTransfer.getData(SESSION_DRAG_MIME) || null;
    } catch {
      return null;
    }
  };

  const sessionIdForDragOver = (
    dataTransfer: DataTransfer,
    localSessionId: string | null,
  ): string | null => {
    if (!Array.from(dataTransfer.types).includes(SESSION_DRAG_MIME)) return null;
    return sessionIdFromDrag(dataTransfer) ?? localSessionId;
  };

  // A project group accepts a session row from another group. The current
  // group is not a drop target so a drag within one project is a no-op.
  const onProjectDropTargetOver = (
    event: ReactDragEvent<HTMLElement>,
    entry: ProjectEntry,
  ) => {
    const sessionId = sessionIdForDragOver(event.dataTransfer, draggingSessionId);
    if (!sessionId) return;
    const dragged = sessions.find((item) => item.id === sessionId);
    if (!dragged || normalizeProjectPath(dragged.projectPath) === entry.key) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDropProjectKey(entry.key);
  };

  const onProjectDropTargetLeave = (entry: ProjectEntry) => {
    setDropProjectKey((current) => (current === entry.key ? null : current));
  };

  const onProjectDropTargetDrop = (
    event: ReactDragEvent<HTMLElement>,
    entry: ProjectEntry,
  ) => {
    // The transfer payload is authoritative: a stale dragging id must never
    // move a session the user did not drag.
    const sessionId = sessionIdFromDrag(event.dataTransfer);
    setDraggingSessionId(null);
    setDropProjectKey(null);
    const dragged = sessionId
      ? sessions.find((item) => item.id === sessionId)
      : undefined;
    // Without a session payload this is a native folder drop for the projects
    // list, which the container handles.
    if (!dragged) return;
    event.preventDefault();
    event.stopPropagation();
    void moveSessionToProject(dragged.id, entry.path, entry.name);
  };

  // Native folder drops on the projects list add or switch to that project.
  const onProjectsAreaDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setProjectsDropActive(true);
  };

  const onProjectsAreaDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
    const related = event.relatedTarget;
    if (related instanceof Node && event.currentTarget.contains(related)) return;
    setProjectsDropActive(false);
  };

  const onProjectsAreaDrop = async (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    setProjectsDropActive(false);
    const directories = composerDropItems(event.dataTransfer, api.getDroppedFilePath)
      .filter((item) => item.isDirectory && item.path);
    if (!directories.length) {
      showToast(
        t("nav.dropFolderToAddProject", {
          defaultValue: "Drop a folder to add it as a project.",
        }),
        { variant: "warning" },
      );
      return;
    }
    for (const directory of directories) {
      try {
        await activateProject(directory.path!);
      } catch (error) {
        reportError(error);
      }
    }
  };

  const renderSessionRows = (
    items: SessionSummary[],
    options?: { temporary?: boolean; projectPath?: string; global?: boolean },
  ) => items.map((session) => {
    const meta = sessionMeta[session.id] ?? {};
    const sideAskParent = meta.sideAskParent;
    const normalizedProjectPath = normalizeProjectPath(session.projectPath);
    const temporary = options?.temporary ?? !normalizedProjectPath;
    const active = page === "chat" && selectedSessionId === session.id;
    const archived = sessionArchived(session, meta);
    const running = Boolean(runningSessions[session.id]);
    const hasPendingPermission = (pendingPermissions[session.id]?.length ?? 0) > 0;
    const status = sidebarSessionStatus({
      running,
      selected: active,
      outcome: sessionOutcomes[session.id],
      hasPendingPermission,
      hasPendingAsk: (pendingAsks[session.id]?.length ?? 0) > 0,
    });
    return (
      <div
        key={session.id}
        className={`thread-item ${active ? "active" : ""} ${archived ? "archived" : ""} ${draggingSessionId === session.id ? "is-dragging" : ""}`}
        data-sidebar-session-row={session.id}
        draggable={!running}
        onDragStart={(event) => {
          if (running) {
            event.preventDefault();
            return;
          }
          beginSessionDrag(event, session.id);
        }}
        onDragEnd={endSessionDrag}
        onClick={(event) => {
          // The row's own controls are the only click targets spelled out in
          // markup; a click on the row container or its gap to the actions
          // column - including where a hidden overflow control would sit -
          // still opens the conversation instead of dying on the wrapper.
          const target = event.target as HTMLElement | null;
          if (target?.closest("button, [data-action]")) return;
          cancelSessionPrefetch();
          hideSessionHoverCard();
          void (temporary
            ? selectTemporarySession(session.id)
            : selectProjectSession(session));
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          placeMenuAtPoint(event.clientX, event.clientY);
          openSessionRowMenu(
            session.id,
            event.currentTarget.querySelector<HTMLButtonElement>(
              '[data-action="session-menu"]',
            ),
          );
        }}
      >
        <button
          type="button"
          className="thread-item-main"
          onPointerEnter={() => scheduleSessionPrefetch(session.id)}
          onPointerLeave={cancelSessionPrefetch}
          onFocus={() => void prefetchSession(session.id).catch(() => undefined)}
          onMouseEnter={(event) =>
            showSessionHoverCard(session, event.currentTarget, temporary)
          }
          onMouseLeave={scheduleSessionHoverCardHide}
          onFocusCapture={(event) =>
            showSessionHoverCard(session, event.currentTarget, temporary)
          }
          onBlur={scheduleSessionHoverCardHide}
          onClick={() => {
            cancelSessionPrefetch();
            hideSessionHoverCard();
            void (temporary
              ? selectTemporarySession(session.id)
              : selectProjectSession(session));
          }}
          aria-current={active ? "page" : undefined}
          aria-describedby={sessionHoverCard?.session.id === session.id ? `session-hover-${session.id}` : undefined}
        >
          <SidebarSessionContent
            icon={options?.projectPath ? (
            <span className="thread-item-icon-placeholder" aria-hidden />
          ) : (
            <IconChat size={14} className="thread-item-icon" aria-hidden />
          )}
            prefix={<>{!options?.global && sessionPinned(session, meta) ? (
            <IconPin size={11} className="thread-item-pin" aria-hidden />
          ) : null}
          {session.source === "pi-native" ? (
            <span className="thread-item-source" title="Native Pi session">Pi</span>
          ) : null}</>}
            title={<ScrollingThreadTitle title={taskTitle(session.title)} />}
            detail={sideAskParent ? (
              <span
                className="thread-item-sideask"
                aria-label={t("nav.sideAskSource", {
                  title: sideAskParent.title || t("nav.conversation"),
                  defaultValue: "SideAsk from {{title}}",
                })}
              >
                {t("chat.sideAsk", { defaultValue: "SideAsk" })}
              </span>
            ) : null}
          />
        </button>
        {status ? renderSessionStatus(status) : null}
        <div className="sidebar-row-actions">
          <TooltipButton
            type="button"
            className="thread-item-more"
            data-action="session-menu"
            tooltip={t("nav.sessionActions", { defaultValue: "Session actions" })}
            ariaLabel={t("nav.sessionActions", { defaultValue: "Session actions" })}
            aria-haspopup="menu"
            aria-expanded={sessionMenu === session.id}
            onClick={(event) => {
              event.stopPropagation();
              if (sessionMenu === session.id) {
                closeMenus();
                return;
              }
              placeMenu(event);
              openSessionRowMenu(session.id, event.currentTarget);
            }}
          >
            <IconMore size={14} />
          </TooltipButton>
        </div>
      </div>
    );
  });

  const renderProjectGroup = (entry: ProjectEntry) => {
    const collapsedProject = entry.meta.collapsed ?? projectCollapsed[entry.key] ?? false;
    const projectId = projectDomId(entry.key);
    const isMenuOpen = projectMenu === entry.key;

    const history = entry.sessions.filter((session) => !pinnedSessionIds.has(session.id));
    const visibleSessions = history;

    const renderTimeGroupedSessions = (sessions: SessionSummary[]) => {
      const result: React.ReactNode[] = [];
      for (const { sessions: groupSessions } of groupSidebarSessionsByTime(sessions)) {
        // Time buckets still preserve stable ordering, but no date labels or
        // load-more rows are rendered: every retained session stays visible.
        result.push(...renderSessionRows(groupSessions, { projectPath: entry.path }));
      }
      return result;
    };

    return (
      <section
        key={entry.key}
        className={`sidebar-session-group project-group ${entry.meta.archived ? "archived" : ""} ${dropProjectKey === entry.key ? "is-drop-target" : ""} ${draggingProjectKey === entry.key ? "is-dragging" : ""} ${dropIndicator?.key === entry.key ? (dropIndicator.insertAfter ? "is-drop-after" : "is-drop-before") : ""}`}
        aria-labelledby={projectId}
        data-sidebar-project-group={entry.key}
        data-current-workspace={entry.active ? "true" : undefined}
        onDragOver={(event) => {
          onProjectDropTargetOver(event, entry);
        }}
        onDragLeave={(event) => {
          const relatedTarget = event.relatedTarget;
          if (relatedTarget instanceof Node && event.currentTarget.contains(relatedTarget)) {
            return;
          }
          onProjectDropTargetLeave(entry);
        }}
        onDrop={(event) => {
          onProjectDropTargetDrop(event, entry);
        }}
      >
        <div
          className="sidebar-session-group-header"
          onClick={(event) => {
            // Same one-target rule as a session row: the header's own controls
            // stay the only spelled-out targets, so the gutter next to a hidden
            // control still activates and toggles the group.
            const target = event.target as HTMLElement | null;
            if (target?.closest("button, [data-action]")) return;
            void (async () => {
              if (!entry.active && !(await selectProject(entry.path))) return;
              setCollapsed(entry.path, !collapsedProject);
            })();
          }}
          onContextMenu={(event) => {
            if (projectReorderRef.current) {
              event.preventDefault();
              event.stopPropagation();
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            placeMenuAtPoint(event.clientX, event.clientY);
            openProjectRowMenu(
              entry.key,
              event.currentTarget.querySelector<HTMLButtonElement>(
                ".project-more",
              ),
            );
          }}
        >
          <TooltipButton
            type="button"
            id={projectId}
            className="sidebar-session-group-title project-toggle"
            tooltip={entry.path}
            tooltipDelayMs={500}
            tooltipClassName="ui-tooltip-path"
            ariaLabel={entry.name}
            aria-describedby={`${projectId}-path-description`}
            aria-expanded={!collapsedProject}
            aria-controls={`${projectId}-sessions`}
            aria-keyshortcuts="ArrowUp ArrowDown"
            aria-grabbed={draggingProjectKey === entry.key}
            data-action="toggle-project-collapse"
            onDragStart={(event) => event.preventDefault()}
            onPointerDown={(event) => beginProjectReorderPress(event, entry.key)}
            onKeyDown={(event) => moveProjectWithKeyboard(event, entry.key)}
            onClick={() => {
              if (suppressProjectTitleClickRef.current) {
                suppressProjectTitleClickRef.current = false;
                return;
              }
              void (async () => {
                if (!entry.active && !(await selectProject(entry.path))) return;
                setCollapsed(entry.path, !collapsedProject);
              })();
            }}
          >
            <SidebarProjectContent name={entry.name} icon={entry.meta.pinned ? (
              <IconStar
                size={15}
                fill="currentColor"
                className="sidebar-project-pin"
                aria-hidden
              />
            ) : (
              <IconFolder size={15} strokeWidth={2} aria-hidden />
            )} />
          </TooltipButton>
          <span id={`${projectId}-path-description`} className="sr-only">
            {entry.path}
            {". "}
            {t("project.reorder", { name: entry.name, defaultValue: "Reorder {{name}}" })}
          </span>
          <div className="sidebar-menu-wrap">
            <TooltipButton
              type="button"
              className="thread-item-more project-more"
              tooltip={t("project.openActions", { name: entry.name })}
              ariaLabel={t("project.openActions", { name: entry.name })}
              aria-haspopup="menu"
              aria-expanded={isMenuOpen}
              onClick={(event) => {
                event.stopPropagation();
                if (isMenuOpen) {
                  closeMenus();
                  return;
                }
                placeMenu(event);
                openProjectRowMenu(entry.key, event.currentTarget);
              }}
            >
              <IconMore size={14} />
            </TooltipButton>
          </div>
          <TooltipButton
            type="button"
            className="sidebar-session-group-add"
            tooltip={entry.active ? t("project.newTask") : t("project.openAndNewTask", { defaultValue: "Open project and create task" })}
            ariaLabel={entry.active ? t("project.newTask") : t("project.openAndNewTask", { defaultValue: "Open project and create task" })}
            onClick={() => void createProjectSession(entry.path)}
          >
            <IconPlus size={15} />
          </TooltipButton>
        </div>
        <div
          id={`${projectId}-sessions`}
          className={`sidebar-session-group-body project ${collapsedProject ? "collapsed" : ""}`}
          role="region"
          aria-hidden={collapsedProject}
          inert={collapsedProject ? true : undefined}
        >
          <div className="sidebar-session-group-clip">
            <div className="sidebar-session-group-list">
              {entry.sessions.length > 0 ? renderTimeGroupedSessions(visibleSessions) : (
                <div className="sidebar-session-empty">{t("nav.noProjectSessions")}</div>
              )}
            </div>
          </div>
        </div>
      </section>
    );
  };

  const renderFloatingMenu = () => {
    if (
      !menuPosition ||
      typeof document === "undefined" ||
      (!sessionMenu && !projectMenu && !sectionMenu && !sortOpen)
    ) {
      return null;
    }
    if (sectionMenu) {
      if (sectionMenu === "sessions") return null;
      const action = "new-project";
      const label = t("nav.newProject");
      const Icon = IconNewProject;
      return createPortal(
        <div
          className="sidebar-row-menu sidebar-floating-menu sidebar-section-menu"
          role="menu"
          data-sidebar-section-menu={sectionMenu}
          onKeyDown={onMenuKeyDown}
          style={{
            top: menuPosition.top,
            left: menuPosition.left,
          }}
        >
          <button
            ref={menuFirstItemRef}
            type="button"
            role="menuitem"
            data-action={action}
            onClick={() => {
              closeMenus(false);
              void openProjectPicker();
            }}
          >
            <Icon size={14} />
            <span>{label}</span>
          </button>
        </div>,
        document.body,
      );
    }
    if (sortOpen) {
      return createPortal(
        <div
          className="sidebar-popover sidebar-sort-menu sidebar-floating-menu"
          role="menu"
          onKeyDown={onMenuKeyDown}
          style={{
            top: menuPosition.top,
            left: menuPosition.left,
          }}
        >
          <div className="sidebar-popover-title">
            {t("nav.sortSessions", { defaultValue: "Sort sessions" })}
          </div>
          {(["recent", "oldest", "name", "created"] as const).map((value, index) => (
            <button ref={index === 0 ? menuFirstItemRef : undefined} key={value} type="button" role="menuitemradio" aria-checked={displaySessionSort === value} className={displaySessionSort === value ? "selected" : ""} data-sort={value} onClick={() => setSort(value)}>
              <span>{value === "recent" ? t("nav.sortRecent", { defaultValue: "Recently updated" }) : value === "oldest" ? t("nav.sortOldest", { defaultValue: "Oldest first" }) : value === "name" ? t("nav.sortName", { defaultValue: "Name" }) : t("nav.sortCreated", { defaultValue: "Created date" })}</span>
              {displaySessionSort === value ? <span className="sidebar-sort-check">✓</span> : null}
            </button>
          ))}
          <div className="sidebar-popover-divider" />
          <button type="button" role="menuitemcheckbox" aria-checked={showArchived} data-action="toggle-show-archived" onClick={toggleShowArchived}>
            <span>{showArchived ? t("nav.hideArchived", { defaultValue: "Hide archived" }) : t("nav.showArchived", { defaultValue: "Show archived" })}</span>
            <span className={`sidebar-checkbox ${showArchived ? "checked" : ""}`}>{showArchived ? "✓" : ""}</span>
          </button>
        </div>,
        document.body,
      );
    }
    const session = sessionMenu
      ? filtered.find((item) => item.id === sessionMenu)
      : undefined;
    const entry = projectMenu
      ? projectEntries.find((item) => item.key === projectMenu)
      : undefined;
    if (!session && !entry) return null;
    return createPortal(
      <div
        className={`sidebar-row-menu sidebar-floating-menu${session ? " sidebar-session-menu" : ""}`}
        role="menu"
        onKeyDown={onMenuKeyDown}
        style={{
          top: menuPosition.top,
          left: menuPosition.left,
        }}
      >
        {session ? (
          <>
            {sessionMeta[session.id]?.sideAskParent ? (
              <button
                ref={menuFirstItemRef}
                type="button"
                role="menuitem"
                data-action="return-to-sideask-source"
                onClick={() => void openSideAskSource(sessionMeta[session.id])}
              >
                {/* Navigation, not a branch: the fork glyph two items below in
                    this menu already owns the branch action. */}
                <IconChevronLeft size={14} />
                {t("nav.returnToSideAskSource", { defaultValue: "Return to original reply" })}
              </button>
            ) : null}
            {session.source !== "pi-native" ? (
              <button
                ref={sessionMeta[session.id]?.sideAskParent ? undefined : menuFirstItemRef}
                type="button"
                role="menuitem"
                data-action="rename-session"
                onClick={() => {
                  closeMenus(false);
                  setRenameFor(session);
                }}
              >
                <IconPencil size={14} />
                {t("nav.renameTask", { defaultValue: "Rename task" })}
              </button>
            ) : null}
            {session.source !== "pi-native" && <button type="button" role="menuitem" data-action="session-memory" onClick={() => { closeMenus(false); setMemoryFor(session.id); }}>
              <IconLightbulb size={14} />
              {t("nav.sessionMemory", { defaultValue: "Memory" })}
            </button>}
            <button
              type="button"
              role="menuitem"
              data-action="toggle-session-pin"
              onClick={() => toggleSessionPin(session)}
            >
              <IconPin size={14} />
              {sessionPinned(session, sessionMeta[session.id])
                ? t("nav.unpinTask", { defaultValue: "Unpin" })
                : t("nav.pinTask", { defaultValue: "Pin" })}
            </button>
            <button
              type="button"
              role="menuitem"
              data-action="toggle-session-archive"
              onClick={() => void archiveSession(session)}
            >
              {sessionArchived(session, sessionMeta[session.id]) ? (
                <IconArchiveRestore size={14} />
              ) : (
                <IconArchive size={14} />
              )}
              {sessionArchived(session, sessionMeta[session.id])
                ? t("nav.restoreTask", { defaultValue: "Restore" })
                : t("nav.archiveTask", { defaultValue: "Archive" })}
            </button>
            {session.source !== "pi-native" ? (
              <button
                type="button"
                role="menuitem"
                data-action="fork-session"
                disabled={Boolean(runningSessions[session.id] || pendingForkSessionIds[session.id])}
                title={t(pendingForkSessionIds[session.id] ? "chat.forkPending" : runningSessions[session.id] ? "errors.AGENT_BUSY" : "nav.createBranch")}
                aria-busy={Boolean(pendingForkSessionIds[session.id])}
                onClick={() => void forkSession(session)}
              >
                <IconBranch size={14} />
                {t(pendingForkSessionIds[session.id] ? "chat.forkPending" : "nav.createBranch")}
              </button>
            ) : null}
            {settings?.developerMode === true ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  data-action="copy-conversation-id"
                  onClick={() => void copyConversationId(session)}
                >
                  <IconCopy size={14} />
                  {t("nav.copyConversationId")}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-action="open-session-path"
                  onClick={() => void openSessionPath(session)}
                >
                  <IconFolder size={14} />
                  {t("nav.openSessionPath")}
                </button>
              </>
            ) : null}
            {session.source !== "pi-native" ? (
              <button
                type="button"
                role="menuitem"
                className={cx("danger", armedDelete === session.id && "is-armed")}
                data-action="delete-session"
                data-armed={armedDelete === session.id ? "true" : undefined}
                onClick={() => requestDeleteSession(session)}
              >
                <IconX size={14} />
                {armedDelete === session.id
                  ? t("nav.deleteTaskConfirm", { defaultValue: "Delete?" })
                  : t("nav.deleteTask", { defaultValue: "Delete" })}
              </button>
            ) : null}
          </>
        ) : null}
        {entry ? (
          <>
            <button
              ref={menuFirstItemRef}
              type="button"
              role="menuitem"
              data-action="open-project-folder"
              onClick={() => void openProjectFolder(entry)}
            >
              <IconFolder size={14} />
              {t("project.openFolder", { defaultValue: "Open folder" })}
            </button>
            <button
              type="button"
              role="menuitem"
              data-action="edit-project"
              onClick={() => {
                closeMenus(false);
                setEditProjectFor(entry);
              }}
            >
              <IconPencil size={14} />
              {t("project.edit", { defaultValue: "Edit project" })}
            </button>
            <button
              type="button"
              role="menuitem"
              data-action="toggle-project-pin"
              onClick={() => toggleProjectPin(entry)}
            >
              <IconPin size={14} />
              {entry.meta.pinned ? t("project.unpin") : t("project.pin")}
            </button>
            <button
              type="button"
              role="menuitem"
              data-action="toggle-project-archive"
              onClick={() => void archiveProject(entry)}
            >
              {entry.meta.archived ? (
                <IconArchiveRestore size={14} />
              ) : (
                <IconArchive size={14} />
              )}
              {entry.meta.archived
                ? t("project.restore", { defaultValue: "Restore project" })
                : t("project.archive", { defaultValue: "Archive project" })}
            </button>
            <button
              type="button"
              role="menuitem"
              className={cx("danger", armedDelete === projectDeleteKey(entry) && "is-armed")}
              data-action="delete-project"
              data-armed={armedDelete === projectDeleteKey(entry) ? "true" : undefined}
              onClick={() => void requestDeleteProject(entry)}
            >
              <IconTrash size={14} />
              {armedDelete === projectDeleteKey(entry)
                ? t("project.deleteMenuConfirm", { defaultValue: "Delete?" })
                : t("project.delete", { defaultValue: "Delete project" })}
            </button>
            {entry.open ? (
              <button
                type="button"
                role="menuitem"
                onClick={() => void closeProject(entry)}
              >
                <IconX size={14} />
                {t("project.close")}
              </button>
            ) : null}
          </>
        ) : null}
      </div>,
      document.body,
    );
  };

  return (
    <aside
      className={cx("sidebar", "sidebar-surface", className)}
      data-window-blur={windowFocused ? undefined : "true"}
      onAnimationEnd={onAnimationEnd}
    >
      <div className="sidebar-header">
        <TooltipButton
          type="button"
          className="brand no-drag"
          data-nav="home"
          tooltip={t("nav.home")}
          ariaLabel={t("nav.home")}
          onClick={() => setPage("chat")}
        >
          <span>{t("app.shellName")}</span>
        </TooltipButton>
        <div className="sidebar-header-actions no-drag">
          <TooltipButton
            type="button"
            className="icon-btn icon-btn-square"
            data-nav="search"
            tooltip={t("search.placeholder")}
            ariaLabel={t("search.placeholder")}
            onClick={() => { closeMenus(false); onOpenSearch(); }}
          >
            <IconSearch size={15} aria-hidden />
          </TooltipButton>
          <NotificationCenter onBeforeOpen={() => closeMenus(false)} />
          <TooltipButton
            type="button"
            className="icon-btn icon-btn-square"
            tooltip={
              sidebarToggleShortcut
                ? `${t("nav.collapseSidebar")} (${sidebarToggleShortcut})`
                : t("nav.collapseSidebar")
            }
            ariaLabel={t("nav.collapseSidebar")}
            aria-expanded={true}
            data-nav="toggle-sidebar"
            onClick={onToggleSidebar}
          >
            <IconSidebar size={15} />
          </TooltipButton>
        </div>
      </div>

      <div className="sidebar-primary-actions no-drag">
        <button
          type="button"
          className="sidebar-primary-action"
          onClick={onNewTask}
          title={t("nav.newChat")}
        >
          <IconPlus size={14} aria-hidden />
          <span>{t("nav.newChat")}</span>
        </button>
        <button
          type="button"
          className="sidebar-primary-action"
          onClick={() => setNewGroupChatOpen(true)}
          title={t("groupChat.createTitle", { defaultValue: "New group chat" })}
        >
          <IconChat size={14} aria-hidden />
          <span>{t("groupChat.createTitle", { defaultValue: "New group chat" })}</span>
        </button>
        <div className="sidebar-assistant-entry">
          <button type="button" className="sidebar-primary-action" data-nav="assistant" aria-disabled={assistantOpening} aria-busy={assistantOpening} onClick={() => void openAssistantChat()}><IconSparkles size={14} aria-hidden /><span>{t("nav.personalAssistant")}</span>
            {assistantReportCount > 0 ? <span className="assistant-report-unread" aria-label={t("notifications.assistantReportUnread", { count: assistantReportCount })}>{assistantReportCount > 99 ? "99+" : assistantReportCount}</span> : null}
            {assistantStatus ? <span className="assistant-entry-status">{renderSessionStatus(assistantStatus)}</span> : null}</button>
          <AssistantMenu operationBusy={assistantOpening}
            beginOperation={() => { if (assistantOpeningRef.current) return false; assistantOpeningRef.current = true; setAssistantOpening(true); return true; }}
            endOperation={() => { assistantOpeningRef.current = false; setAssistantOpening(false); }}
            onRestarted={id => { setAssistantSessionId(id); setAssistantSessionIds(new Set([id])); setAssistantEntryError(""); }} />
        </div>
        {assistantEntryError ? <div className="sidebar-assistant-error" role="alert">{assistantEntryError}</div> : null}
      </div>

      <div className="sidebar-body no-drag">

        {pinnedSessions.length > 0 || pinnedProjectEntries.length > 0 ? (
          <SidebarSection
            className="sidebar-pinned-sessions"
            aria-labelledby="sidebar-pinned-label"
            data-sidebar-session-section="pinned"
          >
            <SidebarSectionHeader className="sidebar-list-toolbar sidebar-list-toolbar-secondary">
              <SidebarSectionToggle
                aria-expanded={!collapsedSections.pinned}
                aria-controls="sidebar-pinned-content"
                onClick={() => toggleSidebarSection("pinned")}

                labelId="sidebar-pinned-label"
                label={t("nav.pinnedSessions")}
                icon={<IconChevronRight size={12} aria-hidden />}
              />
            </SidebarSectionHeader>
            <SidebarSectionBody
              id="sidebar-pinned-content"
              className="sidebar-session-group-body pinned"
              data-collapsed={collapsedSections.pinned ? "true" : undefined}
              inert={collapsedSections.pinned}
              onScroll={() => closeMenus(false)}
            >
              {renderSessionRows(pinnedSessions, { global: true })}
              {pinnedProjectEntries.map(renderProjectGroup)}
            </SidebarSectionBody>
          </SidebarSection>
        ) : null}

        <SidebarSectionHeader
          className="sidebar-list-toolbar"
          data-sidebar-section="projects"
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            openSectionMenu("projects", event.clientX, event.clientY);
          }}
          onPointerDown={(event) => {
            if (event.button === 2) event.preventDefault();
          }}
        >
          <SidebarSectionToggle
            aria-expanded={!collapsedSections.projects}
            aria-controls="sidebar-projects-content"
            onClick={() => toggleSidebarSection("projects")}
            label={t("nav.projects")}
            icon={<IconChevronRight size={12} aria-hidden />}
          />
          <TooltipButton
            type="button"
            className="sidebar-toolbar-button"
            data-action="new-project"
            tooltip={t("nav.newProject")}
            ariaLabel={t("nav.newProject")}
            onClick={() => void openProjectPicker()}
          >
            <IconPlus size={14} />
          </TooltipButton>
        </SidebarSectionHeader>

        <SidebarSectionBody
          id="sidebar-projects-content"
          className={`sidebar-session-groups sidebar-project-groups px-0.5 ${projectsDropActive ? "is-drop-target" : ""}`}
          data-collapsed={collapsedSections.projects ? "true" : undefined}
          inert={collapsedSections.projects}
          onScroll={() => {
            if (sessionMenu || projectMenu || sectionMenu || sortOpen) closeMenus(false);
          }}
          onContextMenu={(event) => {
            if (
              (event.target as Element).closest?.(
                "[data-sidebar-session-row], [data-sidebar-project-group]",
              )
            ) {
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            openSectionMenu("projects", event.clientX, event.clientY);
          }}
          onDragEnter={(event) => {
            if (hasComposerFileDrag(event.dataTransfer)) event.preventDefault();
          }}
          onDragOver={onProjectsAreaDragOver}
          onDragLeave={onProjectsAreaDragLeave}
          onDrop={onProjectsAreaDrop}
        >
          {unpinnedProjectEntries.length > 0 ? unpinnedProjectEntries.map(renderProjectGroup) : (
            <section className="sidebar-session-group" aria-labelledby="sidebar-project-group-label">
              <div className="sidebar-session-group-header">
                <button type="button" id="sidebar-project-group-label" className="sidebar-session-group-title" onClick={() => void openProjectPicker()}>
                  <IconFolder size={14} />
                  <span>{t("project.open")}</span>
                </button>
              </div>
            </section>
          )}
        </SidebarSectionBody>

        <SidebarSection
          className="sidebar-standalone-sessions"
          aria-labelledby="sidebar-standalone-sessions-label"
          data-sidebar-session-section="temporary"
        >
          <SidebarSectionHeader
            className="sidebar-list-toolbar sidebar-list-toolbar-secondary"
            data-sidebar-section="sessions"
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              openSectionMenu("sessions", event.clientX, event.clientY);
            }}
            onPointerDown={(event) => {
              // Keep native drag/text selection from eating the secondary click path.
              if (event.button === 2) event.preventDefault();
            }}
          >
            <SidebarSectionToggle
              aria-expanded={!collapsedSections.sessions}
              aria-controls="sidebar-sessions-content"
              onClick={() => toggleSidebarSection("sessions")}

                labelId="sidebar-standalone-sessions-label"
                label={t("nav.sessions", { defaultValue: "Sessions" })}
                icon={<IconChevronRight size={12} aria-hidden />}
              />
            <div className="sidebar-toolbar-actions">
              <div className="sidebar-menu-wrap">
                <TooltipButton
                  type="button"
                  className={`sidebar-toolbar-button ${sortOpen ? "active" : ""}`}
                  data-action="session-sort"
                  ariaLabel={t("nav.sortSessions", { defaultValue: "Sort sessions" })}
                  tooltip={t("nav.sortSessions", { defaultValue: "Sort sessions" })}
                  aria-haspopup="menu"
                  aria-expanded={sortOpen}
                  onClick={(event) => {
                    if (sortOpen) {
                      closeMenus();
                      return;
                    }
                    placeMenu(event);
                    menuTriggerRef.current = event.currentTarget;
                    setSessionMenu(null);
                    setProjectMenu(null);
                    setSectionMenu(null);
                    setSortOpen(true);
                  }}
                >
                  <IconArrowUpDown size={14} />
                </TooltipButton>
              </div>
            </div>
          </SidebarSectionHeader>
          <SidebarSectionBody
            id="sidebar-sessions-content"
            className="sidebar-session-group-body standalone"
            data-collapsed={collapsedSections.sessions ? "true" : undefined}
            inert={collapsedSections.sessions}
            onScroll={() => {
              if (sessionMenu || projectMenu || sectionMenu || sortOpen) closeMenus(false);
            }}
            onContextMenu={(event) => {
              if ((event.target as Element).closest?.("[data-sidebar-session-row]")) return;
              event.preventDefault();
              event.stopPropagation();
              openSectionMenu("sessions", event.clientX, event.clientY);
            }}
          >
            {temporarySessionHistory.length > 0 ? (
              renderSessionRows(temporarySessionHistory, { temporary: true })
            ) : temporarySessions.length === 0 ? (
              <div className="sidebar-session-empty">{t("nav.noTemporarySessions")}</div>
            ) : null}
          </SidebarSectionBody>
        </SidebarSection>

      </div>

          <div className="sidebar-footer no-drag">
            <div className="sidebar-footer-actions">
            <TooltipButton
              type="button"
              className={`footer-settings ${page === "settings" ? "active" : ""}`}
              data-nav="settings"
              /* No tooltip: the row shows its own label, so the bubble only
                 repeated the word the user was already reading. */
              ariaLabel={t("nav.settings")}
              aria-pressed={page === "settings"}
              onClick={() => { closeMenus(false); setPage("settings"); }}
            >
              {/* Same glyph size as every other sidebar row: the icon column is
                  a fixed width, and a 15px gear would be fitted down to it. */}
              <IconSettings size={14} aria-hidden />
              <span>{t("nav.settings")}</span>
            </TooltipButton>
            <TooltipButton
              type="button"
              className="footer-action"
              data-nav="theme-toggle"
              tooltip={document.documentElement.dataset.theme === "light" ? "切换到夜间模式" : "切换到日间模式"}
              ariaLabel={document.documentElement.dataset.theme === "light" ? "切换到夜间模式" : "切换到日间模式"}
              onClick={() => {
                const nextTheme = document.documentElement.dataset.theme === "light" ? "dark" : "light";
                const current = useAppStore.getState().settings;
                if (!current) return;
                void api.setSettings({ ...current, theme: nextTheme }).then(() => {
                  useAppStore.setState({ settings: { ...current, theme: nextTheme } });
                });
              }}
            >
              {document.documentElement.dataset.theme === "light" ? <IconMoon size={14} aria-hidden /> : <IconSun size={14} aria-hidden />}
            </TooltipButton>
          </div>
        </div>
      {renderFloatingMenu()}
      {sessionHoverCard ? (
        <SessionHoverCard
          key={sessionHoverCard.session.id}
          card={sessionHoverCard}
          refreshProject={refreshProject}
          onOpenSession={openSessionFromHover}
          keepVisible={keepSessionHoverCardVisible}
          scheduleHide={scheduleSessionHoverCardHide}
        />
      ) : null}

      {memoryFor ? <MemoryManagerDialog key={memoryFor} sessionId={memoryFor} onClose={() => setMemoryFor(null)} /> : null}
      {newGroupChatOpen ? (
        <NewGroupChatDialog
          onClose={() => setNewGroupChatOpen(false)}
          onCreate={createGroupChat}
          onError={reportError}
        />
      ) : null}
      {renameFor ? (
        <SessionRenameDialog
          session={renameFor}
          onClose={() => setRenameFor(null)}
          onSave={(title) => renameSession(renameFor.id, title)}
          onError={reportError}
        />
      ) : null}
      {editProjectFor ? (
        <ProjectEditDialog
          project={editProjectFor}
          onClose={() => setEditProjectFor(null)}
          onSaved={(group) => editProjectEntry(editProjectFor, group.name)}
          onError={reportError}
        />
      ) : null}
      {deleteProjectFor ? (
        <ProjectDeleteDialog
          project={{
            name: deleteProjectFor.name,
            path: deleteProjectFor.path,
            sessionCount: deleteProjectFor.sessions.length,
          }}
          runningSessionIds={deleteProjectFor.sessions
            .filter((session) => runningSessions[session.id] === true)
            .map((session) => session.id)}
          onClose={() => setDeleteProjectFor(null)}
          onDeleted={() => {
            setDeleteProjectFor(null);
            showToast(t("project.deleted", { name: deleteProjectFor.name }), {
              variant: "success",
            });
          }}
          onError={reportError}
        />
      ) : null}
      <div
        className={cx("sidebar-resize-handle no-drag", sidebarResizing && "is-resizing")}
        role="separator"
        aria-orientation="vertical"
        aria-label={t("nav.resizeSidebar")}
        aria-valuemin={SIDEBAR_WIDTH_MIN}
        aria-valuemax={clampSidebarWidth(widthMax, widthMax)}
        aria-valuenow={clampSidebarWidth(sidebarWidth, widthMax)}
        aria-valuetext={t("nav.sidebarWidth", { width: clampSidebarWidth(sidebarWidth, widthMax) })}
        tabIndex={0}
        onPointerDown={startSidebarResize}
        onPointerMove={moveSidebarResize}
        onPointerUp={endSidebarResize}
        onPointerCancel={cancelSidebarResize}
        onLostPointerCapture={cancelSidebarResize}
        onKeyDown={handleSidebarResizeKeyDown}
        onDoubleClick={resetSidebarWidth}
      />
    </aside>
  );
}
