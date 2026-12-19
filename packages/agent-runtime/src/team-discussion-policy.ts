import type { TeamMemberRuntimeContext } from "@asterdesk/shared";

/** Team creation is an explicit request for member discussion. */
export function defaultTeamDiscussionGuidance(context: TeamMemberRuntimeContext, completion: boolean): string {
  if (context.depth !== 0 || context.taskExecution || context.addressedSummary || context.addressedReview) return "";
  if (completion) return "Member feedback has arrived. Evaluate the existing replies and publish one final summary; do not invite members or send acknowledgements for this completion.";
  return [
    "A Team Conversation defaults to member discussion. On a new substantive HUMAN question, obtain independent views before giving the final answer. If the roster has no suitable members, create two complementary scoped roles with createTeamMember and put the actual question in their instructions. Reuse suitable existing members with sendTeamMessage for a new human question; do not recreate the team on every turn.",
    "Apply this default only to new human questions. Greetings, settings, cancellations, approval replies and an explicit request for a direct Leader-only answer do not require invitations. Incoming member results are evidence to summarize, not new human questions or reasons to dispatch again. Wait for requested replies through existing completion notifications, then publishSummary once within 120 Unicode characters. Do not give the substantive final answer before the requested member discussion.",
  ].join("\n");
}
