import { memo, useLayoutEffect, useRef, type ComponentProps } from "react";
import { ChatMarkdown } from "@asterdesk/chat-ui/markdown";
import {
  MarkdownSpan,
  StreamingCommittedPrefixContext,
  rehypeStreamingTextSegments,
} from "@asterdesk/chat-ui/streaming-markdown";
import { useStreamingText } from "@asterdesk/chat-ui/streaming-text";

type RemoteMarkdownComponents = NonNullable<ComponentProps<typeof ChatMarkdown>["components"]>;
type RemoteRehypePlugins = NonNullable<ComponentProps<typeof ChatMarkdown>["rehypePlugins"]>;

const streamingRehypePlugins: RemoteRehypePlugins = [rehypeStreamingTextSegments];

/** Remote content cannot resolve desktop files or initiate image requests. */
const remoteComponents: RemoteMarkdownComponents = {
  span: MarkdownSpan,
  a: ({ href, children }) => href
    ? <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>
    : <span>{children}</span>,
  // Attachments use the authenticated, user-initiated RemoteAttachment path.
  img: ({ alt }) => <span>{alt}</span>,
  table: ({ children }) => <div className="table-wrap"><table>{children}</table></div>,
};

const remoteUrlTransform = (url: string, key: string) =>
  key === "href" && /^(https?:|mailto:)/i.test(url) ? url : "";

export const RemoteMarkdown = memo(function RemoteMarkdown({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  // A completed answer keeps draining the buffered tail in the row that owned
  // its stream; later non-streaming text updates remain immediate.
  const ownedRef = useRef(streaming);
  if (streaming) ownedRef.current = true;
  const displayed = useStreamingText(text, streaming, ownedRef.current);
  const revealing = streaming || displayed !== text;

  // Parser replacements of already painted words must not fade them again.
  const committedRef = useRef("");
  const committedPrefix = displayed.startsWith(committedRef.current)
    ? committedRef.current.length
    : 0;
  useLayoutEffect(() => {
    committedRef.current = displayed;
  }, [displayed]);

  return (
    <div className={`message-text prose-chat${revealing ? " prose-chat-streaming" : ""}`}>
      <StreamingCommittedPrefixContext.Provider value={committedPrefix}>
        <ChatMarkdown
          urlTransform={remoteUrlTransform}
          components={remoteComponents}
          rehypePlugins={revealing ? streamingRehypePlugins : undefined}
        >
          {displayed}
        </ChatMarkdown>
      </StreamingCommittedPrefixContext.Provider>
    </div>
  );
});
