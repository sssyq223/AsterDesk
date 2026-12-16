export type AssistantMood = "idle" | "thinking" | "tool" | "delegating" | "reminder" | "attention";

export interface AssistantMoodInput {
  runProgressKey?: string;
  isRunning?: boolean;
  hasActiveDelegation?: boolean;
  reminderAlertActive?: boolean;
  waitingConfirmation?: boolean;
}

export interface AssistantMoodDescriptor {
  mood: AssistantMood;
  label: string;
  showLabel: boolean;
}

const MOOD_LABELS: Record<AssistantMood, string> = {
  idle: "在线待命",
  thinking: "思考中",
  tool: "查阅中",
  delegating: "派工进行中",
  reminder: "提醒到点",
  attention: "等你确认",
};

export function resolveAssistantMood({
  runProgressKey,
  isRunning = false,
  hasActiveDelegation = false,
  reminderAlertActive = false,
  waitingConfirmation = false,
}: AssistantMoodInput): AssistantMoodDescriptor {
  let mood: AssistantMood = "idle";
  if (reminderAlertActive) {
    mood = "reminder";
  } else if (
    waitingConfirmation ||
    runProgressKey === "chat.awaitingConfirmation" ||
    runProgressKey === "chat.awaitingReply"
  ) {
    mood = "attention";
  } else if (runProgressKey === "chat.toolBatchRunning" || runProgressKey === "chat.webSearching") {
    mood = "tool";
  } else if (
    isRunning ||
    runProgressKey === "chat.thinking" ||
    runProgressKey === "chat.waitingForModel" ||
    runProgressKey === "chat.writingReply"
  ) {
    mood = "thinking";
  } else if (hasActiveDelegation) {
    mood = "delegating";
  }
  return {
    mood,
    label: MOOD_LABELS[mood],
    showLabel: mood !== "idle",
  };
}
