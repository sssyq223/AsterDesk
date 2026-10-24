import { cachedImageSize, rememberImageSize } from "../../../lib/referenced-image-cache";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useBlockingOverlay } from "../../../lib/blocking-overlay";
import { useTranslation } from "react-i18next";
import type {
  MessageAttachment,
  MessageUsage,
  UiMessage,
} from "@asterdesk/shared";
import {
  formatCompactTokenCount,
  PROVIDER_RETRY_MAX_RETRIES,
  THINKING_LEVELS,
  type ThinkingLevel,
} from "@asterdesk/shared";
import { useOpenChatFileRef, useOpenPreviewTarget } from "../../../hooks/use-preview-target";
import { useDisclosureAnchorNotifier } from "../../../lib/disclosure-anchor-context";
import { isThinkingActive, resolveThinkingDisplayMode } from "../../../lib/turn-process";
import { TurnProcessDetailsContext, type TurnProcessDisclosureChoice } from "../../../lib/turn-process-context";
import { TranscriptSearchContext } from "../../../lib/transcript-search-context";
import { messageThinking as thinkingText } from "../../../lib/assistant-turns";
import { useReferencedImageDataUrl } from "../../../lib/use-referenced-image-data-url";
import { useVerifiedChatText } from "../../../hooks/use-verified-chat-text";
import { isHtmlFilePath } from "../../../lib/chat-links";
import {
  copyImageBlobToClipboard,
  copyImageElementToClipboard,
  downloadImageDataUrl,
} from "../../../lib/copy-image-to-clipboard";
import type { SourcePositionProps } from "../../../lib/markdown-source";
import {
  getToolAction,
  type BrowserToolAction,
  type ToolAction,
} from "../../../lib/tool-display";
import { calculateTokenRate } from "../../../lib/context-usage";
import { modelDisplayName } from "../../../lib/composer-models";
import { useAppStore } from "../../../stores/app-store";
import { Markdown, useCopy } from "../../../components/Markdown";
import { ContextMenu, useContextMenu } from "../../../components/ContextMenu";
import {
  IconArchive,
  IconAudio,
  IconBot,
  IconBrowser,
  IconBranch,
  IconCheck,
  IconChevronLeft,
  IconChevronDown,
  IconChevronRight,
  IconCircleAlert,
  IconCode,
  IconCopy,
  IconDownload,
  IconExternal,
  IconFileText,
  IconFolder,
  IconGlobe,
  IconImage,
  IconPencil,
  IconSearch,
  IconSheet,
  IconSparkles,
  IconCommandTerminal,
  IconVideo,
  IconWrench,
  IconX,
} from "../../../components/icons";
import { TooltipButton } from "../../../components/ui";

