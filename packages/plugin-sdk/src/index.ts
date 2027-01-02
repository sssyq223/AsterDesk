export type { PluginRunInput, PluginRunEvent, PluginRunResult, PluginRunControl, PluginRunStatus, PluginRunApi } from "./plugin-run.js";
import { validateAgentContributions, type ContextStrategyContribution } from "./context-strategies.js";
import type { BrowserPressKey, BrowserState, BrowserTabInfo } from "./browser.js";
export type { BrowserState, BrowserTabInfo } from "./browser.js";
import { isValidBusTopic, isValidBusTopicPattern } from "./bus-topics.js";
import {
  validateComposerTransforms,
  type PluginComposerTransformContrib,
  type PluginComposerTransformInput,
} from "./composer-transforms.js";
import {
  validateContextCardDeclarations,
  type PluginContextCardContrib,
  type PluginContextCardHooks,
} from "./context-cards.js";
import {
  parseFsPolicy,
  resolveFsAccess,
  PLUGIN_FS_MODES,
  type PluginFsPolicy,
} from "./fs-policy.js";
import { validateMcpServer } from "./mcp-config.js";
import type { PluginExpertContrib } from "./experts.js";
import { validateExpertContributions, validateExpertNetwork } from "./experts-validation.js";
export * from "./experts.js";
export { isValidExpertAvatarPath, validateExpertContributions } from "./experts-validation.js";
import { validateLauncherTriggers, type PluginLauncherTriggerContrib } from "./launcher-triggers.js";
import { validateUiSlots, type PluginUiSlot } from "./ui-slots.js";
import type {
  PluginSessionAppendResult,
  PluginSessionDeleteMessageResult,
  PluginSessionGetResult,
  PluginSessionListResult,
  PluginSessionMessageInput,
  PluginSessionMessageListResult,
  PluginSessionReplaceResult,
  PluginSessionTruncateResult,
} from "./session-history.js";
import { parseNetDomains, type PluginNetDomain } from "./net-policy.js";
import {
  isExternalThemeAssetPath,
  isThemeAssetPath,
  normalizeThemeAssetPath,
  THEME_ASSET_EXTENSIONS,
} from "./theme-css.js";
import {
  validatePluginThemeVariableDeclaration,
  type PluginThemeVariableContrib,
} from "./theme-variables.js";

/** A dotted package id whose Windows filename base is not a device name. */
export const PLUGIN_ID_PATTERN = /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\.)[a-z0-9_-]+(?:\.[a-z0-9_-]+)+$/i;

/** `author` may be a display string or a contact object (manifest schema §2). */
export type PluginManifestAuthor =
  | string
  | string
  | { name: string; email?: string; url?: string };

/**
 * One locale's display strings (`manifest.i18n`).
 *
 * `en` and `zh-CN` are the contract locales: the shell reads `zh-CN` for every
 * Chinese locale and English for everything else. Every field is optional, and
 * a partially translated block falls back per field, so a missing one keeps the
 * author's own `name` / `description` instead of blanking it out.
 */
export type PluginDisplayI18n = {
  name?: string;
  description?: string;
  safetyNotes?: string;
};

/** Locale id → display strings, as a plugin declares them in `manifest.i18n`. */
export type PluginI18nMap = Record<string, PluginDisplayI18n>;
export type PluginManifest = {
  schemaVersion: number;
  id: string;
  name: string;
  version: string;
  description?: string;
  /**
   * Display strings per locale. The flat `name`/`description` above stay the
   * author's own language and remain the fallback; the shell shows the entry
   * matching the app language and only reads these two contract locales.
   */
  i18n?: PluginI18nMap;
  author?: PluginManifestAuthor;
  homepage?: string;
  repository?: string;
  main: string;
  icon?: string;
  /**
   * First-registration default for bundled plugins. Omitted means enabled.
   * Marketplace and development installs still enable after the user grants
   * permissions.
   */
  enabledByDefault?: boolean;
  ui?: {
    panel?: string;
    /** Optional contributes.views id opened by the plugin Settings action. Requires ui.view. */
    settingsView?: string;
    width?: number;
    height?: number;
    title?: PluginLocalizedString | string;
    /**
     * Panel placement. `"panel"` (default) keeps the host-owned 46px titlebar
     * band and its three-control capsule. `"widget"` opens the same sandboxed
     * page as a transparent, frameless floating surface: no band, no capsule,
     * a drag map over the whole window, and a host context menu that closes,
     * minimizes, or pins it. A widget may be smaller than a panel — see
     * `PLUGIN_PANEL_MIN_SIZE` / `PLUGIN_PANEL_WIDGET_MIN_SIZE` in the host.
     */
    shape?: "panel" | "widget";
    /** Floating widget placement only: keep the surface above other windows. */
    alwaysOnTop?: boolean;
    /** Overrides the per-shape default: panels are resizable, widgets are not. */
    resizable?: boolean;
  };
  contributes?: {
    uiSlots?: PluginUiSlot[];
    commands?: Array<{
      id: string;
      title: string;
      keywords?: string[];
      category?: string;
    }>;
    agentTools?: Array<{
      name: string;
      description: string;
      risk?: "low" | "medium" | "high";
      /**
       * Action names that may run in Plan or Goal mode. Omitted or empty
       * means the tool is hidden from the model in those modes (ADR 0211).
       * Only meaningful when the schema has an `action` enum and every
       * entry is a value of that enum; the host enforces the restriction
       * even if a plugin mis-declares, so misuse is caught at execute time.
       */
      planSafeActions?: readonly string[];
      schema?: unknown;
    }>;
    /** Relative skill paths, or entries that override the parsed metadata. */
    skills?: Array<string | PluginSkillContrib>;
    /**
     * ExtensionAPI modules (the pi CLI extension contract) that run inside the
     * agent process with the agent's own access. Requires the
     * `agent.extension` permission; each path is a `.ts` / `.js` file inside
     * the plugin directory (spec 07-plugins/16).
     */
    agentExtensions?: string[];
    contextStrategies?: ContextStrategyContribution[];
    /** Multi-version Session Expert declarations. Requires agent.expert. */
    experts?: PluginExpertContrib[];
    /**
     * Providers this plugin adds to Settings' provider list. Requires the
     * `provider.register` permission; each row is read-only for the user and
     * refreshed from this manifest on every load.
     */
    providers?: PluginProviderContrib[];
    settings?: PluginSettingContrib[];
    themes?: PluginThemeContrib[];
    /** A host-rendered, image-card theme selector in Settings → Extensions. */
    scenicThemes?: PluginScenicThemesContrib;
    /** Native window background for this plugin's themes (ADR 0248). */
    windowAppearance?: PluginWindowAppearanceContrib;
    mcpServers?: PluginMcpServerContrib[];
    services?: PluginServiceContrib[];
    bus?: PluginBusContrib;
    /** Work panel tabs or sidebar pages. Requires ui.view. */
    views?: PluginViewContrib[];
    /** Host-rendered rows for the selected local session. Requires ui.contextCards. */
    contextCards?: PluginContextCardContrib[];
    /** Explicit draft rewrites. Requires composer.transform. */
    composerTransforms?: PluginComposerTransformContrib[];
    /** External session namespaces this plugin may import and own. */
    sessionSources?: PluginSessionSourceContrib[];
    /**
     * System-wide accelerators this plugin may own (`keyboard.globalShortcut`).
     * Each entry maps one accelerator to one of the plugin's own commands; the
     * host registers, conflict-checks, and releases it with the plugin.
     */
    globalShortcuts?: PluginGlobalShortcutContrib[];
    /** Up to eight whole-input launcher patterns. Requires ui.panel. */
    launcherTriggers?: PluginLauncherTriggerContrib[];
    /**
     * Process-only per-turn model context hook (`agent.modelContext`).
     * `true` requires an explicit `agent.modelContext` grant.
     */
    modelContext?: boolean;
    /** Request native worker grouping without receiving session data or permissions. */
    sessionCollaborationSidebar?: true;
  };
  permissions?: string[];
  /**
   * File scope. The `fs.read` / `fs.write` / `fs.delete` permissions say
   * whether the plugin may touch files; this says which ones. Anything outside
   * the declared scope falls to the user at call time, so an omitted block is
   * safe rather than broad.
   */
  fs?: PluginFsPolicy;
  /**
   * Egress allowlist. Every outbound path the host owns — the panel session,
   * `pi.net.fetch`, remote MCP endpoints — is confined to these hostnames.
   * Omitted or empty means no egress, whatever `net.fetch` says.
   */
  net?: { domains?: PluginNetDomain[] };
  engines?: { piDesktop?: string };
  activationEvents?: string[];
};

/**
 * Host-owned chrome labels (`ui.title`, views, destinations, session sources).
 * Do not use this for plugin-owned copy; read `pi.app.getLocale` instead
 * (ADR 0280). Shell UI may add locales; plugins still ship en + zh-CN.
 */
export type PluginLocalizedString = {
  en: string;
  "zh-CN": string;
};

export type PluginSessionSourceContrib = {
  id: string;
  label?: string | PluginLocalizedString;
};

export type PluginSessionMessage =
  | { role: "user"; content: string; createdAt: string }
  | {
      role: "assistant";
      content: string;
      createdAt: string;
      modelId?: string;
      providerId?: string;
    }
  | {
      role: "tool";
      content: string;
      createdAt: string;
      toolName: string;
      toolCallId: string;
      toolStatus: "success" | "error";
      toolArgs?: unknown;
      toolResult?: unknown;
    };

export type PluginSessionImportInput = {
  source: string;
  externalId: string;
  title: string;
  /** Explicit host project created through `pi.project.create`; omitted stays unbound. */
  projectId?: number | null;
  projectPath?: string | null;
  modelId?: string | null;
  providerId?: string | null;
  createdAt: string;
  updatedAt: string;
  messages: PluginSessionMessage[];
};

export type PluginSessionImportResult = {
  sessionId: string;
  imported: boolean;
  skipped: boolean;
};

export type PluginSessionBatchImportInput = {
  source: string;
  sessions: Array<Omit<PluginSessionImportInput, "source">>;
  mode?: "skip" | "fail";
};

export type PluginSessionBatchImportResult = {
  results: Array<{
    externalId: string;
    sessionId: string | null;
    status: "imported" | "skipped" | "failed";
    errorCode?: string;
    errorMessage?: string;
  }>;
  imported: number;
  skipped: number;
  failed: number;
};

export type PluginProjectRecord = {
  projectId: number;
  path: string;
  name: string;
};

/** Bounded first-turn text for a new, default-titled local desktop session. */
export type PluginAutoTitleContext = {
  sessionId: string;
  expectedTitle: string;
  userPrompt: string;
  assistantReply?: string;
  modelKey?: string;
};
/** A durable project row. Its decimal ID is not the workspace group ID. */
export type PluginProjectInfo = {
  projectId: string;
  name: string;
  primaryPath: string;
  roots: Array<{ path: string; name: string; primary: boolean }>;
};
/**
 * One completed turn as a flat fact row (`usage.read`). The host serves raw
 * counters — per-turn tokens and identifiers only; no message body ever
 * crosses the bridge, and every dashboard shape (streaks, heatmaps, shares)
 * stays the plugin's own computation.
 */
export type PluginUsageTurn = {
  turnId: string;
  sessionId: string;
  sessionTitle: string | null;
  projectId: number | null;
  providerId: string | null;
  modelId: string | null;
  startedAt: number;
  endedAt: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
};

/**
 * A keyset-paginated page of completed turns, ordered by `endedAt`
 * ascending. `nextCursor` is opaque: pass it back as `cursor` to fetch the
 * next page; it is `null` when the window is exhausted.
 */
export type PluginUsageTurnPage = {
  turns: PluginUsageTurn[];
  nextCursor: string | null;
};

/**
 * Longest suggestion text the host keeps, in characters. Longer text is cut;
 * the composer draws it in one line with an ellipsis either way.
 */
export const PLUGIN_COMPOSER_SUGGESTION_MAX_CHARS = 200;
/** Lifetime of one suggestion when `ttlMs` is omitted, in milliseconds. */
export const PLUGIN_COMPOSER_SUGGESTION_TTL_MS = 120_000;
/** Shortest and longest lifetime a caller may ask for, in milliseconds. */
export const PLUGIN_COMPOSER_SUGGESTION_TTL_MIN_MS = 1_000;
export const PLUGIN_COMPOSER_SUGGESTION_TTL_MAX_MS = 600_000;

