import { createContext, useContext, useState, type ComponentProps } from "react";
import { segmentStreamingText } from "./streaming-text";

// A parser may replace plain text with emphasis/list nodes after delimiters
// arrive. A remount of previously painted source must not restart its fade.
export const StreamingCommittedPrefixContext = createContext(0);

export type StreamingMarkdownSpanProps = ComponentProps<"span"> & {
  node?: unknown;
  "data-streaming-start"?: number;
};

export function StreamingSpan({
  node: _node,
  "data-streaming-start": start,
  style,
  ...rest
}: StreamingMarkdownSpanProps) {
  const committedPrefix = useContext(StreamingCommittedPrefixContext);
  // Decide only on mount. Retained words keep their original animation; parser
  // replacements of old source remain opaque instead of fading a second time.
  const [alreadyVisible] = useState(
    () => start === undefined || start < committedPrefix,
  );
  return (
    <span
      {...rest}
      style={alreadyVisible ? { ...style, animation: "none", opacity: 1 } : style}
    />
  );
}

export function MarkdownSpan({ node: _node, ...props }: StreamingMarkdownSpanProps) {
  if (props.className?.split(/\s+/).includes("streaming-fade-segment")) {
    return <StreamingSpan {...props} />;
  }
  return <span {...props} />;
}

export type StreamingHastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  position?: { start?: { offset?: number } };
  children?: StreamingHastNode[];
};

const STREAMING_TEXT_SKIP_TAGS = new Set([
  "code",
  "kbd",
  "math",
  "pre",
  "samp",
  "script",
  "style",
  "svg",
  "textarea",
]);

/** Wrap only live prose text in append-stable word spans. React keeps settled
 * span nodes mounted as the tail grows, so their fade cannot restart. */
export function rehypeStreamingTextSegments() {
  return (tree: StreamingHastNode) => {
    const visit = (parent: StreamingHastNode, skipped: boolean) => {
      if (!parent.children) return;
      const nextChildren: StreamingHastNode[] = [];
      for (const child of parent.children) {
        const childSkipped =
          skipped ||
          (child.type === "element" &&
            Boolean(child.tagName && STREAMING_TEXT_SKIP_TAGS.has(child.tagName)));
        if (
          !childSkipped &&
          child.type === "text" &&
          typeof child.value === "string" &&
          !/^\s*$/u.test(child.value)
        ) {
          let start = child.position?.start?.offset;
          for (const segment of segmentStreamingText(child.value)) {
            nextChildren.push({
              type: "element",
              tagName: "span",
              properties: {
                className: ["streaming-fade-segment"],
                "data-streaming-start": start,
              },
              children: [{ type: "text", value: segment }],
            });
            if (start !== undefined) start += segment.length;
          }
          continue;
        }
        visit(child, childSkipped);
        nextChildren.push(child);
      }
      parent.children = nextChildren;
    };
    visit(tree, false);
  };
}
