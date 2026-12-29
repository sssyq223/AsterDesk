import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { resolveSideAskSelection } from "../lib/sideask";
import { transcriptViewMessages } from "../lib/transcript-reading";
import { useAppStore } from "../stores/app-store";
import { IconChevronRight, IconSearch, IconSliders, IconX } from "./icons";
import { TooltipButton } from "./ui";
import { SideAskConversation } from "./SideAskConversation";
import { SideAskModelControls } from "./SideAskModelControls";

export function SideAskPanel() {
  const { t } = useTranslation();
  const activeSessionId = useAppStore((state) => state.activeSessionId);
  const activeMessages = useAppStore((state) => state.messages);
  const views = useAppStore((state) => state.transcriptViews);
  const sessions = useAppStore((state) => state.sessions);
  const sessionMeta = useAppStore((state) => state.sessionMeta);
  const target = useAppStore((state) => state.sideAskPanelTarget);
  const openSideAskPanel = useAppStore((state) => state.openSideAskPanel);
  const closeSideAskPanel = useAppStore((state) => state.closeSideAskPanel);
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
  const [panelOpen, setPanelOpen] = useState(false);
  const [history, setHistory] = useState(false);
  const [question, setQuestion] = useState("");
  const [historyQuery, setHistoryQuery] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [width, setWidth] = useState(420);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const sending = useRef(false);
  const previousSession = useRef(activeSessionId);
  const previousTarget = useRef(target);
  const selection = useRef<{ messageId: string; selectedText: string } | null>(null);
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
  const open = panelOpen && (!target || target.sessionId === activeSessionId);
  const count = sideAskSessions.length;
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
    setPanelOpen(true);
    setHistory(false);
    setError("");
    setQuestion("");
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [target, activeSessionId]);
  useEffect(() => {
    if (previousSession.current === activeSessionId) return;
    previousSession.current = activeSessionId;
    previousTarget.current = null;
    setPanelOpen(false);
    setHistoryQuery("");
    setQuestion("");
    setError("");
    if (useAppStore.getState().sideAskPanelTarget?.sessionId !== activeSessionId)
      closeSideAskPanel();
  }, [activeSessionId, closeSideAskPanel]);
  useEffect(() => {
    const id = target?.childId;
    if (!id || !open) return;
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
  }, [load, target?.childId, open]);
  useEffect(() => {
    const pane = panelRef.current?.closest<HTMLElement>(".main-pane");
    if (!pane) return;
    pane.classList.toggle("sideask-workspace-open", open);
    pane.style.setProperty("--sideask-width", `${width}px`);
    return () => {
      pane.classList.remove("sideask-workspace-open");
      pane.style.removeProperty("--sideask-width");
    };
  }, [open, width]);

  const submit = async () => {
    const text = question.trim();
    const captured = target;
    if (
      !captured ||
      !text ||
      sending.current ||
      running ||
      captured.sessionId !== useAppStore.getState().activeSessionId
    )
      return;
    sending.current = true;
    setSubmitting(true);
    setError("");
    try {
      const prompt = selectedText
        ? `${t("chat.sideAskDefaultPrompt", { selection: selectedText })}\n\n${t("chat.sideAskUserQuestion", { question: text })}`
        : text;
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
  const collapse = () => {
    setPanelOpen(false);
    inputRef.current?.blur();
  };
  return (
    <>
      {count > 0 || open || target ? (
        <TooltipButton
          type="button"
          className={`sideask-panel-toggle no-drag ${open ? "active" : ""}`}
          tooltip={t("chat.sideAsk")}
          ariaLabel={t("chat.sideAsk")}
          aria-expanded={open}
          onPointerDown={() => {
            const selected = window.getSelection();
            const anchor = selected?.anchorNode;
            const element = anchor instanceof Element ? anchor : anchor?.parentElement;
            const messageId = element?.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;
            const selectedText = selected?.toString().trim().slice(0, 1000);
            selection.current =
              messageId && selectedText && !element?.closest(".sideask-panel")
                ? { messageId, selectedText }
                : null;
          }}
          onClick={() => {
            if (open) {
              collapse();
              return;
            }
            if (selection.current) {
              openSideAskPanel(selection.current.messageId, {
                selectedText: selection.current.selectedText,
              });
              selection.current = null;
            } else {
              setPanelOpen(true);
              setHistory(!target);
            }
          }}
        >
          <IconSliders size={15} />
          {count > 0 ? <span className="sideask-panel-count">{count}</span> : null}
        </TooltipButton>
      ) : null}
      {open ? (
        <aside className="sideask-panel no-drag" aria-label={t("chat.sideAsk")} ref={panelRef}>
          <div
            className="sideask-resize"
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={t("chat.sideAskResize")}
            aria-valuemin={320}
            aria-valuemax={640}
            aria-valuenow={width}
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId))
                setWidth(
                  Math.max(
                    320,
                    Math.min(
                      640,
                      (panelRef.current?.getBoundingClientRect().right ?? event.clientX) -
                        event.clientX,
                    ),
                  ),
                );
            }}
            onPointerUp={(event) => event.currentTarget.releasePointerCapture(event.pointerId)}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                event.preventDefault();
                setWidth((value) =>
                  Math.max(320, Math.min(640, value + (event.key === "ArrowLeft" ? 20 : -20))),
                );
              }
            }}
          />
          <div className="sideask-panel-header">
            <div>
              <div className="sideask-panel-title">{t("chat.sideAsk")}</div>
              <div className="sideask-panel-subtitle">{t("chat.sideAskPanelHint")}</div>
            </div>
            <button
              className="sideask-panel-close"
              aria-label={t("chat.sideAskHistory")}
              onClick={() => setHistory((value) => !value)}
            >
              <IconSearch size={15} />
            </button>
            <button
              className="sideask-panel-close"
              aria-label={t("chat.sideAskCollapse")}
              onClick={collapse}
            >
              <IconChevronRight size={15} />
            </button>
            <button
              className="sideask-panel-close"
              aria-label={t("common.close")}
              onClick={() => {
                closeSideAskPanel();
                setPanelOpen(false);
              }}
            >
              <IconX size={15} />
            </button>
          </div>
          {history ? (
            <div className="sideask-panel-history">
              <label className="sideask-panel-search">
                <IconSearch size={13} />
                <input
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
                  onClick={() => {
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
          ) : null}
          {target ? (
            <>
              <blockquote className="sideask-panel-source">
                <span>{t("chat.sideAskReply")}</span>
                <span>
                  {selectedText ||
                    source?.content?.slice(0, 1000) ||
                    target.displayQuestion ||
                    target.question}
                </span>
              </blockquote>
              {target.childId ? (
                <>
                  <SideAskModelControls
                    key={`model:${target.childId}`}
                    sessionId={target.childId}
                  />
                  {loading ? <div role="status">{t("chat.sideAskReplyLoading")}</div> : null}
                  <SideAskConversation
                    key={target.childId}
                    sessionId={target.childId}
                    question={target.question}
                    parentMessageId={target.messageId}
                  />
                </>
              ) : null}
              {error ? (
                <div className="sideask-panel-error" role="alert">
                  {error}
                  <button
                    type="button"
                    onClick={() => {
                      const captured = target;
                      const id = captured.childId;
                      if (id)
                        void load(id)
                          .then(() => {
                            if (useAppStore.getState().sideAskPanelTarget === captured)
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
              <div className="sideask-panel-compose">
                <textarea
                  ref={inputRef}
                  className="sideask-panel-input"
                  value={question}
                  onChange={(event) => setQuestion(event.target.value)}
                  aria-label={t(
                    target.childId ? "chat.sideAskFollowUpPlaceholder" : "chat.sideAskPlaceholder",
                  )}
                  placeholder={t(
                    target.childId ? "chat.sideAskFollowUpPlaceholder" : "chat.sideAskPlaceholder",
                  )}
                  rows={3}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault();
                      void submit();
                    }
                  }}
                />
                <div className="sideask-panel-actions">
                  <span>{t("chat.sideAskHint")}</span>
                  {running && target.childId ? (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        const captured = target;
                        void abort(captured.childId!).catch((reason) => {
                          if (useAppStore.getState().sideAskPanelTarget === captured)
                            setError(reason instanceof Error ? reason.message : String(reason));
                        });
                      }}
                    >
                      {t("chat.stopGenerating")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn primary"
                      disabled={!question.trim() || submitting}
                      onClick={() => void submit()}
                    >
                      {submitting ? t("chat.sideAskSending") : t("chat.send")}
                    </button>
                  )}
                </div>
              </div>
            </>
          ) : null}
        </aside>
      ) : null}
    </>
  );
}