/**
 * `pi.composer.suggest`: one dismissible line the composer shows in its
 * placeholder layer while the draft is empty (`composer.suggest`).
 *
 * `sessionId` and `turnId` are the ones the plugin learned from
 * `session:turnEnded`. The host shows the text only while that session is
 * still the one on screen, no newer turn has started, and the draft is empty,
 * so an answer that took a model request to produce cannot surface in a place
 * the user already left. `text` is one line: the host folds line breaks and
 * runs of whitespace into single spaces and cuts the result at
 * `PLUGIN_COMPOSER_SUGGESTION_MAX_CHARS`. `ttlMs` defaults to
 * `PLUGIN_COMPOSER_SUGGESTION_TTL_MS` and is clamped into
 * `PLUGIN_COMPOSER_SUGGESTION_TTL_MIN_MS`..`PLUGIN_COMPOSER_SUGGESTION_TTL_MAX_MS`.
 */
export type PluginComposerSuggestInput = {
  readonly sessionId: string;
  /** The turn the suggestion belongs to; a older turn that already ran is stale. */
  readonly turnId?: string;
  readonly text: string;
  readonly ttlMs?: number;
};

/**
 * Why a suggestion is not on screen.
 * - `session-not-visible`: that session is not the one the user is looking at.
 * - `draft-not-empty`: the composer already holds text or an attachment.
 * - `stale-turn`: the session has run a newer turn since `turnId`, so the
 *   suggestion would arrive about a moment that is already over.
 * - `replaced`: a newer suggestion took the slot before this one was answered.
 * - `unsupported`: nothing could take it — no window, no composer mounted, or
 *   the shell did not answer in time.
 */
export const PLUGIN_COMPOSER_SUGGESTION_REFUSALS = [
  "session-not-visible",
  "draft-not-empty",
  "stale-turn",
  "replaced",
  "unsupported",
] as const;

export type PluginComposerSuggestionRefusal =
  (typeof PLUGIN_COMPOSER_SUGGESTION_REFUSALS)[number];

/**
 * `pi.composer.suggest` answer. A place that will not show the text is not an
 * error: `shown: false` and a `reason` let a plugin log the miss and decide
 * whether to spend another completion. Only malformed input throws —
 * `INVALID_PARAMS`, like every other host API.
 */
export type PluginComposerSuggestResult =
  | { readonly shown: true }
  | { readonly shown: false; readonly reason: PluginComposerSuggestionRefusal };

/**
 * `pi.composer.clearSuggestion`: drop this plugin's offers and pending targets.
 * Omit `sessionId` to clear all sessions owned by this plugin.
 */
export type PluginComposerClearSuggestionInput = { readonly sessionId?: string };

/** An eligible empty editor, not access to its draft. */
export type PluginComposerSuggestionTargetInput = {
  readonly sessionId: string;
  readonly turnId: string;
  /** Opt in only when composerSessionSuggestions is available. */
  readonly retainForSession?: boolean;
  /** Only replace the group named by composer:suggestionRegenerate. */
  readonly replaceRequestId?: string;
};
export type PluginComposerSuggestCandidatesInput = {
  readonly target: string;
  /** One to three choices; whitespace and length follow the single-line API. */
  readonly candidates: readonly string[];
  /** Optional host controls for retained groups. Neither action sends a message. */
  readonly controls?: { readonly navigate?: boolean; readonly regenerate?: boolean };
  /** For retained groups this limits delivery, not display time. */
  readonly ttlMs?: number;
};

export type PluginComposerSuggestionRegenerate = {
  readonly sessionId: string;
  readonly turnId: string;
  readonly requestId: string;
};

/** Process-only, permission-filtered host signals. No transcript or project path. */
export type PluginSessionTurnStarted = { sessionId: string; turnId: string };
export type PluginSessionUserMessagePersisted = PluginSessionTurnStarted & { messageId: string };
export type PluginObservedSessionEvents = {
  "session:turnStarted": PluginSessionTurnStarted;
  "session:userMessagePersisted": PluginSessionUserMessagePersisted;
};

export type PluginAppCapabilities = {
  sessionTurnStarted?: boolean;
  sessionUserMessagePersisted?: boolean;
  composerSuggestionCandidates?: boolean;
  composerSessionSuggestions?: boolean;
  sessionOpenActivatesWindow?: boolean;
};

export type PluginNetCapabilities = {
  fetchRedirectModes: ("follow" | "error" | "manual")[];
  binaryResponseBody?: true;
  maxResponseBodyBytes?: number;
};

export type PluginActiveTurn = {
  readonly turnId: string;
  /** Unix milliseconds at first dispatch, stable across selection changes. */
  readonly startedAt: number;
};
export type PluginActiveSession = {
  readonly sessionId: string;
  readonly modelKey?: string;
  readonly projectPath: string | null;
  readonly activeTurn: PluginActiveTurn | null;
};

/** Scratch directory of the currently selected local conversation. */
export type PluginSessionDirectory = { sessionId: string; projectPath: string | null; path: string };
/** Resolve a plugin label using the active AsterDesk locale. */
export function resolvePluginLocalizedString(
  value: string | PluginLocalizedString | undefined,
  locale: string | undefined,
  fallback = "",
): string {
  if (typeof value === "string") return value || fallback;
  if (!value) return fallback;
  const normalized = locale?.replaceAll("_", "-").toLowerCase();
  const simplifiedChinese =
    normalized === "zh" ||
    normalized === "zh-cn" ||
    normalized?.startsWith("zh-cn-") ||
    normalized === "zh-hans" ||
    normalized?.startsWith("zh-hans-") ||
    normalized === "zh-sg" ||
    normalized?.startsWith("zh-sg-");
  const preferred = simplifiedChinese ? value["zh-CN"] : value.en;
  return preferred || value.en || value["zh-CN"] || fallback;
}

export type PluginSettingType =
  | "string"
  | "number"
  | "boolean"
  | "select"
  | "json"
  | "shortcut";

export type PluginSettingOption = {
  label: string;
  value: string | number | boolean;
};

export type PluginSettingContrib = {
  key: string;
  /** Author-language label for the generated sheet. Not a locale map (ADR 0280). */
  title: string;
  /** Author-language help text for the generated sheet. */
  description?: string;
  type: PluginSettingType;
  default?: unknown;
  enum?: PluginSettingOption[];
  /** Recognized so the validator can reject secrets until secure storage exists. */
  secret?: boolean;
  /** Shortcut settings invoke this command in the current app window. */
  command?: string;
  /** Reserved for the future; only plugin-local shortcuts are accepted today. */
  scope?: "plugin";
};

export type PluginSkillContrib = {
  /** Plugin-local skill id. Defaults to the file name without its extension. */
  id?: string;
  /** Relative path to the skill document. */
  path: string;
  /** Overrides the `name` parsed from the document front matter. */
  name?: string;
  /** Overrides the `description` parsed from the document front matter. */
  description?: string;
};

export type PluginThemeContrib = {
  id: string;
  label: string;
  /** Relative path to a `.css` file contributed by the plugin. */
  path: string;
  /** Base palette the overrides are layered on. Defaults to `dark`. */
  base?: "light" | "dark";
  /**
   * Package-relative or absolute paths (extension whitelist, 4 MB summed) this theme's CSS may
   * reference with `url()`. The host rewrites each matching reference to its own
   * `plugin-asset://` scheme; anything not declared here is still refused.
   */
  assets?: string[];
  /** Values accepted by the typed `pi.themes.setVariables` API. */
  variables?: PluginThemeVariableContrib[];
};

/**
 * Data only: the host owns every DOM node, style, and interaction for this
 * Settings destination so a scenic canvas never sits behind a plugin document.
 */
export type PluginScenicThemesContrib = {
  id: string;
  label: PluginLocalizedString;
  description: PluginLocalizedString;
  keywords?: PluginLocalizedString[];
  icon: "palette";
  themes: PluginScenicThemeCardContrib[];
};

export type PluginScenicThemeCardContrib = {
  themeId: string;
  label: PluginLocalizedString;
  description: PluginLocalizedString;
  previewAsset: string;
};

/** Wire format a contributed provider may declare. Absent means `chat_completions`. */
export const PLUGIN_PROVIDER_API_STYLES = [
  "chat_completions",
  "opencode_go",
  "responses",
  "anthropic_messages",
  "google_generative_ai",
  "openai_codex_responses",
  "pi_messages",
] as const;

export type PluginProviderApiStyle = (typeof PLUGIN_PROVIDER_API_STYLES)[number];

/**
 * Credential a contributed provider accepts. Absent means `api_key`. `oauth`
 * is deliberately absent: a plugin OAuth provider needs a Host-owned login
 * flow that does not exist yet, so a declaration asking for one is refused
 * instead of materializing a row nobody can sign in to.
 */
export const PLUGIN_PROVIDER_AUTH_KINDS = ["api_key", "none"] as const;

export type PluginProviderAuthKind = (typeof PLUGIN_PROVIDER_AUTH_KINDS)[number];

/** Upper bound on `contributes.providers` entries one plugin may declare. */
export const MAX_PLUGIN_PROVIDERS_PER_PLUGIN = 8;

/** Upper bound on the model list of one contributed provider. */
export const MAX_PLUGIN_PROVIDER_MODELS = 64;

/** One model a contributed provider exposes to the model picker. */
export type PluginProviderModelContrib = {
  /** Model id sent on the wire, 1..256 characters. */
  id: string;
  /** Label shown in the picker; the id when omitted. */
  name?: string;
  /** Context window in tokens; the runtime default when omitted. */
  contextWindow?: number;
  /** Max output tokens; the runtime default when omitted. */
  maxTokens?: number;
  /** Whether the model accepts image input. */
  supportsImages?: boolean;
  /** Reasoning levels advertised by this model. */
  thinkingLevels?: string[];
  /** Preferred starting level when present in the supported levels. */
  defaultThinkingLevel?: string;
  supportsReasoningEffort?: boolean;
  allowEmptyThinkingSignature?: boolean;
};

/**
 * One provider a plugin adds to Settings' provider list. The plugin supplies
 * the endpoint and model catalog; the user's API key stays in the host and is
 * never handed to the plugin. The row appears as `plugin:<pluginId>:<id>` and
 * is read-only in Settings.
 */
export type PluginProviderContrib = {
  /** Plugin-local id matching [a-zA-Z][a-zA-Z0-9_-]{0,63}, unique per plugin. */
  id: string;
  /** Display name for the provider row; required and non-empty. */
  name: string;
  /** Catalog label, up to 128 characters in each locale. */
  category?: string | PluginLocalizedString;
  /** Short catalog description, up to 280 characters in each locale. */
  description?: string | PluginLocalizedString;
  /** Vendor the row is attributed to; `custom` when omitted. */
  vendorKey?: string;
  /** Endpoint the runtime reaches; must be an absolute http(s) URL. */
  baseUrl?: string;
  apiStyle?: PluginProviderApiStyle;
  authKind?: PluginProviderAuthKind;
  /** Up to 64 unique models; [] requires API-key auth and an HTTP(S) baseUrl for discovery. */
  models: PluginProviderModelContrib[];
};

/**
 * Native window chrome a theme may ask for. Only honoured while one of this
 * plugin's themes is the selected theme, and only with the
 * `ui.window.appearance` grant.
 */
export type PluginWindowAppearanceContrib = {
  /** `#rrggbb` or `#rrggbbaa`, applied per resolved palette. */
  backgroundColor?: { light?: string; dark?: string };
};

/** The only colour form a contributed window background may take. */
export const WINDOW_BACKGROUND_COLOR_PATTERN = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;

export function isWindowBackgroundColor(value: unknown): value is string {
  return typeof value === "string" && WINDOW_BACKGROUND_COLOR_PATTERN.test(value);
}

export type PluginMcpServerContrib = {
  id: string;
  label?: string;
  transport: "stdio" | "http";
  /** stdio only: bare PATH name or plugin-relative executable. */
  command?: string;
  args?: string[];
  /** stdio only: literal values, or `{ "setting": "<key>" }` to read plugin settings. */
  env?: Record<string, string | { setting: string }>;
  /** http only: an absolute `http://` or `https://` endpoint. */
  url?: string;
  headers?: Record<string, string | { setting: string }>;
};

export type PluginServiceContrib = {
  id: string;
  label?: string;
  /** Restart the plugin process when it exits unexpectedly. Defaults to true. */
  autoRestart?: boolean;
};

