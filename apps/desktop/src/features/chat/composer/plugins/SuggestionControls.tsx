import { useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { isActiveInProject } from "@asterdesk/shared";
import { IconArrowDown, IconArrowUp, IconCheck, IconRefresh } from "../../../../components/icons";
import { api } from "../../../../lib/api";
import { useAppStore } from "../../../../stores/app-store";
import { composerSuggestion } from "./suggestion-bridge";

const subscribe = (listener: () => void) => composerSuggestion.subscribe(listener);
const snapshot = () => composerSuggestion.get();
const empty = () => null;

/** Only the left composer outlet subscribes. No plugin code runs in the shell. */
export function ComposerLeftSlot({ children, disabled }: { children?: ReactNode; disabled?: boolean }) {
  const { t } = useTranslation();
  const current = useSyncExternalStore(subscribe, snapshot, empty);
  const active = useAppStore(state => !!current?.controls && state.activeSessionId === current.sessionId &&
    state.plugins?.some(plugin => plugin.id === current.pluginId && plugin.enabled && plugin.status === "ready" &&
      plugin.permissions.includes("composer.suggest") && isActiveInProject(plugin, state.workspace?.path)));
  const controls = active && current?.group && current.requestId ? current.controls : undefined;
  const navigate = controls?.navigate === true;
  const refresh = controls?.regenerate === true;
  if (!children && !navigate && !refresh) return null;
  const multiple = (current?.group?.candidates.length ?? 0) > 1;
  function button(label: string, icon: ReactNode, act: () => void) {
    return (
      <button type="button" title={label} aria-label={label} disabled={disabled} onClick={event => {
        if (!disabled && event.nativeEvent.isTrusted && current === snapshot()) act();
      }}>{icon}</button>
    );
  }
  function regenerate() {
    if (!current?.requestId) return;
    void api.pluginComposerSuggestionResult({ requestId: current.requestId, sessionId: current.sessionId,
      action: "regenerate", shown: false }).catch(() => {
      if (current === snapshot()) useAppStore.getState().showToast(t("plugins.serviceState.failed"), { variant: "error" });
    });
  }
  return (
    <div className="host-ui-slots" data-slot="composerControl" data-position="left">
      {(navigate || refresh) && current?.group && (
        <div className="composer-suggestion-controls" data-navigate={navigate} onMouseDown={event => event.preventDefault()}>
          {navigate && multiple && button(t("askTool.previousCandidate"), <IconArrowUp size={14} />, () => composerSuggestion.cycle(-1))}
          {navigate && multiple && <span aria-hidden="true">{current.group.index + 1}/{current.group.candidates.length}</span>}
          {navigate && button(t("chat.suggestionAccept"), <IconCheck size={14} />, () => composerSuggestion.accept())}
          {navigate && multiple && button(t("askTool.nextCandidate"), <IconArrowDown size={14} />, () => composerSuggestion.cycle(1))}
          {refresh && button(t("chat.retry"), <IconRefresh size={14} />, regenerate)}
        </div>
      )}
      {children}
    </div>
  );
}
