import { isDelegationStartTool } from "@asterdesk/chat-ui/transcript";
import { isHiddenTaskProgressTool } from "@asterdesk/shared";
/** Keep reasoning and tool calls in one activity run; only visible bodies split it. */
export type ActivityMessage = { id: string; role: string; text?: string; thinking?: string; status?: string; parentToolCallId?: string; toolName?: string; toolStatus?: string; toolResult?: unknown; isError?: boolean; attachments?: unknown[] };
export type MobileActivityItem<T> = { kind: "tool" | "thinking"; message: T };
export type MobileActivityPart<T> =
 | { kind: "activity"; items: MobileActivityItem<T>[]; liveThought?: T }
 | { kind: "message" | "tool"; message: T };

export function projectMobileActivityParts<T extends ActivityMessage>(messages: readonly T[], active: boolean, individualTools = false): MobileActivityPart<T>[] {
 const parts: MobileActivityPart<T>[] = [];
 let items: MobileActivityItem<T>[] = [];
 const flush = () => { if (items.length) { parts.push({kind:"activity",items}); items=[]; } };
 for (const message of messages) {
  if (message.parentToolCallId) continue;
  if (message.role === "compaction") { flush(); parts.push({kind:"message",message}); continue; }
  if (message.role === "tool") {
   if (isHiddenTaskProgressTool(message)) continue;
   // A settled history summary already owns the disclosure. Key each tool by
   // its own message, not the first tool of a batch that can grow backwards.
   if (individualTools && !isDelegationStartTool(message.toolName)) {
    flush(); parts.push({kind:"tool",message}); continue;
   }
   const previous = items.at(-1);
   // Parent workspace work and a delegate fan-out have distinct disclosures.
   if (previous?.kind === "tool" && isDelegationStartTool(previous.message.toolName) !== isDelegationStartTool(message.toolName)) flush();
   items.push({kind:"tool",message}); continue;
  }
  if (message.role === "assistant" && message.thinking?.trim()) items.push({kind:"thinking",message});
  // Empty streaming identities must neither add blank rows nor split an activity.
  if (!message.text?.trim() && !message.attachments?.length) continue;
  flush();parts.push({kind:"message",message});
 }
 flush();
 const last = parts.at(-1);
 const newest = last?.kind === "activity" ? last.items.at(-1) : undefined;
 // Never replay old reasoning after an answer or a newer tool has started.
 if (active && last?.kind === "activity" && newest?.kind === "thinking" &&
     newest.message.status === "streaming" && !newest.message.text?.trim()) last.liveThought = newest.message;
 return parts;
}
