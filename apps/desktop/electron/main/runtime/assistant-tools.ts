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
    description: "Passive user-only local text alarms (one-shot or custom recurring: daily/weekly/monthly, or {frequency, interval?, weekdays?: [1..7] (1=Mon..7=Sun), monthDays?: [1..31]} e.g. Mon/Wed/Sat = {frequency:'weekly',weekdays:[1,3,6]}). ONLY posts a static reminder card for the user — NEVER wakes the assistant model, runs tools, or messages other sessions. For a later contextual decision, use AssistantProposeTask mode='wake', not this alarm; never use an alarm to bypass disabled/paused wakes. For authorized worker execution use mode='execute'. Keep text to a crisp, concise one-line summary for the user (never include raw session UUIDs, internal IDs, or multi-sentence checklists). Use clock for host time and timezone (read-only; creates no reminder), count for a total, list for a page, get for one id. Create with text, dueAt (ISO with offset), and optional recurrence (cannot combine with reportTarget). Optional reportTarget checks your exact SessionTask receipt once at delivery. Update/cancel require current id and revision. Only confirm after success; never promise model action when a passive alarm fires. Requires awake app, catches up on reopening. Use userMessage on cancellation, which leaves workers running.",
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
    description: "Use mode='wake' for a later contextual decision in THIS assistant conversation: title, startAt (ISO with timezone, 30 minutes to 7 days ahead), prompt. With native paid opt-in already enabled and not paused, a concrete unfinished activity with a useful later check-in warrants scheduling directly in the current turn, not asking again whether to set a reminder. Skip vague/routine/completed topics; do not create a timer for every life plan. Consult the per-turn wake state; it is advisory and registration rechecks gates. The bounded wake reads latest history and optional read-only task/reminder snapshots, then stays silent or writes one contextual reply. No action tools, workers, other sessions or notifications. Preserve a suitable pending wake; unrelated topics must not replace it. A fresh schedule replaces the one pending wake. Cancel an obsolete/completed check with wakeAction='cancel'; 'pause' pauses and cancels (no title/time/prompt needed). Models cannot enable, resume or run now. Only promise a return after a successful registered receipt. Default mode='execute' preserves existing worker dispatch: pass sessionId+startAt+message for an authorized existing worker, or objective/acceptance with optional projectPath/model/thinkingLevel for new work. Execute without startAt awaits user confirmation; wake consent never authorizes execute work. AssistantReminder is only a passive static alarm, never a conditional model follow-up or fallback for rejected wakes.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        mode: { type: "string", enum: ["execute", "wake"], description: "Default execute; wake is a bounded decision in the originating assistant conversation." },
        wakeAction: { type: "string", enum: ["schedule", "cancel", "pause"], description: "Wake mode only; default schedule. Cancel/pause need no title, time or prompt. Never enables consent." },
        prompt: { type: "string", minLength: 1, maxLength: 4000, description: "Wake schedule only: unfinished context and why this time is useful; instruct a latest-context recheck and silence if completed, obsolete or unhelpful. Not a promised message or authority for actions." },
        sessionId: {
          ...id,
          description: "Execute mode only: optional existing worker session ID to send directly into at startAt (reuses that session and its own model/thinkingLevel; omit model/thinkingLevel). Omit in wake mode, which is bound to the current assistant.",
        },
        projectPath: {
          ...projectPath,
          description: "Execute mode only: exact registered project or verified Git worktree path. Required for project/code tasks and non-scheduled proposals; omit for non-project daily scheduled tasks (with startAt) or auto-inherit from target sessionId. Omit in wake mode.",
        },
        title: { type: "string", maxLength: 200, description: "Short user-visible title. Required when scheduling a wake, omitted for wake cancel/pause." },
        message: {
          type: "string", maxLength: 16000,
          description: "Execute mode only: optional verbatim message for existing sessionId at startAt (e.g. '继续'), without task template. Requires startAt and sessionId; allows omitting objective and acceptance. Omit in wake mode.",
        },
        objective: { type: "string", maxLength: 16000, description: "Execute work objective; omit in wake mode." }, acceptance: { type: "string", maxLength: 8000, description: "Execute acceptance criteria; omit in wake mode." },
        startAt: {
          anyOf: [{ type: "string" }, { type: "number" }],
          description: "Wake schedule: REQUIRED ISO 8601 with timezone offset, 30 minutes to 7 days ahead; automatic starts use local 08:00–22:00 and 4/day. Use the observed time/timezone in fresh wake state, or read AssistantReminder clock if needed (clock does not create an alarm). Execute: optional ISO or Unix ms within 7 days, or 31 days with recurrence; omit to save a proposal awaiting confirmation. Wake cancel/pause needs no time.",
        },
        recurrence: {
          ...recurrenceSchema,
          description: "Execute mode only: recurring schedule (requires startAt): 'daily'|'weekly'|'monthly' or {frequency, interval?, weekdays?: [1..7] (1=Mon..7=Sun), monthDays?: [1..31]}. Schedules the next occurrence after completion. Omit in wake mode.",
        },
        model: {
          type: "string", maxLength: 512,
          description: "Execute mode only: optional configured model key, alias, or name for a new work session. Omit when targeting existing sessionId or to inherit assistant model. Wake uses the current assistant model, never this override.",
        },
        thinkingLevel: {
          type: "string", enum: ["off", "minimal", "low", "medium", "high", "xhigh"],
          description: "Execute mode only: optional reasoning intensity for a new work session. Must be supported; omit for existing sessionId or to inherit assistant thinking level. Omit in wake mode.",
        },
        reportAt: { type: "number", description: "Execute mode only, on explicit request: Unix milliseconds within 24 hours, known timezone. Omit in wake mode." },
      },
    },
  },
];
