import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../lib/api";
import { resolveSideAskSelection } from "../lib/sideask";
import { useAppStore } from "../stores/app-store";
import { IconChevronRight, IconSearch, IconSliders, IconX } from "./icons";
import { Markdown } from "./Markdown";
import { TooltipButton } from "./ui";

export function SideAskPanel() {
  const { t } = useTranslation();
  const activeSessionId = useAppStore((state) => state.activeSessionId);
  const activeMessages = useAppStore((state) => state.messages);
  const sessions = useAppStore((state) => state.sessions);
  const sessionMeta = useAppStore((state) => state.sessionMeta);
  const runningSessions = useAppStore((state) => state.runningSessions);
  const target = useAppStore((state) => state.sideAskPanelTarget);
  const openSideAskPanel = useAppStore((state) => state.openSideAskPanel);
  const closeSideAskPanel = useAppStore((state) => state.closeSideAskPanel);
  const sideAskAssistantMessage = useAppStore((state) => state.sideAskAssistantMessage);
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelMode, setPanelMode] = useState<"ask" | "history">("history");
  const [question, setQuestion] = useState("");
  const [historyQuery, setHistoryQuery] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [sideAskReply, setSideAskReply] = useState<string | null>(null);
  const [sideAskReplyLoading, setSideAskReplyLoading] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const pendingToolbarSelectionRef = useRef<{
    messageId: string;
    selectedText: string;
  } | null>(null);

  const captureToolbarSelection = () => {
    if (typeof window === "undefined") return;
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;
    const selectedText = selection.toString().trim().slice(0, 1000);
    if (!selectedText) return;
    const anchor = selection.anchorNode;
    const anchorElement = anchor instanceof Element ? anchor : anchor?.parentElement;
    const messageElement = anchorElement?.closest<HTMLElement>("[data-message-id]");
    const messageId = messageElement?.dataset.messageId;
    if (messageId) pendingToolbarSelectionRef.current = { messageId, selectedText };
  };

  // The parent link exists on the session summary itself; `sessionMeta` only
  // carries it after the transcript header has loaded, so reading meta alone
  // reported zero asks on first paint and hid the toggle.
  const sideAskSessions = useMemo(
    () => sessions
      .map((session) => ({
        session,
        parent: session.sideAskParent ?? sessionMeta[session.id]?.sideAskParent,
      }))
      .filter(({ parent }) => Boolean(parent && parent.sessionId === activeSessionId && parent.question)),
    [activeSessionId, sessionMeta, sessions],
  );
  const sourceMessage = target && target.sessionId === activeSessionId
    ? activeMessages.find((message) => message.id === target.messageId)
    : undefined;
  const selectedText = resolveSideAskSelection(
    sourceMessage?.content,
    target?.displayQuestion || target?.question,
    target?.selectedText,
  );
  const selectedTextLabel = selectedText?.replace(/\s+/g, " ").trim() || "";
  const selectedTextPreview = selectedTextLabel.length > 36
    ? `${selectedTextLabel.slice(0, 36).trimEnd()}…`
    : selectedTextLabel;
  const defaultPrompt = selectedText
    ? t("chat.sideAskDefaultPrompt", { selection: selectedText })
    : "";
  const filteredSideAskSessions = useMemo(() => {
    const query = historyQuery.trim().toLocaleLowerCase();
    if (!query) return sideAskSessions;
    return sideAskSessions.filter(({ session, parent }) =>
      `${parent?.displayQuestion ?? ""}\n${parent?.question ?? ""}\n${parent?.selectedText ?? ""}\n${parent?.title ?? ""}\n${session.title}`
        .toLocaleLowerCase()
        .includes(query),
    );
  }, [historyQuery, sideAskSessions]);

  useEffect(() => {
    if (!target) return;
    setPanelOpen(true);
    setPanelMode("ask");
    // A historical marker is shown in the card above; keep the composer empty
    // so pressing Send cannot accidentally submit the same side question twice.
    setQuestion("");
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [target]);

  useEffect(() => {
    const childId = target?.childId;
    const expectedQuestion = target?.question?.trim();
    if (!childId || !expectedQuestion) {
      setSideAskReply(null);
      setSideAskReplyLoading(false);
      return;
    }
    let current = true;
    let timer: number | undefined;
    setSideAskReply(null);
    setSideAskReplyLoading(true);
    const loadReply = async () => {
      try {
        const detail = await api.getSession(childId, {
          conversationLimit: 10, contentLimit: 64 * 1024,
          toolContentLimit: 4096,
        });
        if (!current) return;
        const messages = detail.session?.messages ?? [];
        const questionIndex = messages.findIndex(
          (message) => message.role === "user" && message.content.trim() === expectedQuestion,
        );
        const reply = messages
          .slice(questionIndex >= 0 ? questionIndex + 1 : 0)
          .findLast((message) => message.role === "assistant" && message.content.trim())
          ?.content.trim() ?? null;
        setSideAskReply(reply);
        setSideAskReplyLoading(!reply && Boolean(runningSessions[childId]));
        if (!reply && runningSessions[childId]) {
          timer = window.setTimeout(() => void loadReply(), 700);
        }
      } catch {
        if (!current) return;
        setSideAskReplyLoading(Boolean(runningSessions[childId]));
        if (runningSessions[childId]) timer = window.setTimeout(() => void loadReply(), 1000);
      }
    };
    void loadReply();
    return () => {
      current = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [runningSessions, target?.childId, target?.question]);

  useEffect(() => {
    if (target && target.sessionId !== activeSessionId) {
      closeSideAskPanel();
      setPanelOpen(false);
    }
  }, [activeSessionId, closeSideAskPanel, target]);

  const submit = async () => {
    const text = question.trim();
    if (!target || !text || submitting) return;
    setSubmitting(true);
    try {
      const prompt = defaultPrompt
        ? `${defaultPrompt}\n\n${t("chat.sideAskUserQuestion", { question: text })}`
        : text;
      // SideAsk is deliberately one-shot. A new question creates a new branch
      // at the selected source message; an answered card is read-only.
      const accepted = target.childId
        ? false
        : await sideAskAssistantMessage(target.messageId, prompt, selectedText, text);
      if (accepted) setQuestion("");
    } finally {
      setSubmitting(false);
    }
  };

  const open = panelOpen || Boolean(target);
  const count = sideAskSessions.length;

  useEffect(() => {
    const shell = document.querySelector<HTMLElement>(".app-shell");
    shell?.classList.toggle("sideask-open", open);
    return () => shell?.classList.remove("sideask-open");
  }, [open]);

  return (
    <>
      {count > 0 || open ? (
      <TooltipButton
        type="button"
        className={`sideask-panel-toggle no-drag ${open ? "active" : ""}`}
        tooltip={t("chat.sideAsk")}
        ariaLabel={t("chat.sideAsk")}
        aria-expanded={open}
        onPointerDown={captureToolbarSelection}
        onClick={() => {
          if (open) {
            if (target) {
              closeSideAskPanel();
              setPanelMode("history");
            } else {
              setPanelOpen(false);
            }
          } else {
            const pendingSelection = pendingToolbarSelectionRef.current;
            pendingToolbarSelectionRef.current = null;
            if (pendingSelection) {
              openSideAskPanel(pendingSelection.messageId, {
                selectedText: pendingSelection.selectedText,
              });
              setPanelMode("ask");
            } else {
              setPanelOpen(true);
              setPanelMode("history");
              requestAnimationFrame(() => inputRef.current?.focus());
            }
          }
        }}
      >
        <IconSliders size={15} />
        {count > 0 ? <span className="sideask-panel-count">{count}</span> : null}
      </TooltipButton>
      ) : null}
      {open ? (
        <aside
          className={`sideask-panel no-drag ${target?.question ? "sideask-panel-card" : ""}`}
          aria-label={t("chat.sideAsk")}
        >
          <div className="sideask-panel-header">
            <div>
              <div className="sideask-panel-title">{t("chat.sideAsk")}</div>
              <div
                className="sideask-panel-subtitle"
                title={selectedTextLabel || undefined}
              >
                {selectedTextPreview
                  ? t("chat.sideAskSelectedHint", {
                      selection: selectedTextPreview,
                      defaultValue: "针对 {{selection}} 发起询问",
                    })
                  : t("chat.sideAskPanelHint", { defaultValue: "Ask beside the original conversation" })}
              </div>
            </div>
            <button
              type="button"
              className="sideask-panel-close"
              aria-label={t("common.close", { defaultValue: "Close" })}
              onClick={() => {
                closeSideAskPanel();
                setPanelOpen(false);
              }}
            >
              <IconX size={15} />
            </button>
          </div>
          {target && !target.question ? (
            <div className="sideask-panel-compose">
              {sourceMessage && !target.question ? (
                <div className="sideask-panel-source">
                  {selectedText
                    ? t("chat.sideAskSelectedText", { defaultValue: "Selected text" })
                    : t("chat.sideAskReply", { defaultValue: "Source content" })}
                  <span>
                    {selectedText || (sourceMessage.content || "").trim().slice(0, 180)}
                  </span>
                </div>
              ) : null}
              <textarea
                ref={inputRef}
                className="sideask-panel-input"
                value={question}
                onChange={(event) => setQuestion(event.target.value)}
                placeholder={t("chat.sideAskPlaceholder", {
                  defaultValue: "Ask about the selected word, sentence, or message without changing the original conversation…",
                })}
                rows={4}
                disabled={submitting}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    void submit();
                  }
                }}
              />
              <div className="sideask-panel-actions">
                <span>{t("chat.sideAskHint", { defaultValue: "Enter to send · Shift+Enter for a new line" })}</span>
                <button
                  type="button"
                  className="btn primary"
                  disabled={!question.trim() || submitting}
                  onClick={() => void submit()}
                >
                  {submitting ? t("chat.sideAskSending", { defaultValue: "Sending…" }) : t("chat.send")}
                </button>
              </div>
            </div>
          ) : null}
          {target?.question ? (
            <div className="sideask-panel-message-card">
              <div className="sideask-panel-message-block">
                <span>{t("chat.sideAskQuestion", { defaultValue: "Question" })}</span>
                <strong>{target.displayQuestion || target.question}</strong>
              </div>
              <div className="sideask-panel-message-block">
                <span>{t("chat.sideAskAnswer", { defaultValue: "Reply" })}</span>
                <div className="sideask-panel-answer">
                  {sideAskReplyLoading
                    ? t("chat.sideAskReplyLoading", { defaultValue: "Loading reply…" })
                    : sideAskReply ? (
                      <Markdown source={sideAskReply} renderDiagrams={false} />
                    ) : (
                      t("chat.sideAskNoReply", { defaultValue: "No reply yet" })
                    )}
                </div>
              </div>
            </div>
          ) : null}
          {panelMode === "history" ? (
            <div className="sideask-panel-history">
              <div className="sideask-panel-section-label">{t("chat.sideAskHistory", { defaultValue: "Side questions" })}</div>
              <label className="sideask-panel-search">
                <IconSearch size={13} aria-hidden />
                <input
                  type="search"
                  value={historyQuery}
                  onChange={(event) => setHistoryQuery(event.target.value)}
                  placeholder={t("chat.sideAskSearch", { defaultValue: "Search side questions" })}
                  aria-label={t("chat.sideAskSearch", { defaultValue: "Search side questions" })}
                />
              </label>
              {filteredSideAskSessions.map(({ session, parent }) => (
                <button
                  type="button"
                  className="sideask-panel-entry"
                  key={session.id}
                  onClick={() => {
                    if (!parent?.messageId) return;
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
                    <small>{parent?.title || session.title}</small>
                  </span>
                  <IconChevronRight size={14} />
                </button>
              ))}
              {filteredSideAskSessions.length === 0 ? (
                <div className="sideask-panel-empty">
                  {t("chat.sideAskNoResults", { defaultValue: "No matching side questions" })}
                </div>
              ) : null}
            </div>
          ) : null}
        </aside>
      ) : null}
    </>
  );
}