export type PluginBusContrib = {
  /** Topics this plugin may publish to. */
  publish?: string[];
  /** Topic patterns this plugin may subscribe to. */
  subscribe?: string[];
};
/** One system-wide accelerator a plugin declares (`keyboard.globalShortcut`). */
export type PluginGlobalShortcutContrib = {
  /** Local id, unique inside the plugin; also the handle later handed back. */
  id: string;
  /**
   * Command to run, which must be declared in `contributes.commands`. A
   * shortcut carries no payload and can only reach this plugin's own commands.
   */
  command: string;
  /**
   * Accelerator the host registers until the user overrides it. The host
   * reports an OS-reserved or already-claimed accelerator as a registration
   * error rather than silently replacing the other owner.
   */
  default?: string;
};

/** One accelerator the host currently holds for this plugin. */
export type PluginGlobalShortcut = {
  id: string;
  accelerator: string;
  command: string;
  /** False when the OS or another owner holds the accelerator instead. */
  registered: boolean;
  /** Why registration failed, when it did. */
  error?: string;
};

/**
 * Icon tokens a docked view may name.
 *
 * Deliberately a closed set drawn from the host's own icon library rather than
 * a plugin-supplied SVG: the icon is rendered inside the host's chrome, next to
 * first-party controls, so accepting plugin markup there would add an injection
 * surface and let a plugin impersonate host UI for nothing gained. An unknown
 * token is not an error — the host falls back to a lettered tile — so this list
 * can grow without invalidating installed plugins.
 */
export const PLUGIN_VIEW_ICONS = [
  "bell",
  "book",
  "bot",
  "branch",
  "browser",
  "chat",
  "clock",
  "diff",
  "files",
  "folder",
  "image",
  "key",
  "link",
  "list-checks",
  "palette",
  "plug",
  "pull-request",
  "search",
  "server",
  "shield",
  "sparkles",
  "target",
  "terminal",
  "workflow",
  "wrench",
] as const;

export type PluginViewIcon = (typeof PLUGIN_VIEW_ICONS)[number];

export const PLUGIN_VIEW_PLACEMENTS = ["workPanel", "sidebar"] as const;
export type PluginViewPlacement = (typeof PLUGIN_VIEW_PLACEMENTS)[number];

export const PLUGIN_VIEW_SCOPES = ["global", "project", "session"] as const;
export type PluginViewScope = (typeof PLUGIN_VIEW_SCOPES)[number];

/** User-selected transcript text sent to a single docked view. */
export type PluginViewSelection = { sessionId: string; text: string };

/** Reveal a work panel view owned by this plugin in the active local session. */
export type PluginRevealViewInput = {
  /** Plugin-local id. Optional only for a single work panel view. */
  readonly viewId?: string;
  /** Opaque location for piViewOpen or view:open, at most 8192 characters after trimming. */
  readonly location?: string;
  /** Guard against a session switch; never selects another conversation. */
  readonly sessionId?: string;
};

/** An isolated plugin page shown inside the main window. */
export type PluginViewContrib = {
  /** Offer this work panel view for selected transcript text. Not available to sidebar pages. */
  acceptsTranscriptSelection?: boolean;
  /** Plugin-local view id; `<pluginId>/<id>` addresses it globally. */
  id: string;
  /** Menu label. Localized objects are resolved against the host locale. */
  title: PluginLocalizedString | string;
  /** Token from `PLUGIN_VIEW_ICONS`; anything else renders as a letter tile. */
  icon?: string;
  /** Relative path to the view's HTML entry. */
  entry: string;
  /** Ascending sort key within the plugin-views menu group. Defaults to 0. */
  order?: number;
  /** Dock in the work panel (default), or open a full page from the sidebar. */
  placement?: PluginViewPlacement;
  /** Optional initial editing layout. Only work panel views support it. */
  layout?: "focus" | "wideSplit" | "split";
  /** Offer a work panel view in the sidebar without creating another document. */
  sidebarEntry?: boolean;
  /** Same-plugin work panel target for a sidebar shortcut; falls back if unavailable. */
  dockTarget?: string;
  /**
   * Share one live page across the app ("global", the default), within each
   * project ("project"), or only within one conversation ("session").
   */
  scope?: PluginViewScope;
};

export type PluginCommand = {
  id: string;
  title: string;
  keywords?: string[];
  category?: string;
  run: () => Promise<void> | void;
};

export type PluginSpeechRole = "transcribe" | "synthesize";

export type PluginSpeechHandleInput = {
  protocol: string;
  role: PluginSpeechRole;
  modelId: string;
  voice?: string;
  format?: string;
  extra?: Record<string, string>;
  text?: string;
  language?: string;
  audio?: { mimeType: string; data: string };
};

export type PluginSpeechHandleResult =
  | { kind: "text"; text: string }
  | { kind: "audio"; mimeType: string; data: string }
  | {
      kind: "http";
      call: {
        url: string;
        method?: "GET" | "POST";
        headers?: Record<string, string>;
        body?: unknown;
        parse: "bytes" | "json-text" | "json-path" | "openai-transcription" | "openai-chat-audio";
        jsonPath?: string;
      };
    };

export type PluginSpeechAdapter = {
  protocol: string;
  label: string;
  roles: PluginSpeechRole[];
  handle: (input: PluginSpeechHandleInput) => Promise<PluginSpeechHandleResult> | PluginSpeechHandleResult;
};

export type PluginTool = {
  name: string;
  description: string;
  risk?: "low" | "medium" | "high";
  /**
   * Action names that may run in Plan or Goal mode. Omitted or empty
   * means the tool is hidden from the model in those modes (ADR 0211).
   * Only meaningful when the schema has an `action` enum and every
   * entry is a value of that enum; the host enforces the restriction
   * even if a plugin mis-declares, so misuse is caught at execute time.
   */
  planSafeActions?: readonly string[];
  schema?: unknown;
  execute: (args: unknown, ctx?: PluginToolExecContext) => Promise<unknown> | unknown;
};

export type PluginToolExecContext = {
  sessionId?: string;
  turnId?: string;
  /** Durable session operating mode. Host-core is authoritative (ADR 0211). */
  mode?: "agent" | "plan" | "goal";
  /** Executor model for this session, `providerId/modelId`. Configuration, not transcript. */
  modelKey?: string;
  thinkingLevel?: string;
  signal?: AbortSignal;
  log: (msg: string) => void;
};

export type PluginModelInfo = {
  key: string;
  providerId: string;
  providerName: string;
  modelId: string;
  label: string;
  /** User-configured display alias; the key remains the model identity. */
  alias?: string;
  /** Whether the user enabled this binding for AI-driven delegation. */
  availableForSubagents?: boolean;
  /** The host's default launch model, when it is present in this ready catalog. */
  isDefault?: boolean;
  supportsReasoning: boolean;
  thinkingLevels: string[];
};

export type PluginLlmMessage = {
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  toolName?: string;
};

export type PluginLlmContext = {
  sessionId: string;
  modelKey: string | null;
  thinkingLevel?: string;
  messages: PluginLlmMessage[];
  truncated: boolean;
};

export type PluginCompleteInput = {
  modelKey: string;
  thinkingLevel?: string;
  system?: string;
  messages?: Array<{ role: "user" | "assistant"; content: string }>;
  includeSessionContext?: boolean;
};

export type PluginCompleteResult = {
  text: string;
  modelKey: string;
  thinkingLevel?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
};

export type PluginServiceContext = {
  /** Appends a line to the plugin's host log. */
  log: (msg: string) => void;
};

export type PluginService = {
  /** Must match a `contributes.services[].id` entry. */
  id: string;
  start: (ctx: PluginServiceContext) => Promise<void> | void;
  stop?: () => Promise<void> | void;
};

export type PluginBusMessage = {
  topic: string;
  /** Plugin id of the publisher. */
  from: string;
  payload?: unknown;
  /** ISO timestamp assigned by the host. */
  at: string;
};

export type PluginNotificationPermission =
  | "granted"
  | "denied"
  | "unknown"
  | "unsupported";

export type PluginNativeNotificationInput = {
  title: string;
  body?: string;
};

export type PluginNativeNotificationResult = {
  shown: boolean;
  permission: PluginNotificationPermission;
};

export type ClipboardHistoryEntry =
  | {
      type: "text";
      text: string;
      capturedAt: string;
    }
  | {
      type: "image";
      format: "png" | "jpeg" | "webp";
      data: Uint8Array;
      width: number;
      height: number;
      capturedAt: string;
    };

/** One entry returned by `fs.list`, relative to the rule's root. */
export type PluginFsEntry = {
  name: string;
  /** Root-relative path, usable directly with `fs.readText` / `fs.list`. */
  path: string;
  isDirectory: boolean;
  /** Files only. */
  size?: number;
  /** Files only; milliseconds since the Unix epoch. */
  mtimeMs?: number;
};

export type PluginFsStat = {
  size: number;
  mtimeMs: number;
};

export type PluginFsRange = {
  bytes: Uint8Array;
  totalSize: number;
};

export type PluginDesktopOperation = {
  id: string;
  description: string;
  risk: "read" | "write" | "dangerous";
};

export type PluginDesktopInvokeInput = {
  operation: string;
  args?: unknown[];
  confirm?: boolean;
};
/** One capturable audio endpoint (`audio.capture.background`). */
export type PluginAudioInputDevice = {
  /** Opaque host id; `""` names the system default input. */
  deviceId: string;
  label: string;
  /** The entry the host picks when `deviceId` is omitted. */
  isDefault: boolean;
};

/** A capture the host is holding for this plugin. */
export type PluginAudioCaptureState = {
  active: boolean;
  streamId?: string;
  deviceId?: string;
  label?: string;
  sampleRate?: number;
  channels?: number;
  startedAtMs?: number;
  /** Frames the host dropped because the plugin did not drain its queue in time. */
  droppedFrames: number;
};

/** One PCM frame delivered through `pi.audio.onInputFrame`. */
export type PluginAudioInputFrame = {
  streamId: string;
  /** Monotonic per stream; a gap means dropped frames, not reordered ones. */
  sequence: number;
  timestampMs: number;
  sampleRate: number;
  channels: number;
  format: "pcm16";
  /** Little-endian signed 16-bit samples, interleaved when `channels` is 2. */
  data: Uint8Array;
};

export type PluginAudioOpenInputOptions = {
  /** From `pi.audio.getInputDevices`; omitted means the system default. */
  deviceId?: string;
  sampleRate?: number;
  channels?: number;
  echoCancellation?: boolean;
  noiseSuppression?: boolean;
  autoGainControl?: boolean;
};

/** An open capture (`pi.audio.openInput`). */
export type PluginAudioInputSession = {
  streamId: string;
  sampleRate: number;
  channels: number;
  deviceId?: string;
  label?: string;
};

export type PluginAudioOpenOutputOptions = {
  sampleRate: number;
  channels?: number;
  format?: "pcm16";
};

/** An open playback queue (`pi.audio.openOutput`). */
export type PluginAudioOutputSession = {
  streamId: string;
  sampleRate: number;
  channels: number;
  format: "pcm16";
};

/** Host-brokered HTTP request; ambient host cookies/auth are never inherited. */
export type PluginNetFetchInput = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** Canonical padded base64 request bytes, at most 16 MiB; exclusive with body. */
  bodyBase64?: string;
  /** Defaults to text. Base64 returns bodyBase64 and empty bodyText; capped at 16 MiB. */
  responseType?: "text" | "base64";
  timeoutMs?: number;
  /** Follow (default), return a 3xx response, or refuse a redirect. */
  redirect?: "follow" | "manual" | "error";
  /** Positive integer response-stream byte limit; the smaller alias wins when both are set. */
  maxResponseBytes?: number;
  /** Backward-compatible alias for maxResponseBytes. */
  maxBytes?: number;
};

export type PluginNetFetchResult = {
  status: number;
  headers: Record<string, string>;
  /** Decoded UTF-8 text, or an empty string in base64 mode. */
  bodyText: string;
  /** Present only in base64 mode, including for an empty response. */
  bodyBase64?: string;
  /** Response Content-Type, defaulting to application/octet-stream in base64 mode. */
  contentType?: string;
  /** Bytes read before base64 encoding, not the declared Content-Length. */
  byteLength?: number;
  /** Effective URL tracked by the host, including allowed redirects. */
  finalUrl: string;
};

/** Input for `pi.net.websocket.connect` (`net.websocket`). */
export type PluginWebSocketConnectInput = {
  /** Absolute `ws://` / `wss://` URL; its host must be in `manifest.net.domains`. */
  url: string;
  headers?: Record<string, string>;
  protocols?: string[];
  timeoutMs?: number;
};

export type PluginWebSocketOpenEvent = { socketId: string; protocol: string };

