import { memo, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

// A preview can live inside a disclosure button. Keep Markdown emphasis, but
// never create links, media, interactive code controls or block-level layout.
const inlineBlock = ({ children }: { children?: ReactNode }) => <>{children}{" "}</>;
const components: Components = {
  p: inlineBlock,
  h1: inlineBlock,
  h2: inlineBlock,
  h3: inlineBlock,
  h4: inlineBlock,
  h5: inlineBlock,
  h6: inlineBlock,
  li: inlineBlock,
  td: inlineBlock,
  th: inlineBlock,
  br: () => <> </>,
};
const allowedElements = [
  "p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "td", "th", "br",
  "strong", "em", "del", "code",
];
const remarkPlugins = [remarkGfm];

/** Share the collapsed tool header's latest nonempty line with the first thought. */
export function latestThinkingPreviewLine(source: string): string {
  const lines = source.split("\n")
    .map(line => line.replace(/^#+\s*/, "").trim())
    .filter(Boolean);
  return lines.at(-1) ?? "";
}

export const ThinkingPreview = memo(function ThinkingPreview({ source }: { source: string }) {
  return (
    <span className="thinking-preview-markdown">
      <ReactMarkdown components={components} remarkPlugins={remarkPlugins}
        allowedElements={allowedElements} unwrapDisallowed skipHtml>
        {source}
      </ReactMarkdown>
    </span>
  );
});
