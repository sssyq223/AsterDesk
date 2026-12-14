import { IconSparkles } from "./icons";
import { teamInitials } from "./team-conversation-actions";
import "./team-conversation-panel.css";

export function TeamAvatar({ name, tone }: { name: string; tone?: string }) {
  return (
    <span className="team-conversation-avatar" data-tone={tone} aria-hidden="true">
      {tone === "leader" ? <IconSparkles size={16} /> : teamInitials(name)}
    </span>
  );
}