export type PluginWebSocketMessageEvent = {
  socketId: string;
  /** Text frames arrive as `string`; binary frames arrive as bytes. */
  data: string | Uint8Array;
};

export type PluginWebSocketCloseEvent = {
  socketId: string;
  code: number;
  reason: string;
  /** False when the connection failed rather than closed cleanly. */
  wasClean: boolean;
};

export type PluginWebSocketErrorEvent = {
  socketId: string;
  code: string;
  message: string;
};

/** Guards a read against a workspace switch; never selects a different root. */
export type PluginFsReadOptions = { workspacePath: string };
/** Classified preview returned by `fs.readPreview`. */
export type PluginFsPreview = {
  kind: "text" | "image" | "binary" | "tooLarge";
  /** UTF-8 file content when kind is `"text"`. */
  content?: string;
  /** Base64 data URL when kind is `"image"`. */
  dataUrl?: string;
  size: number;
  /** Modification time in milliseconds when supplied by the remote host. */
  mtimeMs?: number;
};

/**
 * The appearance the host is currently showing. Mirrors `PluginAppearance` in
 * the desktop's plugin panel chrome; keep the two shapes identical.
 */
export type PluginAppearance = {
  /** Optional on hosts predating appearance preference forwarding. */
  typography?: { fontFamily: string | null; fontScale: number };
  /** Host type scale; docked views are already scaled, so do not scale CSS again. */
  fontScale?: number;
  colors?: { shell: string | null; userBackground: string | null; userForeground: string | null };

  /** Literal user-bubble palette for agent pointers; absent on older hosts. */
  agentCursor?: { fill: string; stroke: string };
  /** Raw preference: "light" | "dark" | "system" | "plugin:<pluginId>:<themeId>". */
  theme: string;
  /** Resolved palette: "light" | "dark", or "system" when unresolved. */
  base: "light" | "dark" | "system";
  /** Active app language tag (e.g. "en", "zh-CN"). */
  locale: string;
  /** The active contributed theme, when the preference selects one. */
  pluginTheme: { id: string; base: "light" | "dark"; css: string } | null;
};

/** Built-in theme preference, or a registered `plugin:<pluginId>:<themeId>` id. */
export type AppThemePreferenceId = "system" | "light" | "dark" | `plugin:${string}`;

/** Coordinates are CSS pixels in a synthetic fixture, never a user page. */
export interface PluginThemePreviewInput {
  action: "render" | "components" | "inspect" | "interact" | "hitTest" | "dispose" | "validate" | "capabilities";
  css?: string;
  base?: "dark" | "light";
  scene?: string;
  width?: number;
  height?: number;
  component?: string;
  states?: string[];
  x?: number;
  y?: number;
}

/** Runtime theme payload for `pi.themes.upsert`. Sanitized with the load-time rules. */
export type PluginThemeUpsertInput = {
  /** Local theme id (same rules as `contributes.themes[].id`). */
  id: string;
  label: string;
  base: "light" | "dark";
  css: string;
};

/** Lightweight theme row returned by `pi.themes.list`. */
export type PluginThemeSummary = {
  /** Full namespaced id: `plugin:<pluginId>:<themeId>`. */
  id: string;
  themeId: string;
  label: string;
  base: "light" | "dark";
};

export type PluginHostApi = {
  app: {
    getCapabilities: () => Promise<PluginAppCapabilities>;
    getVersion: () => Promise<string>;
    /** Active app language. Plugin-owned UI localizes from this (ADR 0280). */
    getLocale: () => Promise<string>;
    getAppearance: () => Promise<PluginAppearance>;
    /**
     * Apply the host's app theme preference (`ui.theme`). Accepts a built-in
     * preference or a currently registered plugin theme id.
     */
    setTheme: (themeId: AppThemePreferenceId) => Promise<void>;
  };
  /** Runtime theme registry for the calling plugin only (`ui.theme`). */
  themes: {
    /** Synthetic fixtures only; requires ui.theme. Discover scene/result support through capabilities. */
    preview?: (input: PluginThemePreviewInput) => Promise<Record<string, unknown>>;
    /** Trial one owned local theme for 15 seconds with a host-owned Keep/Revert guard. */
    trial?: (themeId: string) => Promise<{ confirmed: boolean }>;
    upsert: (input: PluginThemeUpsertInput) => Promise<void>;
    remove: (themeId: string) => Promise<void>;
    list: () => Promise<PluginThemeSummary[]>;
    setVariables: (themeId: string, values: Record<string, number | string>) => Promise<void>;
  };
  plugin: {
    getId: () => string;
    getManifest: () => PluginManifest;
    getSettings: () => Promise<Record<string, unknown>>;
    setSettings: (partial: Record<string, unknown>) => Promise<void>;
    getDataPath: () => Promise<string>;
  };
  commands: {
    register: (command: PluginCommand) => Promise<void>;
    unregister: (id: string) => Promise<void>;
  };
  speech: {
    registerAdapter: (adapter: PluginSpeechAdapter) => Promise<void>;
    unregisterAdapter: (protocol: string) => Promise<void>;
  };
  ui: {
    /** Pass focus: false on startup to show the panel without activating it. */
    openPanel: (opts?: { title?: string; focus?: boolean }) => Promise<void>;
    /** Open this plugin's optional isolated settings window. */
    openSettings: () => Promise<{ opened: boolean }>;
    /** Open or focus an owned work panel view. Requires ui.view and project activation. */
    revealView: (input?: PluginRevealViewInput) => Promise<void>;
    closePanel: () => Promise<void>;
    showToast: (message: string, level?: "info" | "warn" | "error") => Promise<void>;
    /** Invalidate one declared card for the selected local session; this does not open UI. */
    refreshContextCard: (id: string, sessionId: string) => Promise<void>;
    notify: (input: { title: string; body?: string }) => Promise<void>;
    getNotificationPermission: () => Promise<PluginNotificationPermission>;
    requestNotificationPermission: () => Promise<PluginNotificationPermission>;
    showNativeNotification: (
      input: PluginNativeNotificationInput,
    ) => Promise<PluginNativeNotificationResult>;
  };
  project: {
    create: (input: { path: string }) => Promise<PluginProjectRecord>;
  };
  /** Optional on older hosts. Requires projects.read; never opens a workspace. */
  projects?: {
    list: () => Promise<PluginProjectInfo[]>;
  };
  /**
   * The session's input box (`composer.suggest`). A plugin gets one
   * dismissible line into the placeholder layer of a session whose draft is
   * empty; the user takes it with Tab, drops it with Esc, and typing anything
   * drops it too. Never a message, never a bubble, never a send.
   */
  composer: {
    /**
     * Offer one line for the composer of `sessionId`. Resolves
     * `{ shown: false, reason }` instead of throwing when nothing will show
     * it, so the answer is safe to log. The whole suggestion is cleared by
     * the shell on: typing, pasting, an attachment, a send, a session switch,
     * a new turn, this plugin unloading, a renderer reload, or a window close.
     */
    suggest: (input: PluginComposerSuggestInput) => Promise<PluginComposerSuggestResult>;
    /** Ask for a single-use target, valid for at most 60 seconds. */
    getSuggestionTarget: (input: PluginComposerSuggestionTargetInput) => Promise<string | null>;
    /** Choosing a candidate fills the editor without sending. */
    suggestCandidates: (input: PluginComposerSuggestCandidatesInput) => Promise<PluginComposerSuggestResult>;
    /** Drop this plugin's suggestion; nothing is shown when it is already gone. */
    clearSuggestion: (input?: PluginComposerClearSuggestionInput) => Promise<{ ok: true }>;
  };
  workspace: {
    get: () => Promise<{ path: string; name: string; remote?: { path: string; readOnly: true } } | null>;
  };
  /** Reviewed host operations shared with the local MCP control plane. */
  desktop: {
    listOperations: () => Promise<PluginDesktopOperation[]>;
    invoke: (input: PluginDesktopInvokeInput) => Promise<unknown>;
  };
  /**
   * Background microphone capture and streaming playback
   * (`audio.capture.background`, `audio.playback.background`). The host owns
   * the device: plugins exchange PCM frames and never see a device handle.
   */
  audio: {
    getInputDevices: () => Promise<PluginAudioInputDevice[]>;
    openInput: (options?: PluginAudioOpenInputOptions) => Promise<PluginAudioInputSession>;
    closeInput: (streamId: string) => Promise<void>;
    /** Which plugin currently holds an input, if any. */
    getCaptureState: () => Promise<PluginAudioCaptureState>;
    /** Frames arrive at capture pace; a handler that falls behind drops frames. */
    onInputFrame: (handler: (frame: PluginAudioInputFrame) => void) => void;
    offInputFrame: (handler: (frame: PluginAudioInputFrame) => void) => void;
    openOutput: (options: PluginAudioOpenOutputOptions) => Promise<PluginAudioOutputSession>;
    /** Queues PCM16 for playback; rejects when the queue is full. */
    writeOutput: (input: { streamId: string; data: Uint8Array }) => Promise<void>;
    /** Drops queued but unplayed audio — the barge-in primitive. */
    stopOutput: (streamId: string) => Promise<void>;
    closeOutput: (streamId: string) => Promise<void>;
  };
  /** System-wide accelerators, registered and released by the host (`keyboard.globalShortcut`). */
  keyboard: {
    registerGlobalShortcut: (input: {
      id: string;
      accelerator: string;
      command: string;
    }) => Promise<PluginGlobalShortcut>;
    unregisterGlobalShortcut: (id: string) => Promise<void>;
    listGlobalShortcuts: () => Promise<PluginGlobalShortcut[]>;
  };
  /**
   * Paths are relative to the rule's root: the workspace by default, or the
   * directory `requestDirectory` obtained for rules declaring
   * `root: "userSelected"`.
   */
  fs: {
    readText: (pathFromRoot: string) => Promise<string>;
    /** Read the size and modification time of one file without loading it. */
    stat: (pathFromRoot: string, grantId?: string) => Promise<PluginFsStat>;
    /** Read a bounded byte range; `grantId` is only for a dropped-file grant. */
    readRange: (
      pathFromRoot: string,
      byteOffset: number,
      length: number,
      grantId?: string,
    ) => Promise<PluginFsRange>;
    /**
     * Bounded classified preview of one existing readable file. Images return
     * a data URL; text is capped; binary and oversized files are reported
     * without dumping their bytes.
     */
    readPreview: (pathFromRoot: string, options?: PluginFsReadOptions) => Promise<PluginFsPreview>;
    /** Open an existing readable file with the operating system's default app. */
    openDefault: (pathFromRoot: string) => Promise<void>;
    /** Open an existing readable HTML file in the host's embedded Browser. */
    openInBrowser: (pathFromRoot: string) => Promise<void>;
    /** Reveal an existing readable file in the operating system's file manager. */
    reveal: (pathFromRoot: string) => Promise<void>;
    writeText: (pathFromRoot: string, content: string) => Promise<void>;
    glob: (pattern: string) => Promise<string[]>;
    /**
     * One directory's entries, sorted by name. Lets a plugin walk a tree lazily
     * instead of pulling a whole-repo `glob` and reassembling it. Directories
     * are always listed so the tree stays navigable; files are filtered by the
     * declared read scope, and heavy or protected directories are skipped.
     */
    list: (pathFromRoot?: string, options?: PluginFsReadOptions) => Promise<PluginFsEntry[]>;
    remove: (pathFromRoot: string) => Promise<void>;
    /**
     * Process-only, memory-only project roots; feature-detect on older hosts.
     * Requires an active in-project plugin, fs.read + fs.write, and both modes
     * rooted at userSelected. Acquisitions issue distinct opaque IDs (max 256).
     * check returns null for stale/unknown IDs; release is idempotent. Workspace
     * switches invalidate workspace grants, not picker grants. No ordinary fs
     * scope is extended and requestDirectory's root is unchanged. Recheck before
     * use/commit and validate descendants in the plugin process; not an OS sandbox.
     */
    projectRoot: (
      input:
        | { kind: "workspace" }
        | { kind: "choose" }
        | { kind: "check"; id: string }
        | { kind: "release"; id: string },
    ) => Promise<{ id: string; path: string } | null>;
    /**
     * Ask the user to point at a directory, which becomes the root for this
     * run's `userSelected` rules. Nothing is remembered across restarts —
     * the grant lives exactly as long as the process.
     */
    requestDirectory: () => Promise<{ path: string; name: string } | null>;
  };
  agent: {
    registerTool: (tool: PluginTool) => Promise<void>;
    unregisterTool: (name: string) => Promise<void>;
    complete: (input: PluginCompleteInput) => Promise<PluginCompleteResult>;
    /** Separate high-risk agent.run grant; plugin-process only. */
    run?: import("./plugin-run.js").PluginRunApi;
  };
  models: {
    list: () => Promise<PluginModelInfo[]>;
  };
  /** Global activation and separate approval are required for each cross-session history grant. */
  session: {
    /** Only session.read.all exposes the visible session; history grants do not imply it. */
    getActive: () => Promise<PluginActiveSession | null>;
    /** Selected local session scratch directory; requires workspace-root fs.read, not history access. */
    getActiveDirectory?: () => Promise<PluginSessionDirectory | null>;
    /** Selected local session only. Neither artifact grant authorizes getActive. */
    artifacts?: import("./session-artifacts.js").PluginSessionArtifacts;
    getLlmContext: () => Promise<PluginLlmContext>;
    /** Process only; requires session.autoTitle, not history access. */
    getAutoTitleContext?: (input: { sessionId: string }) => Promise<PluginAutoTitleContext | null>;
    /** A manual rename or a competing generator wins over a stale result. */
    setAutoTitle?: (input: { sessionId: string; expectedTitle: string; title: string }) => Promise<{ updated: boolean }>;
    /** List and get own imports (session.read.own) or all sessions (session.read.history). */
    list: (input?: {
      limit?: number;
      cursor?: string;
      source?: string;
      updatedAfter?: string;
    }) => Promise<PluginSessionListResult>;
    get: (input: { sessionId: string }) => Promise<PluginSessionGetResult>;
    /** History or own imports as above; session.read.all alone returns only visible excerpts. */
    listMessages: (input: {
      sessionId: string;
      limit?: number;
      cursor?: string;
      order?: "asc" | "desc";
      contentLimit?: number;
    }) => Promise<PluginSessionMessageListResult>;
    import: (input: PluginSessionImportInput) => Promise<PluginSessionImportResult>;
    importBatch: (input: PluginSessionBatchImportInput) => Promise<PluginSessionBatchImportResult>;
    /** Requires session.update.own for own imports or session.update.all for any session. */
    rename: (input: { sessionId: string; title: string }) => Promise<{ updated: boolean }>;
    /** Requires session.delete.own for own imports or session.delete.all for any session. */
    delete: (input: {
      sessionId: string;
      mode?: "trash" | "purge";
    }) => Promise<{ deleted: boolean }>;
    /** Requires session.update.all. */
    appendMessage: (input: {
      sessionId: string;
      message: PluginSessionMessageInput;
    }) => Promise<PluginSessionAppendResult>;
    /** Replace the entire transcript. Requires session.update.all. */
    replaceMessages: (input: {
      sessionId: string;
      messages: PluginSessionMessageInput[];
    }) => Promise<PluginSessionReplaceResult>;
    /** Requires session.delete.all. Deleting a user prompt also removes its replies. */
    deleteMessage: (input: {
      sessionId: string;
      messageId: string;
    }) => Promise<PluginSessionDeleteMessageResult>;
    /** Keep the prefix before fromMessageId or the first keepCount messages. Requires session.delete.all. */
    truncateFrom: (input: {
      sessionId: string;
      fromMessageId?: string;
      keepCount?: number;
    }) => Promise<PluginSessionTruncateResult>;
  };
  /**
   * Read-only completed-turn facts served by the host (`usage.read`). Flat
   * counters and identifiers only — no message body, no write path, and no
   * dashboard shape: streaks, heatmaps, and rankings stay the plugin's own
   * computation on top of these rows.
   */
  usage: {
    listTurns: (input?: {
      /** Inclusive window start in epoch ms. Default: `toMs` minus 30 days. */
      fromMs?: number;
      /** Inclusive window end in epoch ms. Default: now. Window span ≤ 365 days. */
      toMs?: number;
      /** Limit rows to one durable project id. */
      projectId?: number | null;
      /** Limit rows to one session id. */
      sessionId?: string;
      /** Opaque page cursor from the previous `nextCursor`. */
      cursor?: string;
      /** 1..=500 rows per page; default 200. */
      limit?: number;
    }) => Promise<PluginUsageTurnPage>;
  };
  services: {
    /**
     * Register a resident service declared in `contributes.services`. Local
     * bookkeeping only — the host decides when `start` runs.
     */
    register: (service: PluginService) => void;
    /** Drops the registration, stopping the service first if it is running. */
    unregister: (id: string) => Promise<void>;
  };
  bus: {
    publish: (topic: string, payload?: unknown) => Promise<void>;
    /** Resolves to an unsubscribe function. */
    subscribe: (
      topic: string,
      handler: (message: PluginBusMessage) => void,
    ) => Promise<() => Promise<void>>;
  };
  clipboard: {
    readText: () => Promise<string>;
    writeText: (text: string) => Promise<void>;
    getHistory: () => Promise<ClipboardHistoryEntry[]>;
  };
  shell: {
    openExternal: (url: string) => Promise<void>;
  };
  browser: {
    /** Show the calling conversation's Browser without navigating or reloading. Requires browser.cdp. */
    reveal: () => Promise<void>;
    /** List only the trusted calling conversation's tabs, including unloaded metadata. Requires browser.cdp. */
    listTabs: () => Promise<BrowserTabInfo[]>;
    /** Bind an existing live tab without navigation, reload or changing the visible tab. */
    selectTab: (tabId: string) => Promise<BrowserState>;
    /** Session-owned bounded interactions; raw CDP permission/focus rules still apply. */
    automation: (input:
      | { action: "capabilities" }
      | { action: "hover"; uid: string }
      | { action: "mouse"; gesture: "move" | "click"; x: number; y: number }
      | { action: "mouse"; gesture: "drag"; x: number; y: number; toX: number; toY: number; steps?: number }
      | { action: "mouse"; gesture: "scroll"; x: number; y: number; deltaY: number; deltaX?: number }
      | { action: "press"; key: BrowserPressKey;
          shift?: boolean; ctrl?: boolean; alt?: boolean; meta?: boolean; repeat?: number }
      | { action: "download"; operation?: "start"; uid: string }
      | { action: "download"; operation: "status" | "cancel" | "wait"; downloadId: string; timeoutMs?: number }
      | { action: "wait"; selector?: string; text?: string; url?: string; state?: "visible" | "hidden"; timeoutMs?: number }
      | { action: "viewport"; width: number; height: number; deviceScaleFactor?: number; mobile?: boolean; touch?: boolean }
      | { action: "viewport"; reset: true }
    ) => Promise<unknown>;
    navigate: (input: { url?: string; path?: string }) => Promise<unknown>;
    action: (input: { action: "back" | "forward" | "reload" | "stop" }) => Promise<void>;
    setBounds: (hole: { x: number; y: number; width: number; height: number }) => Promise<unknown>;
    setVisible: (visible: boolean | { visible: boolean }) => Promise<void>;
    getState: () => Promise<unknown>;
    openExternal: () => Promise<void>;
    snapshot: () => Promise<{ tree: string; url: string; title: string }>;
    screenshot: (input?: { fullPage?: boolean }) => Promise<{
      mimeType: string;
      data: string;
      path?: string;
    }>;
    click: (input: { uid: string }) => Promise<void>;
    fill: (input: { uid: string; text: string }) => Promise<void>;
    evaluate: (input: { expression: string }) => Promise<unknown>;
    console: (input?: { limit?: number }) => Promise<{ messages: unknown[] }>;
    cdp: (input: { method: string; params?: unknown }) => Promise<unknown>;
  };
  net: {
    getCapabilities: () => Promise<PluginNetCapabilities>;
    fetch: (input: PluginNetFetchInput) => Promise<PluginNetFetchResult>;
    /**
     * Real-time bidirectional sockets (`net.websocket`). A connect is confined
     * to `manifest.net.domains` exactly like `fetch`, and the host closes every
     * socket the plugin still holds when it unloads.
     */
    websocket: {
      connect: (input: PluginWebSocketConnectInput) => Promise<{ socketId: string }>;
      send: (input: { socketId: string; data: string | Uint8Array }) => Promise<void>;
      close: (input: { socketId: string; code?: number; reason?: string }) => Promise<void>;
    };
  };
  events: {
    on: {
      <K extends keyof PluginObservedSessionEvents>(event: K, handler: (payload: PluginObservedSessionEvents[K]) => void): void;
      (event: "composer:suggestionRegenerate", handler: (payload: PluginComposerSuggestionRegenerate) => void): void;
      (event: "session:activated", handler: (payload: PluginActiveSession | null) => void): void;
      (event: "session:artifactsChanged", handler: (payload: import("./session-artifacts.js").PluginArtifactsChanged) => void): void;
      (event: string, handler: (...args: unknown[]) => void): void;
    };
    off: {
      <K extends keyof PluginObservedSessionEvents>(event: K, handler: (payload: PluginObservedSessionEvents[K]) => void): void;
      (event: "composer:suggestionRegenerate", handler: (payload: PluginComposerSuggestionRegenerate) => void): void;
      (event: "session:activated", handler: (payload: PluginActiveSession | null) => void): void;
      (event: "session:artifactsChanged", handler: (payload: import("./session-artifacts.js").PluginArtifactsChanged) => void): void;
      (event: string, handler: (...args: unknown[]) => void): void;
    };
  };
};

