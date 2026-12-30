import type { Dispatch, SetStateAction } from "react";
import type { TFunction } from "i18next";
import {
  isActiveInProject,
  keybindingDisplayParts,
  type Mode,
  type PermissionMode,
  type ShortcutPlatform,
  type SessionThinkingLevel,
} from "@asterdesk/shared";
import { useAppStore, type AppState } from "../../../stores/app-store";
import { AnchoredMenu } from "../../../components/settings/AnchoredMenu";
import { ContextUsageInspector } from "../../../components/ContextUsageInspector";
import { TooltipButton } from "../../../components/ui";
import { HostUiSlots } from "../HostUiSlots";
import { HostComposerTransforms, type TransformSource } from "./HostComposerTransforms";
import { ComposerWorktreeChip } from "./ComposerWorktreeChip";
import {
  IconArrowUp,
  IconCheck,
  IconPlus,
  IconPencil,
  IconShield,
  IconShieldAlert,
  IconSparkles,
  IconStop,
  IconUndo2,
} from "../../../components/icons";
import { ModelSwitchIndicator } from "./ModelSwitchIndicator";
import { ComposerModelPicker } from "./ComposerModelPicker";
import {
  PERMISSION_MODE_I18N_KEYS,
} from "./model";
import type { useComposerModelMenu } from "./hooks/useComposerModelMenu";

type ModelMenuController = ReturnType<typeof useComposerModelMenu>;
type ContextUsage = Parameters<typeof ContextUsageInspector>[0];

export type ComposerToolbarProps = {
  assistantSimple?: boolean;
  transformSource?: TransformSource;
  t: TFunction;
  mode: Mode;
  planningLive: boolean;
  providerId?: string;
  modelId?: string;
  thinkingLevel: SessionThinkingLevel;
  composerPermissionMode: Exclude<PermissionMode, "inherit">;
  permissionOpen: boolean;
  setPermissionOpen: Dispatch<SetStateAction<boolean>>;
  controlsBlocked: boolean;
  pasting: boolean;
  pickAndAttach: () => Promise<void>;
  configureActiveSession: AppState["configureActiveSession"];
  showToast: AppState["showToast"];
  modelMenu: ModelMenuController;
  modelLabel: string;
  thinkingLabel: string;
  contextUsage: ContextUsage | null;
  enhancementDraft: string;
  value: string;
  modelReady: boolean;
  sendBlocked: boolean;
  enhancingPrompt: boolean;
  enhancementUndoText: string | null;
  enhancePrompt: () => Promise<void>;
  undoPromptEnhancement: () => void;
  clearEnhancementError: () => void;
  runActive: boolean;
  steeringBlocked?: boolean;
  hasDraftContent: boolean;
  abort: AppState["abort"];
  submit: () => Promise<void>;
  /** Loaded session history, used to derive which worktree is being edited.
   * Absent before history loads, which is a legitimate state, not an error. */
  sessionMessages?: AppState["messages"];
  /** Launch directory of the session. */
  workspacePath?: string;
};

