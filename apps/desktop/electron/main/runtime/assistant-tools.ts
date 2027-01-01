const paging = {
  limit: { type: "integer", minimum: 1, maximum: 10 },
  offset: { type: "integer", minimum: 0, maximum: 100000 },
};
const id = { type: "string", minLength: 1, maxLength: 200 };
const projectPath = { type: "string", maxLength: 4096 };
const recurrenceSchema = {
  anyOf: [
    { type: "string", enum: ["daily", "weekly", "monthly"] },
    {
      type: "object", additionalProperties: false, required: ["frequency"],
      properties: {
        frequency: { type: "string", enum: ["daily", "weekly", "monthly"] },
        interval: { type: "integer", minimum: 1, maximum: 365 },
        weekdays: { type: "array", minItems: 1, maxItems: 7, items: { type: "integer", minimum: 1, maximum: 7 } },
        monthDays: { type: "array", minItems: 1, maxItems: 31, items: { type: "integer", minimum: 1, maximum: 31 } },
      },
    },
    { type: "null" },
  ],
};

/** Private desktop tools. The renderer has a separate, complete management snapshot. */
export const assistantTools = [
  {
    name: "send_voice",
    description: "Send a voice message in this personal assistant conversation using the user’s Audio settings. Choose this when speaking suits the conversation or the user asks for voice. Ordinary text replies remain available and can accompany voice. Pass only the words to speak. A successful receipt means the audio was generated; never claim delivery after failure. Do not repeat the full spoken text unless useful. If audio is unconfigured or fails, explain briefly in text.",
    parameters: { type: "object", additionalProperties: false, required: ["text"], properties: { text: { type: "string", minLength: 1, maxLength: 16000 } } },
  },
  {
    name: "AssistantReminder",
    description: "Passive user-only local text alarms (one-shot or custom recurring: daily/weekly/monthly, or {frequency, interval?, weekdays?: [1..7] (1=Mon..7=Sun), monthDays?: [1..31]} e.g. Mon/Wed/Sat = {frequency:'weekly',weekdays:[1,3,6]}). ONLY posts a static reminder card for the user — NEVER wakes the assistant model, runs tools, or messages other sessions. NEVER promise to act or send a message when a reminder fires; for any future automated execution or scheduled message to an existing/new session, use AssistantProposeTask with startAt. Keep text to a crisp, concise one-line summary for the user (never include raw session UUIDs, internal IDs, or multi-sentence checklists). Use clock for host time and timezone, count for a total, list for a page, get for one id. Create with text, dueAt (ISO with offset), and optional recurrence (cannot combine with reportTarget). Optional reportTarget checks your exact SessionTask receipt once at delivery. Update/cancel require current id and revision. Only confirm after success. Requires awake app, catches up on reopening. Use userMessage on cancellation, which leaves workers running.",
    parameters: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: { type: "string", enum: ["clock", "count", "get", "list", "create", "update", "cancel"] },
        id, revision: { type: "integer", minimum: 1 }, ...paging,
        text: {
          type: "string", maxLength: 2000,
          description: "Concise one-line reminder summary for the user (e.g. '运动', '给 .codex 会话发「继续」'). Keep it short and natural; never include raw session UUIDs, internal IDs, or verbose instructions.",
        },
        dueAt: { type: "string" },
        recurrence: recurrenceSchema,
        reportTarget: { type: "object", additionalProperties: false, required: ["sessionId", "messageId"], properties: { sessionId: id, messageId: id } },
      },
    },
  },
  {
    name: "AssistantStatus",
    description: "Choose one source. Use taskId for one managed task (add timeline=true to page recorded transitions only), view (default tasks) for a page or countOnly, projectPath for registered worktree routing, or sessionQuery for session metadata (empty for recent, offset only). No execution authority or transcript access.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        view: { type: "string", enum: ["tasks", "reports", "proposals", "pending", "projects"] },
        taskId: { type: "string", minLength: 1, maxLength: 80 }, timeline: { type: "boolean" }, countOnly: { type: "boolean" },
        projectPath, sessionQuery: { type: "string", maxLength: 256 }, ...paging,
      },
    },
  },
  {
    name: "AssistantProposeTask",
    description: "Schedule a source-bound assistant wake with mode='wake', title, startAt (ISO with timezone, at least 30 minutes ahead), prompt; opt-in must already be enabled by the user. The bounded wake can stay silent or write one contextual reply in THIS assistant conversation only, never tools, other sessions or notifications. At most one pending wake is kept; a fresh schedule replaces it. wakeAction='cancel' cancels pending wake; 'pause' pauses and cancels it (no title/time/prompt needed). Models cannot enable or resume wake. Default mode='execute' preserves existing scheduled worker dispatch: pass sessionId+startAt+message to send verbatim into a worker, or objective/acceptance with optional projectPath/model/thinkingLevel for new work. Without startAt, execute saves a proposal awaiting user confirmation. AssistantReminder remains a passive static alarm, not a model wake.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        mode: { type: "string", enum: ["execute", "wake"], description: "Default execute; wake is a bounded decision in the originating assistant conversation." },
        wakeAction: { type: "string", enum: ["schedule", "cancel", "pause"], description: "Wake mode only; default schedule. Cancel/pause need no title, time or prompt. Never enables consent." },
        prompt: { type: "string", minLength: 1, maxLength: 4000, description: "Wake mode only: private context for deciding whether a useful reply is warranted at startAt." },
        sessionId: {
          ...id,
          description: "Optional existing worker session ID to send directly into at startAt (reuses that session and its own model/thinkingLevel; does NOT spawn a new session — omit model/thinkingLevel).",
        },
        projectPath: {
          ...projectPath,
          description: "Exact registered project or verified Git worktree path. Required for project/code tasks and non-scheduled proposals; omit for non-project daily scheduled tasks (with startAt) or auto-inherit from target sessionId.",
        },
        title: { type: "string", maxLength: 200 },
        message: {
          type: "string", maxLength: 16000,
          description: "Optional verbatim message to send directly into an existing sessionId at startAt (e.g. '继续'), without wrapping in a task template. Requires both startAt and sessionId; allows omitting objective and acceptance.",
        },
        objective: { type: "string", maxLength: 16000 }, acceptance: { type: "string", maxLength: 8000 },
        startAt: {
          anyOf: [{ type: "string" }, { type: "number" }],
          description: "Optional scheduled dispatch time (ISO 8601 with timezone offset, e.g. '2026-12-18T02:30:00+08:00', or Unix ms within 7 days, or up to 31 days when recurrence is set). Call AssistantReminder clock first. Omit to save a proposal awaiting confirmation.",
        },
        recurrence: {
          ...recurrenceSchema,
          description: "Optional recurring schedule (requires startAt): 'daily'|'weekly'|'monthly' or {frequency, interval?, weekdays?: [1..7] (1=Mon..7=Sun), monthDays?: [1..31]}. Automatically schedules the next occurrence after each run completes.",
        },
        model: {
          type: "string", maxLength: 512,
          description: "Optional configured model key, alias, or name for a new work session (e.g. 'deepseek'). Omit when targeting an existing sessionId (reused sessions always keep their own model) or to inherit assistant model.",
        },
        thinkingLevel: {
          type: "string", enum: ["off", "minimal", "low", "medium", "high", "xhigh"],
          description: "Optional reasoning intensity for a new work session. Must be supported by the selected model; omit when targeting an existing sessionId or to inherit assistant thinking level.",
        },
        reportAt: { type: "number", description: "Only on explicit request, Unix milliseconds within 24 hours, known timezone." },
      },
    },
  },
];