export type PluginModule = PluginContextCardHooks & {
  onLoad?: () => Promise<void> | void;
  onUnload?: () => Promise<void> | void;
  /** Process-only per-turn model context hook; requires agent.modelContext. */
  onModelContext?: PluginModelContextHook;
  /** Return replacement text for an explicitly invoked composer action. */
  onComposerTransform?: (input: PluginComposerTransformInput) => string | Promise<string>;
  /** Optional fixed-channel operations for an isolated plugin panel. */
  onPanelInvoke?: (channel: string, payload: unknown) => Promise<unknown> | unknown;
};

/** Upper bound on ExtensionAPI modules one plugin may contribute. */
export * from "./context-strategies.js";
/** Upper bound on system-wide accelerators one plugin may declare. */
export const MAX_GLOBAL_SHORTCUTS_PER_PLUGIN = 8;

export const PLUGIN_PERMISSIONS = [
  "ui.panel",
  "ui.view",
  "ui.contextCards",
  "ui.microphone",
  "ui.theme",
  "ui.settings",
  "ui.window.appearance",
  "ui.wallpaper",
  "clipboard.read",
  "clipboard.write",
  "notify",
  "fs.read",
  "fs.write",
  "fs.delete",
  "agent.tool.register",
  "agent.prompt.inject",
  "agent.complete",
  "agent.run",
  "agent.run.project",
  "agent.run.project.write",
  "agent.extension",
  "agent.expert",
  "agent.modelContext",
  "provider.register",
  "desktop.control",
  "models.list",
  "project.create",
  "projects.read",
  "session.read",
  "session.import",
  "composer.suggest",
  "composer.transform",
  "session.observe",
  "session.autoTitle",
  "session.artifacts.read",
  "session.artifacts.preview",
  "session.read.all",
  "session.read.history",
  "session.update.all",
  "session.delete.all",
  "session.read.own",
  "session.update.own",
  "session.delete.own",
  // Read-only usage facts (pi.usage.listTurns):
  // completed-turn counters and session titles, never message bodies.
  "usage.read",
  "net.fetch",
  "shell.openExternal",
  "mcp.server.local",
  "mcp.server.remote",
  "background.service",
  "bus.publish",
  "bus.subscribe",
  "browser.cdp",
  // Background device access. `ui.microphone` stays panel-scoped: these two are
  // what a service may use with no page open.
  "audio.capture.background",
  "audio.playback.background",
  "speech.adapter.register",
  "keyboard.globalShortcut",
  "net.websocket",
  "net.anyHost",
] as const;

/**
 * Process-only per-turn model context input (`agent.modelContext`).
 * Identifiers only: never messages, drafts, system prompts or project paths.
 */
export type PluginModelContextInput = {
  sessionId: string;
  turnId: string;
  projectId?: string;
  modelKey?: string;
};

export type PluginModelContextResult = { text: string };

/** Process hook contract; renderer plugin APIs are never available here. */
export type PluginModelContextHook = (
  input: PluginModelContextInput,
  context: { signal: AbortSignal },
) => PluginModelContextResult | void | Promise<PluginModelContextResult | void>;

export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number];

