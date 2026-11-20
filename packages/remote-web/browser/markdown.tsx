import { memo } from "react";
import { ChatMarkdown } from "@asterdesk/chat-ui/markdown";

/** Remote content cannot resolve desktop files or initiate image requests. */
export const RemoteMarkdown = memo(function RemoteMarkdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  return <div className={`message-text prose-chat${streaming ? " prose-chat-streaming" : ""}`}>
    <ChatMarkdown
      urlTransform={(url, key) => key === "href" && /^(https?:|mailto:)/i.test(url) ? url : ""}
      components={{
        a: ({ href, children }) => href
          ? <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>
          : <span>{children}</span>,
        // Attachments use the authenticated, user-initiated RemoteAttachment path.
        img: ({ alt }) => <span>{alt}</span>,
        table: ({ children }) => <div className="table-wrap"><table>{children}</table></div>,
      }}
    >{text}</ChatMarkdown>
  </div>;
});
