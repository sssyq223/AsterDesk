import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { resolveSideAskSelection } from "../lib/sideask";
import { transcriptViewMessages } from "../lib/transcript-reading";
import { useAppStore } from "../stores/app-store";
import { IconArrowUp, IconChevronRight, IconClose, IconSearch, IconStop } from "./icons";
import { CentralDialog } from "./CentralDialog";
import { SideAskConversation } from "./SideAskConversation";
import { SideAskModelControls } from "./SideAskModelControls";

/** Tab content; WorkPanel owns visibility, sizing and close actions. */
export function SideAskPanel() {
  const { t } = useTranslation();
  const activeSessionId = useAppStore((state) => state.activeSessionId);
  const activeMessages = useAppStore((state) => state.messages);
  const views = useAppStore((state) => state.transcriptViews);
  const sessions = useAppStore((state) => state.sessions);
  const sessionMeta = useAppStore((state) => state.sessionMeta);
  const storedTarget = useAppStore((state) => state.sideAskPanelTarget);
  const target = storedTarget?.sessionId === activeSessionId ? storedTarget : null;
  const openSideAskPanel = useAppStore((state) => state.openSideAskPanel);
  const create = useAppStore((state) => state.sideAskAssistantMessage);
  const send = useAppStore((state) => state.sendPrompt);
  const abort = useAppStore((state) => state.abortSession);
  const load = useAppStore((state) => state.loadSideAskTranscript);
  const running = useAppStore((state) =>
    Boolean(
      target?.childId &&
        (state.runningSessions[target.childId] || state.agentStatuses[target.childId]?.isRunning),
    ),
  );
  const [history, setHistory] = useState(false);
  const [question, setQuestion] = useState("");
  const [historyQuery, setHistoryQuery] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const historyButtonRef = useRef<HTMLButtonElement>(null);
  const historyDialogRef = useRef<HTMLDivElement>(null);
  const historyInputRef = useRef<HTMLInputElement>(null);
  const visible = useAppStore((state) => state.workPanelOpen && state.activeWorkPanelTabId === "sideask");
  const sending = useRef(false);
  const previousSession = useRef(activeSessionId);
  const previousTarget = useRef(target);
  const sideAskSessions = useMemo(
    () =>
      sessions
        .map((session) => ({
          session,
          parent: session.sideAskParent ?? sessionMeta[session.id]?.sideAskParent,
        }))
        .filter(({ parent }) =>
          Boolean(parent && parent.sessionId === activeSessionId && parent.question),
        ),
    [sessions, sessionMeta, activeSessionId],
  );
  const source =
    target?.sessionId === activeSessionId
      ? transcriptViewMessages(
          activeMessages,
          activeSessionId ? views[activeSessionId] : undefined,
        ).find((row) => row.id === target?.messageId)
      : undefined;
  const selectedText =
    resolveSideAskSelection(
      source?.content,
      target?.displayQuestion || target?.question,
      target?.selectedText,
    ) ?? target?.selectedText;
  const filtered = sideAskSessions.filter(({ session, parent }) =>
    `${parent?.displayQuestion ?? ""}\n${parent?.question ?? ""}\n${parent?.selectedText ?? ""}\n${session.title}`
      .toLocaleLowerCase()
      .includes(historyQuery.trim().toLocaleLowerCase()),
  );

  useEffect(() => {
    if (!target || target.sessionId !== activeSessionId) return;
    const previous = previousTarget.current;
    previousTarget.current = target;
    if (
      previous &&
      !previous.childId &&
      target.childId &&
      previous.messageId === target.messageId &&
      previous.sessionId === target.sessionId
    )
      return;
    setHistory(false);
    setError("");
    setQuestion("");
    const frame = requestAnimationFrame(() => {
      const input = inputRef.current;
      if (input?.getClientRects().length) input.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [target, activeSessionId]);
  useEffect(() => {
    if (previousSession.current === activeSessionId) return;
    previousSession.current = activeSessionId;
    previousTarget.current = null;
    setHistoryQuery("");
    setQuestion("");
    setError("");
    setHistory(false);
  }, [activeSessionId]);
  useEffect(() => {
    const id = target?.childId;
    if (!id) {
      setLoading(false);
      return;
    }
    let current = true;
    setLoading(true);
    setError("");
    void load(id)
      .catch((reason) => {
        if (current) setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [load, target?.childId]);
  useEffect(() => {
    if (!visible) setHistory(false);
  }, [visible]);
  useEffect(() => {
    if (!history) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    historyInputRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setHistory(false);
        return;
      }
      if (event.key !== "Tab") return;
      const elements = historyDialogRef.current?.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled])");
      if (!elements?.length) return;
      const first = elements[0];
      const last = elements[elements.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.body.style.overflow = overflow;
      const restore = historyButtonRef.current ?? previous;
      if (restore?.isConnected && restore.getClientRects().length) restore.focus();
    };
  }, [history]);
  const sourceText = selectedText || source?.content || target?.displayQuestion || target?.question || "";
  const submit = async () => {
    const text = question.trim();
    const captured = target;
    if (
      !captured ||
      !text ||
      sending.current ||
      running ||
      loading ||
      captured.sessionId !== useAppStore.getState().activeSessionId
    )
      return;
    sending.current = true;
    setSubmitting(true);
    setError("");
    try {
      const prompt = text;
      const accepted = captured.childId
        ? await send(text, undefined, captured.childId)
        : await create(captured.messageId, prompt, selectedText, text);
      if (useAppStore.getState().activeSessionId !== captured.sessionId) return;
      const current = useAppStore.getState().sideAskPanelTarget;
      if (
        current !== captured &&
        !(
          current?.childId &&
          current.sessionId === captured.sessionId &&
          current.messageId === captured.messageId &&
          current.question === prompt &&
          !captured.childId
        )
      )
        return;
      if (accepted) setQuestion((value) => (value === question ? "" : value));
      else setError(t("chat.sideAskSendFailed"));
    } catch (reason) {
      if (useAppStore.getState().sideAskPanelTarget === captured)
        setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      sending.current = false;
      setSubmitting(false);
    }
  };
  return (
    <section className="sideask-panel no-drag" aria-label={t("chat.sideAsk")}>
      <div className="sideask-panel-header">
        {target ? (
          <blockquote className="sideask-panel-source" title={sourceText} aria-label={t("chat.sideAskReply") + ": " + sourceText}>
            {sourceText}
          </blockquote>
        ) : <span className="sideask-panel-empty">{t("chat.sideAskNoResults")}</span>}
        <button
          ref={historyButtonRef}
          type="button"
          className="sideask-panel-history-toggle"
          aria-label={t("chat.sideAskHistory")}
          aria-haspopup="dialog"
          aria-expanded={history}
          onClick={() => setHistory(true)}
        >
          <IconSearch size={15} aria-hidden />
        </button>
      </div>
      {history ? (
        <CentralDialog onClose={() => setHistory(false)}>
          <div ref={historyDialogRef} className="dialog sideask-history-dialog" role="dialog" aria-modal="true" aria-label={t("chat.sideAskHistory")}>
            <div className="sideask-history-dialog-head">
              <h2>{t("chat.sideAskHistory")}</h2>
              <button type="button" className="icon-btn" aria-label={t("common.close")} onClick={() => setHistory(false)}><IconClose size={16} aria-hidden /></button>
            </div>
            <div className="sideask-panel-history">
              <label className="sideask-panel-search">
                <IconSearch size={13} />
                <input
                  ref={historyInputRef}
                  type="search"
                  value={historyQuery}
                  onChange={(event) => setHistoryQuery(event.target.value)}
                  placeholder={t("chat.sideAskSearch")}
                  aria-label={t("chat.sideAskSearch")}
                />
              </label>
              {filtered.map(({ session, parent }) => (
                <button
                  type="button"
                  className="sideask-panel-entry"
                  key={session.id}
                  aria-current={target?.childId === session.id ? "true" : undefined}
                  onClick={() => {
                    setHistory(false);
                    if (parent?.messageId)
                      openSideAskPanel(parent.messageId, {
                        childId: session.id,
                        question: parent.question,
                        displayQuestion: parent.displayQuestion,
                        selectedText: parent.selectedText,
                      });
                  }}
                >
                  <span className="sideask-panel-entry-copy">
                    <span>{parent?.displayQuestion || parent?.question}</span>
                    <small>{session.title}</small>
                  </span>
                  <IconChevronRight size={14} />
                </button>
              ))}
              {!filtered.length ? (
                <div className="sideask-panel-empty">{t("chat.sideAskNoResults")}</div>
              ) : null}
            </div>
          </div>
        </CentralDialog>
      ) : null}
      {target ? (
        <>
          <div className="sideask-panel-thread">
            {target.childId ? (
              <>
                {loading ? (
                  <div className="sideask-panel-status" role="status">
                    {t("chat.sideAskReplyLoading")}
                  </div>
                ) : null}
                <SideAskConversation
                  key={target.childId}
                  sessionId={target.childId}
                  question={target.question}
                  parentMessageId={target.messageId}
                />
              </>
            ) : null}
          </div>
          {error ? (
            <div className="sideask-panel-error" role="alert">
              <span>{error}</span>
              <button
                type="button"
                onClick={() => {
                  const captured = target;
                  const id = captured.childId;
                  if (id)
                    void load(id)
                      .then(() => {
                        if (
                          useAppStore.getState().activeSessionId === captured.sessionId &&
                          useAppStore.getState().sideAskPanelTarget === captured
                        )
                          setError("");
                      })
                      .catch((reason) => {
                        if (useAppStore.getState().sideAskPanelTarget === captured)
                          setError(reason instanceof Error ? reason.message : String(reason));
                      });
                }}
              >
                {t("search.retry")}
              </button>
            </div>
          ) : null}
          <div className="composer-shell sideask-panel-compose">
            <div className="composer-input-wrap">
              <div className="composer-input-stage">
                <textarea
                  ref={inputRef}
                  className="composer-textarea sideask-panel-input"
                  value={question}
                  onChange={(event) => setQuestion(event.target.value)}
                  aria-label={t(
                    target.childId ? "chat.sideAskFollowUpPlaceholder" : "chat.sideAskPlaceholder",
                  )}
                  rows={1}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      void submit();
                    }
                  }}
                />
                {!question && (
                  <span className="composer-placeholder" aria-hidden="true">
                    {t(target.childId ? "chat.sideAskFollowUpPlaceholder" : "chat.sideAskPlaceholder")}
                  </span>
                )}
              </div>
            </div>
            <div className="composer-toolbar">
              <div className="composer-right sideask-panel-actions">
                {target.childId ? (
                  <SideAskModelControls key={`model:${target.childId}`} sessionId={target.childId} />
                ) : null}
                {running && target.childId ? (
                  <button
                    type="button"
                    className="stop-btn"
                    aria-label={t("chat.stopGenerating")}
                    title={t("chat.stopGenerating")}
                    onClick={() => {
                      const captured = target;
                      void abort(captured.childId!).catch((reason) => {
                        if (useAppStore.getState().sideAskPanelTarget === captured)
                          setError(reason instanceof Error ? reason.message : String(reason));
                      });
                    }}
                  >
                    <IconStop size={11} aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="send-btn"
                    aria-label={submitting ? t("chat.sideAskSending") : t("chat.send")}
                    title={submitting ? t("chat.sideAskSending") : t("chat.send")}
                    disabled={!question.trim() || submitting || loading}
                    onClick={() => void submit()}
                  >
                    <IconArrowUp size={15} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}