export function validateManifest(raw: unknown, options: {
  /** Trusted registry identity for loading an already admitted legacy plugin. */
  legacyRegisteredId?: string;
} = {}): {
  ok: boolean;
  manifest?: PluginManifest;
  error?: string;
  errorCode?: "manifest.invalid-id";
} {
  if (!raw || typeof raw !== "object") {
    return { ok: false, error: "manifest must be an object" };
  }
  const m = raw as Partial<PluginManifest>;
  if (typeof m.id !== "string" || !m.id) {
    return { ok: false, error: "manifest.id is required" };
  }
  if (options.legacyRegisteredId !== undefined && m.id !== options.legacyRegisteredId) {
    return { ok: false, error: "manifest.id does not match the registered plugin ID" };
  }
  if (typeof m.name !== "string" || !m.name) {
    return { ok: false, error: "manifest.name is required" };
  }
  if (typeof m.version !== "string" || !m.version) {
    return { ok: false, error: "manifest.version is required" };
  }
  if (typeof m.main !== "string" || !m.main) {
    return { ok: false, error: "manifest.main is required" };
  }
  const mainError = relativePathError(m.main, "manifest.main");
  if (mainError) return { ok: false, error: mainError };
  if (typeof m.schemaVersion !== "number") {
    return { ok: false, error: "manifest.schemaVersion is required" };
  }
  if (m.enabledByDefault !== undefined && typeof m.enabledByDefault !== "boolean") {
    return { ok: false, error: "manifest.enabledByDefault must be a boolean" };
  }
  const authorError = manifestAuthorError(m.author);
  if (authorError) return { ok: false, error: authorError };
  for (const field of ["homepage", "repository"] as const) {
    const value = (m as Record<string, unknown>)[field];
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      return { ok: false, error: `manifest.${field} must be a non-empty string` };
    }
  }
  const i18nError = manifestI18nError((m as Record<string, unknown>).i18n);
  if (i18nError) return { ok: false, error: i18nError };
  const ui = m.ui as
    | {
        title?: unknown;
        panel?: unknown;
        settingsView?: unknown;
        shape?: unknown;
        alwaysOnTop?: unknown;
        resizable?: unknown;
      }
    | null
    | undefined;
  if (ui !== undefined) {
    if (!ui || typeof ui !== "object" || Array.isArray(ui)) {
      return { ok: false, error: "manifest.ui must be an object" };
    }
    const titleError = localizedStringError(ui.title, "manifest.ui.title");
    if (titleError) return { ok: false, error: titleError };
    if (ui.panel !== undefined) {
      if (typeof ui.panel !== "string" || !ui.panel.trim()) {
        return { ok: false, error: "manifest.ui.panel must be a non-empty string" };
      }
      const panelError = relativePathError(ui.panel, "manifest.ui.panel");
      if (panelError) return { ok: false, error: panelError };
    }
    if (ui.settingsView !== undefined) {
      if (typeof ui.settingsView !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(ui.settingsView)) {
        return { ok: false, error: "manifest.ui.settingsView must be a valid view id" };
      }
      if (!(m.permissions ?? []).includes("ui.view")) return { ok: false, error: "manifest.ui.settingsView requires ui.view" };
      if (!Array.isArray(m.contributes?.views) || !m.contributes.views.some(view => view?.id === ui.settingsView)) {
        return { ok: false, error: "manifest.ui.settingsView must reference a contributed view" };
      }
    }
    if (ui.shape !== undefined && ui.shape !== "panel" && ui.shape !== "widget") {
      return { ok: false, error: "manifest.ui.shape must be \"panel\" or \"widget\"" };
    }
    for (const key of ["alwaysOnTop", "resizable"] as const) {
      const value = ui[key];
      if (value !== undefined && typeof value !== "boolean") {
        return { ok: false, error: `manifest.ui.${key} must be a boolean` };
      }
    }
  }
  const contributesError = validateContributions(m.contributes);
  if (
    !contributesError &&
    (m.contributes?.agentExtensions?.length ?? 0) > 0 &&
    !(m.permissions ?? []).includes("agent.extension")
  ) {
    return { ok: false, error: "contributes.agentExtensions requires the agent.extension permission" };
  }
  if (
    !contributesError &&
    (m.contributes?.providers?.length ?? 0) > 0 &&
    !(m.permissions ?? []).includes("provider.register")
  ) {
    return { ok: false, error: "contributes.providers requires the provider.register permission" };
  }
  if (
    !contributesError &&
    m.contributes?.windowAppearance !== undefined &&
    !(m.permissions ?? []).includes("ui.window.appearance")
  ) {
    return {
      ok: false,
      error: "contributes.windowAppearance requires the ui.window.appearance permission",
    };
  }
  if (
    !contributesError &&
    (m.contributes?.globalShortcuts?.length ?? 0) > 0 &&
    !(m.permissions ?? []).includes("keyboard.globalShortcut")
  ) {
    return {
      ok: false,
      error: "contributes.globalShortcuts requires the keyboard.globalShortcut permission",
    };
  }
  if (contributesError) {
    return { ok: false, error: contributesError };
  }
  if (
    m.contributes?.launcherTriggers?.length &&
    (!Array.isArray(m.permissions) || m.permissions.some(p => typeof p !== "string") ||
      !m.permissions.includes("ui.panel"))
  ) {
    return { ok: false, error: "contributes.launcherTriggers requires the ui.panel permission" };
  }
  if (
    m.contributes?.composerTransforms?.length &&
    (!Array.isArray(m.permissions) ||
      m.permissions.some(p => typeof p !== "string") ||
      !m.permissions.includes("composer.transform"))
  ) {
    return {
      ok: false,
      error: "contributes.composerTransforms requires the composer.transform permission",
    };
  }
  if (
    m.contributes?.contextCards?.length &&
    !(Array.isArray(m.permissions) && m.permissions.includes("ui.contextCards"))
  ) {
    return { ok: false, error: "contributes.contextCards requires the ui.contextCards permission" };
  }
  if (
    m.contributes?.modelContext !== undefined &&
    typeof m.contributes.modelContext !== "boolean"
  ) {
    return { ok: false, error: "contributes.modelContext must be a boolean" };
  }
  if (
    m.contributes?.modelContext === true &&
    !(Array.isArray(m.permissions) && m.permissions.includes("agent.modelContext"))
  ) {
    return {
      ok: false,
      error: "contributes.modelContext requires the agent.modelContext permission",
    };
  }
  const net = m.net as { domains?: unknown } | null | undefined;
  if (net !== undefined && (!net || typeof net !== "object" || Array.isArray(net))) {
    return { ok: false, error: "manifest.net must be an object" };
  }
  const domains = parseNetDomains(net?.domains);
  if (!domains.ok) {
    return { ok: false, error: `manifest.${domains.error}` };
  }
  if (m.contributes?.experts?.length) {
    if (!Array.isArray(m.permissions) || m.permissions.some(p => typeof p !== "string") ||
        !m.permissions.includes("agent.expert")) {
      return { ok: false, error: "contributes.experts requires the agent.expert permission" };
    }
    if (Array.isArray(m.contributes.experts) && m.contributes.experts.length && m.schemaVersion !== 1) {
      return { ok: false, error: "contributes.experts requires schemaVersion 1" };
    }
    const error = validateExpertNetwork(
      m.contributes.experts, domains.domains ?? [], m.permissions.includes("net.anyHost"),
    );
    if (error) return { ok: false, error };
  }
  const fs = parseFsPolicy((m as { fs?: unknown }).fs);
  if (!fs.ok) {
    return { ok: false, error: `manifest.${fs.error}` };
  }
  // A scope nobody can use is an authoring slip worth catching at install
  // rather than at the first silently-refused call.
  const granted = new Set(resolveFsAccess(m).permissions);
  for (const mode of PLUGIN_FS_MODES) {
    if (fs.policy?.[mode] && !granted.has(`fs.${mode}`)) {
      return {
        ok: false,
        error: `manifest.fs.${mode} needs the fs.${mode} permission`,
      };
    }
  }
  if (m.id !== options.legacyRegisteredId && !PLUGIN_ID_PATTERN.test(m.id)) {
    return {
      ok: false,
      errorCode: "manifest.invalid-id",
      error: "manifest.id must have at least two dot-separated ASCII letter, number, underscore or hyphen segments and must not start with a Windows device name",
    };
  }
  return { ok: true, manifest: m as PluginManifest };
}

/**
 * Structural checks for the contribution shapes the host activates. Paths are
 * only checked for shape here; existence is verified by the host.
 */
