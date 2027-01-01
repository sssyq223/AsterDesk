import type { PluginMcpServerContrib } from "./index.js";

/** Supported orthogonal base execution modes a Session Expert may allow or prefer. */
export const EXPERT_BASE_MODES = ["agent", "ptc"] as const;

/** Base execution mode union (`"agent"` or `"ptc"`). */
export type ExpertBaseMode = (typeof EXPERT_BASE_MODES)[number];

/** Commit surfaces where an Expert's `beforeTurnFinish` check hook may execute. */
export const EXPERT_CHECK_SURFACES = [
  "delivery",
  "planDraft",
  "goalStage",
] as const;

/** Union of supported `beforeTurnFinish` interception surfaces. */
export type ExpertCheckSurface = (typeof EXPERT_CHECK_SURFACES)[number];

/** Allowed format for a Session Expert contribution `id` within a plugin. */
export const EXPERT_ID_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;

/** Allowed format for a Session Expert version key inside `versions`. */
export const EXPERT_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Allowed format for Expert-scoped identifiers (private tools, subagent roles, check IDs, role keys). */
export const EXPERT_IDENTIFIER_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

/**
 * Explicit private capability grant scoped to a single role (`"main"` or a
 * declared local subagent name). Capabilities not granted to a role are hidden
 * from that role at both discovery and invocation time.
 */
export type PluginExpertRoleGrant = {
  /** Private tool names (declared in `privateTools`) visible to this role. */
  tools?: string[];
  /** Private MCP server IDs (declared in `privateMcpServers`) visible to this role. */
  mcp?: string[];
  /** Private skill relative paths (declared in `skills`) visible to this role. */
  skills?: string[];
};

/**
 * Local subagent role declared exclusively inside an Expert version.
 * Local subagents receive only the builtin tools and explicit private grants
 * configured for their role.
 */
export type PluginExpertSubagentContrib = {
  /** Role identifier matching `EXPERT_IDENTIFIER_PATTERN` (cannot be `"main"`). */
  name: string;
  /** Concise description used by the parent agent when deciding whether to delegate. */
  description: string;
  /** Optional inline system prompt for the delegated subagent. */
  prompt?: string;
  /** Optional plugin-relative path to a markdown/text prompt file for the subagent. */
  promptFile?: string;
  /** Optional allowlist of built-in host tools exposed to this subagent. */
  builtinTools?: string[];
  /** Optional inline private tool grants merged with `roles[name].tools`. */
  tools?: string[];
  /** Optional inline private MCP server grants merged with `roles[name].mcp`. */
  mcp?: string[];
  /** Optional inline private skill grants merged with `roles[name].skills`. */
  skills?: string[];
  /** Optional preferred model key or alias for this subagent. */
  model?: string;
  /** Optional preferred reasoning/thinking level for this subagent. */
  thinkingLevel?: string;
};

/**
 * Private agent tool scoped strictly to this Expert version and exposed only to
 * roles granted access to it.
 */
export type PluginExpertPrivateToolContrib = {
  /** Tool identifier matching `EXPERT_IDENTIFIER_PATTERN`, unique after wire normalization. */
  name: string;
  /** Human- and model-readable explanation of what the tool does. */
  description: string;
  /** Risk classification influencing host approval policy (defaults to `"medium"`). */
  risk?: "low" | "medium" | "high";
  /** Action enum values permitted while a Plan or Goal task is active. */
  planSafeActions?: string[];
  /** JSON Schema object describing the tool's expected arguments. */
  schema?: Record<string, unknown>;
};

/**
 * Private MCP server scoped strictly to this Expert version.
 * Shape aligns with top-level `PluginMcpServerContrib` and is validated with `validateMcpServer`.
 */
export type PluginExpertPrivateMcpContrib = PluginMcpServerContrib;

/**
 * Pre-completion check registration for a local primary with a JavaScript entry.
 * Plan/Goal admit commit checks without granting private resources or local roles.
 * Checks supplement, and never replace, host approval and completion auditing.
 */
export type PluginExpertCheckContrib = {
  /** Check identifier matching `EXPERT_IDENTIFIER_PATTERN`, unique within this version. */
  id: string;
  /** Non-empty list of commit surfaces where this check runs. */
  appliesTo: ExpertCheckSurface[];
  /** When `true` (default), check execution errors block completion instead of failing open. */
  required?: boolean;
  /** Optional per-invocation check timeout in milliseconds (host clamps to safe upper bound). */
  timeoutMs?: number;
};

/**
 * Single immutable or smoothly-upgradable version definition of a Session Expert.
 */
