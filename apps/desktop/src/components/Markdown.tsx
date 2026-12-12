import {
  createContext,
  Fragment,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ComponentProps,
  type RefObject,
  type ReactNode,
} from "react";
import type { Components, Options } from "react-markdown";
import { ChatMarkdown } from "@asterdesk/chat-ui/markdown";
import { parseSessionLink, SESSION_LINK_SCHEME } from "@asterdesk/shared";
import { SessionReferenceAnchor } from "../features/sessions/SessionReferenceAnchor";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import { lexer } from "marked";
import { LargeTextPreview } from "./LargeTextPreview";
import { MarkdownTable } from "./MarkdownTable";
import { MermaidSvgActions } from "./MermaidSvgActions";
import { markdownTableData } from "../lib/markdown-table";
import { MAX_SYNC_MARKDOWN_CODE_UNITS, MAX_STREAMING_MARKDOWN_TAIL_CODE_UNITS } from "../lib/render-content-limits";
import { useTranslation } from "react-i18next";
import type { ThemedToken } from "shiki";
import "katex/dist/katex.min.css";
import {
  IconCheck,
  IconCircleAlert,
  IconCode,
  IconCopy,
  IconExternal,
  IconFolderOpen,
  IconGlobe,
  IconImage,
  IconWorkflow,
} from "./icons";
import { TooltipButton } from "./ui";
import { ContextMenu, useContextMenu } from "./ContextMenu";
import { ImageLightbox } from "./ImageLightbox";
import { api } from "../lib/api";
import { openHttpUrl } from "../lib/open-http-url";
import {
  rehypeSourcePositions,
  sourcePositionProps,
  type SourcePositionProps,
} from "../lib/markdown-source";
import {
  markdownCurrencyOffsetMapper,
  prepareMarkdownCurrency,
  normalizeLatexMathDelimiters,
  remarkLatexBracketDisplay,
} from "../lib/latex-math";
import { useAppStore } from "../stores/app-store";
import { useReferencedImageDataUrl } from "../lib/use-referenced-image-data-url";
import {
  useOpenChatFileRef,
  useRevealChatFileRef,
} from "../hooks/use-preview-target";
import {
  chatUrlTransform,
  decodeLocalFileHref,
  displayPathFor,
  LOCAL_FILE_HREF_SCHEME,
  remarkChatFileLinks,
  resolveAutoPreviewTarget,
  safeDecodeUri,
  toWorkspaceRel,
} from "../lib/chat-links";
import {
  isClosedFencedCodeBlock,
  MAX_MERMAID_SOURCE_LENGTH,
  MermaidSourceTooLargeError,
  renderMermaidSvg,
} from "../lib/mermaid";
import {
  ensureLang,
  getHighlightVersion,
  resolveLang,
  subscribeHighlighter,
  themeForMode,
  tokenizeIncremental,
  type LineCache,
  type ThemeMode,
} from "../lib/shiki";
import { hideCitationMarkers } from "../lib/markdown-citations";
import { segmentStreamingText } from "../lib/streaming-text";

/*
 * Streaming-optimized chat markdown renderer.
 *
 * The source is split into top-level markdown blocks with marked's lexer and
 * each block renders through a memoized <ChatMarkdown>. While streaming only
 * the tail block's raw text changes, so every settled block skips re-parsing
 * entirely — total work stays linear in message length instead of quadratic.
 */

export function focusComposerAfterCopy(): void {
  if (typeof document === "undefined") return;
  const focusComposer = () => {
    document.querySelector<HTMLElement>(".composer-input")?.focus({ preventScroll: true });
  };
  if (typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(focusComposer);
  } else {
    window.setTimeout(focusComposer, 0);
  }
}

export function useCopy() {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = useCallback(async (text: string): Promise<void> => {
    await navigator.clipboard.writeText(text);
    focusComposerAfterCopy();
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  }, []);
  return { copied, copy };
}

/* ---------- theme (follows documentElement[data-theme]) ---------- */

const themeListeners = new Set<() => void>();
let themeObserver: MutationObserver | null = null;

