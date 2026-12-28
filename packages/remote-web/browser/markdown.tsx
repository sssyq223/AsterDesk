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
type RemoteRemarkPlugins = NonNullable<ComponentProps<typeof ChatMarkdown>["remarkPlugins"]>;

type MdastNode = {
  type?: string;
  value?: string;
  children?: MdastNode[];
};

function transformSoftBreaks(node: MdastNode): void {
  if (!Array.isArray(node.children)) return;
  const next: MdastNode[] = [];
  let changed = false;
  for (const child of node.children) {
    if (child.type === "text" && typeof child.value === "string" && child.value.includes("\n")) {
      const parts = child.value.split(/\r?\n/);
      for (let i = 0; i < parts.length; i += 1) {
        if (parts[i]) next.push({ type: "text", value: parts[i] });
        if (i < parts.length - 1) next.push({ type: "break" });
      }
      changed = true;
    } else {
      transformSoftBreaks(child);
      next.push(child);
    }
  }
  if (changed) node.children = next;
}

const softBreakRemarkPlugins: RemoteRemarkPlugins = [
  () => (tree: unknown) => {
    if (tree && typeof tree === "object") transformSoftBreaks(tree as MdastNode);
  },
];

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
  breaks = false,
}: {
  text: string;
  streaming?: boolean;
  breaks?: boolean;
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
          remarkPlugins={breaks ? softBreakRemarkPlugins : undefined}
          rehypePlugins={revealing ? streamingRehypePlugins : undefined}
        >
          {displayed}
        </ChatMarkdown>
      </StreamingCommittedPrefixContext.Provider>
    </div>
  );
});