export function CopyButton({
  text,
  label,
  withLabel = false,
}: {
  text: string;
  label: string;
  withLabel?: boolean;
}) {
  const { copied, copy } = useCopy();
  const { t } = useTranslation();
  const tip = copied ? t("chat.copied") : label;
  if (withLabel) {
    return (
      <button
        className={`copy-btn ${copied ? "copied" : ""}`}
        title={tip}
        aria-label={label}
        onClick={() => copy(text)}
      >
        {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
        <span>{tip}</span>
      </button>
    );
  }
  return (
    <TooltipButton
      className={`copy-btn icon ${copied ? "copied" : ""}`}
      tooltip={tip}
      ariaLabel={label}
      onClick={() => copy(text)}
    >
      {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
    </TooltipButton>
  );
}
export function MessageMeta({
  modelId,
  providerId,
  usage,
  responseDurationMs,
  responseOutputTokens,
  actions,
}: {
  modelId?: string;
  providerId?: string;
  usage?: MessageUsage;
  responseDurationMs?: number;
  responseOutputTokens?: number;
  actions?: ReactNode;
}) {
  const { t } = useTranslation();
  const provider = useAppStore((s) => s.providers.find((item) => item.id === providerId));
  const catalog = useAppStore((s) => providerId ? s.providerModels[providerId] : undefined);
  const behaviorMode = useAppStore((s) => s.settings?.behaviorMode ?? "safe");
  const modelLabel = modelId ? modelDisplayName(modelId, provider, catalog) : undefined;
  const throughput = calculateTokenRate(
    responseOutputTokens ?? usage?.outputTokens ?? 0,
    responseDurationMs,
  );
  const showThroughput = !usage && throughput !== undefined;
  if (!modelId && !showThroughput && !actions) {
    return null;
  }
  return (
    <div className="message-meta">
      {modelId ? (
        <span className="message-meta-chip model" title={modelLabel}>
          {modelLabel}
        </span>
      ) : null}
      {modelId ? (
        <span className="message-meta-chip mode" title={t("settings.behaviorMode")}>
          {t(behaviorMode === "fast" ? "settings.behaviorModeFast" : "settings.behaviorModeSafe")}
        </span>
      ) : null}
      {showThroughput ? (
        <span className="message-meta-chip throughput">
          {t("chat.usageThroughputEstimated", {
            count: formatCompactTokenCount(throughput),
          })}
        </span>
      ) : null}
      {actions}
    </div>
  );
}

type AssistantErrorKind = "network" | "rateLimited" | "providerBusy" | "configuration" | "model" | "context" | "tool" | "provider";

function classifyAssistantError(error: NonNullable<UiMessage["error"]>): AssistantErrorKind {
  const haystack = `${error.code} ${error.message}`.toLowerCase();
  if (/overloaded|server busy|capacity|temporarily unavailable|\b503\b|\b529\b/.test(haystack)) return "providerBusy";
  if (/rate.?limit|too many requests|quota|\b429\b/.test(haystack)) return "rateLimited";
  if (/network|fetch failed|failed to fetch|enotfound|econn|etimedout|timeout|err_connection|ssl|cert_/.test(haystack)) return "network";
  if (/secret|unauthori[sz]ed|forbidden|not configured|invalid api|authentication|\b401\b|\b403\b/.test(haystack)) return "configuration";
  if (/context|token limit|prompt too large|too large|maximum context/.test(haystack)) return "context";
  if (/model|alias|deployment|\b404\b/.test(haystack)) return "model";
  if (/tool|command|shell|edit_|process_/.test(haystack)) return "tool";
  return "provider";
}

function assistantErrorKindIcon(kind: AssistantErrorKind) {
  return kind === "network" ? <IconGlobe size={13} />
    : kind === "configuration" || kind === "model" ? <IconWrench size={13} />
      : <IconCircleAlert size={13} />;
}

export function AssistantErrorMessage({ message }: { message: UiMessage }) {
  const { t } = useTranslation();
  const retryAssistantMessage = useAppStore((state) => state.retryAssistantMessage);
  const [open, setOpen] = useState(false);
  const detailsToggleRef = useRef<HTMLButtonElement | null>(null);
  const notifyDisclosureAnchor = useDisclosureAnchorNotifier();
  const detailsId = useId();
  const error = message.error;
  if (!error) return null;
  const localizedKey = `errors.${error.code}`;
  const localized = t(localizedKey);
  const retryAttempt = (() => {
    const details = error.details;
    if (!details || typeof details !== "object") return undefined;
    const value = (details as { retryAttempt?: unknown }).retryAttempt;
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  })();
  const retryExhausted =
    error.retriable === true &&
    retryAttempt !== undefined &&
    retryAttempt >= PROVIDER_RETRY_MAX_RETRIES;
  const summary = retryExhausted
    ? t("chat.retryExhausted", { attempts: retryAttempt })
    : localized === localizedKey
      ? t("chat.responseFailed")
      : localized;
  const kind = classifyAssistantError(error);
  const kindLabel = t(`chat.errorKind.${kind}`, {
    defaultValue: {
      network: "Network connection",
      rateLimited: "Rate limit",
      providerBusy: "Provider overloaded",
      configuration: "Configuration or authorization",
      model: "Model issue",
      context: "Context limit",
      tool: "Tool execution",
      provider: "Provider error",
    }[kind],
  });
  const configurationError = [
    "MODEL_NOT_CONFIGURED",
    "PROVIDER_SECRET_MISSING",
    "PROVIDER_UNAUTHORIZED",
  ].includes(error.code);
  const canRetry = error.retriable === true && !configurationError;
  // The transport errno is what separates DNS, TLS and socket failures for the user.
  const networkCode = (() => {
    const details = error.details;
    if (!details || typeof details !== "object") return undefined;
    const value = (details as { networkCode?: unknown }).networkCode;
    return typeof value === "string" ? value : undefined;
  })();

  return (
    <section className={`message-error kind-${kind}`} aria-label={t("chat.responseError")}>
      <div className="message-error-heading">
        <div className="message-error-copy">
          <span className={`message-error-kind kind-${kind}`}>
            {assistantErrorKindIcon(kind)}
            {kindLabel}
          </span>
          <strong>{summary}</strong>
          <code>
            {error.code}
            {networkCode ? ` · ${networkCode}` : ""}
          </code>
        </div>
        <div className="message-error-actions">
          <button
            type="button"
            ref={detailsToggleRef}
            className="message-error-toggle"
            aria-expanded={open}
            aria-controls={detailsId}
            onClick={() => {
              // The raw detail block changes the row's height, so this manual
              // disclosure holds its own reading position like the others
              // (#324).
              notifyDisclosureAnchor?.(detailsToggleRef.current);
              setOpen((current) => !current);
            }}
          >
            <IconChevronRight size={12} aria-hidden />
            {open ? t("chat.hideErrorDetails") : t("chat.showErrorDetails")}
          </button>
          {canRetry ? (
            <button
              type="button"
              className="copy-btn"
              onClick={() => void retryAssistantMessage(message.id)}
            >
              {t("errors.action.retry")}
            </button>
          ) : null}
          {configurationError ? (
            <button
              type="button"
              className="copy-btn"
              onClick={() => {
                useAppStore.getState().setSettingsTab("agent");
                useAppStore.getState().setPage("settings");
              }}
            >
              {t("errors.action.openSettings")}
            </button>
          ) : null}
        </div>
      </div>
      <div
        id={detailsId}
        className={`message-error-details ${open ? "open" : ""}`}
        hidden={!open}
      >
        <dl>
          {message.providerId ? (
            <>
              <dt>{t("chat.errorProvider")}</dt>
              <dd>{message.providerId}</dd>
            </>
          ) : null}
          {message.modelId ? (
            <>
              <dt>{t("chat.errorModel")}</dt>
              <dd>{message.modelId}</dd>
            </>
          ) : null}
        </dl>
        <div className="message-error-raw">
          <pre className="selectable">{error.message}</pre>
          <CopyButton text={error.message} label={t("chat.copyErrorDetails")} />
        </div>
      </div>
    </section>
  );
}

export const TOOL_ACTION_KEYS: Record<ToolAction, string> = {
  read: "chat.toolRead",
  list: "chat.toolListed",
  search: "chat.toolSearched",
  write: "chat.toolWrote",
  edit: "chat.toolEdited",
  run: "chat.toolRan",
  fetch: "chat.toolFetched",
  fork: "chat.toolUsed",
  delegate: "chat.toolDelegated",
  use: "chat.toolUsed",
};

/**
 * A lifecycle row says what it did to subagents, not that it "delegated":
 * `Task` is the only call that delegates (ADR 0062, ADR 0089, D268).
 */
export const LIFECYCLE_LABEL_KEYS: Record<"wait" | "list" | "stop", string> = {
  wait: "chat.subagentWaited",
  list: "chat.subagentListed",
  stop: "chat.subagentStopped",
};

/** A wait in progress is the one lifecycle row that visibly takes time. */
export const LIFECYCLE_RUNNING_KEYS: Record<"wait" | "list" | "stop", string> = {
  wait: "chat.subagentWaiting",
  list: "chat.subagentListing",
  stop: "chat.subagentStopping",
};

export const TOOL_RUNNING_KEYS: Record<ToolAction, string> = {
  read: "chat.toolReading",
  list: "chat.toolListing",
  search: "chat.toolSearching",
  write: "chat.toolWriting",
  edit: "chat.toolEditing",
  run: "chat.toolRunning",
  fetch: "chat.toolFetching",
  fork: "chat.toolUsing",
  delegate: "chat.toolDelegating",
  use: "chat.toolUsing",
};

function BrowserSiteIcon({ favicon }: { favicon?: string }) {
  const [failed, setFailed] = useState(false);
  if (!favicon || failed) return <IconGlobe size={15} aria-hidden />;
  return (
    <img
      className="tool-row-site-favicon"
      src={favicon}
      alt=""
      aria-hidden
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

export function ToolActionIcon({
  action,
  browserAction,
  favicon,
}: {
  action: ToolAction;
  /** Browser calls are classified as fetch for summaries, but deserve the
   * browser glyph so the transcript makes the operation source obvious. */
  browserAction?: BrowserToolAction | null;
  favicon?: string;
}) {
  const props = { size: 15, "aria-hidden": true };
  if (browserAction) return <BrowserSiteIcon favicon={favicon} />;
  switch (action) {
    case "read":
      return <IconFileText {...props} />;
    case "list":
      return <IconFolder {...props} />;
    case "search":
      return <IconSearch {...props} />;
    case "write":
    case "edit":
      return <IconPencil {...props} />;
    case "run":
      return <IconCommandTerminal {...props} />;
    case "fetch":
      return <IconGlobe {...props} />;
    case "fork":
      return <IconBranch {...props} />;
    case "delegate":
      return <IconBot {...props} />;
    default:
      return <IconWrench {...props} />;
  }
}

/**
 * Automatic disclosure is deliberately separate from user disclosure state.
 * A running process may open its latest details and close them when it settles.
 * The outer turn process force-closes when the turn completes even if the user
 * interacted during streaming; after completion, the user can expand it again.
 * Layout effects keep the automatic transition from moving the transcript for a
 * painted frame.
 *
 * A *manual* toggle also hands its own title to the scroller that owns it,
 * before the state changes (#324): the height under the click may keep changing
 * for several frames, and the reader's place in the transcript is the one thing
 * that must not move while it does. The automatic transition below goes through
 * `setOpen` directly and never claims a reading position.
 */
export function useAutomaticDisclosure(
  automaticOpen: boolean,
  revealRequest?: number,
  memory?: TurnProcessDisclosureChoice,
  automaticCloseDelayMs = 0,
  forceCloseOnSettle = false,
  preserveOpenOnSettle = false,
) {
  const [open, setOpen] = useState(memory?.open ?? (automaticOpen || revealRequest !== undefined));
  const notifyAnchor = useDisclosureAnchorNotifier();
  const titleRef = useRef<HTMLButtonElement | null>(null);
  const userInteractedRef = useRef(memory?.open !== undefined);
  const previousAutomaticOpenRef = useRef(automaticOpen);
  const automaticCloseTimerRef = useRef<number | undefined>(undefined);
  const openRef = useRef(open);
  openRef.current = open;

  useLayoutEffect(() => {
    if (previousAutomaticOpenRef.current === automaticOpen) return;
    previousAutomaticOpenRef.current = automaticOpen;
    if (!automaticOpen && forceCloseOnSettle) {
      if (automaticCloseTimerRef.current !== undefined) {
        window.clearTimeout(automaticCloseTimerRef.current);
        automaticCloseTimerRef.current = undefined;
      }
      setOpen(false);
      openRef.current = false;
      if (memory) memory.open = false;
      return;
    }
    // Some disclosures represent the live execution trace itself. Once the
    // user has seen that trace, keep it open after the run settles; only an
    // explicit click should collapse it. This prevents the completed answer
    // from making the process jump shut immediately after streaming ends.
    if (!automaticOpen && preserveOpenOnSettle) return;
    if (userInteractedRef.current) return;
    if (automaticCloseTimerRef.current !== undefined) {
      window.clearTimeout(automaticCloseTimerRef.current);
      automaticCloseTimerRef.current = undefined;
    }
    if (automaticOpen || automaticCloseDelayMs <= 0) {
      setOpen(automaticOpen);
      return;
    }
    const timer = window.setTimeout(() => {
      automaticCloseTimerRef.current = undefined;
      setOpen(false);
    }, automaticCloseDelayMs);
    automaticCloseTimerRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (automaticCloseTimerRef.current === timer) {
        automaticCloseTimerRef.current = undefined;
      }
    };
  }, [automaticCloseDelayMs, automaticOpen, forceCloseOnSettle, memory]);

  const claim = useCallback(() => {
    userInteractedRef.current = true;
    if (automaticCloseTimerRef.current !== undefined) {
      window.clearTimeout(automaticCloseTimerRef.current);
      automaticCloseTimerRef.current = undefined;
    }
    if (memory) memory.open = openRef.current;
  }, [memory]);

  useLayoutEffect(() => {
    if (revealRequest === undefined) return;
    if (memory?.revealRequest === revealRequest) return;
    claim();
    setOpen(true);
    openRef.current = true;
    if (memory) {
      memory.open = true;
      memory.revealRequest = revealRequest;
    }
  }, [claim, revealRequest, memory]);

  const toggle = useCallback(() => {
    claim();
    notifyAnchor?.(titleRef.current);
    setOpen((value) => !value);
    openRef.current = !openRef.current;
    if (memory) memory.open = openRef.current;
  }, [claim, notifyAnchor, memory]);

  const collapse = useCallback(() => {
    claim();
    notifyAnchor?.(titleRef.current);
    setOpen(false);
    openRef.current = false;
    if (memory) memory.open = false;
  }, [claim, notifyAnchor, memory]);

  return { open, toggle, collapse, claim, titleRef };
}

/** Actions whose path/url argument makes sense to preview in the panel. */
export const PREVIEWABLE_ACTIONS = new Set<ToolAction>(["read", "write", "edit", "fetch"]);

export function fileChipIcon(name: string, kind?: "image" | "file") {
  if (kind === "image" || /\.(avif|bmp|gif|heic|jpe?g|png|tiff?|webp)$/i.test(name)) {
    return IconImage;
  }
  if (
    /\.(cjs|css|go|html?|java|js|json|jsx|kt|mjs|php|py|rb|rs|sh|sql|svelte|swift|toml|ts|tsx|vue|ya?ml)$/i.test(
      name,
    )
  ) {
    return IconCode;
  }
  if (/\.(7z|bz2|gz|jar|rar|tar|zip)$/i.test(name)) return IconArchive;
  if (/\.(csv|ods|xls|xlsx)$/i.test(name)) return IconSheet;
  if (/\.(flac|m4a|mp3|ogg|wav)$/i.test(name)) return IconAudio;
  if (/\.(avi|mkv|m4v|mov|mp4|webm)$/i.test(name)) return IconVideo;
  return IconFileText;
}

/** Compact leaf-name chip matching the composer file node (D320). */
export function FileRefChip({
  name,
  path,
  kind,
  onOpen,
  ...position
}: {
  name: string;
  path: string;
  kind?: "image" | "file";
  onOpen: (path: string) => void;
} & SourcePositionProps) {
  const { t } = useTranslation();
  const Icon = fileChipIcon(name, kind);
  const html = isHtmlFilePath(path) || isHtmlFilePath(name);
  return (
    <button
      type="button"
      className="composer-chip chat-file-chip"
      {...position}
      title={`${html ? t("chat.previewUrl") : t("chat.openFile")} — ${path}`}
      aria-label={`${name} — ${path}`}
      onClick={() => onOpen(path)}
    >
      <span className="composer-chip-icon" aria-hidden>
        <Icon size={13} />
      </span>
      <span className="composer-chip-name">{name}</span>
    </button>
  );
}

/**
 * User-message image attachment as a thumbnail. The host resolves the ref
 * into a bounded data URL; an unresolvable load falls back to the file chip.
 * Clicking opens a body-portaled modal, outside transcript containment.
 */
export function MessageAttachmentImage({
  attachment,
  onOpenFile,
  galleryId,
}: {
  attachment: MessageAttachment;
  onOpenFile: (path: string) => void;
  galleryId?: string;
}) {
  const dataUrl = useReferencedImageDataUrl(attachment.ref, attachment.mimeType);
  const [measured, setMeasured] = useState<{ src: string; width: number; height: number } | null>(null);
  const intrinsicSize = cachedImageSize(dataUrl) ??
    (measured?.src === dataUrl ? measured : null);
  const [preview, setPreview] = useState<{ images: ImageLightboxItem[]; index: number } | null>(null);
  if (!dataUrl) {
    return (
      <span
        className="message-attachment-image-slot"
        data-image-ref={attachment.ref}
        data-image-mime={attachment.mimeType}
        data-image-name={attachment.name}
        aria-busy="true"
      >
        <FileRefChip name={attachment.name} path={attachment.ref} kind="image" onOpen={onOpenFile} />
      </span>
    );
  }
  const openPreview = () => {
    const fallback = { name: attachment.name, dataUrl };
    const collected = galleryId ? collectImageGallery(galleryId, fallback) : [fallback];
    setPreview({
      images: collected,
      index: Math.max(0, collected.findIndex((image) => image.dataUrl === dataUrl)),
    });
  };
  const fitted = intrinsicSize
    ? fitMessageThumbnail(intrinsicSize.width, intrinsicSize.height)
    : null;
  const imageWidth = fitted?.width;
  const imageHeight = fitted?.height;
  return (
    <>
      <button
        type="button"
        className={`message-attachment-image${fitted ? "" : " is-loading"}`}
        role="listitem"
        title={attachment.name}
        onClick={openPreview}
        data-image-gallery={galleryId}
        data-image-preview-src={dataUrl}
        data-image-preview-name={attachment.name}
        data-image-ref={attachment.ref}
        data-image-mime={attachment.mimeType}
      >
        <img
          src={dataUrl}
          alt={attachment.name}
          style={imageWidth && imageHeight ? { width: imageWidth, height: imageHeight } : undefined}
          onLoad={(event) => {
            const image = event.currentTarget;
            if (image.naturalWidth > 0 && image.naturalHeight > 0) {
              rememberImageSize(dataUrl, image.naturalWidth, image.naturalHeight);
            setMeasured({ src: dataUrl, width: image.naturalWidth, height: image.naturalHeight });
            }
          }}
        />
      </button>
      {preview ? (
        <ImageLightbox
          images={preview.images}
          initialIndex={preview.index}
          onClose={() => setPreview(null)}
        />
      ) : null}
    </>
  );
}

const MESSAGE_THUMBNAIL_MAX = 160;

function fitMessageThumbnail(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, MESSAGE_THUMBNAIL_MAX / width, MESSAGE_THUMBNAIL_MAX / height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export type ImageLightboxItem = {
  name: string;
  dataUrl: string;
};

export function collectImageGallery(
  galleryId: string,
  fallback: ImageLightboxItem,
): ImageLightboxItem[] {
  const items = Array.from(
    document.querySelectorAll<HTMLElement>("[data-image-gallery]"),
  )
    .filter((node) => node.dataset.imageGallery === galleryId)
    .flatMap((node) => {
      const dataUrl = node.dataset.imagePreviewSrc;
      if (!dataUrl) return [];
      return [{
        dataUrl,
        name: node.dataset.imagePreviewName || fallback.name,
      }];
    });
  return items.length ? items : [fallback];
}

export function ImageLightbox({
  name,
  dataUrl,
  images,
  initialIndex = 0,
  onClose,
}: {
  name?: string;
  dataUrl?: string;
  images?: readonly ImageLightboxItem[];
  initialIndex?: number;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { contextMenu, openContextMenu, closeContextMenu } = useContextMenu();
  const showToast = useAppStore((state) => state.showToast);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const entries = images?.length
    ? images
    : [{ name: name || "", dataUrl: dataUrl || "" }];
  const [activeIndex, setActiveIndex] = useState(() =>
    Math.min(Math.max(initialIndex, 0), Math.max(entries.length - 1, 0)),
  );
  const active = entries[Math.min(activeIndex, entries.length - 1)] || entries[0];
  const activeName = active?.name || name || "";
  const activeDataUrl = active?.dataUrl || dataUrl || "";
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  useBlockingOverlay();
  useEffect(() => {
    const image = imageRef.current;
    if (!image) return;
    let current = true;
    setStatus("loading");
    setSize(null);
    void image.decode().then(
      () => {
        if (!current) return;
        if (image.naturalWidth > 0 && image.naturalHeight > 0) {
          setSize({ width: image.naturalWidth, height: image.naturalHeight });
          setStatus("ready");
        } else {
          setStatus("error");
        }
      },
      () => { if (current) setStatus("error"); },
    );
    return () => { current = false; };
  }, [activeDataUrl]);
  useLayoutEffect(() => {
    const previous = document.activeElement;
    const dialog = dialogRef.current!;
    dialog.showModal();
    return () => {
      dialog.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const onOutsidePointerDown = (event: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      if (
        event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom
      ) {
        onClose();
      }
    };
    window.addEventListener("pointerdown", onOutsidePointerDown, true);
    return () => window.removeEventListener("pointerdown", onOutsidePointerDown, true);
  }, [onClose]);
  useLayoutEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const resize = () => setViewport({ width: element.clientWidth, height: element.clientHeight });
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const fit = size && viewport.width > 0 && viewport.height > 0
    ? Math.min(1, viewport.width / size.width, viewport.height / size.height)
    : 1;
  const imageStyle = size
    ? { width: size.width * fit, height: size.height * fit }
    : undefined;
  const copyImage = useCallback(async () => {
    try {
      const image = imageRef.current;
      if (image?.complete && image.naturalWidth > 0 && image.naturalHeight > 0) {
        try {
          await copyImageElementToClipboard(image);
          showToast(t("chat.copied"), { variant: "success" });
          return;
        } catch {
          // A cross-origin preview may taint the canvas. Keep the original
          // blob path as a fallback for previews that can still be fetched.
        }
      }
      const response = await fetch(activeDataUrl);
      if (!response.ok) throw new Error(`Image preview request failed: ${response.status}`);
      await copyImageBlobToClipboard(await response.blob());
      showToast(t("chat.copied"), { variant: "success" });
    } catch {
      showToast(t("chat.copyFailed"), { variant: "error" });
    }
  }, [activeDataUrl, showToast, t]);
  const move = useCallback((direction: number) => {
    setActiveIndex((current) =>
      Math.min(Math.max(current + direction, 0), entries.length - 1),
    );
  }, [entries.length]);
  return createPortal(
    <>
    <dialog ref={dialogRef} className="image-lightbox" role="dialog" aria-modal="true" aria-label={activeName}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c") {
          event.preventDefault();
          void copyImage();
          return;
        }
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          move(event.key === "ArrowLeft" ? -1 : 1);
        }
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        openContextMenu(event, {
          label: t("chat.imagePreview.title"),
          items: [{
            id: "copy-image",
            label: t("chat.copy"),
            icon: <IconCopy size={14} />,
            onSelect: () => { void copyImage(); },
          }, {
            id: "download-image",
            label: t("chat.imagePreview.download"),
            icon: <IconDownload size={14} />,
            disabled: status !== "ready" || !activeDataUrl,
            onSelect: () => { downloadImageDataUrl(activeDataUrl, activeName); },
          }],
        });
      }}
      onClick={(event) => { event.stopPropagation(); if (event.target === event.currentTarget) onClose(); }}>
      <div className="image-lightbox-panel">
        <div className="image-lightbox-toolbar">
          <span className="image-lightbox-name">{activeName}</span>
          <div className="image-lightbox-actions">
            {entries.length > 1 ? (
              <span className="image-lightbox-position" role="status">
                {t("chat.imagePreview.position", { current: activeIndex + 1, total: entries.length })}
              </span>
            ) : null}
            <button type="button" autoFocus className="image-lightbox-close" onClick={onClose} aria-label={t("common.close")} title={t("common.close")}><IconX size={20} /></button>
          </div>
        </div>
        <div className="image-lightbox-viewport" ref={viewportRef} aria-busy={status === "loading"}>
          {status !== "ready" ? <div className="image-lightbox-status" role="status">{t(status === "error" ? "chat.imagePreview.error" : "common.loading")}</div> : null}
          {entries.length > 1 ? <div className="image-lightbox-navigation" role="group" aria-label={t("chat.imagePreview.title")}>
            <button
              type="button"
              className="image-lightbox-nav image-lightbox-nav-side image-lightbox-nav-previous"
              disabled={activeIndex === 0}
              onClick={() => move(-1)}
              aria-label={t("chat.imagePreview.previous")}
              title={t("chat.imagePreview.previous")}
            ><IconChevronLeft size={18} /></button>
            <button
              type="button"
              className="image-lightbox-nav image-lightbox-nav-side image-lightbox-nav-next"
              disabled={activeIndex === entries.length - 1}
              onClick={() => move(1)}
              aria-label={t("chat.imagePreview.next")}
              title={t("chat.imagePreview.next")}
            ><IconChevronRight size={18} /></button>
          </div> : null}
          <img ref={imageRef} key={activeDataUrl} className="image-lightbox-image" src={activeDataUrl} alt={activeName} draggable={false}
            onLoad={(event) => { setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight }); setStatus("ready"); }}
            onError={() => setStatus("error")}
            style={imageStyle} />
        </div>
      </div>
    </dialog>
      <ContextMenu state={contextMenu} onClose={closeContextMenu} portalTarget={dialogRef.current} />
    </>, document.body,
  );
}