export type PluginExpertVersionContrib = {
  /** Optional plugin-relative JS/MJS module path. */
  entry?: string;
  /** Optional inline system prompt appended for sessions bound to this Expert version. */
  prompt?: string;
  /** Optional plugin-relative prompt file appended for sessions bound to this Expert version. */
  promptFile?: string;
  /** Allowed and preferred orthogonal base modes (`"agent"`, `"ptc"`). */
  baseModes?: {
    /** Non-empty subset of `EXPERT_BASE_MODES` allowed for this Expert version. */
    allowed?: ExpertBaseMode[];
    /** Preferred base mode (must be included in `allowed`). */
    preferred?: ExpertBaseMode;
  };
  /** Subagent delegation policy and Expert-local subagent role declarations. */
  subagents?: {
    /** Whether global/workspace subagents remain visible alongside local roles (defaults to `true`). */
    inheritGlobal?: boolean;
    /** Expert-private subagent roles scoped to this version. */
    local?: PluginExpertSubagentContrib[];
  };
  /** Plugin-relative paths to private skill documents scoped to this Expert version. */
  skills?: string[];
  /** Private tools implemented by `entry` and scoped to this Expert version. */
  privateTools?: PluginExpertPrivateToolContrib[];
  /** Private MCP servers started on demand and scoped to this Expert version. */
  privateMcpServers?: PluginExpertPrivateMcpContrib[];
  /**
   * Explicit per-role grants for `"main"` and each named local subagent.
   * All three private capability families (`privateTools`, `privateMcpServers`,
   * `skills`) are granted explicitly by role declaration.
   */
  roles?: Record<string, PluginExpertRoleGrant>;
  /** Ordered list of pre-completion checks evaluated before committing outputs. */
  checks?: PluginExpertCheckContrib[];
};

/**
 * Top-level Session Expert declaration in `manifest.contributes.experts`.
 * Requires the `"agent.expert"` permission in `manifest.permissions`.
 */
export type PluginExpertContrib = {
  /** Stable identifier within this plugin (`^[a-z][a-z0-9._-]{0,63}$`). */
  id: string;
  /** Human-readable display label shown in the New Task Draft picker. */
  label: string;
  /** Optional short description explaining when to summon this Expert. */
  description?: string;
  /**
   * Optional relative path inside the plugin package to an Expert avatar image
   * (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, or `.svg`, <= 256 KiB).
   * Remote URLs and parent-directory traversal are rejected; omitted or failed
   * avatars fall back gracefully to the Expert's monogram.
   */
  avatar?: string;
  /** Latest version offered to new sessions (must exist as an own key in `versions`). */
  latest: string;
  /** Coexisting version definitions keyed by version. */
  versions: Record<string, PluginExpertVersionContrib>;
};

/** Maximum number of Experts a single plugin manifest may contribute. */
export const MAX_EXPERTS_PER_PLUGIN = 16;

/** Maximum number of coexisting versions a single Expert may declare. */
export const MAX_VERSIONS_PER_EXPERT = 16;

/** Maximum number of private tools an Expert version may declare. */
export const MAX_PRIVATE_TOOLS_PER_EXPERT_VERSION = 32;

/** Maximum number of private MCP servers an Expert version may declare. */
export const MAX_PRIVATE_MCP_PER_EXPERT_VERSION = 8;

/** Maximum number of `beforeTurnFinish` checks an Expert version may declare. */
export const MAX_CHECKS_PER_EXPERT_VERSION = 16;

/** Maximum number of local subagent roles an Expert version may declare. */
export const MAX_SUBAGENTS_PER_EXPERT_VERSION = 16;

/** Maximum file size in bytes (256 KiB) allowed for a packaged Expert avatar image. */
export const EXPERT_AVATAR_MAX_BYTES = 256 * 1024;

/** Supported file extensions for packaged Expert avatar images. */
export const EXPERT_AVATAR_EXTENSION_PATTERN = /\.(png|jpe?g|webp|gif|svg)$/i;

/** Maximum file size for each Expert prompt, subagent prompt, or private skill. */
export const EXPERT_PROMPT_MAX_BYTES = 256 * 1024;

/** Plain finite JSON data; prototype-related property names are reserved. */
export type PluginExpertJson = null | boolean | number | string | PluginExpertJson[] | PluginExpertJsonObject;
export type PluginExpertJsonObject = { [key: string]: PluginExpertJson };

export type PluginExpertBinding = Readonly<{
  pluginId: string;
  expertId: string;
  boundVersion: string;
}>;