function subscribeTheme(listener: () => void): () => void {
  if (!themeObserver) {
    themeObserver = new MutationObserver(() => {
      for (const cb of themeListeners) cb();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  }
  themeListeners.add(listener);
  return () => {
    themeListeners.delete(listener);
  };
}

function getThemeSnapshot(): ThemeMode {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function useThemeMode(): ThemeMode {
  return useSyncExternalStore(subscribeTheme, getThemeSnapshot);
}

/* ---------- syntax highlighting ---------- */

function tokenStyle(token: ThemedToken): CSSProperties | undefined {
  const fontStyle = token.fontStyle ?? 0;
  if (!token.color && !fontStyle) return undefined;
  const style: CSSProperties = {};
  if (token.color) style.color = token.color;
  if (fontStyle & 1) style.fontStyle = "italic";
  if (fontStyle & 2) style.fontWeight = "bold";
  if (fontStyle & 4) style.textDecoration = "underline";
  return style;
}

/* Rows are cached by reference in the line cache, so settled lines memo-skip. */
const TokenLine = memo(function TokenLine({ line }: { line: ThemedToken[] }) {
  return (
    <>
      {line.map((token, i) => (
        <span key={i} style={tokenStyle(token)}>
          {token.content}
        </span>
      ))}
    </>
  );
});

function useHighlightedTokens(
  code: string,
  lang: string,
): ThemedToken[][] | null {
  const resolved = resolveLang(lang);
  const mode = useThemeMode();
  const version = useSyncExternalStore(subscribeHighlighter, getHighlightVersion);
  useEffect(() => {
    if (resolved) ensureLang(resolved);
  }, [resolved]);
  const cacheRef = useRef<LineCache | null>(null);
  return useMemo(() => {
    if (!resolved) return null;
    const next = tokenizeIncremental(
      cacheRef.current,
      code,
      resolved,
      themeForMode(mode),
    );
    cacheRef.current = next;
    return next?.tokens ?? null;
    // `version` re-runs this once the language finishes lazy-loading.
  }, [code, resolved, mode, version]);
}

/**
 * Tokenized code body (no chrome). Shared with the transcript's tool result
 * blocks so both use the one incremental highlighter cache.
 */
export function HighlightedCode({
  code,
  lang,
}: {
  code: string;
  lang: string;
}) {
  const tokens = useHighlightedTokens(code, lang);
  if (!tokens) return <>{code}</>;
  return (
    <>
      {tokens.map((line, i) => (
        <Fragment key={i}>
          {i > 0 ? "\n" : null}
          <TokenLine line={line} />
        </Fragment>
      ))}
    </>
  );
}

function CodeBlock({ code, lang, ...position }: { code: string; lang: string } & SourcePositionProps) {
  const { t } = useTranslation();
  const { copied, copy } = useCopy();
  return (
    <div className="code-block" {...position}>
      <div className="code-block-head">
        <span className="code-block-lang">{lang || "text"}</span>
        <TooltipButton
          className={`code-copy-btn ${copied ? "copied" : ""}`}
          tooltip={copied ? t("chat.copied") : t("chat.copy")}
          ariaLabel={t("chat.copy")}
          onClick={() => copy(code)}
        >
          {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
        </TooltipButton>
      </div>
      <pre>
        <code>
          <HighlightedCode code={code} lang={lang} />
        </code>
      </pre>
    </div>
  );
}

function useNearViewport(ref: RefObject<HTMLDivElement | null>): boolean {
  const [nearViewport, setNearViewport] = useState(false);
  useEffect(() => {
    if (nearViewport) return;
    const element = ref.current;
    if (!element || typeof IntersectionObserver === "undefined") {
      setNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setNearViewport(true);
        observer.disconnect();
      },
      { rootMargin: "240px 0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [nearViewport, ref]);
  return nearViewport;
}

function MermaidBlock({ code, ...position }: { code: string } & SourcePositionProps) {
  const { t } = useTranslation();
  const theme = useThemeMode();
  const reactId = useId();
  const renderId = useMemo(
    () => `mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`,
    [reactId],
  );
  const rootRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const nearViewport = useNearViewport(rootRef);
  const renderedSourceRef = useRef("");
  const [svg, setSvg] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<"invalid" | "too-large" | null>(null);
  const [showSource, setShowSource] = useState(false);
  const { copied, copy } = useCopy();

  useEffect(() => {
    setShowSource(false);
  }, [code]);

  useEffect(() => {
    if (!nearViewport) return;
    if (code.length > MAX_MERMAID_SOURCE_LENGTH) {
      setSvg("");
      setLoading(false);
      setError("too-large");
      return;
    }

    let active = true;
    if (renderedSourceRef.current !== code) setSvg("");
    setLoading(true);
    setError(null);
    void renderMermaidSvg({ id: renderId, source: code, theme })
      .then((nextSvg) => {
        if (!active) return;
        renderedSourceRef.current = code;
        setSvg(nextSvg);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setSvg("");
        setLoading(false);
        setError(
          cause instanceof MermaidSourceTooLargeError ? "too-large" : "invalid",
        );
      });
    return () => {
      active = false;
    };
  }, [code, nearViewport, renderId, theme]);

  const sourceVisible = showSource || error !== null;
  const statusLabel =
    error === "too-large"
      ? t("chat.diagramTooLarge")
      : t("chat.diagramUnavailable");

  return (
    <div
      ref={rootRef}
      {...position}
      className={`mermaid-block${error ? " error" : ""}`}
      aria-busy={loading}
    >
      <div className="mermaid-block-head">
        <span className="mermaid-block-title">
          <IconWorkflow size={13} aria-hidden />
          <span>mermaid</span>
        </span>
        <div className="mermaid-block-actions">
          {svg && !error && !loading ? <MermaidSvgActions svg={svg} previewRef={previewRef} /> : null}
          {svg && !error ? (
            <TooltipButton
              type="button"
              className={`mermaid-action-btn${showSource ? " active" : ""}`}
              tooltip={
                showSource ? t("chat.showDiagram") : t("chat.showDiagramSource")
              }
              ariaLabel={
                showSource ? t("chat.showDiagram") : t("chat.showDiagramSource")
              }
              aria-pressed={showSource}
              onClick={() => setShowSource((value) => !value)}
            >
              {showSource ? (
                <IconWorkflow size={13} />
              ) : (
                <IconCode size={13} />
              )}
            </TooltipButton>
          ) : null}
          <TooltipButton
            type="button"
            className={`mermaid-action-btn${copied ? " copied" : ""}`}
            tooltip={copied ? t("chat.copied") : t("chat.copyDiagramSource")}
            ariaLabel={t("chat.copyDiagramSource")}
            onClick={() => copy(code)}
          >
            {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
          </TooltipButton>
        </div>
      </div>
      <div className="mermaid-block-body">
        {error ? (
          <div className="mermaid-block-error" role="status">
            <IconCircleAlert size={14} aria-hidden />
            <span>{statusLabel}</span>
          </div>
        ) : null}
        {sourceVisible ? (
          <pre className="mermaid-source">
            <code>{code}</code>
          </pre>
        ) : null}
        {svg ? (
          <div
            ref={previewRef}
            hidden={sourceVisible}
            style={sourceVisible ? { display: "none" } : undefined}
            className={`mermaid-svg${loading ? " refreshing" : ""}`}
            role="img"
            aria-label={t("chat.mermaidDiagram")}
            // Mermaid strict mode output is sanitized again in renderMermaidSvg.
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        ) : !sourceVisible ? (
          <div
            className="mermaid-loading"
            role="status"
            aria-label={t("chat.diagramRendering")}
          >
            <span aria-hidden />
            <span aria-hidden />
            <span aria-hidden />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/* ---------- react-markdown component overrides ---------- */

const MarkdownBlockContext = createContext({
  closedFence: false,
  renderDiagrams: true,
  originalRaw: "",
});

const MarkdownBaseDirContext = createContext("");

function extractCode(children: ReactNode): { code: string; lang: string } | null {
  const element = Array.isArray(children)
    ? children.find((child) => isValidElement(child))
    : children;
  if (!isValidElement(element)) return null;
  const props = element.props as { className?: unknown; children?: unknown };
  const className = typeof props.className === "string" ? props.className : "";
  const lang = /language-(\S+)/.exec(className)?.[1] ?? "";
  const raw = props.children;
  const code =
    typeof raw === "string"
      ? raw
      : Array.isArray(raw) && raw.every((part) => typeof part === "string")
        ? raw.join("")
        : null;
  if (code === null) return null;
  return { code: code.replace(/\n$/, ""), lang };
}

function PreBlock({
  node: _node,
  children,
  ...rest
}: ComponentProps<"pre"> & SourcePositionProps & { node?: unknown }) {
  const { closedFence, renderDiagrams } = useContext(MarkdownBlockContext);
  const info = extractCode(children);
  if (!info) return <pre {...rest}>{children}</pre>;
  if (
    renderDiagrams &&
    closedFence &&
    info.lang.toLowerCase() === "mermaid"
  ) {
    return <MermaidBlock code={info.code} {...sourcePositionProps(rest)} />;
  }
  return <CodeBlock code={info.code} lang={info.lang} {...sourcePositionProps(rest)} />;
}

/** Preview-in-panel tooltip for file and URL chat references. */
function usePreviewTitle(kind: "file" | "url"): string {
  const { t } = useTranslation();
  return kind === "file" ? t("chat.previewFile") : t("chat.previewUrl");
}

/**
 * Inline code that names a workspace file (or URL) opens in the work panel;
 * everything else stays a plain code chip. Fenced blocks never reach this
 * component — PreBlock intercepts them.
 */
function InlineCode({
  node: _node,
  className,
  children,
  ...rest
}: ComponentProps<"code"> & { node?: unknown }) {
  const root = useAppStore((s) => s.workspace?.path);
  const baseDir = useContext(MarkdownBaseDirContext);
  const openFileRef = useOpenChatFileRef();
  const text = typeof children === "string" ? children : null;
  const target =
    text && !className && !text.includes("\n")
      ? resolveAutoPreviewTarget(text, root, baseDir)
      : null;
  const lineRef = text?.match(/:(\d+(?:-\d+)?)(?::\d+)?$/)?.[1];
  const sourceLabel = lineRef && target?.kind === "file"
    ? `# ${target.path.replaceAll("\\", "/").split("/").pop() || target.path} (line ${lineRef})`
    : null;
  const fileTitle = usePreviewTitle("file");
  const urlTitle = usePreviewTitle("url");
  if (sourceLabel && target?.kind === "file") {
    return (
      <button
        type="button"
        className="chat-code-link chat-source-link"
        title={fileTitle}
        onClick={() => openFileRef(text ?? target.path, baseDir)}
      >
        {sourceLabel}
      </button>
    );
  }
  if (!target) {
    return (
      <code className={className} {...rest}>
        {children}
      </code>
    );
  }
  return (
    <button
      type="button"
      className="chat-code-link"
      title={target.kind === "file" ? fileTitle : urlTitle}
      onClick={() =>
        target.kind === "file"
          ? openFileRef(text ?? target.path, baseDir)
          : openHttpUrl(target.url)
      }
    >
      <code className={className} {...rest}>
        {children}
      </code>
    </button>
  );
}

function Anchor({
  node: _node,
  children,
  href,
  ...rest
}: ComponentProps<"a"> & { node?: unknown }) {
  const { t } = useTranslation();
  const root = useAppStore((s) => s.workspace?.path);
  const baseDir = useContext(MarkdownBaseDirContext);
  const openFileRef = useOpenChatFileRef();
  const revealFileRef = useRevealChatFileRef();
  const openUrl = useAppStore((s) => s.openUrlInWorkPanel);
  const showToast = useAppStore((s) => s.showToast);

  const { contextMenu, openContextMenu, closeContextMenu } = useContextMenu();
  const sessionLink = href ? parseSessionLink(href) : null;
  /*
    A local destination only reaches this component encoded: micromark rewrites
    the backslashes of a Windows path, the URL transform would blank the scheme,
    and the sanitizer would drop the href. The remark pass therefore hands the
    path over as `asterdesk-file:<encoded>` and it is decoded back here. That
    path is forwarded to the host as written — the main process decides what it
    may open (project, session scratch, attachments) — while `toWorkspaceRel`
    still handles the project-relative and `./` shapes.
  */
  const localFilePath = decodeLocalFileHref(href);
  const localFileTarget =
    !sessionLink && href && !/^https?:\/\//i.test(href)
      ? localFilePath ?? toWorkspaceRel(safeDecodeUri(href), root, baseDir)
      : null;
  const anchorClassName = [
    rest.className,
    localFileTarget ? "chat-markdown-file-link" : null,
  ]
    .filter(Boolean)
    .join(" ") || undefined;
  // Hovering a file link names the file it opens, not the encoded href.
  const anchorTitle = localFileTarget
    ? (localFilePath ?? displayPathFor(localFileTarget, root))
    : rest.title;

  /*
    Copying reports through the toast host: the menu closes the moment the item
    runs, so there is no button left to carry its own copied state.
  */
  const copyLink = async (target: string) => {
    try {
      await navigator.clipboard.writeText(target);
      showToast(t("settings.linkCopied", { defaultValue: "Link copied to clipboard" }), {
        variant: "success",
      });
    } catch {
      showToast(
        t("settings.linkCopyFailed", { defaultValue: "Couldn't copy link address" }),
        { variant: "error" },
      );
    }
  };

  /*
    A link keeps the renderer's own menu instead of the platform's so both
    destinations the app can send it to stay one press away. The surface is the
    shared pointer-anchored menu, which measures before it reveals, clamps inside
    the viewport, and owns dismissal and arrow-key navigation; only the items are
    link-specific.
  */
  const onContextMenu = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (!href) return;
    if (!/^https?:\/\//i.test(href)) {
      if (!localFileTarget) return;
      openContextMenu(event, {
        items: [
          {
            id: "reveal-file",
            label: t("settings.linkContextMenuRevealFile", {
              defaultValue: "Show in folder",
            }),
            icon: <IconFolderOpen size={14} />,
            onSelect: () => revealFileRef(localFileTarget, baseDir ?? undefined),
          },
        ],
      });
      return;
    }
    const target = href;
    openContextMenu(event, {
      items: [
        {
          id: "open-external",
          label: t("settings.linkContextMenuOpenExternal", {
            defaultValue: "Open in default browser",
          }),
          icon: <IconExternal size={14} />,
          onSelect: () => void api.browserOpenExternal(target),
        },
        {
          id: "open-workpanel",
          label: t("settings.linkContextMenuOpenWorkpanel", {
            defaultValue: "Open in work panel",
          }),
          icon: <IconGlobe size={14} />,
          onSelect: () => openUrl(target),
        },
        {
          id: "copy-address",
          label: t("settings.linkContextMenuCopy", {
            defaultValue: "Copy link address",
          }),
          icon: <IconCopy size={14} />,
          separatorBefore: true,
          onSelect: () => void copyLink(target),
        },
      ],
    });
  };

  // Plain click follows Link open destination. Modifier clicks fall through
  // to _blank, which main routes to shell.openExternal.

  const onClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (!href) return;
    if (/^https?:\/\//i.test(href)) {
      e.preventDefault();
      openHttpUrl(href);
      return;
    }
    if (localFileTarget) {
      e.preventDefault();
      openFileRef(localFileTarget, baseDir);
    }
  };
  if (sessionLink) return <SessionReferenceAnchor link={sessionLink} {...rest}>{children}</SessionReferenceAnchor>;
  return (
    <>
      <a
        {...rest}
        className={anchorClassName}
        href={href}
        title={anchorTitle}
        onClick={onClick}
        onContextMenu={onContextMenu}
        target="_blank"
        rel="noopener noreferrer"
      >
        {children}
      </a>
      <ContextMenu state={contextMenu} onClose={closeContextMenu} />
    </>
  );
}

/**
 * Local image references can't load over the renderer origin; the host
 * resolves them into a bounded data URL so they render inline. Missing,
 * escaped, or oversized files fall back to a chip. Remote images render
 * inline and click through to the browser tab.
 */
function MarkdownImage({
  node: _node,
  src,
  alt,
  ...rest
}: ComponentProps<"img"> & SourcePositionProps & { node?: unknown }) {
  const root = useAppStore((s) => s.workspace?.path);
  const baseDir = useContext(MarkdownBaseDirContext);
  const openFileRef = useOpenChatFileRef();
  const fileTitle = usePreviewTitle("file");
  const urlTitle = usePreviewTitle("url");
  const [previewOpen, setPreviewOpen] = useState(false);
  const source = typeof src === "string" ? src : "";
  const isRemote = /^https?:/i.test(source);
  const decoded = safeDecodeUri(source);
  const rel = isRemote ? null : toWorkspaceRel(decoded, root, baseDir);
  const attachmentRef =
    !isRemote && /^attachments\/[0-9a-f]{64}$/i.test(decoded.replace(/\\/g, "/"))
      ? decoded.replace(/\\/g, "/")
      : null;
  // Absolute scratch paths are authorized by the host, not workspace-only
  // resolution. Never pass the internal transport scheme to a browser <img>.
  const localRef = decodeLocalFileHref(source) ?? rel ?? attachmentRef;
  // Always run the hook before any branch so hook order stays stable when a
  // streaming src flips between remote and local. Remote images pass null.
  const dataUrl = useReferencedImageDataUrl(isRemote ? null : localRef);
  if (isRemote) {
    return (
      <img
        {...rest}
        src={source}
        alt={alt ?? ""}
        className="chat-image-remote"
        title={urlTitle}
        onClick={() => openHttpUrl(source)}
      />
    );
  }
  if (dataUrl) {
    return (
      <>
        <img
          {...rest}
          src={dataUrl}
          alt={alt ?? ""}
          className="chat-image-local"
          title={alt || localRef || source}
          role="button"
          tabIndex={0}
          onClick={(event) => { event.currentTarget.focus(); setPreviewOpen(true); }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              setPreviewOpen(true);
            }
          }}
        />
        {previewOpen ? <ImageLightbox name={alt || localRef?.split(/[\\/]/).pop()} dataUrl={dataUrl} onClose={() => setPreviewOpen(false)} /> : null}
      </>
    );
  }
  if (localRef) {
    return (
      <button
        type="button"
        className="chat-image-chip"
        {...sourcePositionProps(rest)}
        title={fileTitle}
        onClick={() => openFileRef(localRef, baseDir)}
      >
        <IconImage size={14} aria-hidden />
        <span>{alt || localRef.split("/").pop()}</span>
      </button>
    );
  }
  return <img {...rest} src={source} alt={alt ?? ""} />;
}

function Table({
  node,
  children,
  ...rest
}: ComponentProps<"table"> & { node?: Parameters<typeof markdownTableData>[0] }) {
  const { originalRaw } = useContext(MarkdownBlockContext);
  const data = useMemo(() => node ? markdownTableData(node, originalRaw) : null, [node, originalRaw]);
  const table = (
    <div className="table-wrap">
      <table {...rest}>{children}</table>
    </div>
  );
  return data ? <MarkdownTable {...data}>{table}</MarkdownTable> : table;
}

/** Inline audio player for audio URLs in markdown. */
function AudioBlock({
  node: _node,
  src,
  ...rest
}: ComponentProps<"audio"> & { node?: unknown }) {
  const source = typeof src === "string" ? src : "";
  return (
    <div className="chat-audio">
      <audio controls preload="metadata" src={source} {...rest} />
    </div>
  );
}

/** Inline video player for video URLs in markdown. */
function VideoBlock({
  node: _node,
  src,
  ...rest
}: ComponentProps<"video"> & { node?: unknown }) {
  const source = typeof src === "string" ? src : "";
  return (
    <div className="chat-video">
      <video controls preload="metadata" src={source} {...rest} />
    </div>
  );
}

// A parser may replace plain text with emphasis/list nodes after delimiters
// arrive. A remount of previously painted source must not restart its fade.
const StreamingCommittedPrefixContext = createContext(0);

type MarkdownSpanProps = ComponentProps<"span"> & {
  node?: unknown;
  "data-streaming-start"?: number;
};

function StreamingSpan({ node: _node, "data-streaming-start": start, style, ...rest }: MarkdownSpanProps) {
  const committedPrefix = useContext(StreamingCommittedPrefixContext);
  // Decide only on mount. Retained words keep their original animation; parser
  // replacements of old source remain opaque instead of fading a second time.
  const [alreadyVisible] = useState(() => start === undefined || start < committedPrefix);
  return <span {...rest} style={alreadyVisible ? { ...style, animation: "none", opacity: 1 } : style} />;
}

function MarkdownSpan({ node: _node, ...props }: MarkdownSpanProps) {
  if (props.className?.split(/\s+/).includes("streaming-fade-segment")) {
    return <StreamingSpan {...props} />;
  }
  return <span {...props} />;
}

const markdownComponents: Components = {
  span: MarkdownSpan,
  pre: PreBlock,
  code: InlineCode,
  a: Anchor,
  img: MarkdownImage,
  audio: AudioBlock,
  video: VideoBlock,
  table: Table,
};

const staticRemarkPlugins = [remarkMath];

// Extend the default schema only for the media elements rendered above, plus
// `remark-math`'s math classes on `<code>`: the default `language-*` allow list
// drops `math-display`, which leaves `rehype-katex` rendering TeX `\[ … \]`
// (single-line or mid-paragraph) as inline math instead of display math.
const sanitizeSchema = {
  ...defaultSchema,
  // The one scheme the remark pass encodes local file paths into. Everything
  // else keeps react-markdown's allow list, so `javascript:` and `data:` links
  // stay stripped.
  protocols: {
    ...defaultSchema.protocols,
    href: [...(defaultSchema.protocols?.href ?? []), LOCAL_FILE_HREF_SCHEME, SESSION_LINK_SCHEME],
    src: [...(defaultSchema.protocols?.src ?? []), LOCAL_FILE_HREF_SCHEME],
  },
  attributes: {
    ...defaultSchema.attributes,
    code: [["className", /^language-./, "math-inline", "math-display"]],
    img: [...(defaultSchema.attributes?.img || []), "src", "alt", "title", "className"],
    audio: ["src", "controls", "preload", "className"],
    video: ["src", "controls", "preload", "className", "poster"],
    source: ["src", "type"],
  },
  tagNames: [
    ...(defaultSchema.tagNames || []),
    "audio",
    "video",
    "source",
  ],
};

type StreamingHastNode = {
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
function rehypeStreamingTextSegments() {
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
              properties: { className: ["streaming-fade-segment"], "data-streaming-start": start },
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

const rehypePlugins = [rehypeRaw, [rehypeSanitize, sanitizeSchema], rehypeKatex] as Options["rehypePlugins"];
const streamingRehypePlugins = [
  rehypeRaw,
  [rehypeSanitize, sanitizeSchema],
  rehypeStreamingTextSegments,
  rehypeKatex,
] as Options["rehypePlugins"];

/* ---------- block splitting ---------- */

function parseBlocks(source: string): string[] {
  const blocks: string[] = [];
  let sourceOffset = 0;
  const hasWindowsLines = source.includes("\r\n");
  for (const token of lexer(source)) {
    if (!token.raw) continue;
    const start = sourceOffset;
    // Marked normalizes CRLF before tokenizing. Preserve original slices so
    // parser offsets and incremental block lengths still refer to stored text.
    if (hasWindowsLines) {
      for (let i = 0; i < token.raw.length; i++, sourceOffset++) {
        if (source[sourceOffset] === "\r" && source[sourceOffset + 1] === "\n") sourceOffset++;
      }
    } else {
      sourceOffset += token.raw.length;
    }
    const raw = source.slice(start, sourceOffset);
    // Fold blank-line runs into the previous block so joining blocks
    // reconstructs the source and block boundaries stay append-stable.
    if (token.type === "space" && blocks.length > 0) {
      blocks[blocks.length - 1] += raw;
    } else {
      blocks.push(raw);
    }
  }
  return blocks;
}

/*
 * Incremental re-lex: while streaming appends text, all blocks before the
 * last are settled (markdown blocks never merge backwards across a completed
 * boundary), so only the tail block is re-lexed each frame.
 */
function useBlocks(source: string, streaming: boolean) {
  const cacheRef = useRef({ consumed: "", blocks: [] as string[], protectedTail: false });
  return useMemo(() => {
    const cache = cacheRef.current;
    let stable: string[] = [];
    let tail = source;
    let continuedProtection = false;
    if (
      cache.blocks.length > 0 &&
      source.length >= cache.consumed.length &&
      source.startsWith(cache.consumed)
    ) {
      continuedProtection = cache.protectedTail;
      stable = cache.blocks.slice(0, -1);
      const lastStart =
        cache.consumed.length - cache.blocks[cache.blocks.length - 1].length;
      tail = source.slice(lastStart);
    }
    const protectedTail = (streaming || continuedProtection) && tail.length > MAX_STREAMING_MARKDOWN_TAIL_CODE_UNITS;
    const blocks = tail ? [...stable, ...(protectedTail ? [tail] : parseBlocks(tail))] : stable;
    cacheRef.current = { consumed: source, blocks, protectedTail };
    return { blocks, protectedTail };
  }, [source, streaming]);
}

const Block = memo(function MarkdownBlock({
  raw,
  originalRaw,
  sourceOffset,
  originalOffset,
  renderDiagrams,
  workspaceRoot,
  baseDir,
  animateStreaming,
}: {
  raw: string;
  originalRaw: string;
  sourceOffset: number;
  originalOffset: (offset: number) => number;
  renderDiagrams: boolean;
  workspaceRoot?: string | null;
  baseDir?: string;
  animateStreaming: boolean;
}) {
  const committedRaw = useRef("");
  const committedPrefix = raw.startsWith(committedRaw.current) ? committedRaw.current.length : 0;
  useLayoutEffect(() => { committedRaw.current = raw; }, [raw]);
  const context = useMemo(
    () => ({
      closedFence: isClosedFencedCodeBlock(raw),
      renderDiagrams,
      originalRaw,
    }),
    [raw, renderDiagrams, originalRaw],
  );
  const remarkPlugins = useMemo(
    () => [
      ...staticRemarkPlugins,
      // `originalRaw` still carries the TeX `\[ … \]` delimiters so the
      // bracket-display plugin can promote them to display math after
      // remark-math parses the pre-normalized `$$ … $$` form.
      remarkLatexBracketDisplay(originalRaw),
      remarkChatFileLinks(workspaceRoot, baseDir),
    ],
    [originalRaw, workspaceRoot, baseDir],
  );
  const positionedRehypePlugins = useMemo(
    () => [
      ...(animateStreaming ? streamingRehypePlugins! : rehypePlugins!),
      [rehypeSourcePositions, { offset: sourceOffset, originalOffset }],
    ] as Options["rehypePlugins"],
    [animateStreaming, sourceOffset, originalOffset],
  );
  return (
    <MarkdownBlockContext.Provider value={context}>
      <StreamingCommittedPrefixContext.Provider value={committedPrefix}>
      <ChatMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={positionedRehypePlugins}
        components={markdownComponents}
        urlTransform={chatUrlTransform}
      >
        {raw}
      </ChatMarkdown>
      </StreamingCommittedPrefixContext.Provider>
    </MarkdownBlockContext.Provider>
  );
});

export const Markdown = memo(function Markdown({
  source,
  renderDiagrams = true,
  baseDir,
  animateStreaming = false,
}: {
  source: string;
  renderDiagrams?: boolean;
  /** Workspace-relative directory of the source file, for `./` / `../` links. */
  baseDir?: string;
  /** Animate only newly mounted word runs in the live assistant tail. */
  animateStreaming?: boolean;
}) {
  const workspaceRoot = useAppStore((s) => s.workspace?.path);
  const oversized = source.length > MAX_SYNC_MARKDOWN_CODE_UNITS;
  // Check raw source before any currency, citation, math or block processing.
  const boundedSource = oversized ? "" : source;
  const { source: proseSource, offsetKey } = useMemo(() => prepareMarkdownCurrency(boundedSource), [boundedSource]);
  const originalOffset = useMemo(() => markdownCurrencyOffsetMapper(offsetKey), [offsetKey]);
  // Normalize once at the source level: marked's block lexer runs on the raw
  // text and would otherwise split `\[ … \]` display math whose body puts a
  // lone `=`/`-` (setext underline) or `+`/`*` (list marker) on its own line,
  // stranding `\[` and `\]` in different blocks so the delimiters escape as
  // literal `[`/`]`. The normalizer both rewrites the delimiters to `$$` and
  // flattens newlines inside every paired region, keeping the whole formula
  // inside a single markdown block. The rewrite is length-preserving, so we
  // can still slice the original text at the same offsets for downstream
  // plugins that need the pre-normalized delimiters.
  const normalizedSource = useMemo(
    () => normalizeLatexMathDelimiters(hideCitationMarkers(proseSource)),
    [proseSource],
  );
  // Currency escaping can expand bounded raw input; keep the parser bounded too.
  const exceedsParseBudget = oversized || normalizedSource.length > MAX_SYNC_MARKDOWN_CODE_UNITS;
  const { blocks, protectedTail } = useBlocks(exceedsParseBudget ? "" : normalizedSource, animateStreaming);
  const tailStart = protectedTail ? normalizedSource.length - blocks[blocks.length - 1].length : 0;
  let sourceOffset = 0;
  return (
    <MarkdownBaseDirContext.Provider value={baseDir ?? ""}>
      {blocks.map((raw, i) => {
        if (protectedTail && i === blocks.length - 1) return null;
        const start = sourceOffset;
        sourceOffset = start + raw.length;
        const originalRaw = proseSource.slice(start, start + raw.length);
        return (
          <Block
            key={i}
            raw={raw}
            originalRaw={originalRaw}
            sourceOffset={start}
            originalOffset={originalOffset}
            renderDiagrams={renderDiagrams}
            workspaceRoot={workspaceRoot}
            baseDir={baseDir}
            animateStreaming={animateStreaming}
          />
        );
      })}
      {exceedsParseBudget || protectedTail ? (
        <LargeTextPreview
          source={source}
          rangeStart={exceedsParseBudget ? 0 : originalOffset(tailStart)}
          streaming={animateStreaming}
        />
      ) : null}
    </MarkdownBaseDirContext.Provider>
  );
});
