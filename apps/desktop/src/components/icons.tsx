import type { CSSProperties, SVGProps } from "react";
import {
  Activity,
  AppWindow,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  AtSign,
  AudioLines,
  Bell,
  Lightbulb,
  BookOpen,
  Bot,
  Camera,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  ClipboardPaste,
  ClipboardCheck,
  Clock,
  CloudDownload,
  Code2,
  Cpu,
  Database,
  Download,
  Copy,
  Dot,
  ExternalLink,
  Eye,
  EyeOff,
  FileDiff,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  GripVertical,
  Globe2,
  GitFork,
  GitPullRequestArrow,
  Image,
  Images,
  Hourglass,
  Info,
  Keyboard,
  KeyRound,
  Link,
  ListChecks,
  LogOut,
  Mic,
  MicOff,
  PhoneOff,
  Minus,
  MessageSquare,
  MessageCircle,
  MessageSquarePlus,
  Monitor,
  Moon,
  MoreHorizontal,
  Music,
  Network,
  Palette,
  PanelLeft,
  PanelRight,
  PanelRightOpen,
  Maximize2,
  Minimize2,
  PawPrint,
  PencilLine,
  Pin,
  Play,
  Plug,
  Plus,
  Power,
  RefreshCcw,
  RefreshCw,
  RotateCw,
  Search,
  Send,
  Server,
  Settings,
  Smartphone,
  Shield,
  ShieldAlert,
  SlidersHorizontal,
  Slash,
  Smile,
  Sparkles,
  Square,
  SquarePlay,
  Star,
  Sun,
  Target,
  Terminal,
  SquareTerminal,
  TextSelect,
  Trash2,
  TriangleAlert,
  UserRound,
  Users,
  Undo2,
  Video,
  Webhook,
  Workflow,
  Wifi,
  Wrench,
  X,
  type LucideIcon,
  type LucideProps,
} from "lucide-react";

export type IconProps = LucideProps;

/**
 * Lucide sizes are fixed px attributes. Multiply them by `--font-scale` so
 * chrome glyphs stay in proportion with the Appearance type scale (D343).
 */
function scaledIconBox(size: IconProps["size"] = 16): string {
  if (typeof size === "number" && Number.isFinite(size)) {
    return `calc(${size}px * var(--font-scale))`;
  }
  if (typeof size === "string" && size.trim()) {
    const value = size.trim();
    return /[a-z%]+$/i.test(value)
      ? `calc(${value} * var(--font-scale))`
      : `calc(${value}px * var(--font-scale))`;
  }
  return "calc(16px * var(--font-scale))";
}

function withScaledIconStyle(
  size: IconProps["size"],
  style?: CSSProperties,
): CSSProperties {
  const box = scaledIconBox(size);
  return { width: box, height: box, ...style };
}

/* Defaults (16px, 1.75 stroke) match the app's previous hand-drawn icon set. */
function icon(Lucide: LucideIcon) {
  return function Icon({ size = 16, style, ...props }: IconProps) {
    return (
      <Lucide
        size={size}
        strokeWidth={1.75}
        {...props}
        style={withScaledIconStyle(size, style)}
      />
    );
  };
}

