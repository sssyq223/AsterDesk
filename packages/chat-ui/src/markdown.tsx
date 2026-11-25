import { useMemo } from "react";
import ReactMarkdown, { type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly";

/** Shared syntax/rendering engine. Hosts supply capabilities (file links,
 * code previews, math, streaming decorations), never a second Markdown parser.
 * Raw HTML stays inert unless a host explicitly supplies its sanitizing pipeline.
 */
export function ChatMarkdown({ remarkPlugins, ...options }: Options) {
  const plugins = useMemo(() => [remarkGfm, remarkCjkFriendly, ...(remarkPlugins ?? [])], [remarkPlugins]);
  return <ReactMarkdown {...options} remarkPlugins={plugins} />;
}
