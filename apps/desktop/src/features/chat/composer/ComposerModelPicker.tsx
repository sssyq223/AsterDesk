import { useAppStore } from "../../../stores/app-store";
import { sessionFastModeActive } from "../../../lib/fast-mode-command";
import { useId } from "react";
import { ThinkingSlider } from "../../../../../../packages/chat-ui/src/thinking-slider";
import type { TFunction } from "i18next";
import { formatTokenCount, modelIdsMatch } from "@asterdesk/shared";
import { AnchoredMenu } from "../../../components/settings/AnchoredMenu";
import {
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconSearch,
} from "../../../components/icons";
import { TooltipButton } from "../../../components/ui";
import type { useComposerModelMenu } from "./hooks/useComposerModelMenu";
import { composerModelBadges, thinkingLevelDisplayName } from "../../../lib/composer-models";

type ModelMenuController = ReturnType<typeof useComposerModelMenu>;

export type ComposerModelPickerProps = {
  t: TFunction;
  controller: ModelMenuController;
  modelLabel: string;
  thinkingLabel: string;
  thinkingLevel: string;
  selectedProviderId?: string;
  selectedModelId?: string;
  controlsBlocked: boolean;
  sessionId?: string | null;
  onCloseOtherMenus: () => void;
};

/** Model/reasoning picker with its keyboard and focus contract intact. */
export function ComposerModelPicker({
  t,
  controller,
  modelLabel,
  thinkingLabel,
  thinkingLevel,
  selectedProviderId,
  selectedModelId,
  controlsBlocked,
  onCloseOtherMenus,
  sessionId,
}: ComposerModelPickerProps) {
  const {
    open,
    setOpen,
    view,
    query,
    setQuery,
    modelHighlight,
    setModelHighlight,
    rootMenuRef,
    modelSearchRef,
    modelListRef,
    modelGroups,
    toggleModelGroup,
    thinkingMenuLevels,
    showView,
    selectModel,
    commitThinkingLevel,
    onMenuKeyDown,
  } = controller;
  const fast = useAppStore(state => sessionFastModeActive(
    state.providers.find(provider => provider.id === selectedProviderId), selectedModelId,
    sessionId === undefined
      ? state.activeSessionId ? state.sessions.find(session => session.id === state.activeSessionId) : state.draftConfiguration
      : state.sessions.find(session => session.id === sessionId),
  ));
  const groupId = useId();

  return (
    <AnchoredMenu
      className="composer-model-thinking"
      open={open}
      onClose={() => setOpen(false)}
      menuClassName="composer-model-menu composer-model-thinking-menu"
      label={`${t("chat.model")} ${t("chat.reasoningLevel")}`}
      role="menu"
      align="end"
      side="top"
      initialFocus="none"
      onMenuKeyDown={onMenuKeyDown}
      trigger={(ref) => (
        <TooltipButton
          ref={ref}
          type="button"
          className={`icon-btn composer-model-thinking-chip ${open ? "active" : ""}`}
          /* No hover hint: the chip already prints the model and the reasoning
             level, so a tooltip only repeated the text under the pointer.
             `ariaLabel` still names the control and its current value. */
          ariaLabel={`${t("chat.model")}: ${modelLabel}. ${t("chat.reasoningLevel")}: ${thinkingLabel}${fast ? `. ${t("chat.fastModeBadge")}` : ""}`}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={controlsBlocked}
          onClick={() => {
            onCloseOtherMenus();
            if (!open) {
              showView("root");
              setQuery("");
              setModelHighlight(-1);
            }
            setOpen((current) => !current);
          }}
        >
          <span className="composer-model-thinking-model">{modelLabel}</span>
          {fast ? <span className="composer-fast-mode" title={t("chat.fastModeBadge")}>{t("chat.fastModeBadge")}</span> : null}
          {thinkingLevel !== "off" ? (
            <>
              <span className="composer-model-thinking-dot" aria-hidden="true">·</span>
              <span className="composer-model-thinking-level">{thinkingLabel}</span>
            </>
          ) : null}
        </TooltipButton>
      )}
    >
      {view === "root" ? (
        <div className="composer-menu-root" ref={rootMenuRef}>
          <button
            type="button"
            className="composer-menu-entry"
            role="menuitem"
            aria-haspopup="menu"
            onClick={() => showView("model")}
          >
            <span className="composer-menu-entry-label">{t("chat.model")}</span>
            <span className="composer-menu-entry-value" title={modelLabel}>{modelLabel}</span>
            <IconChevronRight size={14} aria-hidden="true" />
          </button>

          {thinkingMenuLevels.length > 1 ? (
            <ThinkingSlider levels={thinkingMenuLevels} value={thinkingLevel}
              active={open && view === "root"} label={t("chat.reasoningLevel")}
              formatLevel={level => thinkingLevelDisplayName(level, t)}
              onChange={commitThinkingLevel} />
          ) : null}
        </div>
      ) : (
        <>
          <button
            type="button"
            className="composer-menu-back"
            role="menuitem"
            onClick={() => showView("root")}
          >
            <IconChevronLeft size={14} aria-hidden="true" />
            <span>{view === "model" ? t("chat.model") : t("chat.reasoningLevel")}</span>
          </button>
          <div className="composer-menu-separator" />
          {view === "model" ? (
            <>
              <label className="composer-model-search">
                <IconSearch size={13} aria-hidden="true" />
                <span className="sr-only">{t("chat.searchModels")}</span>
                <input
                  ref={modelSearchRef}
                  type="text"
                  value={query}
                  placeholder={t("chat.searchModels")}
                  aria-label={t("chat.searchModels")}
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="off"
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
              <div className="composer-model-list" ref={modelListRef}>
                {(() => {
                  let flatIndex = 0;
                  return modelGroups.map((group) => (
                    <div
                      key={group.provider.id}
                      className="composer-model-group"
                      role="group"
                      aria-label={group.providerDisplayName}
                    >
                      <button type="button" className="composer-model-group-toggle"
                        data-model-group-toggle={group.provider.id}
                        aria-expanded={group.expanded}
                        aria-controls={`${groupId}-${group.provider.id}`}
                        aria-disabled={!!query.trim()}
                        onClick={() => toggleModelGroup(group.provider.id)}>
                        <span className="composer-model-group-label">{group.providerDisplayName}</span>
                        {selectedProviderId === group.provider.id ? <IconCheck size={13} aria-hidden /> : null}
                        <span className="composer-model-group-count">{group.models.length}</span>
                        <IconChevronDown size={14} className={`composer-model-group-caret${group.expanded ? " expanded" : ""}`} aria-hidden />
                      </button>
                      <div id={`${groupId}-${group.provider.id}`} hidden={!group.expanded}>
                      {group.expanded ? group.models.map((model) => {
                        const index = flatIndex++;
                        const active =
                          selectedProviderId === group.provider.id &&
                          modelIdsMatch(selectedModelId ?? "", model.modelId);
                        const optionTitle = model.displayName || model.modelId;
                        return (
                          <button
                            key={`${group.provider.id}:${model.modelId}`}
                            type="button"
                            data-model-index={index}
                            title={optionTitle}
                            className={`composer-plus-item composer-model-option ${active ? "active" : ""} ${modelHighlight === index ? "kb-active" : ""}`}
                            role="menuitemradio"
                            aria-checked={active}
                            onMouseMove={() => setModelHighlight(index)}
                            onClick={() => void selectModel(group.provider, model.modelId)}
                          >
                            <span className="composer-model-option-main">
                              <span className="truncate">{optionTitle}</span>
                              <span className="composer-model-option-meta">
                                {composerModelBadges(model, group.provider).map((badge) => (
                                  <span
                                    key={badge}
                                    className="composer-model-option-badge"
                                    title={t(badge === "reasoning" ? "chat.modelBadgeReasoning" : "chat.modelBadgeVision")}
                                  >
                                    {t(badge === "reasoning" ? "chat.modelBadgeReasoning" : "chat.modelBadgeVision")}
                                  </span>
                                ))}
                                {model.contextWindow ? (
                                  <span className="composer-model-option-ctx">
                                    {formatTokenCount(model.contextWindow)}
                                  </span>
                                ) : null}
                              </span>
                            </span>
                            {active ? <IconCheck size={14} className="composer-model-check" aria-hidden="true" /> : null}
                          </button>
                        );
                      }) : null}
                      </div>
                    </div>
                  ));
                })()}
                {modelGroups.length === 0 ? (
                  <div className="composer-model-empty">{t("chat.noModelResults")}</div>
                ) : null}
              </div>
            </>
          ) : null}
        </>
      )}
    </AnchoredMenu>
  );
}