export const IconPlus = icon(Plus);
export const IconPower = icon(Power);
export const IconPlay = icon(Play);
export const IconSquarePlay = icon(SquarePlay);
export const IconBookOpen = icon(BookOpen);
/** Paste-from-clipboard actions (MCP config import). */
export const IconClipboard = icon(ClipboardPaste);
export const IconClipboardCheck = icon(ClipboardCheck);
export const IconHourglass = icon(Hourglass);
export const IconNetwork = icon(Network);
export const IconSend = icon(Send);
export const IconArchive = icon(Archive);
export const IconArchiveRestore = icon(ArchiveRestore);
/** Context rollover: retained content compressed between the context bounds. */
export function IconContextCompaction({
  size = 16,
  style,
  strokeWidth = 1.75,
  ...props
}: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
      style={withScaledIconStyle(size, style)}
    >
      <path d="M8 4H3v16h5" />
      <path d="M16 4h5v16h-5" />
      <path d="M9 9h6" />
      <path d="M9 14h5" />
    </svg>
  );
}
export const IconActivity = icon(Activity);
export const IconArrowUpDown = icon(ArrowUpDown);
export const IconSearch = icon(Search);
export const IconRefresh = icon(RefreshCcw);
export const IconChat = icon(MessageCircle);
/** Session creation affordance. Keep it distinct from generic add actions. */
export const IconNewSession = icon(MessageSquarePlus);
export const IconFolder = icon(Folder);
export const IconFolderOpen = icon(FolderOpen);
export const IconNewProject = icon(FolderPlus);
export const IconGripVertical = icon(GripVertical);
export const IconFileText = icon(FileText);
export const IconGlobe = icon(Globe2);
/**
 * A branch line: one rail with a node at each end, a third node branching off
 * the top, and the arc joining them. This is the shape VS Code and GitHub draw.
 *
 * Lucide's `GitBranch` is that shape minus the top node on the rail, which is
 * why the mark read as a line that stopped short. Adding the node back is the
 * whole difference — the weight stays lucide's, so this sits at the same ink
 * level as `IconBranch` instead of turning into three solid discs.
 *
 * Octicons' filled `git-branch` has the right topology too, but it is a solid
 * 16-unit glyph: at chip size the nodes are filled discs with ~1.4px limbs, far
 * heavier than every other icon in the app. Filled geometry is the right answer
 * for 16px UI chrome, not for a 15px chip beside 12px text.
 *
 * `IconBranch` below is `GitFork` (a three-node T) and stays as it is: the
 * sidebar and the autocomplete share it and mean something else by it.
 */
export function IconBranchLine(props: SVGProps<SVGSVGElement> & { size?: number }) {
  const { size = 14, style, ...rest } = props;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
      {...rest}
      style={withScaledIconStyle(size, style)}
    >
      <circle cx="6" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <circle cx="18" cy="6" r="3" />
      {/* Split so the rail starts at the node's edge rather than running through
          it: a single 3-to-15 line would draw a stroke inside the top circle and
          darken it. */}
      <line x1="6" y1="9" x2="6" y2="15" />
      <path d="M18 9a9 9 0 0 1-9 9" />
    </svg>
  );
}
export const IconBranch = icon(GitFork);
export const IconTerminal = icon(Terminal);
export const IconSquareTerminal = icon(SquareTerminal);

/** Softer terminal outline with a separated prompt/cursor for transcript run rows. */
export function IconCommandTerminal({ size = 16, style, ...props }: IconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
      style={withScaledIconStyle(size, style)}
    >
      <rect x="3" y="3.5" width="18" height="17" rx="4.5" />
      <path d="m7.5 8.5 3 3-3 3" />
      <path d="M14 15h3" />
    </svg>
  );
}
export const IconWifi = icon(Wifi);
export const IconPencil = icon(PencilLine);
export const IconLightbulb = icon(Lightbulb);
export const IconWrench = icon(Wrench);
export const IconPullRequest = icon(GitPullRequestArrow);
export const IconClock = icon(Clock);
export const IconAt = icon(AtSign);
export const IconSettings = icon(Settings);
export const IconSmartphone = icon(Smartphone);
export const IconHelp = icon(CircleHelp);
export const IconPanel = icon(PanelRight);
export const IconPanelOpen = icon(PanelRightOpen);
export const IconPanelMaximize = icon(Maximize2);
export const IconPanelRestore = icon(Minimize2);
export const IconDiff = icon(FileDiff);
export const IconSidebar = icon(PanelLeft);
export const IconArrowUp = icon(ArrowUp);
export const IconArrowDown = icon(ArrowDown);
export const IconCopy = icon(Copy);
/* Chat context menus: hand a message's rendered text to the platform selection. */
export const IconTextSelect = icon(TextSelect);
export const IconCode = icon(Code2);
export const IconDatabase = icon(Database);
export const IconCheck = icon(Check);
export const IconBell = icon(Bell);
export const IconBot = icon(Bot);
/* Settings destinations: a model is the reasoning core, not the agent itself,
   and a subagent family is a set of agents, not one more bot. */
