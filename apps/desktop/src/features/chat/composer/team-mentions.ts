import type { TeamConversationMember } from "@asterdesk/shared";

type Roster = readonly TeamConversationMember[];

export function formatTeamMention(name: string): string {
  return /\s/u.test(name) ? `@"${name}" ` : `@${name} `;
}

/** Only a leading run of whole, known names addresses members. The rest
 * remains prompt text, including workspace @references and quoted paths. */
export function parseTeamMentions(text: string, members: Roster) {
  const selected = new Set<string>();
  let body = text.trimStart();
  while (body.startsWith("@")) {
    const match = /^@(?:"([^"\r\n]+)"|([^\s"]+))(?=\s|$)/u.exec(body);
    if (!match) break;
    const name = match[1] ?? match[2];
    if (name === "all") {
      for (const member of members) if (member.sessionId) selected.add(member.id);
    } else {
      const targets = members.filter(member => member.name === name);
      if (!targets.length) break;
      if (targets.length > 1 || !targets[0].sessionId) {
        return { memberIds: [], body: text, ambiguous: true };
      }
      selected.add(targets[0].id);
    }
    body = body.slice(match[0].length).trimStart();
  }
  return { memberIds: [...selected], body: selected.size ? body : text, ambiguous: false };
}

/** Null outside the routing prefix, so ordinary file completion takes over. */
export function teamMentionCandidates(prefix: string, members: Roster) {
  const { memberIds, body, ambiguous } = parseTeamMentions(prefix, members);
  if (ambiguous || body.trim() || !members.some(m => m.sessionId && !memberIds.includes(m.id))) return null;
  return members.filter(member => member.sessionId && !memberIds.includes(member.id) &&
    member.name && member.name !== "all" && !/["\r\n]/u.test(member.name) &&
    !members.some(other => other.id !== member.id && other.name === member.name));
}