/** Plain user text: @paths become composer-like chips; URLs stay text links. */
export function LinkifiedText({ text, attachments }: { text: string; attachments?: readonly MessageAttachment[] }) {
  const { t } = useTranslation();
  const openTarget = useOpenPreviewTarget();
  const openFileRef = useOpenChatFileRef();
  const segments = useVerifiedChatText(text, attachments);
  let offset = 0;
  return (
    <>
      {segments.map((segment, index) => {
        const start = offset;
        offset += segment.text.length;
        const position = { "data-source-start": start, "data-source-end": offset };
        return segment.kind === "text" ? (
          <span key={index} {...position}>{segment.text}</span>
        ) : segment.target.kind === "file" ? (
          <FileRefChip
            key={index}
            name={segment.label}
            path={segment.target.path}
            onOpen={openFileRef}
            {...position}
          />
        ) : (
          <TooltipButton
            key={index}
            type="button"
            className="chat-text-link"
            {...position}
            tooltip={t("chat.previewUrl")}
            ariaLabel={segment.text}
            onClick={() => openTarget(segment.target)}
          >
            {segment.text}
          </TooltipButton>
        );
      })}
    </>
  );
}

/** Definition name a `Task` row delegated to, from the rows it produced or,
 * before any arrived, from the call's own argument. */