export const IconModel = icon(Cpu);
export const IconSubagents = icon(Users);
export const IconCheckCheck = icon(CheckCheck);
export const IconShield = icon(Shield);
export const IconShieldAlert = icon(ShieldAlert);
export const IconChevronDown = icon(ChevronDown);
export const IconClose = icon(X);
/* Frameless window chrome (WindowControls): minimize / maximize / restore. */
export const IconMinus = icon(Minus);
export const IconSquare = icon(Square);
export const IconSliders = icon(SlidersHorizontal);
export const IconConfig = icon(RefreshCcw);
export const IconChevronLeft = icon(ChevronLeft);
export const IconChevronRight = icon(ChevronRight);
export const IconExternal = icon(ExternalLink);
export const IconArrowUpRight = icon(ArrowUpRight);
export const IconUndo2 = icon(Undo2);
export const IconCloudDown = icon(CloudDownload);
export const IconDownload = icon(Download);
export const IconImage = icon(Image);
export const IconImages = icon(Images);
export const IconCamera = icon(Camera);
/* Composer attachment chips: one glyph per file family. */
export const IconSheet = icon(FileSpreadsheet);
export const IconAudio = icon(Music);
export const IconVideo = icon(Video);
export const IconReview = icon(RefreshCw);
export const IconKeyboard = icon(Keyboard);
export const IconMic = icon(Mic);
export const IconMicOff = icon(MicOff);
export const IconVoiceChat = icon(AudioLines);
export const IconEndCall = icon(PhoneOff);
export const IconPlug = icon(Plug);
export const IconSlash = icon(Slash);
export const IconUser = icon(UserRound);
/** A signed-in vendor account, as opposed to a pasted key. */
export const IconKey = icon(KeyRound);
export const IconLogOut = icon(LogOut);
export const IconSparkles = icon(Sparkles);
/**
 * Personal assistant mark: the same cloud outline and two eyes as
 * `<dot-mascot>`, frozen as a static glyph. The box is cropped to the
 * silhouette and stroke and eyes are heavier than the animated mascot's so the
 * outline and both eyes stay legible at the 14px sidebar icon size.
 */