export function validateContributions(
  contributes: PluginManifest["contributes"],
): string | undefined {
  if (contributes === undefined) return undefined;
  if (typeof contributes !== "object" || contributes === null || Array.isArray(contributes)) {
    return "manifest.contributes must be an object";
  }

  if (contributes.sessionCollaborationSidebar !== undefined && contributes.sessionCollaborationSidebar !== true) {
    return "contributes.sessionCollaborationSidebar must be true when present";
  }
  if (contributes.modelContext !== undefined && typeof contributes.modelContext !== "boolean") {
    return "contributes.modelContext must be a boolean";
  }
  const settings = contributes.settings ?? [];
  const settingKeys = new Set<string>();
  const commands = contributes.commands ?? [];
  if (!Array.isArray(commands)) return "contributes.commands must be an array";
  const commandIds = new Set<string>();
  for (const command of commands) {
    if (!command || typeof command !== "object") {
      return "contributes.commands entries must be objects";
    }
    if (typeof command.id !== "string" || !command.id.trim()) {
      return "contributes.commands entries need an id";
    }
    if (typeof command.title !== "string" || !command.title.trim()) {
      return `command "${command.id}" requires a title`;
    }
    if (commandIds.has(command.id)) return `duplicate command id "${command.id}"`;
    commandIds.add(command.id);
  }
  const slotsError = validateUiSlots({ contributes });
  if (slotsError) return slotsError;
  const cardsError = validateContextCardDeclarations(contributes.contextCards);
  if (cardsError) return cardsError;
  const transformsError = validateComposerTransforms(contributes.composerTransforms);
  if (transformsError) return transformsError;
  const triggersError = validateLauncherTriggers(contributes.launcherTriggers);
  if (triggersError) return triggersError;
  const shortcuts = contributes.globalShortcuts ?? [];
  if (!Array.isArray(shortcuts)) return "contributes.globalShortcuts must be an array";
  if (shortcuts.length > MAX_GLOBAL_SHORTCUTS_PER_PLUGIN) {
    return `contributes.globalShortcuts is limited to ${MAX_GLOBAL_SHORTCUTS_PER_PLUGIN} entries`;
  }
  const shortcutIds = new Set<string>();
  for (const shortcut of shortcuts) {
    if (!shortcut || typeof shortcut !== "object") {
      return "contributes.globalShortcuts entries must be objects";
    }
    if (
      typeof shortcut.id !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(shortcut.id)
    ) {
      return "contributes.globalShortcuts entries need an id matching [a-zA-Z][a-zA-Z0-9._-]{0,63}";
    }
    if (shortcutIds.has(shortcut.id)) {
      return `duplicate global shortcut id "${shortcut.id}"`;
    }
    shortcutIds.add(shortcut.id);
    if (typeof shortcut.command !== "string" || !shortcut.command.trim()) {
      return `global shortcut "${shortcut.id}" requires a command`;
    }
    // A shortcut may only reach its own plugin's commands, so the command has
    // to exist here rather than be resolved later against the whole registry.
    if (!commandIds.has(shortcut.command)) {
      return `global shortcut "${shortcut.id}" references an undeclared command`;
    }
    if (shortcut.default !== undefined && !isValidShortcutShape(shortcut.default)) {
      return `global shortcut "${shortcut.id}" has an invalid default`;
    }
  }
  for (const setting of settings) {
    if (!setting || typeof setting !== "object") {
      return "contributes.settings entries must be objects";
    }
    if (
      typeof setting.key !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(setting.key)
    ) {
      return "contributes.settings key must match [a-zA-Z][a-zA-Z0-9._-]{0,63}";
    }
    if (settingKeys.has(setting.key)) {
      return `duplicate setting key "${setting.key}"`;
    }
    settingKeys.add(setting.key);
    if (typeof setting.title !== "string" || !setting.title.trim()) {
      return `setting "${setting.key}" requires a title`;
    }
    if (
      setting.type !== "string" &&
      setting.type !== "number" &&
      setting.type !== "boolean" &&
      setting.type !== "select" &&
      setting.type !== "json" &&
      setting.type !== "shortcut"
    ) {
      return `setting "${setting.key}" has an unsupported type`;
    }
    if (setting.secret === true) {
      return `setting "${setting.key}" cannot be secret in this release`;
    }
    if (setting.type === "shortcut") {
      if (setting.scope !== undefined && setting.scope !== "plugin") {
        return `setting "${setting.key}" only supports the plugin shortcut scope`;
      }
      if (typeof setting.command !== "string" || !setting.command.trim()) {
        return `shortcut setting "${setting.key}" requires a command`;
      }
      if (!commandIds.has(setting.command)) {
        return `shortcut setting "${setting.key}" references an undeclared command`;
      }
      if (setting.default !== undefined && !isValidShortcutShape(setting.default)) {
        return `shortcut setting "${setting.key}" has an invalid default`;
      }
    }
    if (setting.type === "select") {
      if (!Array.isArray(setting.enum) || setting.enum.length === 0) {
        return `select setting "${setting.key}" requires enum options`;
      }
      for (const option of setting.enum) {
        if (
          !option ||
          typeof option !== "object" ||
          typeof option.label !== "string" ||
          !["string", "number", "boolean"].includes(typeof option.value)
        ) {
          return `select setting "${setting.key}" has an invalid enum option`;
        }
      }
    }
  }

  for (const entry of contributes.skills ?? []) {
    const path = typeof entry === "string" ? entry : entry?.path;
    if (typeof path !== "string" || !path.trim()) {
      return "contributes.skills entries need a path";
    }
    const pathError = relativePathError(path, "contributes.skills path");
    if (pathError) return pathError;
  }

  const expertsError = validateExpertContributions(contributes.experts);
  if (expertsError) return expertsError;

  const agentError = validateAgentContributions(contributes.agentExtensions ?? [], contributes.contextStrategies, relativePathError);
  if (agentError) return agentError;

  const declaredProviders = contributes.providers ?? [];
  if (!Array.isArray(declaredProviders)) return "contributes.providers must be an array";
  if (declaredProviders.length > MAX_PLUGIN_PROVIDERS_PER_PLUGIN) {
    return `contributes.providers allows at most ${MAX_PLUGIN_PROVIDERS_PER_PLUGIN} entries`;
  }
  const providerIds = new Set<string>();
  for (const provider of declaredProviders) {
    if (!provider || typeof provider !== "object" || Array.isArray(provider)) {
      return "contributes.providers entries must be objects";
    }
    if (typeof provider.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(provider.id)) {
      return "provider declaration id is missing or invalid";
    }
    if (providerIds.has(provider.id)) {
      return `duplicate provider declaration id "${provider.id}"`;
    }
    providerIds.add(provider.id);
    if (typeof provider.name !== "string" || !provider.name.trim()) {
      return `provider "${provider.id}" requires a name`;
    }
    for (const [key, limit] of [["category", 128], ["description", 280]] as const) {
      const value = provider[key];
      if (value === undefined) continue;
      const field = `provider "${provider.id}" ${key}`;
      const error = localizedStringError(value, field);
      if (error) return error;
      const labels = typeof value === "string" ? [value] : [value.en, value["zh-CN"]];
      if (labels.some((label) => !label.trim() || label.length > limit)) {
        return `${field} must be 1..${limit} characters per locale`;
      }
    }
    if (
      provider.vendorKey !== undefined &&
      (typeof provider.vendorKey !== "string" || !provider.vendorKey.trim())
    ) {
      return `provider "${provider.id}" vendorKey must be a non-empty string`;
    }
    if (provider.baseUrl !== undefined) {
      if (typeof provider.baseUrl !== "string") {
        return `provider "${provider.id}" baseUrl must be a string`;
      }
      // Keep validation aligned with the Host: only HTTP(S) provider endpoints
      // may be declared.
      if (!(provider.baseUrl.startsWith("http://") || provider.baseUrl.startsWith("https://"))) {
        return `provider "${provider.id}" baseUrl must be an http(s) URL`;
      }
    }
    if (provider.apiStyle !== undefined) {
      if (typeof provider.apiStyle !== "string") {
        return `provider "${provider.id}" apiStyle must be a string`;
      }
      if (!(PLUGIN_PROVIDER_API_STYLES as readonly string[]).includes(provider.apiStyle)) {
        return `provider "${provider.id}" has unsupported apiStyle ${provider.apiStyle}`;
      }
    }
    if (provider.authKind !== undefined) {
      if (typeof provider.authKind !== "string") {
        return `provider "${provider.id}" authKind must be a string`;
      }
      if (!(PLUGIN_PROVIDER_AUTH_KINDS as readonly string[]).includes(provider.authKind)) {
        return `provider "${provider.id}" has unsupported authKind ${provider.authKind}`;
      }
    }
    // A Host-owned plugin login flow does not exist yet, so a declaration that
    // asks for one is refused rather than turned into a row nobody can sign in
    // to.
    if ((provider as { oauth?: unknown }).oauth !== undefined) {
      return `provider "${provider.id}" declares oauth; plugin OAuth providers are not supported in this release`;
    }
    if (!Array.isArray(provider.models)) {
      return `provider "${provider.id}" requires models`;
    }
    if (provider.models.length > MAX_PLUGIN_PROVIDER_MODELS) {
      return `provider "${provider.id}" declares at most ${MAX_PLUGIN_PROVIDER_MODELS} models`;
    }
    if (provider.models.length === 0) {
      if ((provider.authKind ?? "api_key") !== "api_key") {
        return `provider "${provider.id}" empty models requires api_key authKind`;
      }
      if (typeof provider.baseUrl !== "string" || !provider.baseUrl.trim()) {
        return `provider "${provider.id}" empty models requires baseUrl`;
      }
      try {
        const endpoint = new URL(provider.baseUrl);
        if (!endpoint.hostname || !["http:", "https:"].includes(endpoint.protocol)) {
          return `provider "${provider.id}" empty models requires a valid http(s) baseUrl`;
        }
      } catch {
        return `provider "${provider.id}" empty models requires a valid http(s) baseUrl`;
      }
    }
    const modelIds = new Set<string>();
    for (const model of provider.models) {
      if (!model || typeof model !== "object" || Array.isArray(model)) {
        return `provider "${provider.id}" model entries must be objects`;
      }
      const modelId = typeof model.id === "string" ? model.id.trim() : "";
      if (!modelId || modelId.length > 256) {
        return `provider "${provider.id}" has a model without a valid id`;
      }
      if (modelIds.has(modelId)) {
        return `provider "${provider.id}" declares model ${modelId} twice`;
      }
      modelIds.add(modelId);
      if (model.name !== undefined && (typeof model.name !== "string" || !model.name.trim())) {
        return `provider "${provider.id}" model ${modelId} name must be a non-empty string`;
      }
      for (const field of ["contextWindow", "maxTokens"] as const) {
        const value = model[field];
        if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
          return `provider "${provider.id}" model ${modelId} ${field} must be a positive integer`;
        }
      }
      if (model.supportsImages !== undefined && typeof model.supportsImages !== "boolean") {
        return `provider "${provider.id}" model ${modelId} supportsImages must be a boolean`;
      }
      if (model.thinkingLevels !== undefined && (!Array.isArray(model.thinkingLevels) ||
        model.thinkingLevels.some((level: unknown) => typeof level !== "string"))) {
        return `provider "${provider.id}" model ${modelId} thinkingLevels must be an array of strings`;
      }
      if (model.defaultThinkingLevel !== undefined && typeof model.defaultThinkingLevel !== "string") {
        return `provider "${provider.id}" model ${modelId} defaultThinkingLevel must be a string`;
      }
      for (const key of ["supportsReasoningEffort", "allowEmptyThinkingSignature"] as const) {
        if (model[key] !== undefined && typeof model[key] !== "boolean") {
          return `provider "${provider.id}" model ${modelId} ${key} must be a boolean`;
        }
      }
    }
  }

  const themeIds = new Set<string>();
  for (const theme of contributes.themes ?? []) {
    if (!theme || typeof theme !== "object") return "contributes.themes entries must be objects";
    if (typeof theme.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(theme.id)) {
      return "contributes.themes id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}";
    }
    if (themeIds.has(theme.id)) return `duplicate theme id "${theme.id}"`;
    themeIds.add(theme.id);
    if (typeof theme.path !== "string" || !theme.path.endsWith(".css")) {
      return `theme "${theme.id}" path must be a .css file`;
    }
    const pathError = relativePathError(theme.path, `theme "${theme.id}" path`);
    if (pathError) return pathError;
    if (theme.base !== undefined && theme.base !== "light" && theme.base !== "dark") {
      return `theme "${theme.id}" base must be "light" or "dark"`;
    }
    if (theme.assets !== undefined) {
      if (!Array.isArray(theme.assets)) {
        return `theme "${theme.id}" assets must be an array`;
      }
      const assetPaths = new Set<string>();
      for (const asset of theme.assets) {
        if (typeof asset !== "string" || !isThemeAssetPath(asset)) {
          return `theme "${theme.id}" asset must be a package-relative or absolute ${THEME_ASSET_EXTENSIONS.join(
            "/",
          )} path`;
        }
        // `bg.png` and `./bg.png` are one asset, so compare the normalized form.
        const normalized = normalizeThemeAssetPath(asset);
        if (assetPaths.has(normalized)) {
          return `theme "${theme.id}" declares "${asset}" twice`;
        }
        assetPaths.add(normalized);
      }
    }
    if (theme.variables !== undefined) {
      if (!Array.isArray(theme.variables)) return `theme "${theme.id}" variables must be an array`;
      const variables = new Set<string>();
      for (const variable of theme.variables) {
        if (!validatePluginThemeVariableDeclaration(variable)) {
          return `theme "${theme.id}" has an invalid variable declaration`;
        }
        if (variables.has(variable.name)) return `theme "${theme.id}" declares variable "${variable.name}" twice`;
        variables.add(variable.name);
      }
    }
  }

  const scenicThemes = contributes.scenicThemes;
  if (scenicThemes !== undefined) {
    if (!scenicThemes || typeof scenicThemes !== "object" || Array.isArray(scenicThemes)) return "contributes.scenicThemes must be an object";
    if (typeof scenicThemes.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(scenicThemes.id)) return "contributes.scenicThemes id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}";
    const localized = (value: unknown) => Boolean(value && typeof value === "object" && typeof (value as PluginLocalizedString).en === "string" && typeof (value as PluginLocalizedString)["zh-CN"] === "string");
    if (!localized(scenicThemes.label)) return "contributes.scenicThemes requires a localized label";
    if (!localized(scenicThemes.description)) return "contributes.scenicThemes requires a localized description";
    if (scenicThemes.keywords !== undefined && (!Array.isArray(scenicThemes.keywords) || !scenicThemes.keywords.every(localized))) return "contributes.scenicThemes keywords must be localized";
    if (scenicThemes.icon !== "palette") return "contributes.scenicThemes has an unsupported icon";
    if (!Array.isArray(scenicThemes.themes) || scenicThemes.themes.length < 1 || scenicThemes.themes.length > 12) return "contributes.scenicThemes themes must contain 1 to 12 cards";
    const themeIds = new Set<string>();
    for (const card of scenicThemes.themes) {
      if (!card || typeof card !== "object") return "contributes.scenicThemes theme cards must be objects";
      if (typeof card.themeId !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(card.themeId)) return "contributes.scenicThemes card themeId must be valid";
      if (themeIds.has(card.themeId)) return `contributes.scenicThemes duplicates themeId "${card.themeId}"`;
      themeIds.add(card.themeId);
      if (!localized(card.label)) return "contributes.scenicThemes card requires a localized label";
      if (!localized(card.description)) return "contributes.scenicThemes card requires a localized description";
      if (typeof card.previewAsset !== "string" || !isThemeAssetPath(card.previewAsset)) return "contributes.scenicThemes card previewAsset must be an image path";
    }
  }

  const windowAppearance = contributes.windowAppearance;
  if (windowAppearance !== undefined) {
    if (
      typeof windowAppearance !== "object" ||
      windowAppearance === null ||
      Array.isArray(windowAppearance)
    ) {
      return "contributes.windowAppearance must be an object";
    }
    const backgroundColor = windowAppearance.backgroundColor;
    if (backgroundColor !== undefined) {
      if (
        typeof backgroundColor !== "object" ||
        backgroundColor === null ||
        Array.isArray(backgroundColor)
      ) {
        return "contributes.windowAppearance.backgroundColor must be an object";
      }
      for (const key of ["light", "dark"] as const) {
        const value = backgroundColor[key];
        if (value === undefined) continue;
        if (typeof value !== "string" || !WINDOW_BACKGROUND_COLOR_PATTERN.test(value)) {
          return `contributes.windowAppearance.backgroundColor.${key} must be #rrggbb or #rrggbbaa`;
        }
      }
    }
  }

  const viewIds = new Set<string>();
  for (const view of contributes.views ?? []) {
    if (!view || typeof view !== "object") return "contributes.views entries must be objects";
    if (typeof view.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(view.id)) {
      return "contributes.views id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}";
    }
    if (viewIds.has(view.id)) return `duplicate view id "${view.id}"`;
    viewIds.add(view.id);
    if (view.title === undefined) return `view "${view.id}" requires a title`;
    const titleError = localizedStringError(view.title, `view "${view.id}" title`);
    if (titleError) return titleError;
    if (typeof view.title === "string" && !view.title.trim()) {
      return `view "${view.id}" requires a title`;
    }
    if (typeof view.entry !== "string" || !view.entry.trim()) {
      return `view "${view.id}" requires an entry`;
    }
    const entryError = relativePathError(view.entry, `view "${view.id}" entry`);
    if (entryError) return entryError;
    if (view.order !== undefined && !Number.isFinite(view.order)) {
      return `view "${view.id}" order must be a number`;
    }
    if (view.acceptsTranscriptSelection !== undefined && typeof view.acceptsTranscriptSelection !== "boolean") {
      return `view "${view.id}" acceptsTranscriptSelection must be a boolean`;
    }
    if (view.placement !== undefined && !PLUGIN_VIEW_PLACEMENTS.includes(view.placement)) {
      return `view "${view.id}" placement must be one of: ${PLUGIN_VIEW_PLACEMENTS.join(", ")}`;
    }
    if (view.placement === "sidebar" && view.acceptsTranscriptSelection === true) {
      return `view "${view.id}" cannot accept transcript selection in the sidebar`;
    }
    if (view.scope !== undefined && !PLUGIN_VIEW_SCOPES.includes(view.scope)) {
      return `view "${view.id}" scope must be one of: ${PLUGIN_VIEW_SCOPES.join(", ")}`;
    }
    if (view.layout !== undefined && !["focus", "wideSplit", "split"].includes(view.layout)) {
      return `view "${view.id}" layout must be focus, wideSplit, or split`;
    }
    if (view.sidebarEntry !== undefined && typeof view.sidebarEntry !== "boolean") {
      return `view "${view.id}" sidebarEntry must be a boolean`;
    }
    if (view.placement === "sidebar" && (view.layout !== undefined || view.sidebarEntry !== undefined)) {
      return `view "${view.id}" layout and sidebarEntry require workPanel placement`;
    }
    if (view.dockTarget !== undefined && (view.placement !== "sidebar" || typeof view.dockTarget !== "string" ||
        !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(view.dockTarget) || view.dockTarget === view.id)) {
      return `view "${view.id}" dockTarget must name another plugin-local work panel view from a sidebar page`;
    }
    // `icon` is intentionally unchecked: an unknown token degrades to a letter
    // tile, so rejecting one would break a plugin over a cosmetic detail.
  }

  const sessionSourceIds = new Set<string>();
  for (const source of contributes.sessionSources ?? []) {
    if (!source || typeof source !== "object") {
      return "contributes.sessionSources entries must be objects";
    }
    if (
      typeof source.id !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(source.id)
    ) {
      return "session source id must match [a-zA-Z][a-zA-Z0-9._-]{0,63}";
    }
    if (sessionSourceIds.has(source.id)) {
      return `duplicate session source id "${source.id}"`;
    }
    sessionSourceIds.add(source.id);
    const labelError = localizedStringError(source.label, `session source "${source.id}" label`);
    if (labelError) return labelError;
    if (typeof source.label === "string" && !source.label.trim()) {
      return `session source "${source.id}" label must not be empty`;
    }
  }

  const serverIds = new Set<string>();
  for (const server of contributes.mcpServers ?? []) {
    const result = validateMcpServer(server);
    if (!result.ok) return result.error;
    if (serverIds.has(result.server.id)) return `duplicate mcp server id "${result.server.id}"`;
    serverIds.add(result.server.id);
  }

  const serviceIds = new Set<string>();
  for (const service of contributes.services ?? []) {
    if (!service || typeof service !== "object") {
      return "contributes.services entries must be objects";
    }
    if (typeof service.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(service.id)) {
      return "contributes.services id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}";
    }
    if (serviceIds.has(service.id)) return `duplicate service id "${service.id}"`;
    serviceIds.add(service.id);
  }

  const bus = contributes.bus;
  if (bus !== undefined) {
    if (typeof bus !== "object" || bus === null || Array.isArray(bus)) {
      return "contributes.bus must be an object";
    }
    for (const topic of bus.publish ?? []) {
      if (typeof topic !== "string" || !isValidBusTopic(topic)) {
        return `contributes.bus.publish topic "${String(topic)}" is not a valid topic`;
      }
    }
    for (const pattern of bus.subscribe ?? []) {
      if (typeof pattern !== "string" || !isValidBusTopicPattern(pattern)) {
        return `contributes.bus.subscribe pattern "${String(pattern)}" is not valid`;
      }
    }
  }

  return undefined;
}