export function DisclosureCollapseRail({
  label,
  onCollapse,
}: {
  label: string;
  onCollapse: () => void;
}) {
  return (
    <TooltipButton
      type="button"
      className="disclosure-collapse-rail"
      ariaLabel={label}
      tooltip={label}
      onClick={onCollapse}
    />
  );
}

export const ThinkingRow = memo(function ThinkingRow({
  message,
  streaming,
  autoOpen = false,
  onUserInteraction,
}: {
  message: UiMessage;
  streaming: boolean;
  autoOpen?: boolean;
  onUserInteraction?: () => void;
}) {
  const { t } = useTranslation();
  const detailsId = useId();
  const search = useContext(TranscriptSearchContext);
  const processDetails = useContext(TurnProcessDetailsContext);
  const disclosure = useAutomaticDisclosure(autoOpen,
    search?.messageId === message.id ? search.requestId : undefined);
  const { open, toggle: toggleDisclosure, collapse: collapseDisclosure } = disclosure;
  const titleRef = disclosure.titleRef;
  const toggleRow = useCallback(() => {
    onUserInteraction?.();
    toggleDisclosure();
  }, [onUserInteraction, toggleDisclosure]);
  const collapseRow = useCallback(() => {
    onUserInteraction?.();
    collapseDisclosure();
  }, [collapseDisclosure, onUserInteraction]);
  const compact = useAppStore(
    (state) => resolveThinkingDisplayMode(state.settings?.thinkingDisplayMode) === "compact",
  );
  const text = thinkingText(message);
  const summary = text
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*|__|`|~~/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const latestThought = text
    .split("\n")
    .map((line) => line.replace(/^#+\s*|\*\*/g, "").trim())
    .filter(Boolean)
    .at(-1) ?? summary;
  if (compact && !processDetails) {
    return (
      <div
        className="tool-row-thinking-preview"
        role="status"
        aria-live={streaming ? "polite" : undefined}
      >
        {streaming ? latestThought : summary}
      </div>
    );
  }
  return (
    <div className={`tool-row thinking ${open ? "open" : ""}`}>
      <button
        ref={titleRef}
        className="tool-row-header"
        aria-expanded={open}
        aria-controls={detailsId}
        aria-label={t(open ? "chat.thinkingHide" : "chat.thinkingShow")}
        onClick={toggleRow}
      >
        <span className="tool-row-icon">
          <IconSparkles size={15} aria-hidden />
        </span>
        <span className={`tool-row-name ${streaming ? "running" : ""}`}>
          {streaming ? "正在思考" : "已思考"}
        </span>
        <span className="tool-row-caret" aria-hidden>
          <IconChevronRight size={12} />
        </span>
      </button>
      {!open && !streaming && summary ? (
        <div className="tool-row-thinking-preview">{summary}</div>
      ) : null}
      {open ? (
        <div className="tool-row-body" id={detailsId}>
          <DisclosureCollapseRail
            label={t("chat.thinkingHide")}
            onCollapse={collapseRow}
          />
          <div className="prose-chat thinking-prose">
            <Markdown source={text} renderDiagrams={false} />
          </div>
        </div>
      ) : null}
    </div>
  );
}, (previous, next) =>
  previous.message === next.message &&
  previous.streaming === next.streaming &&
  previous.autoOpen === next.autoOpen &&
  previous.onUserInteraction === next.onUserInteraction,
);
