import { useState, useSyncExternalStore } from "react";
import type { TFunction } from "i18next";
import { Badge, Button, Panel, TooltipButton } from "../../../components/ui";
import { IconEndCall, IconMic, IconMicOff, IconVoiceChat } from "../../../components/icons";
import { AnchoredMenu } from "../../../components/settings/AnchoredMenu";
import { useAppStore } from "../../../stores/app-store";
import { getLiveCallController, isLive } from "./live-call-controller";
import { useVoicePlugin } from "./useVoicePlugin";

type Props = { t: TFunction; activeOnly?: boolean };

export function VoiceChatLauncher({ t, activeOnly }: Props) {
  const active = useVoicePlugin();
  const enabled = useAppStore((state) => state.settings?.liveVoice?.enabled === true);
  return active && enabled ? <LiveVoiceControls t={t} activeOnly={activeOnly} /> : null;
}

export function LiveVoiceControls({ t, activeOnly }: Props) {
  const controller = getLiveCallController();
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const [open, setOpen] = useState(false);
  const call = snapshot.call;
  const isActive = snapshot.starting || isLive(call?.phase);
  const enabled = snapshot.status?.enabled === true;
  const bindingId = isActive && call?.bindingId ? call.bindingId : snapshot.status?.selectedBindingId;
  const binding = snapshot.status?.bindings.find((item) => item.bindingId === bindingId);
  const label = isActive ? t("liveVoice.openPanel") : t("liveVoice.title");
  const closePanel = () => setOpen(false);
  if (activeOnly && !isActive) return null;

  return (
    <AnchoredMenu
      className="live-voice-control no-drag"
      menuClassName="live-voice-panel no-drag"
      align="end"
      role="dialog"
      label={t("liveVoice.title")}
      open={open}
      onClose={closePanel}
      trigger={(ref) => (
        <TooltipButton
          type="button"
          className={isActive ? "ct-icon-btn voice-active" : "ct-icon-btn"}
          ariaLabel={label}
          aria-expanded={open}
          aria-haspopup="dialog"
          tooltip={label}
          ref={ref}
          onClick={() => {
            if (!open && !isActive) void controller.refreshStatus();
            setOpen(!open);
          }}
        >
          <IconVoiceChat size={17} aria-hidden />
        </TooltipButton>
      )}
    >
      <Panel className="live-voice-panel-surface">
        <div className="live-voice-panel-heading">
          <strong>{t("liveVoice.title")}</strong>
          <Badge aria-live="polite" aria-atomic="true" tone={call?.phase === "connected" ? "success" : snapshot.errorCode ? "error" : "neutral"}>
            {t(`liveVoice.phase.${call?.phase ?? (snapshot.starting ? "preparing" : "idle")}`)}
          </Badge>
        </div>
        {bindingId ? (
          <div className="live-voice-provider">
            {binding?.providerLabel ?? t("liveVoice.providerUnavailable")}
          </div>
        ) : null}
        {!isActive && <div className="live-voice-hint">{t("liveVoice.callHint")}</div>}
        {call?.phase === "connected" ? (
          <div className="live-voice-provider">
            {call.userSpeaking ? t("liveVoice.userSpeaking") : call.assistantSpeaking ? t("liveVoice.assistantSpeaking") : call.muted ? t("liveVoice.muted") : t("liveVoice.phase.connected")}
          </div>
        ) : null}
        {snapshot.errorCode ? (
          <div className="live-voice-error" role="alert">
            {t(snapshot.errorCode === "LIVE_MICROPHONE_DENIED"
              ? "liveVoice.microphoneDenied"
              : snapshot.errorCode === "LIVE_MICROPHONE_BUSY"
                ? "liveVoice.microphoneBusy"
                : snapshot.errorCode === "LIVE_MICROPHONE_UNAVAILABLE"
                  ? "liveVoice.microphoneUnavailable"
                  : "liveVoice.errorGeneric")}
          </div>
        ) : null}
        {call?.playbackBlocked ? (
          <Button size="sm" variant="secondary" onClick={() => void controller.resumePlayback()}>
            {t("liveVoice.resumePlayback")}
          </Button>
        ) : null}
        {snapshot.transcripts.length > 0 ? (
          <div className="live-voice-transcripts" aria-live="polite" aria-relevant="additions text">
            {snapshot.transcripts.map((segment, index) => (
              <p key={`${segment.role}:${segment.id}:${index}`} data-role={segment.role}>{segment.text}</p>
            ))}
          </div>
        ) : null}
        <div className="live-voice-actions">
          {snapshot.starting ? (
            <Button size="sm" variant="secondary" onClick={() => void controller.cancelStart()}>{t("common.cancel")}</Button>
          ) : isActive ? (
            <>
              <Button size="sm" variant="secondary" aria-pressed={call?.muted ?? true} disabled={call?.phase !== "connected"} onClick={() => void controller.toggleMute()}>
                {call?.muted ? <IconMic size={14} aria-hidden /> : <IconMicOff size={14} aria-hidden />}
                {call?.muted ? t("liveVoice.unmute") : t("liveVoice.mute")}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => void controller.end()}>
                <IconEndCall size={14} aria-hidden />
                {t("liveVoice.end")}
              </Button>
            </>
          ) : (
            <Button size="sm" variant="primary" disabled={!enabled || !binding?.selectable} onClick={() => void controller.start().catch(() => undefined)}>
              {t("liveVoice.start")}
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={closePanel}>{isActive ? t("liveVoice.collapse") : t("common.close")}</Button>
        </div>
        {snapshot.status && !enabled ? <div className="live-voice-hint">{t("liveVoice.enableInSettings")}</div> : null}
        {enabled && !binding?.selectable && !isActive ? <div className="live-voice-hint">{t("liveVoice.noProvider")}</div> : null}
      </Panel>
    </AnchoredMenu>
  );
}
