const paging = {
  limit: { type: "integer", minimum: 1, maximum: 10 },
  offset: { type: "integer", minimum: 0, maximum: 100000 },
};
const id = { type: "string", minLength: 1, maxLength: 200 };
const projectPath = { type: "string", maxLength: 4096 };

/** Private desktop tools. The renderer has a separate, complete management snapshot. */
export const assistantTools = [
  {
    name: "send_voice",
    description: "Send a voice message in this personal assistant conversation using the user’s Audio settings. Choose this when speaking suits the conversation or the user asks for voice. Ordinary text replies remain available and can accompany voice. Pass only the words to speak. A successful receipt means the audio was generated; never claim delivery after failure. Do not repeat the full spoken text unless useful. If audio is unconfigured or fails, explain briefly in text.",
    parameters: { type: "object", additionalProperties: false, required: ["text"], properties: { text: { type: "string", minLength: 1, maxLength: 16000 } } },
  },
  {
    name: "AssistantReminder",
    description: "Local text reminders (one-shot or custom recurring: daily/weekly/monthly, or {frequency, interval?, weekdays?: [1..7] (1=Mon..7=Sun), monthDays?: [1..31]} e.g. Mon/Wed/Sat = {frequency:'weekly',weekdays:[1,3,6]}). Use clock for host time and timezone, count for a total, list for a page, get for one id. Create with text, dueAt (ISO with offset), and optional recurrence (cannot combine with reportTarget). Optional reportTarget checks your exact SessionTask receipt once at delivery. Update/cancel require current id and revision. Only confirm after success. No worker instructions or execution. Requires awake app, catches up on reopening. Use userMessage on cancellation, which leaves workers running.",
    parameters: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: { type: "string", enum: ["clock", "count", "get", "list", "create", "update", "cancel"] },
        id, revision: { type: "integer", minimum: 1 }, ...paging,
        text: { type: "string", maxLength: 2000 }, dueAt: { type: "string" },
        recurrence: {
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
        },
        reportTarget: { type: "object", additionalProperties: false, required: ["sessionId", "messageId"], properties: { sessionId: id, messageId: id } },
      },
    },
  },
  {
    name: "AssistantStatus",
    description: "Choose one source. Use taskId for one managed task (add timeline=true to page recorded transitions only), view (default tasks) for a page or countOnly, projectPath for registered worktree routing, or sessionQuery for session metadata (empty for recent, offset only). canAccept is not user acceptance. No execution authority or transcript access.",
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
    description: "Save explicitly requested work for user confirmation. This grants no authority and dispatches nothing. Use the exact registered project or worktree path. Optionally recommend a matching idle session. Clarify missing criteria or timing.",
    parameters: {
      type: "object", additionalProperties: false, required: ["title", "objective", "acceptance", "projectPath"],
      properties: {
        sessionId: id, projectPath, title: { type: "string", maxLength: 200 },
        objective: { type: "string", maxLength: 16000 }, acceptance: { type: "string", maxLength: 8000 },
        reportAt: { type: "number", description: "Only on explicit request, Unix milliseconds within 24 hours, known timezone." },
      },
    },
  },
];
