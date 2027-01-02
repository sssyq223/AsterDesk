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
    description: "Passive local reminders and explicitly requested receipt-bound work-progress reports. Model create/update ALWAYS requires ownerRequest containing the entire fresh, explicit owner command; the backend verifies trusted active-turn owner provenance and exact content/time/recurrence/type scope. Explicit user requests work directly even with proactive chat off/paused, without a second confirmation. Never invent a reminder or report for unfinished activities, plans or general concern; the program schedules idle checks for proactive contact. Ordinary reminders post static text; reportTarget reads only the specified existing owned task receipt at due time to prepare a bounded deterministic report. Neither wakes the model, dispatches work, resumes workers or messages other sessions. Use clock/count/list/get to inspect and cancel to stop without ownerRequest. Read clock for Host local time/zone. Conservatively supported commands are listed in ownerRequest; preserve the requested text/title. Unsupported or ambiguous requests need clarification in chat, never automatic manual-UI fallback. Update/cancel require current id/revision. Only confirm after success; use userMessage on cancellation. Requires awake app and catches up on reopening.",
    parameters: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: { type: "string", enum: ["clock", "count", "get", "list", "create", "update", "cancel"] },
        id, revision: { type: "integer", minimum: 1 }, ...paging,
        ownerRequest: {
          type: "string", minLength: 1, maxLength: 512,
          description: "Required for model create/update: exact entire owner message from this active turn, not a paraphrase, memory, document quote or old receipt. Reminder examples: '21点提醒我提交报销', '明天21:00提醒我提交报销', '10分钟后提醒我提交报销', '每天21点提醒我喝水', '每周一三六21点提醒我运动', '每月5日21点提醒我交账单', explicit ISO time with offset followed by 提醒我 and text, 'remind me in 10 minutes to submit expenses', and '把提交报销的提醒改到明天21点'. Report examples: '1分钟后汇报项目进展', '把项目进展的汇报改到明天21点'; only these explicit report commands authorize reportTarget for an existing owned task receipt. A reminder command never authorizes a work report or vice versa. Relative times are anchored to Host receipt. Local recurrence uses the Host zone. Other intervals, named foreign zones or ambiguous wording need clarification. One source request authorizes only one registration.",
        },
        text: {
          type: "string", maxLength: 2000,
          description: "Concise one-line reminder summary for the user (e.g. '运动', '给 .codex 会话发「继续」'). Keep it short and natural; never include raw session UUIDs, internal IDs, or verbose instructions.",
        },
        dueAt: { type: "string", description: "ISO timestamp with explicit timezone. For relative requests first read clock: when verified active-turn provenance exists it includes ownerRequestReceivedAt (ISO with milliseconds). Add the requested duration to that receipt timestamp, NOT clock.now or tool execution time. Keep the exact anchor/dueAt on retries; absence of an anchor requires clarification, never invented evidence." },
        recurrence: recurrenceSchema,
        reportTarget: { type: "object", description: "Only for an explicit current owner report command: exact existing task receipt owned by this assistant. Never infer reporting authority from an unfinished task, an ordinary alarm or a paused check-in. Omit on updates; the existing target is immutable.", additionalProperties: false, required: ["sessionId", "messageId"], properties: { sessionId: id, messageId: id } },
      },
    },
  },
  {
    name: "AssistantStatus",
    description: "Choose one source. Use taskId for one managed task (add timeline=true to page recorded transitions only), view (default tasks) for a page or countOnly, projectPath for registered worktree routing, or sessionQuery for session metadata (empty for recent, offset only). Discover targets only when missing or ambiguous, not to reconfirm an explicit target. No execution authority or transcript access.",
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
    description: "Propose authorized executable work, not proactive chat or assistant appointments. Pass sessionId+startAt+message for an authorized existing worker, or objective/acceptance with optional projectPath/model/thinkingLevel for new work. Without startAt, the proposal awaits user confirmation. With startAt, schedule the executable task directly. Idle contact checks are scheduled by the program, never through this tool. Do not substitute workers for proactive contact. Use AssistantReminder for explicitly requested passive alerts or existing-task progress reports, not execution.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        sessionId: {
          ...id,
          description: "Optional existing worker session ID to send directly into at startAt (reuses that session and its own model/thinkingLevel; omit model/thinkingLevel). A prior directory lookup is not required. Registration and dispatch still validate the target and authorization.",
        },
        projectPath: {
          ...projectPath,
          description: "Exact registered project or verified Git worktree path. Required for project/code tasks and non-scheduled proposals; omit for non-project daily scheduled tasks (with startAt) or auto-inherit from target sessionId.",
        },
        title: { type: "string", maxLength: 200, description: "Short user-visible task title." },
        message: {
          type: "string", maxLength: 16000,
          description: "Optional verbatim message for existing sessionId at startAt (e.g. '继续'), without task template. Requires startAt and sessionId; allows omitting objective and acceptance.",
        },
        objective: { type: "string", maxLength: 16000, description: "Executable work objective." }, acceptance: { type: "string", maxLength: 8000, description: "Executable work acceptance criteria." },
        startAt: {
          anyOf: [{ type: "string" }, { type: "number" }],
          description: "Optional executable task start time: ISO or Unix ms within 7 days, or 31 days with recurrence; omit to save a proposal awaiting confirmation.",
        },
        recurrence: {
          ...recurrenceSchema,
          description: "Recurring executable task schedule (requires startAt): 'daily'|'weekly'|'monthly' or {frequency, interval?, weekdays?: [1..7] (1=Mon..7=Sun), monthDays?: [1..31]}. Schedules the next occurrence after completion.",
        },
        model: {
          type: "string", maxLength: 512,
          description: "Optional configured model key, alias, or name for a new work session. Omit when targeting existing sessionId or to inherit assistant model.",
        },
        thinkingLevel: {
          type: "string", enum: ["off", "minimal", "low", "medium", "high", "xhigh"],
          description: "Optional reasoning intensity for a new work session. Must be supported; omit for existing sessionId or to inherit assistant thinking level.",
        },
        reportAt: { type: "number", description: "On explicit request: Unix milliseconds within 24 hours, known timezone." },
      },
    },
  },
];