/** The process owns one session; no method accepts a session or binding override. */
export type PluginExpertState = Readonly<{
  /** A detached snapshot, or null for an absent key. */
  get(key: string): Promise<PluginExpertJson>;
  /** Immediate, acknowledged replacement. Invalidates any auto proxy for this key. */
  set(key: string, value: PluginExpertJson): Promise<void>;
  /** Immediate, acknowledged removal. Invalidates any auto proxy for this key. */
  delete(key: string): Promise<void>;
  /** Read a UTF-8 logical state file, or undefined when absent. Not a workspace path. */
  readFile(name: string): Promise<string | undefined>;
  /** Acknowledged replacement in the bound session's logical file store. */
  writeFile(name: string, content: string): Promise<void>;
  /** Acknowledged removal; absent files are a no-op. */
  deleteFile(name: string): Promise<void>;
  /** Sorted persisted keys plus pending auto edits, excluding untouched defaults. */
  list(): Promise<string[]>;
  /** Reuse a tracked object. A missing/null key uses the default without writing until mutated.
   * Nested edits are batched every 200 ms. Existing data must match the caller's expected shape. */
  auto<T extends PluginExpertJsonObject>(key: string, defaultValue: T): Promise<T>;
  /** Wait for writes. A failed background write rejects the next flush; flush again to retry. */
  flush(): Promise<void>;
}>;

export type PluginExpertContext = Readonly<{
  sessionId: string;
  binding: PluginExpertBinding;
  pluginId: string;
  expertId: string;
  version: string;
  signal?: AbortSignal;
  /** Available only with standing read access in the bound local project. */
  workspacePath?: string;
  /** Read up to 1 MiB of scoped UTF-8 text. Missing files return undefined. */
  readWorkspaceFile?(relativePath: string): Promise<string | undefined>;
  state: PluginExpertState;
}>;

export type PluginExpertTool = (args: PluginExpertJsonObject, ctx: PluginExpertContext) => unknown | Promise<unknown>;

/** Default export or equivalent named exports of a session expert entry module. */
export type PluginExpertModule = {
  checks?: Record<string, ExpertBeforeTurnFinishHandler>;
  onActivate?(ctx: PluginExpertContext): void | Promise<void>;
  onDeactivate?(ctx: PluginExpertContext): void | Promise<void>;
  tools?: Record<string, PluginExpertTool>;
};

export type ExpertModule = PluginExpertModule;
export type ExpertPrivateToolHandler = PluginExpertTool;
export type ExpertRuntimeContext = PluginExpertContext;
export type ExpertSessionStateApi = PluginExpertState;

/** Preserve the module and its inferred handler names without runtime registration. */
export function defineExpert<T extends ExpertModule>(expert: T): T {
  return expert;
}

export type ExpertConfirmationAction = {
  id: string;
  label: string;
  variant?: "primary" | "secondary" | "danger";
  allowNote?: boolean;
};
export type ExpertConfirmationSpec = {
  title: string;
  summary: string;
  previewFilePath?: string;
  actions: ExpertConfirmationAction[];
};
export type ExpertConfirmationReply = { confirmationId: string; actionId: string; note?: string };
export type ExpertBeforeTurnFinishDecision =
  | { action: "accept"; summary?: string; evidence?: string }
  | { action: "revise"; message: string; reason?: string; evidence?: string }
  | { action: "blocked"; reason: string; details?: string }
  | { action: "requestConfirmation"; confirmation: ExpertConfirmationSpec };
export type ExpertCheckAttemptSummary = {
  attempt: number;
  checkId: string;
  action: ExpertBeforeTurnFinishDecision["action"];
  reason?: string;
  evidence?: string;
  timestamp: number;
};
export type ExpertBeforeTurnFinishContext = {
  sessionId: string;
  turnId: string;
  surface: ExpertCheckSurface;
  checkId: string;
  revisionCount: number;
  history: ExpertCheckAttemptSummary[];
  candidate: {
    assistantText: string;
    candidateDigest: string;
    /** Exact pending SubmitPlan/SubmitGoal inputs; present on planDraft. */
    planTitle?: string;
    planMarkdown?: string;
    planQuestion?: string;
    /** Pending CompleteGoal summary and criterion-to-evidence map. */
    stageSummary?: string;
    stageArtifacts?: Record<string, string>;
  };
  usage: { inputTokens: number; outputTokens: number; elapsedMs: number };
  confirmationReply?: ExpertConfirmationReply;
};
export type ExpertBeforeTurnFinishHandler = (
  context: ExpertBeforeTurnFinishContext,
  ctx: PluginExpertContext,
) => ExpertBeforeTurnFinishDecision | Promise<ExpertBeforeTurnFinishDecision>;