function isValidShortcutShape(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const parts = value.split("+").filter(Boolean);
  if (parts.length < 2 && !/^F(?:[1-9]|1[0-2])$/i.test(value)) return false;
  const key = parts.at(-1) ?? "";
  if (!/^(?:[a-z]|[0-9]|F(?:[1-9]|1[0-2]))$/i.test(key) &&
      !/^(?:Enter|Space|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right)|Comma|Period|Equal|Minus|Slash|Backslash|Semicolon|Quote|Bracket(?:Left|Right)|Backquote)$/.test(key)) {
    return false;
  }
  return parts.slice(0, -1).every((part) => ["Mod", "Ctrl", "Alt", "Shift"].includes(part));
}

/**
 * Shape check for a label that may be plain or localized. A localized label
 * must carry both shipped locales: a half-translated title would silently fall
 * back at runtime and read as a plugin bug rather than a manifest one.
 */
function localizedStringError(value: unknown, field: string): string | undefined {
  if (value === undefined || typeof value === "string") return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return `${field} must be a string or { en, "zh-CN" }`;
  }
  const localized = value as Record<string, unknown>;
  for (const locale of ["en", "zh-CN"] as const) {
    const entry = localized[locale];
    if (typeof entry !== "string" || !entry.trim()) {
      return `${field}.${locale} is required for localized titles`;
    }
  }
  return undefined;
}

function manifestAuthorError(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    return value.trim() ? undefined : "manifest.author must not be empty";
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return "manifest.author must be a string or { name, email?, url? }";
  }
  const author = value as Record<string, unknown>;
  if (typeof author.name !== "string" || !author.name.trim()) {
    return "manifest.author.name is required";
  }
  for (const field of ["email", "url"] as const) {
    if (author[field] !== undefined && typeof author[field] !== "string") {
      return `manifest.author.${field} must be a string`;
    }
  }
  return undefined;
}

/**
 * `manifest.i18n` is display metadata: locale id → the strings that locale
 * shows. Shape errors are refused because a malformed block would silently
 * leave the shell on the author's own language with no way to tell why; a
 * locale or field a plugin does not translate is fine and falls back.
 */
function manifestI18nError(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return "manifest.i18n must be an object of locale → { name?, description?, safetyNotes? }";
  }
  for (const [locale, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return `manifest.i18n.${locale} must be an object`;
    }
    for (const field of ["name", "description", "safetyNotes"] as const) {
      const text = (entry as Record<string, unknown>)[field];
      if (text !== undefined && typeof text !== "string") {
        return `manifest.i18n.${locale}.${field} must be a string`;
      }
    }
  }
  return undefined;
}
function relativePathError(value: string, field: string): string | undefined {
  if (/^[a-zA-Z]:[\\/]/.test(value) || value.startsWith("/") || value.startsWith("\\")) {
    return `${field} must not be an absolute path`;
  }
  if (value.split(/[\\/]/).includes("..")) {
    return `${field} must not contain ".."`;
  }
  return undefined;
}

/** Forced tool name prefix for plugin tools exposed to the agent. */
export function pluginToolName(pluginId: string, toolName: string): string {
  const safePlugin = pluginId.replace(/[^a-zA-Z0-9_]/g, "_");
  const safeTool = toolName.replace(/[^a-zA-Z0-9_]/g, "_");
  return `plugin_${safePlugin}_${safeTool}`;
}

/** Local tool key for a tool discovered on a plugin-declared MCP server. */
export function pluginMcpToolKey(serverId: string, toolName: string): string {
  return `${serverId}_${toolName}`;
}

/**
 * Forced tool name prefix for a tool on an MCP server the user configured
 * themselves. `mcp_` rather than `plugin_` keeps the two provenances legible in
 * the timeline and in audit records: one came from installed code, the other
 * from a command the user typed.
 */
export function userMcpToolName(serverId: string, toolName: string): string {
  const safeServer = serverId.replace(/[^a-zA-Z0-9_]/g, "_");
  const safeTool = toolName.replace(/[^a-zA-Z0-9_]/g, "_");
  return `mcp_${safeServer}_${safeTool}`;
}

/** Stable, globally unique id for a skill contributed by a plugin. */
export function pluginSkillId(pluginId: string, skillId: string): string {
  return `${pluginId}/${skillId}`;
}

/** Stable, globally unique id for a theme contributed by a plugin. */
export function pluginThemeId(pluginId: string, themeId: string): string {
  return `plugin:${pluginId}:${themeId}`;
}

export { validateUiSlots, type PluginUiSlot };
export type * from "./session-history.js";
export type * from "./session-artifacts.js";
export type { PluginComposerTransformContrib, PluginComposerTransformInput };
export * from "./context-cards.js";
export type {
  LauncherPayload,
  PluginLauncherTriggerContrib,
  PluginPanelLauncherApi,
} from "./launcher-triggers.js";
export {
  parseSkillFrontmatter,
  skillIdFromPath,
  type ParsedSkillDoc,
} from "./skills.js";
export {
  decodeCssEscapes,
  findThemeCssUrlReferences,
  isExternalThemeAssetPath,
  isThemeAssetPath,
  maskNonCodeCss,
  normalizeThemeAssetPath,
  sanitizeThemeCss,
  themeAssetUrl,
  THEME_ASSET_EXTENSIONS,
  THEME_ASSET_MAX_BYTES,
  THEME_ASSET_SCHEME,
  THEME_CSS_MAX_BYTES,
  type ThemeCssAssetResolver,
  type ThemeCssResult,
  type ThemeCssUrlReference,
} from "./theme-css.js";
export {
  formatPluginThemeVariables,
  isPluginThemeVariableName,
  normalizePluginThemeVariableValues,
  validatePluginThemeVariableDeclaration,
  validatePluginThemeVariables,
  type PluginThemeVariableContrib,
  type PluginThemeVariableValues,
} from "./theme-variables.js";
export {
  busTopicAllowed,
  isValidBusTopic,
  isValidBusTopicPattern,
  matchesBusTopic,
  BUS_TOPIC_MAX_LENGTH,
  BUS_TOPIC_MAX_SEGMENTS,
} from "./bus-topics.js";
export {
  isLoopbackHost,
  resolveMcpRefs,
  validateMcpServer,
  MCP_ENV_KEY,
  MCP_HEADER_KEY,
  MCP_SERVER_ID,
  type McpRefResolution,
  type McpValidationResult,
} from "./mcp-config.js";
export {
  isLocalNetDomain,
  isMetadataNetHost,
  isNetHostAllowed,
  isNetHostAllowedWithGrant,
  isNetUrlAllowed,
  isNetUrlAllowedWithGrant,
  isNetSocketUrlAllowed,
  isNetSocketUrlAllowedWithGrant,
  parseNetDomains,
  type PluginNetDomain,
  type PluginNetEgressGrant,
} from "./net-policy.js";
export {
  fsGlobIgnoresCase,
  isDeniedFsPath,
  isFsPathInScope,
  isWholeTreePattern,
  matchFsGlob,
  normalizeFsPath,
  parseFsPolicy,
  resolveFsAccess,
  FS_DENY_DIR_SEGMENTS,
  FS_DENY_FILE_PATTERNS,
  LEGACY_FS_PERMISSIONS,
  PLUGIN_FS_LIST_MAX_ENTRIES,
  PLUGIN_FS_MODES,
  type MatchFsGlobOptions,
  type PluginFsMode,
  type PluginFsPolicy,
  type PluginFsRoot,
  type PluginFsRule,
  type ResolvedFsAccess,
} from "./fs-policy.js";
