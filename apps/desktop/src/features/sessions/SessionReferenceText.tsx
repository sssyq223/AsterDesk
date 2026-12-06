import { sessionLinkSpans } from "@asterdesk/shared";
import type { ReactNode } from "react";
import { SessionReferenceAnchor } from "./SessionReferenceAnchor";

/** Preserve plain user text and its file links around explicit session refs. */
export function SessionReferenceText({ text, renderText }: {
  text: string;
  renderText: (text: string, offset: number) => ReactNode;
}) {
  const links = sessionLinkSpans(text);
  if (!links.length) return renderText(text, 0);
  let offset = 0;
  return <>{links.map((link) => {
    const start = offset;
    offset = link.end;
    return <span key={link.start}>
      {renderText(text.slice(start, link.start), start)}
      <SessionReferenceAnchor link={link} data-source-start={link.start} data-source-end={link.end}>{link.title}</SessionReferenceAnchor>
    </span>;
  })}{renderText(text.slice(offset), offset)}</>;
}