export function IconAssistantMascot({
  size = 16,
  style,
  ...props
}: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="36 30 128 128"
      fill="none"
      aria-hidden
      {...props}
      style={withScaledIconStyle(size, style)}
    >
      <path
        d="M 156.49 95.00 C 155.81 97.45 154.67 99.87 153.48 102.09 C 152.28 104.31 150.54 106.14 149.32 108.34 C 148.10 110.54 146.91 112.95 146.16 115.30 C 145.40 117.65 145.47 120.08 144.80 122.44 C 144.12 124.81 143.29 127.29 142.09 129.52 C 140.89 131.74 139.38 133.95 137.60 135.80 C 135.81 137.65 133.67 139.33 131.39 140.60 C 129.12 141.88 126.68 142.84 123.95 143.45 C 121.22 144.07 117.77 144.31 114.98 144.29 C 112.19 144.28 109.70 143.73 107.21 143.37 C 104.71 143.02 102.40 142.17 100.00 142.17 C 97.60 142.17 95.29 143.02 92.79 143.37 C 90.30 143.73 87.81 144.28 85.02 144.29 C 82.23 144.31 78.78 144.07 76.05 143.45 C 73.32 142.84 70.88 141.88 68.61 140.60 C 66.33 139.33 64.19 137.65 62.40 135.80 C 60.62 133.95 59.11 131.74 57.91 129.52 C 56.71 127.29 55.88 124.81 55.20 122.44 C 54.53 120.08 54.60 117.65 53.84 115.30 C 53.09 112.95 51.90 110.54 50.68 108.34 C 49.46 106.14 47.72 104.31 46.52 102.09 C 45.33 99.87 44.19 97.45 43.51 95.00 C 42.84 92.55 42.41 89.90 42.46 87.37 C 42.51 84.84 42.86 82.33 43.81 79.80 C 44.75 77.27 46.46 74.36 48.14 72.19 C 49.82 70.01 51.80 68.33 53.87 66.74 C 55.94 65.15 58.32 63.86 60.56 62.65 C 62.79 61.44 65.34 60.83 67.28 59.49 C 69.23 58.16 70.56 56.41 72.21 54.63 C 73.85 52.84 75.16 50.73 77.16 48.79 C 79.16 46.86 81.78 44.58 84.20 43.03 C 86.63 41.49 89.10 40.32 91.74 39.52 C 94.37 38.73 97.25 38.26 100.00 38.26 C 102.75 38.26 105.63 38.73 108.26 39.52 C 110.90 40.32 113.37 41.49 115.80 43.03 C 118.22 44.58 120.84 46.86 122.84 48.79 C 124.84 50.73 126.15 52.84 127.79 54.63 C 129.44 56.41 130.77 58.16 132.72 59.49 C 134.66 60.83 137.21 61.44 139.44 62.65 C 141.68 63.86 144.06 65.15 146.13 66.74 C 148.20 68.33 150.18 70.01 151.86 72.19 C 153.54 74.36 155.25 77.27 156.19 79.80 C 157.14 82.33 157.49 84.84 157.54 87.37 C 157.59 89.90 157.16 92.55 156.49 95.00 Z"
        stroke="currentColor"
        strokeWidth={11}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x="76.50" y="83.00" width="12" height="20" rx="6" fill="currentColor" />
      <rect x="111.50" y="83.00" width="12" height="20" rx="6" fill="currentColor" />
    </svg>
  );
}
export const IconListChecks = icon(ListChecks);
/** Goal mode: an outcome to reach, as opposed to Plan's list of steps. */
export const IconTarget = icon(Target);
export const IconBrowser = icon(AppWindow);
export const IconHook = icon(Webhook);
export const IconWorkflow = icon(Workflow);
export const IconLink = icon(Link);
export const IconPalette = icon(Palette);
export const IconPerson = icon(Smile);
export const IconInfo = icon(Info);
export const IconServer = icon(Server);
export const IconSun = icon(Sun);
export const IconMoon = icon(Moon);
export const IconMonitor = icon(Monitor);
export const IconPet = icon(PawPrint);
export const IconSnapshot = icon(RotateCw);
export const IconGear = icon(Settings);
export const IconPin = icon(Pin);
export const IconMore = icon(MoreHorizontal);
export const IconX = icon(X);
export const IconTrash = icon(Trash2);
export const IconStar = icon(Star);
/* Toast status glyphs (see ToastHost) */
export const IconCircleCheck = icon(CircleCheck);
export const IconCircleAlert = icon(CircleAlert);
export const IconTriangleAlert = icon(TriangleAlert);
/* Password field reveal toggle (see PasswordInput). */
export const IconEye = icon(Eye);
export const IconEyeOff = icon(EyeOff);

export function IconStop({ size = 16, style, ...props }: IconProps) {
  return (
    <Square
      size={size}
      strokeWidth={0}
      fill="currentColor"
      {...props}
      style={withScaledIconStyle(size, style)}
    />
  );
}

/* Heavy round-capped stroke renders Lucide's Dot at the old filled-dot size. */
export function IconDot({ size = 16, style, ...props }: IconProps) {
  return (
    <Dot
      size={size}
      strokeWidth={6.5}
      {...props}
      style={withScaledIconStyle(size, style)}
    />
  );
}

/** VS Code brand mark (settings open-target pill) — logos stay custom, no Lucide equivalent. */
export function IconVSCode(props: SVGProps<SVGSVGElement> & { size?: number }) {
  const { size = 14, style, ...rest } = props;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
      {...rest}
      style={withScaledIconStyle(size, style)}
    >
      <path
        d="M17.5 2.6 21 4.2v15.6l-3.5 1.6-9.2-7.2L3 17V7l5.3-2.8 9.2 7.2V2.6Z"
        fill="#0078D4"
      />
      <path
        d="M17.5 2.6v11.4L8.3 7.2 17.5 2.6Z"
        fill="#0090F1"
        opacity="0.92"
      />
      <path
        d="M8.3 16.8 17.5 21.4V10.6L8.3 16.8Z"
        fill="#0065A9"
        opacity="0.95"
      />
    </svg>
  );
}