/** Composer controls: permission, model, enhancement, and send/stop. */
export function ComposerToolbar({
  t,
  mode,
  providerId,
  modelId,
  thinkingLevel,
  composerPermissionMode,
  permissionOpen,
  setPermissionOpen,
  controlsBlocked,
  pasting,
  pickAndAttach,
  configureActiveSession,
  showToast,
  modelMenu,
  modelLabel,
  thinkingLabel,
  contextUsage,
  enhancementDraft,
  value,
  modelReady,
  sendBlocked,
  enhancingPrompt,
  enhancementUndoText,
  enhancePrompt,
  undoPromptEnhancement,
  clearEnhancementError,
  runActive,
  steeringBlocked,
  hasDraftContent,
  abort,
  submit,
  sessionMessages = [],
  workspacePath,
  transformSource,
  assistantSimple = false,
}: ComposerToolbarProps) {
  const showWorktree = useAppStore(state => state.plugins?.some(plugin =>
    plugin.id === "pi.worktree-display" && plugin.bundled === true &&
    plugin.source === "builtin" && isActiveInProject(plugin, workspacePath)));
  const platform = (window.piDesktop?.platform ?? "darwin") as ShortcutPlatform;
  const steeringShortcut = keybindingDisplayParts("Alt+Enter", platform).join("+");
  return (
    <div className="composer-toolbar">
      {!assistantSimple && <HostUiSlots slot="composerControl" position="left" disabled={controlsBlocked} />}
      {!assistantSimple && <HostUiSlots slot="composerControl" position="right" disabled={controlsBlocked} />}
      <div className="composer-left">
        <div className="composer-plus">
          <TooltipButton
            type="button"
            className="icon-btn icon-btn-square"
            tooltip={t("chat.addFiles")}
            ariaLabel={t("chat.addFiles")}
            disabled={controlsBlocked || pasting}
            onClick={() => {
              setPermissionOpen(false);
              void pickAndAttach();
            }}
          >
            {/* Disc and glyph share one 20-unit viewBox, so their centres are
                equal by construction. A CSS background disc is snapped to
                whole device pixels while SVG content is not, which left the
                plus visibly off-centre inside the hover circle. */}
            <svg
              className="composer-plus-glyph"
              width="20"
              height="20"
              viewBox="0 0 20 20"
              aria-hidden="true"
              focusable="false"
            >
              <circle className="composer-plus-disc" cx="10" cy="10" r="10" />
              <path
                d="M10 5.75V14.25M5.75 10H14.25"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </TooltipButton>
        </div>
        {!assistantSimple ? <AnchoredMenu
          className="composer-permission"
          open={permissionOpen}
          onClose={() => setPermissionOpen(false)}
          menuClassName="composer-permission-menu"
          label={t("chat.permissionMode")}
          role="menu"
          align="start"
          side="top"
          trigger={(ref) => (
            <TooltipButton
              ref={ref}
              type="button"
              className={`icon-btn mode-chip ${permissionOpen ? "active" : ""}${composerPermissionMode === "auto" ? " is-full-access" : ""}`}
              tooltip={
                mode === "plan" && composerPermissionMode === "auto"
                    ? `${t("chat.permissionMode")} · ${t("plan.autoWarning")}`
                    : t("chat.permissionMode")
              }
              ariaLabel={
                mode === "plan" && composerPermissionMode === "auto"
                    ? `${t("chat.permissionMode")} · ${t("plan.autoWarning")}`
                    : t("chat.permissionMode")
              }
              aria-haspopup="menu"
              aria-expanded={permissionOpen}
              disabled={controlsBlocked}
              onClick={() => {
                modelMenu.setOpen(false);
                setPermissionOpen((open) => !open);
              }}
            >
              {composerPermissionMode === "auto" ? <IconShieldAlert size={15} aria-hidden="true" /> : <IconShield size={15} aria-hidden="true" />}
              <span className="text-sm">
                {composerPermissionMode === "auto" ? t("chat.permissionMenu.fullShort") : composerPermissionMode === "ask" ? t("chat.permissionMenu.askTitle") : t(PERMISSION_MODE_I18N_KEYS[composerPermissionMode])}
              </span>
            </TooltipButton>
          )}
        >
          <div className="composer-permission-heading">{t("chat.permissionMenu.heading")}</div>
          {(["ask", "accept-edits", "auto"] as const).map((candidate) => (
            <button
              key={candidate}
              type="button"
              role="menuitemradio"
              aria-checked={composerPermissionMode === candidate}
              disabled={controlsBlocked}
              className={`composer-plus-item composer-permission-option ${composerPermissionMode === candidate ? "active" : ""}${candidate === "auto" ? " is-full-access" : ""}`}
              onClick={async () => {
                setPermissionOpen(false);
                try {
                  await configureActiveSession({
                    mode,
                    providerId,
                    modelId,
                    thinkingLevel,
                    permissionMode: candidate,
                  });
                } catch (error) {
                  showToast(error instanceof Error ? error.message : String(error), {
                    variant: "error",
                  });
                }
              }}
            >
              {candidate === "accept-edits" ? <IconPencil size={16} aria-hidden /> : candidate === "auto" ? <IconShieldAlert size={16} aria-hidden /> : <IconShield size={16} aria-hidden />}
              <span className="composer-permission-copy">
                <span className="composer-permission-title">{candidate === "auto" ? t("chat.permissionMenu.fullTitle") : candidate === "ask" ? t("chat.permissionMenu.askTitle") : t(PERMISSION_MODE_I18N_KEYS[candidate])}</span>
                <span className="composer-permission-description">{t(candidate === "ask" ? "chat.permissionMenu.askDescription" : candidate === "accept-edits" ? "chat.permissionMenu.editDescription" : "chat.permissionMenu.fullDescription")}</span>
              </span>
              {composerPermissionMode === candidate ? <IconCheck size={13} /> : null}
            </button>
          ))}
          <p className="composer-permission-note">{t("chat.permissionMenu.note")}</p>
        </AnchoredMenu> : null}
        {/* After the permission chip, not before it: the rail reads as
            provenance (+), then the two session-scoped switches — how far the
            agent may go, and where the work is happening. */}
        {!assistantSimple && showWorktree ? (
          <ComposerWorktreeChip messages={sessionMessages} workspacePath={workspacePath} />
        ) : null}
      </div>

      <div className="composer-right">
        {contextUsage ? <ContextUsageInspector {...contextUsage} /> : null}
        <ModelSwitchIndicator />
        {!assistantSimple ? <ComposerModelPicker
          t={t}
          controller={modelMenu}
          modelLabel={modelLabel}
          thinkingLabel={thinkingLabel}
          thinkingLevel={thinkingLevel}
          selectedProviderId={providerId}
          selectedModelId={modelId}
          controlsBlocked={controlsBlocked}
          onCloseOtherMenus={() => setPermissionOpen(false)}
        /> : null}
        {!assistantSimple && transformSource && (
          <HostComposerTransforms source={transformSource} text={enhancementDraft}
            blocked={controlsBlocked || pasting || enhancingPrompt} />
        )}
        {!assistantSimple ? <TooltipButton
          type="button"
          className={`icon-btn icon-btn-square composer-enhance-btn${enhancingPrompt ? " is-loading" : ""}`}
          tooltip={t("chat.enhancePrompt")}
          ariaLabel={enhancingPrompt ? t("chat.enhancingPrompt") : t("chat.enhancePrompt")}
          aria-busy={enhancingPrompt}
          disabled={
            !enhancementDraft.trim() ||
            enhancementDraft.trim().startsWith("/") ||
            !modelReady ||
            sendBlocked ||
            enhancingPrompt
          }
          onClick={() => void enhancePrompt()}
        >
          {enhancingPrompt ? (
            <>
              <span className="tool-spinner" aria-hidden="true" />
              <span>{t("chat.enhancingPrompt")}</span>
            </>
          ) : (
            <IconSparkles size={15} aria-hidden="true" />
          )}
        </TooltipButton> : null}
        {enhancementUndoText !== null ? (
          <TooltipButton
            type="button"
            className="icon-btn icon-btn-square composer-enhance-undo"
            tooltip={t("chat.undoEnhancement")}
            ariaLabel={t("chat.undoEnhancement")}
            disabled={controlsBlocked}
            onClick={undoPromptEnhancement}
          >
            <IconUndo2 size={15} aria-hidden="true" />
          </TooltipButton>
        ) : null}
        {runActive && !hasDraftContent ? (
          <TooltipButton
            type="button"
            className="stop-btn"
            tooltip={t("chat.stopGenerating")}
            ariaLabel={t("chat.stopGenerating")}
            onClick={() => void abort()}
          >
            <IconStop size={11} aria-hidden="true" />
          </TooltipButton>
        ) : (
          <TooltipButton
            type="button"
            className="send-btn"
            ariaLabel={modelReady ? t("chat.send") : t("settings.addProvider")}
            tooltip={
              runActive && !steeringBlocked
                ? t("chat.sendWhileRunning", { shortcut: steeringShortcut })
                : modelReady
                  ? t("chat.send")
                  : t("settings.addProvider")
            }
            disabled={
              !hasDraftContent ||
              sendBlocked ||
              (!modelReady && !value.trim().startsWith("/"))
            }
            onClick={() => void submit()}
          >
            <IconArrowUp size={15} />
          </TooltipButton>
        )}
      </div>
    </div>
  );
}
