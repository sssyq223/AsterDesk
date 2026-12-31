import { companionStyles, companionThemeScript, companionPredictionScript } from "./mobile-companion.js";
import { sidebarScript, sidebarCss } from "./generated/sidebar-bundle.js";
import { mobileDiagnosticsScript } from "./mobile-diagnostics.js";
import { mobileHttpTransportScript } from "./mobile-http-transport.js";
import { mobileComposerCommandsScript } from "./mobile-composer-commands.js";
import { mobileQueuePreviewsScript } from "./mobile-queue-previews.js";
import { sessionContextTrigger, sessionContextDialog, sessionContextStyles, sessionContextScript } from "./mobile-session-context.js";
import { mobileTimestampsScript } from "./mobile-timestamps.js";
import { chatView, sharedChatCss, isUserQueuedPrompt, questionAnswerValues, sessionMessageDisplayText, formatSessionLink, sessionLinkDisplayText, applyMessageUpdate, countTurnProcessSteps, isHiddenTaskProgressTool, hostedSearchRounds, providerReconnectState, providerWaitingState, providerOutputClearsReconnect } from "@asterdesk/shared";
// Tool classification is shared with the desktop transcript; the remote client
// used to keep its own 5-bucket heuristic, which drifted from the desktop's
// 11 actions and produced different icons/labels for the same tool.
import { getToolAction } from "@asterdesk/chat-ui/transcript";

export type MobileClientOptions = {
  appVersion: string;
  subprotocol: string;
  mode?: "lan" | "relay";
};

/**
 * Same-origin mobile companion served by the opt-in LAN preview.
 *
 * The React sidebar is bundled into this page (no CDN or desktop renderer dependency).
 * Every network operation stays on the RACP
 * contract owned by Electron Main.
 */
export function mobileClientHtml(options: MobileClientOptions): string {
  const appVersion = JSON.stringify(options.appVersion);
  const subprotocol = JSON.stringify(options.subprotocol);
  const mode = JSON.stringify(options.mode ?? "lan");
  const pairingHelp = options.mode === "relay" ? "扫描、识别或粘贴桌面端的公网配对链接。" : "输入桌面端显示的六位短码，或粘贴配对链接。Safari、扫码器与主屏幕应用可能不共享授权，请在要使用的入口配对一次，之后无需再次扫码。";
  const pairingPlaceholder = options.mode === "relay" ? "粘贴完整的公网配对链接" : "输入六位短码或粘贴完整链接";
  const pairingEntryHint = options.mode === "relay" ? "扫一扫或粘贴公网配对链接" : "输入六位短码、识码或粘贴配对链接";
  const pairingRecoveryHelp = JSON.stringify(options.mode === "relay" ? "请使用桌面端当前的配对信息连接。" : "Safari、扫码器与主屏幕应用可能不共享授权。请在当前入口输入桌面六位短码，配对后可直接重新打开。");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f6f6f3">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#181818">
<meta name="apple-mobile-web-app-capable" content="yes">
<link rel="icon" href="/favicon.ico" type="image/svg+xml">
<link rel="manifest" href="/manifest.webmanifest">
<title>AsterDesk · ${options.mode === "relay" ? "Remote" : "LAN"}</title>
<style>
:root{color-scheme:light;font:14px var(--font-sans);--page:#fff;--surface:#fff;--surface-raised:#f5f5f5;--text:#171717;--muted:#737373;--line:#e5e5e5;--line-strong:#a3a3a3;--mobile-gutter:24px;--button:#171717;--button-text:#fff;--danger:#a63a32;--success:#2f6b45;--warning:#e25507;--status-connected:#2f8a4c;--status-connecting:#d97706;--status-disconnected:#c4473d;--shadow:0 10px 30px #1111110b}*{box-sizing:border-box}
:root{--selection-bg:#cfe0f7;--selection-fg:#0a1a2f}
:root[data-theme="dark"]{--selection-bg:#3a5070;--selection-fg:#f4f8ff}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]){--selection-bg:#3a5070;--selection-fg:#f4f8ff}}
/* Chrome stays inert to drag-selection; only transcript content is copyable. */
.list-head,#tabbar,#sessions .thread-item,.settings-head,.drawer-view .section-title,#chat .message-meta,#chat .conversation-head{-webkit-user-select:none;user-select:none}
::selection{background:var(--selection-bg);color:var(--selection-fg)}
::-moz-selection{background:var(--selection-bg);color:var(--selection-fg)}[hidden]{display:none!important}html{min-height:100%;background:var(--page)}body{margin:0;min-height:100vh;min-height:100dvh;background:var(--page);color:var(--text);-webkit-tap-highlight-color:transparent}button,input,textarea,select{font:inherit;color:inherit}button{touch-action:manipulation}button:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible{outline:2px solid var(--text);outline-offset:2px}main{width:min(100%,620px);margin:auto;padding:calc(8px + env(safe-area-inset-top)) var(--mobile-gutter,12px) calc(28px + env(safe-area-inset-bottom))}.app-header{position:sticky;top:0;z-index:5;display:flex;align-items:center;justify-content:space-between;min-height:50px;padding:6px 2px;background:var(--page)}.brand{display:flex;align-items:center;gap:8px;font-size:16px;font-weight:720}.brand-mark{display:block;width:24px;height:24px;object-fit:contain;flex:none}.status{display:inline-flex;align-items:center;gap:6px;min-height:26px;padding:4px 8px;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:var(--muted);font-size:11px;white-space:nowrap}.status:before{content:"";width:6px;height:6px;flex:none;border-radius:50%;background:var(--status-disconnected)}.status.connected:before{background:var(--status-connected)}.status.connecting:before{background:var(--status-connecting);animation:pulse 1s infinite}.status.disconnected:before{background:var(--status-disconnected)}@keyframes pulse{50%{opacity:.25}}.card{margin:8px 0;padding:14px;border:1px solid var(--line);border-radius:12px;background:var(--surface);box-shadow:var(--shadow)}h1,h2,h3,p{margin:0}h1{font-size:20px;line-height:1.3}h2{font-size:15px}h3{font-size:12px}.muted{margin-top:4px;color:var(--muted);font-size:12px;line-height:1.45}.error,.success{margin-top:8px;font-size:12px}.error{color:var(--danger)}.success{color:var(--success)}input,textarea,select{width:100%;margin:5px 0;padding:10px 11px;border:1px solid var(--line);border-radius:9px;background:var(--surface-raised)}button:not(:where(#chat *, #interactionStack *)){min-height:36px;padding:8px 12px;border:1px solid var(--button);border-radius:9px;background:var(--button);color:var(--button-text);font-weight:650;cursor:pointer}button:disabled{cursor:wait;opacity:.5}button.secondary,button.ghost{border-color:var(--line);background:var(--surface);color:var(--text)}button.ghost{min-height:30px;padding:5px 9px;font-size:12px}.pair-action{width:100%;margin-top:5px}.workspace{min-height:calc(100dvh - 20px)}.session-drawer{position:fixed;z-index:30;inset:0 auto 0 0;width:min(88vw,340px);padding:calc(12px + env(safe-area-inset-top)) 12px calc(12px + env(safe-area-inset-bottom));border-right:1px solid var(--line);background:var(--surface);box-shadow:none;overflow-y:auto;transform:translateX(-102%);transition:transform .2s ease,box-shadow .2s ease}.workspace.drawer-open .session-drawer{transform:translateX(0);box-shadow:18px 0 44px #1112}.drawer-scrim{position:fixed;z-index:29;inset:0;border:0;border-radius:0;background:#0005;opacity:0;pointer-events:none;transition:opacity .2s}.workspace.drawer-open .drawer-scrim{opacity:1;pointer-events:auto}.drawer-head,.drawer-actions,.form-actions{display:flex;align-items:center;justify-content:space-between;gap:8px}.drawer-head{margin-bottom:12px}.drawer-actions{margin-bottom:10px}.drawer-actions button{flex:1}.icon-button{display:grid;place-items:center;width:34px;height:34px;min-height:34px;padding:0;border:1px solid var(--line);border-radius:9px;background:var(--surface);color:var(--text);font-size:17px}.new-session{margin-bottom:12px;padding:10px;border:1px solid var(--line);border-radius:10px;background:var(--surface-raised)}.new-session label{display:block;margin-top:6px;color:var(--muted);font-size:11px}.form-actions{margin-top:8px}.form-actions button{flex:1}.project-group{margin-top:6px}.project-toggle{display:grid;grid-template-columns:minmax(0,1fr) auto 16px;align-items:center;gap:8px;width:100%;min-height:42px;padding:8px 9px;border-color:transparent;background:transparent;color:var(--text);text-align:left}.project-toggle:hover,.project-toggle[aria-expanded="true"]{border-color:var(--line);background:var(--surface-raised)}.project-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}.project-count{color:var(--muted);font-size:11px;font-variant-numeric:tabular-nums}.project-chevron,.chevron{display:grid;place-items:center;width:16px;height:16px;color:var(--muted);line-height:1}.project-chevron{transition:transform .15s ease}.project-chevron svg,.chevron svg{display:block;width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}.project-toggle[aria-expanded="true"] .project-chevron{transform:rotate(90deg)}.project-sessions{padding:3px 0 5px 10px}.session-list{display:grid;gap:0;list-style:none;padding:0;margin:0}.swipe-row{position:relative;border-radius:9px;overflow:hidden;background:transparent}.swipe-actions{position:absolute;inset:2px 0 2px auto;display:flex;width:var(--swipe-width,76px);border-radius:0 8px 8px 0;overflow:hidden;background:transparent;opacity:0;transition:opacity .08s ease}.swipe-row.open .swipe-actions,.swipe-row.dragging .swipe-actions{opacity:1}.swipe-action{flex:1;min-width:0;min-height:100%;padding:0 7px;border:0;border-radius:0;color:#fff;font-size:12px}.swipe-pin{background:var(--text);color:var(--page)}.swipe-delete{background:var(--danger)}.swipe-content{position:relative;z-index:1;background:transparent;transform:translateX(0);transition:transform .18s ease;touch-action:pan-y;will-change:transform}.swipe-row.open .swipe-content{transform:translateX(calc(-1 * var(--swipe-width,76px)))}.session{display:grid;grid-template-columns:8px minmax(0,1fr) 16px;align-items:center;gap:9px;width:100%;min-height:52px;padding:8px 9px;border:0;border-radius:0;background:transparent;color:var(--text);text-align:left;font-weight:400;cursor:pointer}.project-swipe>.swipe-content{background:var(--surface)}.project-swipe>.swipe-content:hover,.project-swipe>.project-toggle[aria-expanded="true"]{background:var(--surface-raised)}.session-swipe>.swipe-content,.session-swipe>.swipe-content:hover,.session-swipe>.swipe-content.active{background:transparent}.session.active .dot,.session.pinned .dot{background:var(--text)}.session-copy{min-width:0}.session b{display:block;overflow:hidden;font-size:13px;line-height:1.35;text-overflow:ellipsis;white-space:nowrap}.session small{display:block;margin-top:3px;color:var(--muted);font-size:11px}.dot{width:6px;height:6px;border:1px solid var(--text);border-radius:50%;background:transparent}.session.running .dot{border-color:var(--status-connected);background:var(--status-connected);box-shadow:0 0 0 2px color-mix(in srgb,var(--status-connected) 18%,transparent)}.session.waiting_approval .dot,.session.waiting_input .dot{border-color:var(--warning);background:var(--warning)}.session.error .dot{border-color:var(--status-disconnected);background:var(--status-disconnected)}.empty{padding:22px 10px;text-align:center;color:var(--muted);font-size:12px}.conversation{min-height:calc(100dvh - 20px)}.conversation-head{position:sticky;top:50px;z-index:4;display:grid;grid-template-columns:34px minmax(0,1fr) 34px;align-items:center;gap:8px;min-height:48px;padding:6px 0;border-bottom:1px solid var(--line);background:var(--page)}.conversation-head h2{text-align:center;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.conversation-head .icon-button svg{width:16px;height:16px}.timeline{min-height:220px;padding:0 0 22px;color:var(--text)}.timeline.placeholder{display:grid;place-items:center;text-align:center;color:var(--muted);white-space:pre-wrap}.message-state{margin:0 0 5px;padding:0 4px;color:var(--muted);font-size:11px}.message-text{overflow-wrap:anywhere}.process-row{display:flex;align-items:center;gap:8px;margin:6px 4px;padding:8px 10px;border:1px solid var(--line);border-radius:9px;background:var(--surface);color:var(--muted);font-size:12px}.spinner{width:13px;height:13px;border:1.5px solid var(--line-strong);border-top-color:var(--text);border-radius:50%;animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}.elapsed{margin-left:auto;font-variant-numeric:tabular-nums}.composer{position:fixed;z-index:10;left:50%;bottom:0;width:min(100%,620px);transform:translateX(-50%);padding:8px var(--mobile-gutter,12px) calc(8px + env(safe-area-inset-bottom));border-top:1px solid var(--line);background:color-mix(in srgb,var(--page) 92%,transparent);backdrop-filter:blur(16px)}.composer-row{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:end;gap:6px;padding:6px;border:1px solid var(--line);border-radius:11px;background:var(--surface);box-shadow:var(--shadow)}.composer textarea{min-height:36px;max-height:120px;margin:0;padding:8px;border:0;background:transparent;resize:none}.composer-row button{height:36px;min-height:36px;padding-inline:10px}.with-composer{padding-bottom:calc(82px + env(safe-area-inset-bottom))}.toast{position:fixed;z-index:60;left:50%;bottom:calc(82px + env(safe-area-inset-bottom));max-width:calc(100% - 32px);transform:translate(-50%,18px);padding:9px 12px;border:1px solid var(--line-strong);border-radius:9px;background:var(--text);color:var(--page);font-size:12px;opacity:0;pointer-events:none;transition:opacity .15s,transform .15s}.toast.show{opacity:1;transform:translate(-50%,0)}@media(max-width:420px){.composer-row{grid-template-columns:minmax(0,1fr) 48px 48px}.composer-row button{padding-inline:5px}}@media(prefers-color-scheme:dark){:root{color-scheme:dark;--page:#181818;--surface:#212121;--surface-raised:#282828;--text:#f2f2ef;--muted:#92928e;--line:#2b2b29;--line-strong:#5b5b57;--button:#f2f2ef;--button-text:#111;--danger:#e08279;--success:#8cc9a2;--warning:#ff8549;--status-connected:#65b77a;--status-connecting:#f0a13d;--status-disconnected:#e27670;--shadow:none}}
${sharedChatCss}
.conversation .conversation-head{top:0;grid-template-columns:34px minmax(0,1fr) auto 34px 34px}
.conversation .conversation-head #openSessions{margin-inline-start:-8px}
.conversation .conversation-head #chatMore{justify-self:end;margin-inline-end:-8px}
.conversation .conversation-head .conversation-heading{position:absolute;left:50%;transform:translateX(-50%);max-width:max(48px,calc(100% - 310px));pointer-events:none}
.conversation .conversation-head #sessionTitle{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;width:100%;text-align:center}
.conversation .conversation-head #status{grid-column:3;justify-self:end;white-space:nowrap}
.conversation-heading{display:flex;align-items:center;justify-content:center;gap:8px;min-width:0}
.conversation-heading .session-title{flex:0 1 auto;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.conversation-heading .status{flex:none;gap:4px;padding:3px 5px;min-height:24px}
.drawer-head .brand-mark{width:26px;height:26px}





:root[data-theme="dark"]{--mobile-session-bg:#25343f;--mobile-session-fg:#e5eef5;--mobile-user-bubble:#000;--mobile-user-bubble-fg:#fff}
.conversation-head .icon-button{display:flex;align-items:center;justify-content:center;line-height:1;flex-shrink:0}
.conversation-head .icon-button svg{display:block;flex:none;width:18px;height:18px}
.timeline.new-conversation{min-height:calc(100dvh - var(--composer-height,180px) - 160px);padding:24px 12px;font-size:20px;font-weight:500;color:var(--text)}

.interaction-card.chat-ui .question-options{display:flex;flex-direction:column;gap:8px}
.interaction-card.chat-ui .choice-chip{position:relative;display:flex;width:100%;min-height:38px;padding:8px 12px;border:0;border-radius:12px;background:var(--chat-ui-option);color:var(--chat-ui-text);font:inherit;box-sizing:border-box}
.interaction-card.chat-ui .choice-chip:focus-within{outline:2px solid var(--chat-ui-muted);outline-offset:2px}
.interaction-card.chat-ui .choice-chip:has(input:checked) .chat-choice-dot{background:var(--ds-success,#22a06b)}
.interaction-card.chat-ui .question-options .choice-chip input{position:absolute;opacity:0;width:1px;height:1px}
.interaction-card.chat-ui .question-label{font-size:inherit;font-weight:400;margin-bottom:10px}
.interaction-card.chat-ui .question-input{font:inherit;min-height:38px;border-radius:12px}
.interaction-card.chat-ui .interaction-actions{gap:8px;justify-content:flex-end}
.interaction-card.chat-ui .interaction-actions button{flex:0 1 auto}


.process-row{justify-content:flex-start;gap:6px;font-size:13px}
/* Hide transcript scroll chrome without disabling wheel/touch/keyboard scrolling. */
html,body,.conversation,.timeline{scrollbar-width:none}
html::-webkit-scrollbar,body::-webkit-scrollbar,.conversation::-webkit-scrollbar,.timeline::-webkit-scrollbar{display:none;width:0;height:0}
</style>
<style>
.composer{border-top:0;background:linear-gradient(to top,var(--page) 78%,transparent);backdrop-filter:none}.composer-shell{position:relative;width:100%;border:0;border-radius:20px;background:var(--surface);box-shadow:0 7px 24px #11111117;overflow:visible}.composer-shell:focus-within{box-shadow:0 7px 24px #11111117}.composer-row{display:block;min-height:68px;padding:10px 12px 0;border:0;border-radius:0;background:transparent;box-shadow:none}.composer textarea{min-height:58px;max-height:126px;padding:8px 0;border:0;outline:0!important;background:transparent;font-size:14px;line-height:1.5}.composer-toolbar{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0;padding:4px 8px 8px;overflow:visible}.toolbar-left,.toolbar-right{display:flex;align-items:center;gap:4px;min-width:0}.toolbar-left{flex:0 1 auto}.toolbar-right{flex:1 1 auto;justify-content:flex-end}.composer-toolbar button,.composer-toolbar select{flex:0 0 auto;width:auto;height:28px;min-height:28px;margin:0;padding:0 7px;border:0;border-radius:999px;background:transparent;color:var(--muted);font-size:11px;font-weight:600}.composer-toolbar button:hover:not(:disabled),.permission-control:hover,.model-thinking:hover{background:var(--surface-raised);color:var(--text)}.composer-toolbar .icon-control{display:grid;place-items:center;width:28px;padding:0}.composer-toolbar .icon-control svg{width:15px;height:15px;stroke:currentColor}.permission-control{display:flex;align-items:center;gap:2px;height:28px;min-width:0;padding-left:6px;border-radius:999px;color:var(--muted)}.permission-control svg{width:15px;height:15px;flex:none;stroke:currentColor}.permission-control.is-full-access{color:var(--warning)}.permission-control select{max-width:108px;padding:0 4px;appearance:none;background:transparent;color:inherit}.context-control{display:flex!important;align-items:center;gap:5px!important;min-width:42px;padding:0 5px!important}.context-ring{width:15px;height:15px;flex:none;border-radius:50%;background:conic-gradient(var(--text) var(--context-percent,0%),var(--line) 0);position:relative}.context-ring:after{content:"";position:absolute;inset:2px;border-radius:50%;background:var(--surface)}.model-thinking{display:flex;align-items:center;min-width:0;height:28px;padding:0 4px;border-radius:999px;color:var(--muted)}.model-thinking select{min-width:0;padding:0 2px;appearance:none;background:transparent}.model-thinking #model{max-width:126px}.model-thinking #thinking{max-width:48px}.model-dot,.control-chevron{flex:none;font-size:11px;line-height:1}.control-chevron{margin-left:1px}.composer-toolbar #enhance{color:var(--muted);opacity:.5}.composer-toolbar #send{background:var(--button);color:var(--button-text);transition:opacity .12s ease,transform .12s ease}.composer-toolbar #send:hover:not(:disabled){opacity:.9}.composer-toolbar #send:active:not(:disabled){transform:scale(.94)}.composer-toolbar #send:disabled{cursor:default;background:#d4d4d4;color:#fff;opacity:1}.composer-toolbar #send[data-action="stop"]{background:var(--button);color:var(--button-text)}#submitGlyph{display:grid;place-items:center;width:15px;height:15px}#submitGlyph svg{display:block;width:15px;height:15px;stroke:currentColor}#submitGlyph .stop-glyph{display:none;width:11px;height:11px;fill:currentColor;stroke:none}#send[data-action="stop"] .send-glyph{display:none}#send[data-action="stop"] .stop-glyph{display:block}.attachment-list{display:flex;gap:6px;padding:8px 10px 0;overflow-x:auto}.attachment-chip{display:flex;align-items:center;gap:5px;max-width:210px;padding:4px 7px;border:0;border-radius:7px;background:var(--surface-raised);font-size:11px}.attachment-chip span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.attachment-chip button{min-height:18px;padding:0;border:0;background:transparent;color:var(--muted)}.message-attachments{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:5px;margin-top:5px}.message-attachment{max-width:220px;padding:4px 7px;border:1px solid currentColor;border-radius:7px;font-size:11px;opacity:.78;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.context-panel{position:absolute;right:8px;bottom:44px;z-index:4;width:min(310px,calc(100vw - 32px));margin:0;padding:12px;border:1px solid var(--line);border-radius:12px;background:var(--surface);box-shadow:0 14px 38px #1112;font-size:11px}.context-head{display:flex;justify-content:space-between;gap:8px}.context-meter{height:4px;margin:9px 0;border-radius:3px;background:var(--line);overflow:hidden}.context-meter i{display:block;height:100%;width:0;background:var(--text)}.context-panel button{min-height:28px;padding:0 9px;margin-top:8px;border:0;background:var(--surface-raised);color:var(--text)}.with-composer{padding-bottom:calc(154px + env(safe-area-inset-bottom))}.toast{bottom:calc(154px + env(safe-area-inset-bottom))}@media(max-width:480px){.composer-toolbar{gap:3px}.toolbar-left,.toolbar-right{gap:2px}.permission-control select{max-width:82px}.model-thinking #model{max-width:90px}.model-thinking #thinking{max-width:34px}.composer-toolbar button,.composer-toolbar select{padding-inline:4px}}.menu-control{position:relative;display:flex;align-items:center;min-width:0}.composer-toolbar .menu-trigger{display:flex;align-items:center;justify-content:center;gap:3px;width:auto;max-width:100%;height:28px;min-height:28px;margin:0;padding:0 6px;border:0;border-radius:999px;background:transparent;color:var(--muted);font-size:11px;font-weight:600}.composer-toolbar .menu-trigger:hover:not(:disabled),.composer-toolbar .menu-trigger[aria-expanded="true"]{background:var(--surface-raised);color:var(--text)}.permission-trigger>svg:first-child{width:15px;height:15px;flex:none;stroke:currentColor}.menu-chevron{display:block;width:13px!important;height:13px!important;flex:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round;transition:transform .15s ease}.menu-trigger[aria-expanded="true"] .menu-chevron{transform:rotate(180deg)}.model-trigger{min-width:0}.model-trigger #modelLabel{max-width:112px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.model-trigger #thinkingLabel{white-space:nowrap}.control-menu{position:absolute;z-index:20;bottom:calc(100% + 8px);min-width:178px;padding:6px;border:1px solid var(--line);border-radius:12px;background:var(--surface);box-shadow:0 14px 38px #1112}.permission-menu{left:0}.model-menu{right:0;width:min(286px,calc(100vw - 32px));max-height:320px;overflow:auto}.menu-section-title{padding:7px 9px 5px;color:var(--muted);font-size:10px;font-weight:650}.control-menu .menu-option{display:grid;grid-template-columns:minmax(0,1fr) 16px;align-items:center;gap:8px;width:100%;min-height:38px;padding:8px 9px;border:0;border-radius:8px;background:transparent;color:var(--text);font-size:12px;font-weight:500;text-align:left}.control-menu .menu-option:hover,.control-menu .menu-option:focus-visible{background:var(--surface-raised)}.control-menu .menu-option.is-current{font-weight:700}.menu-check{display:grid;place-items:center;width:16px;height:16px}.menu-check svg{display:block;width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}.model-provider-option{display:grid;grid-template-columns:16px minmax(0,1fr) auto 16px;align-items:center;gap:7px;width:100%;min-height:42px;padding:8px 9px;border:0;border-radius:8px;background:transparent;color:var(--text);font-size:12px;font-weight:500;text-align:left}.model-provider-option:hover,.model-provider-option:focus-visible,.model-menu-back:hover,.model-menu-back:focus-visible{background:var(--surface-raised)}.model-provider-option.is-current{font-weight:700}.model-provider-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.model-provider-count{color:var(--muted);font-size:11px;font-variant-numeric:tabular-nums}.model-provider-chevron,.model-menu-back>span:first-child{display:grid;place-items:center;width:16px;height:16px;color:var(--muted)}.model-provider-chevron svg,.model-menu-back svg{display:block;width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}.model-menu-back{display:grid;grid-template-columns:16px minmax(0,1fr);align-items:center;gap:7px;width:100%;min-height:42px;padding:8px 9px;border:0;border-radius:8px;background:transparent;color:var(--text);font-size:12px;font-weight:700;text-align:left}.menu-divider{height:1px;margin:5px 4px;background:var(--line)}.composer-toolbar #enhance{opacity:1}.composer-toolbar #enhance.is-busy svg{animation:spin .8s linear infinite}@media(max-width:480px){.model-trigger #modelLabel{max-width:76px}.composer-toolbar .menu-trigger{padding-inline:4px}}
.composer-toolbar #enhance svg{width:20px;height:20px}
/* Mobile adapters: the shared spinner is nested rather than a direct flex child. */
#chat .tool-activity-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;width:16px;height:16px;color:var(--ds-tool-meta-ink,var(--muted))}
#chat .tool-activity-icon .tool-spinner{display:block;width:11px;height:11px;margin:0;border:1.5px solid var(--line-strong);border-top-color:currentColor;border-radius:50%;animation:spin .8s linear infinite}
#context,#contextPanel{--context-color:var(--text)}
#context[data-level="warning"],#contextPanel[data-level="warning"]{--context-color:var(--warning)}
#context[data-level="critical"],#contextPanel[data-level="critical"]{--context-color:var(--danger)}
#context .context-ring{background:conic-gradient(var(--context-color) var(--context-percent,0%),var(--line) 0)}
#contextValue,#contextPercent{color:var(--context-color)}
#contextMeter{background:var(--context-color)}
</style>
<style>

/* Shared reasoning slider; only the surrounding mobile menu layout differs. */
#modelThinkingMenu{--ds-text-muted:var(--muted);--ds-text-secondary:var(--text)}
#modelThinkingMenu .mobile-model-entry{display:grid;grid-template-columns:auto minmax(0,1fr) 16px;align-items:center;gap:10px;width:100%;height:auto;min-height:42px;padding:8px 10px;border:0;border-radius:8px;background:transparent;color:var(--text);font-size:13px;font-weight:400;text-align:left}
#modelThinkingMenu .mobile-model-entry:hover{background:var(--surface-raised)}
.mobile-model-value{text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#modelThinkingMenu .composer-thinking-slider{min-height:44px;--track-h:44px;--thumb:26px}

.control-menu .model-provider-option,.control-menu .model-menu-back{width:100%;height:auto;min-height:42px;border-radius:8px}.control-menu .model-provider-option:hover,.control-menu .model-provider-option:focus-visible,.control-menu .model-menu-back:hover,.control-menu .model-menu-back:focus-visible{background:var(--surface-raised)}
</style>
<style>
.history-load{display:block;margin:10px auto 2px;min-height:30px;padding:5px 12px;border-color:var(--line);background:var(--surface);color:var(--text);font-size:12px}.message-row.user.queued .message-text,.message-row.user.canceled .message-text{opacity:.72}.message-row.user .message-state{align-self:flex-end;margin-top:4px}.interaction-stack{display:grid;gap:7px;margin:0 0 7px}.interaction-card{border:1px solid var(--line);border-radius:14px;background:var(--surface);box-shadow:0 7px 24px #11111112}.interaction-card{padding:11px}.interaction-head,.interaction-meta,.interaction-actions{display:flex;align-items:center;gap:7px}.interaction-head{justify-content:space-between}.interaction-title{font-size:12px;font-weight:700}.interaction-count,.interaction-meta{color:var(--muted);font-size:10px}.interaction-copy{margin-top:7px;font-size:12px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}.interaction-meta{margin-top:7px;justify-content:space-between}.interaction-actions{margin-top:9px;justify-content:flex-end;flex-wrap:wrap}.interaction-actions button,.choice-chip{min-height:30px;padding:5px 9px;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:var(--text);font-size:11px}.interaction-actions .primary{border-color:var(--button);background:var(--button);color:var(--button-text)}.interaction-actions .danger{color:var(--danger)}.approval-modes,.question-options{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}.choice-chip{position:relative}.choice-chip input{position:absolute;opacity:0;pointer-events:none}.choice-chip:has(input:checked){border-color:var(--text);background:var(--surface-raised);font-weight:700}.question-block{margin-top:10px;padding-top:9px;border-top:1px solid var(--line)}.question-label{font-size:12px;font-weight:650}.question-input{margin:7px 0 0;padding:8px 9px;background:var(--surface);font-size:12px}.composer{--composer-extra:0px}.with-composer{padding-bottom:calc(var(--composer-height,154px) + 12px + env(safe-area-inset-bottom))}@media(max-width:420px){.interaction-actions button{flex:1}}
.history-status{display:flex;justify-content:center;min-height:28px;margin:4px auto;color:var(--muted);font-size:12px}.history-status [role=status]{display:inline-flex;align-items:center;gap:7px}.history-retry{min-height:30px;padding:4px 10px;border:0;background:transparent;color:var(--muted);font:inherit}.history-spinner{width:12px;height:12px;border:1.5px solid var(--line);border-top-color:var(--muted);border-radius:50%;animation:history-spin .8s linear infinite}.history-header{position:sticky;top:0;z-index:3;display:grid;place-items:start center;height:0;overflow:visible;pointer-events:none}
.history-header[role=status]:before,.history-header .history-spinner{grid-area:1/1}
.history-header[role=status]:before{content:"";width:26px;height:26px;margin-top:6px;border-radius:50%;background:var(--surface);box-shadow:0 1px 5px #0002,0 0 0 1px var(--line)}
.history-header .history-spinner{position:relative;width:14px;height:14px;margin-top:12px;border-width:1.8px}
.turn-history-hint{font-size:.9em;opacity:.75}@keyframes history-spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.history-spinner{animation:none}}
</style>
<style>
.turn-response>.process-row{min-height:34px;margin:0 4px 4px;padding:6px 0;border:0;border-radius:0;background:transparent}.turn-response>.process-row .process-complete{color:var(--muted);font-variant-numeric:tabular-nums}.turn-response>.process-row .elapsed{font-variant-numeric:tabular-nums}.permission-control.is-full-access .permission-trigger,.permission-control.is-full-access .permission-trigger>span,.permission-control.is-full-access .permission-trigger>svg,.permission-menu .menu-option.is-full-access,.permission-menu .menu-option.is-full-access>span,.choice-chip.is-full-access,[data-mobile-pref="defaultPermission"][data-value="auto"]{color:var(--warning)!important}.markdown-table-wrap{max-width:100%;margin:9px 0 12px;border:1px solid var(--line);border-radius:9px;overflow-x:auto;-webkit-overflow-scrolling:touch}.markdown-table-wrap table{width:max-content;min-width:100%;border-collapse:collapse;font-size:12px;line-height:1.45}.markdown-table-wrap th,.markdown-table-wrap td{min-width:92px;max-width:260px;padding:8px 9px;border-right:1px solid var(--line);border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}.markdown-table-wrap th{background:var(--surface-raised);font-weight:700}.markdown-table-wrap tr:last-child td{border-bottom:0}.markdown-table-wrap th:last-child,.markdown-table-wrap td:last-child{border-right:0}
.session-drawer{overflow:hidden}.drawer-view{display:flex;flex-direction:column;height:100%;min-height:0}.drawer-view>#sessions{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain}.mobile-settings{height:100%;min-height:0;overflow-y:auto}.drawer-footer{position:static;display:flex;align-items:center;justify-content:space-between;gap:8px;margin:14px -12px -12px;padding:8px 12px calc(8px + env(safe-area-inset-bottom));border-top:1px solid var(--line);background:var(--surface)}.drawer-settings-button{display:flex;align-items:center;gap:9px;min-width:0;min-height:42px;flex:1;padding:8px 9px;border:0;background:transparent;color:var(--text);text-align:left}.drawer-settings-button svg,.drawer-theme-button svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}.drawer-theme-button{display:grid;place-items:center;width:34px;height:34px;min-height:34px;flex:none;padding:0;border:0;border-radius:8px;background:transparent;color:var(--muted)}.drawer-theme-button:hover,.drawer-theme-button:focus-visible{background:var(--surface-raised);color:var(--text)}.settings-head{display:grid;grid-template-columns:34px minmax(0,1fr) 34px;align-items:center;gap:8px;margin-bottom:16px}.settings-head h2{text-align:center}.settings-head .icon-button svg{display:block;width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}.settings-intro{margin-bottom:12px;color:var(--muted);font-size:12px}.mobile-settings-group{overflow:hidden;border:1px solid var(--line);border-radius:12px;background:var(--surface)}.mobile-setting-row{padding:12px}.mobile-setting-row+.mobile-setting-row{border-top:1px solid var(--line)}.mobile-setting-copy strong,.mobile-setting-copy span{display:block}.mobile-setting-copy strong{font-size:13px}.mobile-setting-copy span{margin-top:3px;color:var(--muted);font-size:11px;line-height:1.4}.mobile-setting-options{display:flex;gap:5px;margin-top:10px;padding:3px;border-radius:9px;background:var(--surface-raised)}.mobile-setting-options button{flex:1;min-width:0;min-height:32px;padding:5px 7px;border:0;border-radius:7px;background:transparent;color:var(--muted);font-size:11px;font-weight:600}.mobile-setting-options button.is-current{background:var(--surface);color:var(--text);box-shadow:0 1px 5px #1111}.mobile-setting-switch{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;min-height:38px;margin-top:8px;padding:0;border:0;background:transparent;color:var(--text);text-align:left}.switch-track{position:relative;width:38px;height:22px;flex:none;border-radius:999px;background:var(--line-strong);transition:background .15s}.switch-track:after{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:var(--surface);box-shadow:0 1px 3px #0003;transition:transform .15s}.mobile-setting-switch[aria-checked="true"] .switch-track{background:var(--text)}.mobile-setting-switch[aria-checked="true"] .switch-track:after{transform:translateX(16px)}:root{--font-scale:1}:root[data-message-size="large"]{--font-scale:1.142857142857}:root[data-message-size="xl"]{--font-scale:1.285714285714}.message-text{font-size:var(--text-base)}:root[data-theme="light"]{color-scheme:light;--page:#fff;--surface:#fff;--surface-raised:#f5f5f5;--text:#171717;--muted:#737373;--line:#e5e5e5;--line-strong:#a3a3a3;--button:#171717;--button-text:#fff;--danger:#a63a32;--success:#2f6b45;--warning:#e25507;--status-connected:#2f8a4c;--status-connecting:#d97706;--status-disconnected:#c4473d;--shadow:0 10px 30px #1111110b}:root[data-theme="dark"]{color-scheme:dark;--page:#181818;--surface:#212121;--surface-raised:#282828;--text:#f2f2ef;--muted:#92928e;--line:#2b2b29;--line-strong:#5b5b57;--button:#f2f2ef;--button-text:#111;--danger:#e08279;--success:#8cc9a2;--warning:#ff8549;--status-connected:#65b77a;--status-connecting:#f0a13d;--status-disconnected:#e27670;--shadow:none}:root[data-theme="dark"] .brand-mark{filter:invert(1)}
</style>
<style>
.tool-activity-group{width:100%;min-width:0;margin:7px 4px}.tool-activity-group>summary{display:flex;align-items:center;gap:6px;width:100%;min-height:34px;padding:4px 3px;border-radius:7px;color:var(--text);cursor:pointer;list-style:none}.tool-activity-group>summary::-webkit-details-marker{display:none}.tool-activity-group>summary:hover{background:var(--surface-raised)}.tool-activity-icon{display:grid;place-items:center;width:18px;height:18px;flex:none;color:var(--muted)}.tool-activity-icon svg{display:block;width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.55;stroke-linecap:round;stroke-linejoin:round}.tool-activity-icon .spinner{width:14px;height:14px}.tool-activity-label{min-width:0;overflow:hidden;font-size:12px;font-weight:650;text-overflow:ellipsis;white-space:nowrap}.tool-activity-count{color:var(--muted);font-size:11px;white-space:nowrap}.tool-activity-caret{display:grid;place-items:center;width:16px;height:16px;margin-left:1px;color:var(--muted);transition:transform .15s ease}.tool-activity-caret svg{display:block;width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}.tool-activity-group[open]>summary .tool-activity-caret{transform:rotate(90deg)}.tool-activity-body{display:grid;gap:4px;margin:2px 0 6px 20px;padding-left:8px;border-left:1px solid var(--line)}.tool-activity-body>.tool-row{margin:0;border-radius:7px}.tool-activity-body>.tool-row+ .tool-row{margin-top:2px}.composer-toolbar button,.composer-toolbar select,.composer-toolbar .menu-trigger{font-size:12px;font-weight:400}.message-meta{display:flex;align-items:center;gap:7px;min-width:0;margin-top:5px;color:var(--muted);font-size:11px;line-height:1.35;font-weight:400}.message-row.user>.message-meta{align-self:flex-end;justify-content:flex-end}.message-meta-model{max-width:65%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.message-meta-time{margin-left:auto;font-variant-numeric:tabular-nums;white-space:nowrap}.message-row.user .message-meta-time{margin-left:0}.conversation-head{grid-template-columns:34px minmax(0,1fr) 34px 34px}.selection-toolbar{position:fixed;z-index:82;display:flex;align-items:center;gap:2px;padding:3px;border:1px solid var(--line);border-radius:9px;background:var(--text);color:var(--page);box-shadow:0 8px 24px #0003;transform:translate(-50%,-100%)}.selection-toolbar.below{transform:translate(-50%,0)}.selection-toolbar button{min-height:30px;padding:4px 9px;border:0;border-radius:6px;background:transparent;color:inherit;font-size:12px;font-weight:500;white-space:nowrap}.selection-toolbar button:hover,.selection-toolbar button:focus-visible{background:#ffffff24}.sideask-overlay{position:fixed;z-index:84;inset:0;display:flex;align-items:flex-end;justify-content:center}.sideask-backdrop{position:absolute;inset:0;width:100%;height:100%;min-height:0;padding:0;border:0;border-radius:0;background:#0007}.sideask-sheet{position:relative;width:min(100%,620px);max-height:min(72dvh,620px);padding:16px 16px calc(16px + env(safe-area-inset-bottom));border-radius:18px 18px 0 0;background:var(--surface);box-shadow:0 -12px 36px #0003;overflow:auto}.sideask-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}.sideask-head h2{font-size:16px}.sideask-head p{margin-top:3px;color:var(--muted);font-size:11px}.sideask-selection-preview{max-height:82px;margin:14px 0;padding:9px 10px;border-left:3px solid var(--line-strong);border-radius:0 8px 8px 0;background:var(--surface-raised);font-size:12px;line-height:1.5;overflow:auto;white-space:pre-wrap}.sideask-sheet>label{display:block;margin-top:12px;font-size:12px;font-weight:600}.sideask-sheet textarea{min-height:88px;margin-top:7px;resize:vertical}.sideask-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:10px}.sideask-actions button{min-width:78px}.sideask-open{overflow:hidden}
</style>
<style>
.sideask-icon{display:block;fill:none;stroke:currentColor;stroke-width:1.65;stroke-linecap:round;stroke-linejoin:round}.sideask-icon-button .sideask-icon{width:18px!important;height:18px!important}.message-meta-sideask{display:grid;place-items:center;width:27px;height:27px;min-height:27px;margin:-6px 0;padding:0;border:0;border-radius:8px;background:transparent;color:var(--muted)}.message-meta-sideask:hover,.message-meta-sideask:focus-visible{background:var(--surface-raised);color:var(--text)}.message-meta-sideask .sideask-icon{width:16px;height:16px}.sideask-compose>label{display:block;margin-top:12px;font-size:12px;font-weight:600}.sideask-history{display:grid;gap:6px;margin-top:14px}.sideask-history-entry{display:grid;grid-template-columns:minmax(0,1fr) 16px;align-items:center;gap:9px;width:100%;min-height:52px;padding:9px 10px;border:0;border-radius:9px;background:transparent;color:var(--text);text-align:left;font-weight:400}.sideask-history-entry:hover,.sideask-history-entry:focus-visible{background:var(--surface-raised)}.sideask-history-copy{min-width:0}.sideask-history-copy strong,.sideask-history-copy small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.sideask-history-copy strong{font-size:13px}.sideask-history-copy small{margin-top:3px;color:var(--muted);font-size:11px}.sideask-history-empty{padding:28px 8px;text-align:center;color:var(--muted);font-size:12px}.sideask-history-chevron{color:var(--muted);font-size:18px;font-weight:400}.composer-toolbar .context-control{color:var(--text)!important;font-weight:400!important}.composer-toolbar .model-trigger{color:var(--text);font-weight:400}.context-panel #compact{color:var(--text);font-weight:400}
</style>
<style>/* Shared bubble geometry; only collaboration colors differ. Source is next to time, not above the bubble. */
.message-row.user.session-message .message-text{background:#eaf1f5;color:#243746}
.message-meta-source{min-height:24px;max-width:65%;padding:2px 4px;border:0;background:transparent;color:inherit;font-size:inherit;font-weight:400;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.message-meta-source:hover,.message-meta-source:focus-visible{text-decoration:underline}
@media(hover:none){.message-row.session-message .message-meta{opacity:1}}
:root[data-theme="dark"] .message-row.user.session-message .message-text{background:#25343f;color:#e5eef5}
</style><style>${sidebarCss}.queue-editor{width:min(440px,calc(100vw - 32px));box-sizing:border-box;border:1px solid var(--line);border-radius:16px;padding:18px;color:var(--text);background:var(--surface)}.queue-editor::backdrop{background:#0008}.queue-editor h3{margin:0 0 12px;font-size:16px}.queue-editor textarea{box-sizing:border-box;width:100%;min-height:140px;max-height:50vh;resize:vertical;background:var(--page);color:var(--text);border:1px solid var(--line);border-radius:10px;padding:10px;font:inherit}.queue-editor p{font-size:12px;white-space:pre-wrap}.queue-editor-actions{display:flex;justify-content:flex-end;gap:8px}.queue-editor button{padding:6px 12px}
</style>
<style>
/* ==========================================================================
   List, assistant and settings overlay the conversation. Its scroll position
   is independent of the keyboard and the composer.
   ========================================================================== */
:root{--mobile-tab-offset:max(6px,env(safe-area-inset-bottom));--mobile-tab-safe:calc(var(--mobile-tab-height,60px) + var(--mobile-tab-offset))}

/* ---------- 列表：全屏覆盖层 ---------- */
.session-drawer{position:fixed;z-index:30;inset:0;width:100%;max-width:none;display:flex;flex-direction:column;
  padding:calc(8px + env(safe-area-inset-top)) 0 var(--mobile-tab-safe);border:0;background:var(--page);box-shadow:none;overflow:hidden;
  transform:translateX(-102%);visibility:hidden;transition:transform .3s cubic-bezier(.32,.72,0,1),visibility .3s}
#app:is([data-view="list"],[data-view="assistant"],[data-view="settings"]) .session-drawer{transform:none;visibility:visible}
.drawer-view,#mobileSettings{flex:1;min-height:0;height:auto;display:flex;flex-direction:column;
  width:min(100%,596px);margin-inline:auto}
.drawer-head,.drawer-actions,.drawer-footer,#drawerScrim{display:none!important}
#sessions{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding-bottom:12px;
  -webkit-overflow-scrolling:touch;background:var(--page);scrollbar-width:none}
#sessions::-webkit-scrollbar,#mobileSettings::-webkit-scrollbar,#messages::-webkit-scrollbar{display:none;width:0;height:0}
/* 共享 sidebar.css 给 #sessionDrawer 铺了 #f0f4f8，手机端要纯色白底。 */
#app #sessionDrawer{background:var(--page)}
#sessionDrawer,.drawer-view,#mobileSettings{background:var(--page);scrollbar-width:none}
#newSessionForm{margin:6px 16px 10px;padding:12px;border:1px solid var(--line);border-radius:14px;background:var(--surface)}

.list-head{display:flex;align-items:baseline;gap:10px;flex:none;padding:14px 16px 10px}
.list-head:before{content:'';flex:none;width:36px}
.list-title{grid-column:2;margin:0;font-size:27px;line-height:1.15;font-weight:760;letter-spacing:-.01em;color:var(--text)}
.list-sub{grid-column:3;justify-self:start;margin:0;color:var(--muted);font-size:12.5px;font-weight:560;white-space:nowrap}
.list-actions{display:flex;align-items:center;gap:8px;margin-left:auto;align-self:center}
.list-copy{min-width:0;flex:1;display:grid;grid-template-columns:1fr auto 1fr;align-items:baseline;column-gap:9px}
.icon-btn{display:grid;place-items:center;width:36px;height:36px;min-height:36px;flex:none;padding:0;border:0;
  border-radius:999px;background:var(--surface-raised);color:var(--text);cursor:pointer}
.icon-btn svg{width:19px;height:19px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}

/* 搜索框（来自共享侧栏的 input）做成胶囊 */
#sessions .remote-sidebar-list>input[type="search"]{display:block;box-sizing:border-box;width:calc(100% - 32px);
  margin:2px 16px 10px;padding:9px 12px 9px 35px;border:0;border-radius:14px;
  background-color:var(--surface-raised);color:var(--text);font-size:14px;
  background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23a3a39d' stroke-width='2' stroke-linecap='round'%3E%3Ccircle cx='11' cy='11' r='7'/%3E%3Cpath d='m20 20-3.5-3.5'/%3E%3C/svg%3E");
  background-repeat:no-repeat;background-position:11px center;background-size:15px 15px}
#sessions .remote-sidebar-list>input[type="search"]::placeholder{color:var(--muted)}
/* 聚焦不要用外模 outline：#sessions 是滚动容器，会按 padding 边缘裁切；
   全局规则是 2px outline + 2px offset，上边 4px 里有一半落在裁切区外，
   顶边看起来就“缺一截”。改成内嵌描边，任何滚动位置都是完整一圈。 */
#sessions .remote-sidebar-list>input[type="search"]:focus-visible{outline:0;
  box-shadow:inset 0 0 0 2px var(--text)}

/* 列表平铺：不放置顶 / 项目 / 会话分组标题，所有会话按时间排成一列。 */
#sessions .sidebar-section-header,#sessions .sidebar-session-group-header,
#sessions .sidebar-section-collapse-toggle{display:none!important}
#sessions [data-sidebar-section]>div:has(.sidebar-section-collapse-toggle){display:none!important}
#sessions .sidebar-section,#sessions .sidebar-section-body,
#sessions .sidebar-session-group,#sessions .sidebar-session-group-body{display:block;margin:0;padding:0;border:0}
#sessions .remote-sidebar-list{display:block;margin:0;padding:0}
/* 选中态不靠背景高亮，否则回到列表时上一行会留着灰底。 */
#sessions .thread-item.is-selected,#sessions .thread-item[aria-current="true"],
#sessions .thread-item:hover{background-color:var(--page)}
#sessions .thread-item:active{background-color:transparent}
#sessions .thread-item:active .thread-item-main{opacity:.6}

/* ---------- 会话行：头像 + 标题 + 副标题 + 时间 + 状态胶囊 ---------- */
/* 分隔线从文字列（71px）画到最后一列的右内边距处，而不是顶到行边缘；
   末端额外收 16px，和选中底板左右各 8px 的内缩节奏保持一致。 */
#sessions .thread-item{position:relative;overflow:hidden;display:grid;grid-template-columns:44px minmax(0,1fr) auto;
  grid-template-rows:auto auto;column-gap:11px;row-gap:3px;align-items:center;padding:10px 16px;background:var(--page);
  background-image:linear-gradient(var(--line),var(--line));background-size:calc(100% - 71px - 16px) 1px;
  background-position:71px 100%;background-repeat:no-repeat;
  border:0;border-radius:0;box-shadow:none;min-height:0}
#sessions .thread-item:last-child{background-image:none}
#sessions .thread-item> :not(.mobile-row-delete),
#sessions .thread-item:before,#sessions .thread-item:after{transform:translateX(var(--shift,0px));
  transition:transform .18s ease}
#sessions .thread-item:before{content:attr(data-avatar);grid-area:1/1/3/2;display:grid;place-items:center;
  width:44px;height:44px;border-radius:15px;background:var(--surface-raised);color:var(--text);
  font-size:16px;font-weight:700}
/* 头像底色按会话 id 稳定派生：同一会话永远同色，撞首字靠色差分开。 */
#sessions .thread-item[data-tone="0"]:before{background:#e8eefb;color:#274b8f}
#sessions .thread-item[data-tone="1"]:before{background:#fdeee3;color:#8a4a1c}
#sessions .thread-item[data-tone="2"]:before{background:#e9f2e8;color:#2f6234}
#sessions .thread-item[data-tone="3"]:before{background:#f2eaf7;color:#5d3a75}
#sessions .thread-item[data-tone="4"]:before{background:#fbe9ec;color:#8a2f3f}
#sessions .thread-item[data-tone="5"]:before{background:#e4f1f1;color:#215c5c}
:root[data-theme="dark"] #sessions .thread-item[data-tone="0"]:before{background:#1b2740;color:#9dbaea}
:root[data-theme="dark"] #sessions .thread-item[data-tone="1"]:before{background:#33231a;color:#e0a97a}
:root[data-theme="dark"] #sessions .thread-item[data-tone="2"]:before{background:#1c2a1e;color:#9cc79e}
:root[data-theme="dark"] #sessions .thread-item[data-tone="3"]:before{background:#291f33;color:#bfa1d4}
:root[data-theme="dark"] #sessions .thread-item[data-tone="4"]:before{background:#331e23;color:#e29fac}
:root[data-theme="dark"] #sessions .thread-item[data-tone="5"]:before{background:#172a2a;color:#93c6c6}
/* 头像右下角状态点：靠背景图层叠出来，不动 DOM 结构。 */
#sessions .thread-item[data-state]:before{
  background-image:radial-gradient(circle at 82% 82%,#bfbfb9 0 4.5px,transparent 5px),
    radial-gradient(circle at 82% 82%,var(--page) 0 6px,transparent 6.5px)}
#sessions .thread-item[data-state="running"]:before{
  background-image:radial-gradient(circle at 82% 82%,#3fa562 0 4.5px,transparent 5px),
    radial-gradient(circle at 82% 82%,var(--page) 0 6px,transparent 6.5px)}
#sessions .thread-item[data-state="waiting_approval"]:before,
#sessions .thread-item[data-state="waiting_input"]:before{
  background-image:radial-gradient(circle at 82% 82%,#e08a3c 0 4.5px,transparent 5px),
    radial-gradient(circle at 82% 82%,var(--page) 0 6px,transparent 6.5px)}
#sessions .thread-item[data-state="error"]:before{
  background-image:radial-gradient(circle at 82% 82%,#d0554f 0 4.5px,transparent 5px),
    radial-gradient(circle at 82% 82%,var(--page) 0 6px,transparent 6.5px)}
#sessions .thread-item-main{grid-area:1/2/3/3;display:grid;grid-template-rows:auto auto;row-gap:3px;min-width:0;
  min-height:0;padding:0;border:0;background:none;text-align:left}
#sessions .thread-item-main:hover{background:none}
#sessions .thread-item-main .thread-item-icon,#sessions .thread-item-main .thread-item-icon-placeholder{display:none}
#sessions .thread-item-copy{grid-row:1;display:block;min-width:0;overflow:hidden}
#sessions .thread-item-title{display:block;font-size:15.5px;font-weight:700;line-height:1.3;color:var(--text)}
/* 列表里不需要桌面端的悬停跑马灯，触摸端会粘住。 */
#sessions .thread-item-title-label{opacity:1}
#sessions .thread-item-title-marquee{display:none}
#sessions .thread-item-main:after{content:attr(data-meta);grid-row:2;min-width:0;overflow:hidden;white-space:nowrap;
  text-overflow:ellipsis;font-size:12.5px;line-height:1.35;color:var(--muted)}
#sessions .thread-item:after{content:attr(data-time);grid-area:1/3/2/4;justify-self:end;align-self:center;
  font-size:11.5px;color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap;max-width:76px;
  overflow:hidden;text-overflow:ellipsis}
/* Selected row: an inset plate, not a full-bleed slab. The row is a flush grid cell
   (padding:10px 16px, square corners, edge to edge) so tinting its background turned
   the whole strip into a hard grey rectangle that fought the 15px-radius avatars, the
   search capsule and the tab bar. Both pseudo-elements are taken (:before is the
   avatar, :after the timestamp), and an inset box-shadow cannot round its own corners,
   so the plate is a real element injected by decorateSessionRows(). It paints a tint
   of the accent — --surface-raised is only 10 levels off the page and reads as nothing. */
#sessions .thread-item{isolation:isolate}
#sessions .thread-item.active{background:transparent}
#sessions .thread-item .row-plate{display:none}
#sessions .thread-item.active .row-plate{display:block;position:absolute;left:8px;right:8px;top:2px;bottom:2px;z-index:-1;
  border-radius:13px;background:color-mix(in oklab,var(--text) 5.5%,var(--page))}
#sessions .thread-item.active:after{color:var(--text)}

/* 状态胶囊同时显示活动状态和明确的本轮结束结果。 */
#sessions .mobile-session-state{position:static;grid-area:2/3/3/4;justify-self:end;width:auto;height:auto;
  padding:1px 7px 2px;border-radius:999px;font-size:10.5px;font-weight:700;letter-spacing:.02em;line-height:1.5;
  background:color-mix(in srgb,var(--warning) 16%,transparent);color:var(--warning)}
#sessions .mobile-session-state.running{background:color-mix(in srgb,var(--status-connected) 14%,transparent);
  color:var(--status-connected)}
#sessions .mobile-session-state.error{background:color-mix(in srgb,var(--danger) 14%,transparent);color:var(--danger)}
#sessions .mobile-session-state.completed,#sessions .mobile-session-state.stopped{background:color-mix(in srgb,var(--text) 7%,transparent);color:var(--muted)}
#sessions .thread-item:has(.mobile-session-state) .thread-item-main{padding-right:0}

/* 左滑删除：行内容整体左移，露出右侧删除按钮 */
#sessions .thread-item .mobile-row-delete{position:absolute;inset:0 0 0 auto;z-index:0;display:grid;place-items:center;
  width:76px;min-height:0;padding:0;border:0;border-radius:0;background:var(--danger);color:#fff;
  font-size:0;opacity:0;pointer-events:none;transition:opacity .16s ease}
#sessions .thread-item .mobile-row-delete:before{content:"删除";font-size:13px;font-weight:650}
#sessions .thread-item.open{--shift:-76px}
#sessions .thread-item.open .mobile-row-delete{opacity:1;pointer-events:auto}
#sessions .thread-item.dragging:before,#sessions .thread-item.dragging> :not(.mobile-row-delete),
#sessions .thread-item.dragging:after{transition:none}

/* Keep actions clear of the title in narrow assistant chats. */
.conversation .conversation-head{grid-template-columns:36px minmax(0,1fr) 7px;grid-auto-flow:column;grid-auto-columns:36px;gap:6px;align-items:center;
  min-height:46px;padding:4px 0 6px;border-bottom:1px solid var(--line);background:var(--page)}
.conversation .conversation-head .conversation-heading{position:static;transform:none;max-width:100%;min-width:0;
  display:flex;flex-direction:column;align-items:center;gap:1px;width:auto;pointer-events:none}
.conversation .conversation-head #sessionTitle{width:100%;font-size:15px;font-weight:680;line-height:1.3;text-align:center}
#headerState{display:inline-flex;align-items:center;gap:5px;max-width:100%;font-size:11px;line-height:1.3;
  font-weight:500;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#headerState i{width:6px;height:6px;flex:none;border-radius:50%;background:var(--line-strong)}
#headerState[data-kind="running"] i{background:var(--status-connected);animation:breathe 1.8s ease-in-out infinite}
#headerState[data-kind="waiting"] i{background:var(--warning);animation:breathe 1.8s ease-in-out infinite}
#headerState[data-kind="error"] i{background:var(--danger)}
#headerSideAsk,#headerNewSession{display:none}
.conversation .conversation-head #status{grid-column:3;justify-self:end;display:block;width:7px;height:7px;
  min-width:0;min-height:0;padding:0;border:0;border-radius:50%;overflow:hidden;font-size:0;color:transparent;
  background:var(--status-disconnected);box-shadow:0 0 0 3px color-mix(in srgb,var(--status-disconnected) 16%,transparent)}
.conversation .conversation-head #status:before{display:none}
.conversation .conversation-head #status.connected{background:var(--status-connected);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--status-connected) 16%,transparent)}
.conversation .conversation-head #status.connecting{background:var(--status-connecting);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--status-connecting) 16%,transparent);animation:pulse 1s infinite}
#chatMore{display:grid;place-items:center;width:36px;height:36px;min-height:36px;padding:0;
  border:0;border-radius:999px;background:transparent;color:var(--text)}
#assistantTasks{display:grid;place-items:center;width:36px;height:36px;min-height:0;padding:0;background:none;color:var(--text);border:0}
#chatMore:active{background:var(--surface-raised)}
#chatMore svg{width:20px;height:20px;fill:currentColor;stroke:none}
#openSessions{border:0;background:transparent;color:var(--text);width:36px;height:36px;border-radius:999px}
#openSessions:active{background:var(--surface-raised)}
#openSessions svg{width:20px;height:20px}

/* Regular chats use a compact composer. Assistant chats put actions below the draft. */
.composer{bottom:var(--composer-occlusion,0px);
  padding:4px var(--mobile-gutter,12px) max(5px,calc(8px + env(safe-area-inset-bottom) - var(--composer-occlusion,0px) - var(--conversation-pan,0px)));border-top:0;
  background:var(--page)}
.composer-shell{display:flex;align-items:center;gap:6px;padding:5px 6px 5px 8px;border:1px solid var(--line);
  border-radius:999px;background:var(--surface);box-shadow:none;overflow:visible}
.composer-shell:focus-within{box-shadow:none;border-color:var(--line-strong)}
#attachmentList{position:absolute;bottom:100%;left:0;right:0;padding:0 0 6px;margin:0}
.composer-row{order:2;flex:1 1 auto;min-width:0;min-height:0;padding:0}
.composer-toolbar{display:contents}
.toolbar-left{order:1;display:flex;align-items:center;gap:2px;flex:0 0 auto}
.toolbar-right{order:3;display:flex;align-items:center;gap:2px;flex:0 0 auto}
.composer #prompt{min-height:22px;max-height:96px;padding:4px 0;font-size:14px;line-height:22px}
.composer #prompt::placeholder{color:var(--muted)}
.composer-toolbar #attach{width:26px;height:26px;min-height:26px;color:var(--muted)}
.composer-toolbar #attach svg{width:15px;height:15px}
#queueStack .composer-queued-prompt-text{display:flex;align-items:center;gap:6px;min-width:0}
.composer-queued-prompt-images{display:inline-flex;align-items:center;gap:3px;flex:none}
.composer-queued-prompt-image{width:24px;height:24px;flex:none;border:1px solid var(--line);border-radius:6px;background:var(--surface-raised);object-fit:cover}
.composer-queued-prompt-copy{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.composer-toolbar #send{width:26px;height:26px;min-height:26px;border-radius:999px;background:var(--button);
  color:var(--button-text)}
.composer-toolbar #send:disabled{background:var(--line-strong);color:var(--page);opacity:1}
.composer-toolbar #submitGlyph,.composer-toolbar #submitGlyph svg{width:13px;height:13px}
.composer-toolbar #submitGlyph .stop-glyph{width:9px;height:9px}
.composer-toolbar .context-control{height:26px;min-height:26px;gap:4px!important;min-width:0;padding:0 4px!important;font-size:11px}
.composer-toolbar .context-ring{width:12px;height:12px}
.composer-toolbar .context-ring:after{inset:1.5px}
.attachment-chip.has-thumb{padding:3px 6px 3px 3px;border-radius:9px;gap:6px}
.attachment-thumb{width:28px;height:28px;flex:none;border-radius:6px;object-fit:cover;background:var(--surface);border:1px solid var(--line)}
/* Only the conversation scrolls. Native focus panning owns the page, and
   messages are clipped above the composer even during manual scrolling. */
html:has(body[data-view="chat"]),body[data-view="chat"]{overflow:hidden;overscroll-behavior-y:none}
body[data-view="chat"] main{padding:0}
.with-composer{padding-bottom:0}
.conversation{position:fixed;inset:calc(8px + var(--conversation-pan,0px) + env(safe-area-inset-top)) 0 0;
  min-height:0;width:min(100%,620px);margin-inline:auto;display:flex;flex-direction:column;overflow:hidden}
.conversation .conversation-head{position:relative;flex:none;touch-action:pan-x pinch-zoom}
.conversation-scroll{flex:1;min-height:0;overflow-y:auto;overscroll-behavior-y:none;scrollbar-width:none;
  padding-bottom:max(16px,calc(var(--text-base,14px) * var(--chat-reading-leading,1.75) - 6px))}
.conversation-scroll::-webkit-scrollbar{display:none}
#sessionRefresh{position:relative;flex:none}
.with-composer .conversation{bottom:calc(var(--composer-height,72px) + var(--composer-occlusion,0px))}
.conversation .timeline{padding-bottom:0}
#chat>.turn-group:last-child{padding-bottom:0;margin-bottom:0}
#chat>.turn-group:last-child>.turn-response>.message-row:last-child{padding-bottom:0}
/* Keep transcript prose and tool rows slightly inset from the composer edge. */
#app[data-view="chat"] .conversation-head,#app[data-view="chat"] .conversation-scroll{padding-inline:calc(var(--mobile-gutter,12px) + 8px)}
#enhance,#closeMobileSettings{display:none}
.composer-toolbar{min-width:0}
.composer.model-input .composer-shell{display:grid;grid-template-columns:auto minmax(0,1fr);
  gap:4px;padding:6px 8px;border-radius:20px}
.model-input .composer-row{order:0;grid-column:1/-1;padding-inline:4px}
.model-input .toolbar-left{gap:4px}
.model-input .toolbar-right{gap:4px}
.model-input .composer-shell:focus-within{border-color:var(--line)}
.model-input #attach,.model-input #assistantModel{height:26px;min-height:26px;background:color-mix(in srgb,var(--text) 6%,var(--surface));color:var(--text)}
.model-input #attach{width:26px}
.model-input #attach svg{width:15px;height:15px}
#assistantModel{display:none}
.model-input #assistantModel{display:flex;flex:0 1 auto;min-width:0;align-items:center;gap:4px;
  padding:0 6px;font-size:11.5px;font-weight:600}
#assistantModel span{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
#assistantModel small{font-size:11px;font-weight:400;color:var(--muted)}
#assistantModel::after{content:'';width:5px;height:5px;flex:none;border:solid var(--muted);
  border-width:0 1.5px 1.5px 0;transform:translateY(-1px) rotate(45deg)}
/* 菜单和面板一律向上开：弹层贴在屏幕底部，向下开会出屏。 */
/* The context panel opens above the composer toolbar so the meter stays in the input box. */
#slashMenu{position:absolute;bottom:calc(100% + 8px);left:0;right:0;z-index:7;max-height:min(240px,38dvh);overflow-y:auto;overscroll-behavior:contain;padding:5px;border:1px solid var(--line);border-radius:16px;background:var(--surface);box-shadow:0 8px 24px #0002}
#slashMenu button{display:flex;width:100%;align-items:center;gap:12px;min-height:44px;padding:8px 12px;background:transparent;border:0;border-radius:10px;color:var(--text);font-size:14px;text-align:left}
#slashMenu button.is-active,#slashMenu button:active,#slashMenu button:focus-visible{background:var(--surface-raised)}
#slashMenu strong{min-width:78px;font-weight:600}
#slashMenu span{color:var(--muted)}
#contextPanel #compact{min-height:40px;padding:8px 12px;touch-action:manipulation}
.composer-shell>.context-panel{right:0;bottom:calc(100% + 8px);z-index:6;width:min(280px,72vw);
  margin:0;padding:10px 12px;border:1px solid var(--line);border-radius:12px;
  background:var(--surface);box-shadow:0 12px 30px #0000002e}
/* Match the desktop composer: plain plus glyph and quiet model chip without
   a filled pill or caret, so toolbar content reads like the docked composer. */
.model-input #attach{background:transparent;color:var(--text)}
.model-input #assistantModel{background:transparent;color:var(--text);padding:0 4px;font-weight:400}
.model-input #assistantModel small{color:var(--text)}
.model-input #assistantModel::after{display:none}

/* ---------- ··· 底部弹层（iOS action sheet） ---------- */
.sheet-scrim{position:fixed;inset:0;z-index:44;border:0;border-radius:0;padding:0;background:#000;opacity:0;
  pointer-events:none;transition:opacity .26s ease}
.sheet-scrim[data-open="true"]{opacity:.34;pointer-events:auto}
.sheet{position:fixed;left:0;right:0;bottom:0;z-index:45;display:flex;flex-direction:column;
  width:min(100%,620px);margin-inline:auto;padding:0 var(--mobile-gutter,12px) calc(10px + env(safe-area-inset-bottom));
  transform:translateY(102%);visibility:hidden;pointer-events:none;
  transition:transform .34s cubic-bezier(.32,.72,0,1),visibility .34s}
.sheet[data-open="true"]{transform:none;visibility:visible;pointer-events:auto}
/* 这块面板压在会话正文上，必须真不透字：94% 仍能看到正文的淡字影，
   提到 97% 后仅剩极轻的冷调，背层的 blur 只用于调色不再承担遮字。 */
.sheet-panel{border:none;border-radius:22px;overflow:visible;
  background:color-mix(in srgb,var(--surface) 97%,transparent);
  -webkit-backdrop-filter:blur(44px) saturate(180%);backdrop-filter:blur(44px) saturate(180%);
  box-shadow:0 0 0 .5px color-mix(in srgb,#fff 45%,transparent),0 -2px 34px #0000001f}
.sheet-grip{display:grid;place-items:center;padding:8px 0 2px}
.sheet-grip i{width:34px;height:4px;border-radius:999px;background:var(--line-strong);opacity:.5}
.sheet-title{padding:4px 18px 10px;font-size:12.5px;font-weight:650;color:var(--muted);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sheet-row{display:flex;align-items:center;gap:12px;padding:12px 18px;border-top:1px solid var(--line);min-height:56px}
.sheet-row>.label{flex:1;min-width:0}
.sheet-row .label b{display:block;font-size:13.5px;font-weight:620;color:var(--text)}
.sheet-row .label small{display:block;margin-top:2px;font-size:11.5px;color:var(--muted)}
.sheet-slot{display:flex;align-items:center;gap:8px;flex:none;max-width:58%;justify-content:flex-end;position:relative}
.sheet-slot .menu-control{position:relative}
.sheet-slot .menu-trigger{display:flex;align-items:center;gap:4px;min-height:30px;padding:4px 10px;border:1px solid var(--line);
  border-radius:999px;background:var(--surface);color:var(--text);font-size:12px;font-weight:650}
.sheet-slot .control-menu{position:absolute;bottom:calc(100% + 8px);top:auto;right:0;left:auto;z-index:5;min-width:200px;
  max-width:min(280px,72vw);max-height:48vh;overflow:auto;border:1px solid var(--line);border-radius:12px;
  background:var(--surface);box-shadow:0 12px 30px #0000002e}
.sheet-cancel{margin-top:8px;border:1px solid var(--line);border-radius:22px;overflow:hidden;
  background:color-mix(in srgb,var(--surface) 94%,var(--page))}
.sheet-cancel button{display:block;width:100%;min-height:48px;padding:14px;border:0;background:transparent;
  color:var(--text);font:inherit;font-size:14.5px;font-weight:650}
.sheet-cancel button:active{background:var(--surface-raised)}

/* ---------- 设置页 ---------- */
#mobileSettings{overflow-y:auto;overscroll-behavior:contain;padding:0 16px 16px}
#mobileSettings>*{flex-shrink:0}
.settings-head{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:8px;
  min-height:39px;margin:0 -16px 4px;padding:2px 16px 6px;background:var(--page)}
.settings-head h2{position:absolute;left:0;right:0;margin:0;font-size:26px;line-height:1.2;font-weight:760;
  letter-spacing:-.01em;text-align:center;pointer-events:none}
.settings-head .icon-button{width:36px;height:36px;border:0;border-radius:999px;background:transparent}
.settings-head .icon-button:active{background:var(--surface-raised)}
.settings-intro{margin:0 0 10px;color:var(--muted);font-size:11.5px}
.group-label{margin:16px 2px 7px;font-size:11.5px;font-weight:680;letter-spacing:.04em;color:var(--muted)}
.mobile-settings-group{margin:0;border:1px solid var(--line);border-radius:14px;background:var(--surface);overflow:hidden}
.mobile-setting-row{display:flex;align-items:center;gap:12px;min-height:64px;padding:12px 14px}
.mobile-setting-row+.mobile-setting-row{border-top:1px solid var(--line)}
.mobile-setting-copy{flex:1;min-width:0}
.mobile-setting-copy strong{display:block;font-size:13.5px;font-weight:620;color:var(--text)}
.mobile-setting-copy span{display:block;margin-top:2px;font-size:11.5px;line-height:1.45;color:var(--muted)}
.mobile-setting-options{display:inline-flex;flex:none;padding:2px;border-radius:9px;background:var(--surface-raised);gap:2px}
.mobile-setting-options button{min-height:26px;padding:4px 10px;border:0;border-radius:7px;background:transparent;
  color:var(--muted);font-size:11.5px;font-weight:620;white-space:nowrap;flex:none}
.mobile-setting-options button.is-current{background:var(--surface);color:var(--text);box-shadow:0 1px 4px #11111114}
.mobile-setting-switch{display:inline-flex;align-items:center;gap:7px;flex:none;width:auto;min-width:0;
  padding:0;border:0;background:transparent;color:var(--muted);font-size:11.5px;font-weight:620}
.mobile-setting-switch .switch-track{position:relative;display:block;width:40px;height:24px;border-radius:999px;
  background:var(--line-strong);transition:background .15s ease}
.mobile-setting-switch .switch-track:after{content:"";position:absolute;top:3px;left:3px;width:18px;height:18px;
  border-radius:50%;background:var(--surface);box-shadow:0 1px 3px #0003;transition:transform .15s ease}
.mobile-setting-switch[aria-checked="true"] .switch-track{background:var(--text)}
.mobile-setting-switch[aria-checked="true"] .switch-track:after{transform:translateX(16px)}
.settings-kv{flex:none;font-size:12.5px;color:var(--muted);font-variant-numeric:tabular-nums}
.settings-kv.ok{color:var(--status-connected);font-weight:650}
.settings-copy-btn{flex:none;min-height:28px;padding:4px 10px;border:1px solid var(--line);border-radius:8px;background:var(--surface-raised);color:var(--text);font-size:12px;font-weight:600;white-space:nowrap}
.settings-note{margin:14px 4px 0;font-size:11.5px;line-height:1.55;color:var(--muted);text-align:center}
@keyframes breathe{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.55;transform:scale(.82)}}
@keyframes pulse{50%{opacity:.25}}

/* Match the scroll boundary to the measured navigation height and bottom
   offset, including font scaling and the device safe area. */
#tabbar{position:fixed;z-index:38;left:50%;bottom:var(--mobile-tab-offset);width:min(calc(100% - 36px),500px);
  display:grid;grid-template-columns:repeat(3,minmax(0,1fr));padding:4px;border-radius:999px;
  background:color-mix(in srgb,var(--page) 91%,transparent);backdrop-filter:blur(22px);-webkit-backdrop-filter:blur(22px);
  box-shadow:0 3px 22px #00000010,0 0 0 .5px #0000000a;--tab-blue:#007df0;
  transform:translateX(-50%) translateY(190%);opacity:0;pointer-events:none;
  transition:transform .3s cubic-bezier(.32,.72,0,1),opacity .2s ease}
body:is([data-view="list"],[data-view="assistant"],[data-view="settings"]) #tabbar{transform:translateX(-50%);opacity:1;pointer-events:auto}
:root[data-theme="dark"] #tabbar{background:color-mix(in srgb,var(--surface-raised) 91%,transparent);--tab-blue:#53adff;box-shadow:0 3px 20px #0003,0 0 0 .5px #ffffff14}
.tab-indicator{position:absolute;inset:4px auto 4px 4px;width:calc((100% - 8px)/3);border-radius:999px;
  background:color-mix(in srgb,var(--text) 8%,transparent);transition:transform .3s cubic-bezier(.32,.72,0,1)}
body[data-view="assistant"] .tab-indicator{transform:translateX(100%)}
body[data-view="settings"] .tab-indicator{transform:translateX(200%)}
#tabbar .tab{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;min-height:50px;
  padding:5px 0;border:0;border-radius:999px;background:transparent;color:var(--text);font-size:11px;line-height:1.2;font-weight:600}
.tab svg{width:23px;height:23px;fill:currentColor;stroke:none;overflow:visible}
#tabbar .tab[aria-selected="true"]{color:var(--tab-blue)}
.tab:active{transform:scale(.94)}
.tab.pressed{animation:tab-tap .42s cubic-bezier(.3,1.4,.42,1)}
@keyframes tab-tap{0%{transform:scale(.9)}42%{transform:scale(1.05)}70%{transform:scale(.99)}100%{transform:scale(1)}}
#tabbar .tab.pressed svg{animation:icon-tap .42s cubic-bezier(.3,1.4,.42,1)}
@keyframes icon-tap{0%{transform:scale(.8)}42%{transform:scale(1.18) translateY(-1px)}70%{transform:scale(.97)}100%{transform:scale(1)}}
.tab.pressed .tab-label{animation:label-tap .42s cubic-bezier(.3,1.4,.42,1)}
@keyframes label-tap{0%{opacity:.45}60%{opacity:1}100%{opacity:1}}
.tab[aria-selected="true"] svg{animation:tab-pop .36s cubic-bezier(.2,1.25,.4,1)}
@keyframes tab-pop{0%{transform:scale(.82)}55%{transform:scale(1.12)}100%{transform:scale(1)}}
/* Pairing belongs to Settings; the message/settings shell is available offline. */
.pair-dialog{width:min(calc(100% - 24px),596px);max-height:calc(100dvh - 32px);margin:auto;padding:20px;border:1px solid var(--line);border-radius:22px;background:var(--surface);color:var(--text);overflow:auto;overscroll-behavior:contain;box-shadow:var(--shadow)}
.pair-dialog::backdrop{background:#0006;backdrop-filter:blur(3px)}
.pair-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:8px}.pair-heading h1{font-size:18px}
.pair-dialog label{display:block;margin-top:14px;font-size:12px;color:var(--muted)}
.pair-scan-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}.pair-scan-actions button{flex:1;min-width:100px}
.pair-camera{display:block;width:100%;max-height:280px;margin:12px 0;border-radius:12px;background:#111;object-fit:cover}
.pair-dialog #pairMsg{min-height:2.9em;line-height:1.45}.pair-retry{width:100%;margin-top:8px}
.pair-setting{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;text-align:left}
button.pair-setting{padding:12px 14px;border:0;border-radius:0;background:transparent;color:var(--text);font-weight:400}
.connection-empty{display:grid;justify-items:center;gap:10px;padding:48px 24px;text-align:center;color:var(--muted);font-size:13px}.connection-empty strong{font-size:16px;color:var(--text)}
/* iOS home chrome: keep hardware safe areas without adding a second gutter.
   Conversation headers, composer and sheets retain their existing spacing. */
@supports (-webkit-touch-callout:none){
  body:is([data-view="list"],[data-view="assistant"],[data-view="settings"]){--mobile-tab-offset:max(6px,calc(env(safe-area-inset-bottom) - 12px));--mobile-tab-safe:calc(var(--mobile-tab-height,60px) + var(--mobile-tab-offset))}
  #app:is([data-view="list"],[data-view="assistant"],[data-view="settings"]) .session-drawer{padding-top:max(4px,env(safe-area-inset-top))}
  #app[data-view="list"] .list-head{padding-top:8px}
}
/* iOS zooms focused fields below 16px; keep manual page zoom available. */
@supports (-webkit-touch-callout:none){
 body :is(input,textarea,select,[contenteditable="true"]){font-size:max(16px,1em)}
 body .composer #prompt{font-size:max(16px,var(--chat-font-size,14px))}
}
@media(prefers-reduced-motion:reduce){
  #tabbar,.session-drawer,.sheet,.sheet-scrim,.tab-indicator{transition-duration:.01ms!important}
  .tab.pressed,.tab.pressed svg,.tab.pressed .tab-label,.tab[aria-selected="true"] svg,
  #headerState i{animation:none!important}
}
</style>
<style>${companionStyles}</style>
<style>${sessionContextStyles}</style>
</head>
<body>
<main id="main">
  <dialog id="pair" class="pair-dialog" aria-labelledby="pairTitle" aria-describedby="pairHelp"><div class="pair-heading"><h1 id="pairTitle">配对桌面</h1><button id="closePair" class="icon-button" type="button" aria-label="关闭配对">×</button></div><p id="pairHelp" class="muted">${pairingHelp}</p><div class="pair-scan-actions"><button id="pairLiveScan" class="secondary" type="button" hidden>实时扫一扫</button><button id="pairPhoto" class="secondary" type="button">拍照识码</button><button id="pairImage" class="secondary" type="button">从相册识别</button></div><input id="pairPhotoInput" type="file" accept="image/*" capture="environment" hidden><input id="pairImageInput" type="file" accept="image/*" hidden><video id="pairVideo" class="pair-camera" autoplay muted playsinline hidden></video><button id="pairStopScan" class="secondary pair-retry" type="button" hidden>停止扫描</button><p id="pairScanHelp" class="muted">二维码图片仅在本机识别，不会上传。</p><label for="token">配对码或完整链接</label><input id="token" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="配对码或配对链接" placeholder="${pairingPlaceholder}"><label for="label">设备名称（可选）</label><input id="label" placeholder="例如：我的 iPhone 12 Pro Max" aria-describedby="deviceNameHelp"><p id="deviceNameHelp" class="muted">留空时仅识别设备类别与浏览器；iPhone 浏览器不提供具体机型，可手动填写便于区分的名称。</p><button id="pairBtn" class="pair-action" type="button">连接桌面</button><button id="pairReconnect" class="secondary pair-retry" type="button">尝试恢复已有连接</button><p id="pairMsg" class="muted" role="status" aria-live="polite">请选择识码方式，或粘贴配对信息。</p></dialog>
  <section id="app" class="workspace" data-view="list">
    <aside id="sessionDrawer" class="session-drawer">
      <div id="drawerMain" class="drawer-view">
        <div class="drawer-head"><img class="brand-mark" src="/favicon.ico" alt=""><strong>AsterDesk</strong><button id="closeSessions" class="icon-button" aria-label="关闭会话列表">×</button></div>
        <div class="drawer-actions"><button id="newSessionButton">＋ 新对话</button><button id="refresh" class="secondary">刷新</button></div>
        <form id="newSessionForm" class="new-session" hidden><h3>新建会话</h3><label for="newSessionTitle">名称</label><input id="newSessionTitle" maxlength="80" placeholder="新建任务"><label for="newSessionProject">项目</label><select id="newSessionProject"></select><div class="form-actions"><button id="cancelNewSession" class="secondary" type="button">取消</button><button id="createSession" type="submit">创建</button></div><p id="createMessage" class="muted"></p></form>
        <div id="sessions"></div>
        <div class="drawer-footer"><button id="openMobileSettings" class="drawer-settings-button" type="button"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 00-1.9-.3 1.7 1.7 0 00-1 1.6v.2h-4V21a1.7 1.7 0 00-1-1.6 1.7 1.7 0 00-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 00.3-1.9A1.7 1.7 0 003 14H2.8v-4H3a1.7 1.7 0 001.6-1 1.7 1.7 0 00-.3-1.9L4.2 7 7 4.2l.1.1A1.7 1.7 0 009 4.6 1.7 1.7 0 0010 3v-.2h4V3a1.7 1.7 0 001 1.6 1.7 1.7 0 001.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 00-.3 1.9 1.7 1.7 0 001.6 1h.2v4H21a1.7 1.7 0 00-1.6 1z"/></svg><span>设置</span></button><button id="themeToggle" class="drawer-theme-button" type="button" aria-label="切换到夜间模式" title="切换到夜间模式"><svg class="theme-moon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.8A9 9 0 1111.2 3 7 7 0 0021 12.8z"/></svg><svg class="theme-sun" viewBox="0 0 24 24" aria-hidden="true" hidden><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg></button></div>
      </div>
      <section id="mobileAssistant" hidden aria-label="个人助手"></section>
      <section id="mobileSettings" class="mobile-settings" hidden>
        <div class="settings-head"><button id="closeMobileSettings" class="icon-button" type="button" aria-label="返回会话列表"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg></button><h2>设置</h2><span></span></div>
        <p class="settings-intro">这些选项保存在当前设备，仅影响当前浏览器。</p>
        <div class="mobile-settings-group">
          <div class="mobile-setting-row"><div class="mobile-setting-copy"><strong>消息字号</strong><span>只调整对话正文，不挤压底部操作区。</span></div><div class="mobile-setting-options" role="radiogroup" aria-label="消息字号"><button type="button" data-mobile-pref="messageSize" data-value="normal">标准</button><button type="button" data-mobile-pref="messageSize" data-value="large">大</button><button type="button" data-mobile-pref="messageSize" data-value="xl">特大</button></div></div>
          <div class="mobile-setting-row"><div class="mobile-setting-copy"><strong>工具详情</strong><span>工具执行完成后默认展开参数和结果。</span></div><button id="expandToolsSetting" class="mobile-setting-switch" type="button" role="switch" aria-checked="false"><span>默认展开</span><i class="switch-track" aria-hidden="true"></i></button></div>
          <div class="mobile-setting-row"><div class="mobile-setting-copy"><strong>新会话审批</strong><span>创建无项目或项目会话时使用的初始模式。</span></div><div class="mobile-setting-options" role="radiogroup" aria-label="新会话审批"><button type="button" data-mobile-pref="defaultPermission" data-value="ask">请求批准</button><button type="button" data-mobile-pref="defaultPermission" data-value="accept-edits">自动编辑</button><button type="button" data-mobile-pref="defaultPermission" data-value="auto">完全访问</button></div></div>
        </div>
      </section>
    </aside>
    <button id="drawerScrim" class="drawer-scrim" aria-label="关闭会话列表"></button>
    <section class="conversation"><header class="conversation-head"><button id="openSessions" class="icon-button" aria-label="打开会话列表" type="button"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 6h14M5 12h14M5 18h14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></button><div class="conversation-heading"><strong class="session-title" id="sessionTitle">新对话</strong></div><span class="status disconnected" id="status" role="status" aria-live="polite">已断开</span>${sessionContextTrigger}<button id="headerSideAsk" class="icon-button sideask-icon-button" type="button" aria-label="Side Ask" title="Side Ask"><svg class="sideask-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 11.5a8.4 8.4 0 01-.9 3.8 8.5 8.5 0 01-7.6 4.7 8.4 8.4 0 01-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 01-.9-3.8 8.5 8.5 0 014.7-7.6 8.4 8.4 0 013.8-.9h.5a8.5 8.5 0 018 8v.5z"/></svg></button><button id="headerNewSession" class="icon-button" type="button" aria-label="新建会话" title="新建会话"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M13.5 5H6.8A2.8 2.8 0 004 7.8v9.4A2.8 2.8 0 006.8 20h9.4a2.8 2.8 0 002.8-2.8v-6.7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M10 14l.5-3 7.7-7.7a1.4 1.4 0 012 2L12.5 13l-2.5 1z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg></button></header><div id="sessionRefresh" class="history-header" role="status" aria-label="正在同步会话" hidden><span class="history-spinner" aria-hidden="true"></span></div><div class="conversation-scroll"><div id="chat" class="thread-content timeline placeholder new-conversation">有什么我可以帮你的吗？</div></div></section>
  </section>
  <div id="composer" class="composer" hidden><div id="interactionStack" class="interaction-stack" hidden></div><div id="queueStack" hidden></div><div id="predictionBar" hidden><button type="button" id="takePrediction"></button><button type="button" id="dropPrediction" aria-label="忽略建议">×</button></div><div class="composer-shell"><div id="attachmentList" class="attachment-list" hidden></div><div class="composer-row"><textarea id="prompt" aria-controls="slashMenu" rows="1" placeholder="让 AsterDesk 帮你做任何事"></textarea></div><div class="composer-toolbar"><div class="toolbar-left"><button id="attach" class="icon-control" type="button" aria-label="添加附件" title="添加附件"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 5v14M5 12h14" stroke-width="1.8" stroke-linecap="round"/></svg></button><input id="attachmentInput" type="file" multiple hidden><div id="permissionControl" class="menu-control permission-control"><button id="permissionTrigger" class="menu-trigger permission-trigger" type="button" aria-haspopup="listbox" aria-expanded="false"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3l7 3v5c0 5-3.1 8.5-7 10-3.9-1.5-7-5-7-10V6l7-3z" stroke-width="1.7" stroke-linejoin="round"/><path d="M12 8v5" stroke-width="1.7" stroke-linecap="round"/><circle cx="12" cy="16.5" r=".8" fill="currentColor" stroke="none"/></svg><span id="permissionLabel">请求批准</span><svg class="menu-chevron" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M5 6.5L8 9.5l3-3"/></svg></button><div id="permissionMenu" class="control-menu permission-menu" role="listbox" hidden></div><select id="permission" aria-label="审批模式" hidden><option value="ask">请求批准</option><option value="accept-edits">自动编辑</option><option value="auto">完全访问</option></select></div></div><div class="toolbar-right"><button id="context" class="context-control" type="button"><span id="contextRing" class="context-ring"></span><span id="contextValue">--</span></button><button type="button" id="assistantModel" aria-haspopup="dialog" aria-controls="chatSheet"><span>模型</span><small></small></button><div id="modelThinkingControl" class="menu-control model-thinking"><button id="modelThinkingTrigger" class="menu-trigger model-trigger" type="button" aria-haspopup="menu" aria-expanded="false"><span id="modelLabel">模型</span><span class="model-dot">·</span><span id="thinkingLabel">关闭</span><svg class="menu-chevron" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M5 6.5L8 9.5l3-3"/></svg></button><div id="modelThinkingMenu" class="control-menu model-menu" role="menu" hidden></div><select id="model" aria-label="模型" hidden><option>模型</option></select><select id="thinking" aria-label="思考强度" hidden><option value="off">关闭</option></select></div><button id="enhance" class="icon-control" type="button" aria-label="增强提示词" title="增强提示词"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3l1.2 4.1L17 9l-3.8 1.9L12 15l-1.2-4.1L7 9l3.8-1.9L12 3zM18.5 14l.7 2.3 2.3.7-2.3.7-.7 2.3-.7-2.3-2.3-.7 2.3-.7.7-2.3z" stroke-width="1.5" stroke-linejoin="round"/></svg></button><button id="send" class="icon-control" type="button" aria-label="发送" title="发送" disabled><span id="submitGlyph" aria-hidden="true"><svg class="send-glyph" viewBox="0 0 24 24" fill="none"><path d="M12 19V5M6.5 10.5L12 5l5.5 5.5" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg><svg class="stop-glyph" viewBox="0 0 12 12"><rect x="1" y="1" width="10" height="10" rx="1.5"/></svg></span></button></div></div><div id="slashMenu" role="group" aria-label="会话命令" hidden></div><div id="contextPanel" class="context-panel" hidden><div class="context-head"><strong>上下文占用</strong><span id="contextPercent">--</span></div><div class="context-meter"><i id="contextMeter"></i></div><div id="contextDetail" class="muted">等待模型用量数据</div><button id="compact" type="button">压缩上下文</button></div></div></div>
  <div id="selectionToolbar" class="selection-toolbar" role="toolbar" aria-label="选中文字操作" hidden><button id="copySelection" type="button">复制</button><button id="sideAskSelection" type="button">Side Ask</button></div>
  <div id="sideAskOverlay" class="sideask-overlay" hidden><button id="sideAskBackdrop" class="sideask-backdrop" type="button" aria-label="关闭 Side Ask"></button><section class="sideask-sheet" role="dialog" aria-modal="true" aria-labelledby="sideAskTitle"><div class="sideask-head"><div><h2 id="sideAskTitle">Side Ask</h2><p id="sideAskSubtitle">在原会话旁单独询问</p></div><button id="closeSideAsk" class="icon-button" type="button" aria-label="关闭 Side Ask">×</button></div><div id="sideAskHistory" class="sideask-history" hidden></div><div id="sideAskCompose" class="sideask-compose"><blockquote id="sideAskSelectionPreview" class="sideask-selection-preview"></blockquote><label for="sideAskQuestion">你想追问什么？</label><textarea id="sideAskQuestion" rows="3" maxlength="2000" placeholder="针对这条回复提问"></textarea><div class="sideask-actions"><button id="cancelSideAsk" class="secondary" type="button">取消</button><button id="submitSideAsk" type="button">发送</button></div></div></section></div>
  <div id="toast" class="toast" role="status" aria-live="polite"></div>
</main>
${sessionContextDialog}
<script>
${sidebarScript}
${mobileDiagnosticsScript}
${mobileTimestampsScript}

const CLIENT_VERSION=${appVersion};
const RACP_SUBPROTOCOL=${subprotocol};
const TRANSPORT_MODE=${mode};
const RELAY_STORAGE_KEY='asterdesk.relay.pair.v1';
const RELAY_DEVICE_ID_KEY='asterdesk.relay.device-id.v1';
let relayPair=null,relayKey=null;
let rpcId=1,ws=null,currentSession=null,currentSessionMeta=null,currentSubscription=null,hostSubscription=null,reconnectTimer=null,toastTimer=null,timerHandle=null,interactionTimer=null,activeTurnId=null,serverCapabilities={};
let hasConnected=false,connectionReady=false,pairingBusy=false;
let providerRetryRequest=null;
// These shared presentation functions must stay self-contained (tested in both transports).
const sessionMessageDisplayText=${sessionMessageDisplayText.toString()};
const formatSessionLink=${formatSessionLink.toString()};
const sessionLinkDisplayText=${sessionLinkDisplayText.toString()};
const isUserQueuedPrompt=${isUserQueuedPrompt.toString()};
const questionAnswerValues=${questionAnswerValues.toString()};
const countTurnProcessSteps=${countTurnProcessSteps.toString()};
const isHiddenTaskProgressTool=${isHiddenTaskProgressTool.toString()};
const hostedSearchRounds=${hostedSearchRounds.toString()};
const providerReconnectState=${providerReconnectState.toString()};
const providerWaitingState=${providerWaitingState.toString()};
const providerOutputClearsReconnect=${providerOutputClearsReconnect.toString()};
const applyMessageUpdate=${applyMessageUpdate.toString()};
const chatView=${chatView.toString()};
function renderChatView(view){const node=document.createElement(view.tag);node.className=view.className;for(const [key,value] of Object.entries(view.attributes||{}))node.setAttribute(key,value);if(view.text!==undefined)node.textContent=view.text;for(const child of view.children||[])node.appendChild(renderChatView(child));return node}

let sessionSelection=0;
let sessionLoad=null;
let creatingConversation=false,newConversationConfig={},pendingSessionConfigurations=new Map();
const NEW_CONVERSATION_DRAFT="__new_conversation__";
const collaborationLabels={'sessionCollaboration.statusCompleted':'已完成','sessionCollaboration.statusFailed':'执行失败','sessionCollaboration.statusCancelled':'已取消','sessionCollaboration.statusInterrupted':'已中断'};
function displayMessageText(message){return sessionMessageDisplayText(message.text,message.sessionMessage,key=>collaborationLabels[key]||key)}
const PINNED_SESSIONS_KEY='asterdesk.mobile.pinnedSessions';
const DRAFT_KEY_PREFIX='asterdesk.mobile.draft.';
const MOBILE_PREFERENCES_KEY='asterdesk.mobile.preferences';
const SIDEASK_HISTORY_KEY='asterdesk.mobile.sideAskHistory';
function loadPinnedSessions(){try{const value=JSON.parse(localStorage.getItem(PINNED_SESSIONS_KEY)||'[]');return new Set(Array.isArray(value)?value.filter(item=>typeof item==='string'):[])}catch{return new Set()}}
function loadMobilePreferences(){const defaults={theme:globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches?'dark':'light',messageSize:'normal',expandTools:false,showThinking:false,defaultPermission:'ask'};try{const stored=JSON.parse(localStorage.getItem(MOBILE_PREFERENCES_KEY)||'{}');return {...defaults,...stored}}catch{return defaults}}
function loadSideAskHistory(){try{const stored=JSON.parse(localStorage.getItem(SIDEASK_HISTORY_KEY)||'[]');return Array.isArray(stored)?stored.filter(item=>item&&typeof item.childId==='string').slice(0,100):[]}catch{return []}}
let sessions=[],projects=[],models=[],pendingAttachments=[],queuedTurns=[],pendingInteractions=[],transcript=new Map(),openProjects=new Set(),openToolGroups=new Set(),openSwipeRow=null,modelMenuProviderId=null,modelMenuPage='root',pinnedSessions=loadPinnedSessions(),mobilePreferences=loadMobilePreferences(),sideAskHistory=loadSideAskHistory(),resolvingInteractions=new Set(),hasMoreHistory=false,oldestItemId=null,loadingHistory=false,turnState={active:false,startedAt:0,endedAt:0,visibleEndedAt:0,status:'',activity:''};
let historyCursor=null,historyTurns=new Map();
let historyPaging={error:false,nextAutoAt:0};
const pending=new Map();
let selectedMessageText={text:'',messageId:'',role:''},sideAskTarget=null,selectionFrame=null;
const $=selector=>document.querySelector(selector);
function bytesToB64(bytes){let value='';for(const byte of bytes)value+=String.fromCharCode(byte);return btoa(value).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'')}
function b64ToBytes(value){const padded=value.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-value.length%4)%4);const raw=atob(padded);return Uint8Array.from(raw,char=>char.charCodeAt(0))}
async function relayAesKey(raw){return crypto.subtle.importKey('raw',raw,{name:'AES-GCM'},false,['encrypt','decrypt'])}
async function relayDeriveKey(privateKey,peerPublicKey,pairId){const peer=await crypto.subtle.importKey('raw',b64ToBytes(peerPublicKey),{name:'ECDH',namedCurve:'P-256'},false,[]);const secret=await crypto.subtle.deriveBits({name:'ECDH',public:peer},privateKey,256);const material=await crypto.subtle.importKey('raw',secret,'HKDF',false,['deriveBits']);return new Uint8Array(await crypto.subtle.deriveBits({name:'HKDF',hash:'SHA-256',salt:new TextEncoder().encode(pairId),info:new TextEncoder().encode('asterdesk-relay-e2ee-v1')},material,256))}
async function encryptRelayFrame(frame){const iv=crypto.getRandomValues(new Uint8Array(12));const data=await crypto.subtle.encrypt({name:'AES-GCM',iv},relayKey,new TextEncoder().encode(frame));return JSON.stringify({relay:'asterdesk.e2ee.v1',iv:bytesToB64(iv),data:bytesToB64(new Uint8Array(data))})}
async function decryptRelayFrame(frame){const envelope=JSON.parse(frame);if(envelope?.relay!=='asterdesk.e2ee.v1')return null;const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:b64ToBytes(envelope.iv)},relayKey,b64ToBytes(envelope.data));return new TextDecoder().decode(plain)}
async function sendSocket(socket,frame){await socket.send(TRANSPORT_MODE==='relay'?await encryptRelayFrame(frame):frame)}
function loadRelayPair(){try{const value=JSON.parse(localStorage.getItem(RELAY_STORAGE_KEY)||'null');return value?.pairId&&value?.key?value:null}catch{return null}}
function loadRelayDeviceId(){try{const stored=localStorage.getItem(RELAY_DEVICE_ID_KEY);if(stored)return stored;const created=mobileUuid().replace(/-/g,'');localStorage.setItem(RELAY_DEVICE_ID_KEY,created);return created}catch{return mobileUuid().replace(/-/g,'')}}
async function claimRelayFromHash(hash=location.hash){const params=new URLSearchParams(hash.slice(1)),pairId=params.get('pair'),hostPublicKey=params.get('pk');if(!pairId||!hostPublicKey)return false;setPairMessage('正在建立端到端加密连接…');const previous=loadRelayPair(),clientDeviceId=loadRelayDeviceId();const keys=await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},true,['deriveBits']);const publicRaw=new Uint8Array(await crypto.subtle.exportKey('raw',keys.publicKey));const keyRaw=await relayDeriveKey(keys.privateKey,hostPublicKey,pairId);const response=await fetch('/v1/pair/'+encodeURIComponent(pairId)+'/claim',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({guestPublicKey:bytesToB64(publicRaw),deviceName:$('#label').value||'手机',clientDeviceId,...(previous?.pairId?{previousPairId:previous.pairId}:{})})});if(!response.ok)throw new Error((await response.json().catch(()=>null))?.error||'公网配对失败');relayPair={pairId,key:bytesToB64(keyRaw),clientDeviceId};localStorage.setItem(RELAY_STORAGE_KEY,JSON.stringify(relayPair));relayKey=await relayAesKey(keyRaw);history.replaceState(null,'/',location.pathname);return true}
function mobileUuid(){if(globalThis.crypto?.randomUUID)return globalThis.crypto.randomUUID();const bytes=new Uint8Array(16);if(globalThis.crypto?.getRandomValues)globalThis.crypto.getRandomValues(bytes);else for(let index=0;index<bytes.length;index+=1)bytes[index]=Math.floor(Math.random()*256);bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;const hex=[...bytes].map(value=>value.toString(16).padStart(2,'0'));return hex.slice(0,4).join('')+'-'+hex.slice(4,6).join('')+'-'+hex.slice(6,8).join('')+'-'+hex.slice(8,10).join('')+'-'+hex.slice(10).join('')}
function text(value){return value===undefined||value===null?'':String(value)}
function setPairMessage(value,kind=''){const el=$('#pairMsg');el.textContent=value;el.className=kind||'muted'}
function setStatus(value,kind='disconnected'){const el=$('#status');el.textContent=value;el.className='status'+(kind?' '+kind:'');syncSettingsMeta()}
function showToast(value){const el=$('#toast');el.textContent=value;el.classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.classList.remove('show'),1800)}
function selectionElement(node){return node?.nodeType===1?node:node?.parentElement||null}
function hideSelectionToolbar(clear=false){const toolbar=$('#selectionToolbar');toolbar.hidden=true;toolbar.classList.remove('below');if(clear)selectedMessageText={text:'',messageId:'',role:''}}
function updateSelectionToolbar(){selectionFrame=null;const selection=window.getSelection?.();if(!selection||selection.isCollapsed||!selection.rangeCount)return hideSelectionToolbar();const value=selection.toString().trim();if(!value)return hideSelectionToolbar();const startBody=selectionElement(selection.anchorNode)?.closest?.('.message-text'),endBody=selectionElement(selection.focusNode)?.closest?.('.message-text'),startRow=startBody?.closest('.message-row'),endRow=endBody?.closest('.message-row');if(!startBody||startBody!==endBody||!startRow||startRow!==endRow)return hideSelectionToolbar();const role=startRow.classList.contains('assistant')?'assistant':(startRow.classList.contains('user')||startRow.classList.contains('session-message'))?'user':'';if(!role)return hideSelectionToolbar();const rect=selection.getRangeAt(0).getBoundingClientRect();if(!rect.width&&!rect.height)return hideSelectionToolbar();selectedMessageText={text:value.slice(0,4000),messageId:startRow.dataset.messageId||'',role};const toolbar=$('#selectionToolbar');$('#sideAskSelection').hidden=role!=='assistant'||currentSessionMeta?.personalAssistant===true;toolbar.style.left=Math.max(62,Math.min(window.innerWidth-62,rect.left+rect.width/2))+'px';const below=rect.top<54;toolbar.classList.toggle('below',below);toolbar.style.top=(below?rect.bottom+8:rect.top-8)+'px';toolbar.hidden=false}
function scheduleSelectionToolbar(){if(selectionFrame!==null)cancelAnimationFrame(selectionFrame);selectionFrame=requestAnimationFrame(updateSelectionToolbar)}
function copyTextFallback(value){const input=document.createElement('textarea');input.value=value;input.setAttribute('readonly','');input.style.position='fixed';input.style.opacity='0';document.body.appendChild(input);input.select();let copied=false;try{copied=document.execCommand('copy')}catch{}input.remove();return copied}
async function copySelectedMessageText(){const value=selectedMessageText.text;if(!value)return showToast('请先选择文字');let copied=false;try{if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(value);copied=true}}catch{}if(!copied)copied=copyTextFallback(value);showToast(copied?'已复制选中文字':'复制失败，请使用系统复制');hideSelectionToolbar()}
function latestAssistantMessage(){return [...transcript.values()].reverse().find(message=>message.role==='assistant'&&message.text?.trim())||null}
function persistSideAskHistory(){try{localStorage.setItem(SIDEASK_HISTORY_KEY,JSON.stringify(sideAskHistory.slice(0,100)))}catch{}}
function sideAskHistoryEntries(){const available=new Map(sessions.map(session=>[session.id,session])),entries=[];for(const record of sideAskHistory){const session=available.get(record.childId);if(session&&record.sourceSessionId===currentSession)entries.push({session,record})}for(const session of sessions){if(!/^(Side Ask|侧问)\\s*[·・]/i.test(text(session.title)))continue;if(entries.some(entry=>entry.session.id===session.id))continue;entries.push({session,record:null})}return entries}
function renderSideAskHistory(){const root=$('#sideAskHistory');root.innerHTML='';const entries=sideAskHistoryEntries();if(!entries.length){const empty=document.createElement('div');empty.className='sideask-history-empty';empty.textContent='还没有侧问记录。选中助手回复中的文字，即可发起 Side Ask。';root.appendChild(empty);return}for(const {session,record} of entries){const button=document.createElement('button');button.type='button';button.className='sideask-history-entry';const copy=document.createElement('span');copy.className='sideask-history-copy';const title=document.createElement('strong');title.textContent=record?.question||session.title||'Side Ask';const detail=document.createElement('small');detail.textContent=record?.selectedText?('选中内容 · '+record.selectedText):record?.sourceTitle||statusLabel(session.status);copy.append(title,detail);const chevron=document.createElement('span');chevron.className='sideask-history-chevron';chevron.textContent='›';button.append(copy,chevron);button.onclick=()=>{closeSideAskPanel();void selectSession(session,null)};root.appendChild(button)}}
function showSideAskOverlay(mode){const history=mode==='history';$('#sideAskHistory').hidden=!history;$('#sideAskCompose').hidden=history;$('#sideAskSubtitle').textContent=history?'查看已经发起的侧问':'针对这条回复提问，不会修改原会话';if(history)renderSideAskHistory();$('#sideAskOverlay').hidden=false;document.body.classList.add('sideask-open')}
function openSideAskHistory(){sideAskTarget=null;hideSelectionToolbar();showSideAskOverlay('history')}
function openSideAskForMessage(messageId,selectedText=''){if(currentSessionMeta?.personalAssistant===true)return showToast('个人助手不支持发起侧问分支');if(!currentSession||!messageId)return showToast('当前没有可追问的助手回复');sideAskTarget={text:selectedText,messageId,role:'assistant'};const preview=$('#sideAskSelectionPreview');preview.hidden=!selectedText;preview.textContent=selectedText;$('#sideAskQuestion').value='';showSideAskOverlay('compose');hideSelectionToolbar();requestAnimationFrame(()=>$('#sideAskQuestion').focus())}
function openSideAskPanel(preferSelection=true){let target=preferSelection&&selectedMessageText.role==='assistant'&&selectedMessageText.messageId?{...selectedMessageText}:null;if(!target){const latest=latestAssistantMessage();if(latest)target={text:'',messageId:latest.id,role:'assistant'}}if(!target?.messageId)return showToast('当前没有可追问的助手回复');openSideAskForMessage(target.messageId,target.text)}
function closeSideAskPanel(){sideAskTarget=null;$('#sideAskOverlay').hidden=true;document.body.classList.remove('sideask-open');$('#sideAskQuestion').value=''}
async function submitSideAskBranch(){const question=$('#sideAskQuestion').value.trim(),target=sideAskTarget,sourceSession=currentSession,sourceTitle=currentSessionMeta?.title||'当前会话';if(!question||!target?.messageId||!sourceSession)return;const button=$('#submitSideAsk');button.disabled=true;button.textContent='正在创建…';try{const forked=await call('session/fork',{sessionId:sourceSession,title:('Side Ask · '+sourceTitle).slice(0,80),throughMessageId:target.messageId});await refresh();const child=sessions.find(session=>session.id===forked.session?.id)||forked.session;if(!child)throw new Error('Side Ask 分支创建失败');const selected=target.text;sideAskHistory=[{childId:child.id,sourceSessionId:sourceSession,messageId:target.messageId,question,selectedText:selected,sourceTitle,createdAt:new Date().toISOString()},...sideAskHistory.filter(item=>item.childId!==child.id)];persistSideAskHistory();closeSideAskPanel();await selectSession(child,null);const prompt=selected?'关于上一条回复中选中的内容：\\n“'+selected+'”\\n\\n'+question:question;const composer=$('#prompt');composer.value=prompt;composer.dispatchEvent(new Event('input',{bubbles:true}));$('#send').click();showToast('已创建 Side Ask 分支')}catch(error){showToast(error instanceof Error?error.message:String(error))}finally{button.disabled=false;button.textContent='发送'}}
function setDrawer(open){setView(open?'list':'chat')}
function persistMobilePreferences(){try{localStorage.setItem(MOBILE_PREFERENCES_KEY,JSON.stringify(mobilePreferences))}catch{}}
let appearanceSnapshot=null;
${companionThemeScript}
/* The preset table is shared with the desktop renderer; the client script only
   feeds it the snapshot the Host echoes over \`appearance/get\`. */
function applyAppearanceTokens(){const sidebar=window.AsterDeskSidebar;if(!sidebar||typeof sidebar.applyAppearanceColors!=='function')return;sidebar.applyAppearanceColors(document.documentElement,appearanceSnapshot)}
function applyMobilePreferences(){const themes=new Set(['light','dark','aurora','winter','desktop']);const sizes=new Set(['normal','large','xl']);const permissions=new Set(['ask','accept-edits','auto']);if(!themes.has(mobilePreferences.theme))mobilePreferences.theme='light';if(!sizes.has(mobilePreferences.messageSize))mobilePreferences.messageSize='normal';if(!permissions.has(mobilePreferences.defaultPermission))mobilePreferences.defaultPermission='ask';mobilePreferences.expandTools=mobilePreferences.expandTools===true;document.documentElement.dataset.messageSize=mobilePreferences.messageSize;paintMobileTheme()}
function renderMobilePreferences(){syncThemeSwitch();document.querySelectorAll('[data-mobile-pref]').forEach(button=>{const current=mobilePreferences[button.dataset.mobilePref]===button.dataset.value;button.classList.toggle('is-current',current);button.setAttribute('aria-checked',String(current))});const expand=$('#expandToolsSetting');expand.setAttribute('aria-checked',String(mobilePreferences.expandTools));const themeToggle=$('#themeToggle'),dark=document.documentElement.dataset.theme==='dark',themeLabel=dark?'切换到日间模式':'切换到夜间模式';themeToggle.setAttribute('aria-label',themeLabel);themeToggle.setAttribute('title',themeLabel);themeToggle.querySelector('.theme-moon').hidden=dark;themeToggle.querySelector('.theme-sun').hidden=!dark}
function updateMobilePreference(key,value){mobilePreferences={...mobilePreferences,[key]:value};applyMobilePreferences();persistMobilePreferences();renderMobilePreferences();if(key==='expandTools')renderTranscript()}
function setMobileSettingsOpen(open){setView(open?'settings':'list')}
applyMobilePreferences();
const draftVersions=new Map();
function draftKey(sessionId){return DRAFT_KEY_PREFIX+sessionId}
function loadDraft(sessionId){try{return localStorage.getItem(draftKey(sessionId))||''}catch{return ''}}
function saveDraft(sessionId,value){if(!sessionId)return;if(loadDraft(sessionId)!==(value||''))draftVersions.set(sessionId,(draftVersions.get(sessionId)||0)+1);try{if(value)localStorage.setItem(draftKey(sessionId),value);else localStorage.removeItem(draftKey(sessionId))}catch{}}
function saveCurrentDraft(){saveDraft(currentSession||NEW_CONVERSATION_DRAFT,$('#prompt').value)}
function applyDraft(value){const prompt=$('#prompt');const menu=$('#slashMenu');if(menu)menu.hidden=true;prompt.value=value||'';prompt.style.height='0px';prompt.style.height=Math.min(prompt.scrollHeight,126)+'px';renderSubmitControl()}
function syncComposerInset(){
 if(composerInsetPending)return;
 composerInsetPending=true;
 requestAnimationFrame(()=>{
  composerInsetPending=false;
  const composer=$('#composer');
  if(document.hidden||!composer||composer.hidden)return;
  const layout=document.documentElement,style=layout.style,viewport=window.visualViewport;
  // Move both edges together on focus pan so the scrollport keeps its height.
  const inset=viewport&&viewport.scale===1&&viewport.height>0
    ?Math.max(0,Math.round(layout.clientHeight-viewport.height)):0;
  const pan=inset?Math.min(inset,Math.max(0,Math.round(viewport.offsetTop))):0;
  const covered=inset-pan;
  if(style.getPropertyValue('--conversation-pan')!==pan+'px')
    style.setProperty('--conversation-pan',pan+'px');
  if(style.getPropertyValue('--composer-occlusion')!==covered+'px')
    style.setProperty('--composer-occlusion',covered+'px');
  const height=Math.ceil(composer.getBoundingClientRect().height);
  if(style.getPropertyValue('--composer-height')!==height+'px')
    style.setProperty('--composer-height',height+'px');
  scrollIfPinned(followTranscriptBottom);
 });
}
let composerInsetPending=false;
// Restoring a page or its focused field can change keyboard geometry without
// a viewport event. Recheck after the keyboard transition, even when offline.
let composerSettleTimer;
function restoreComposerInset(){
 clearTimeout(composerSettleTimer);
 if(document.hidden||$('#composer').hidden)return;
 syncComposerInset();
 composerSettleTimer=setTimeout(syncComposerInset,350);
}
function statusLabel(value){return value==='running'?'运行中':value==='waiting_approval'?'等待审批':value==='waiting_input'?'等待输入':value==='queued'?'排队中':value==='error'?'出错':value==='idle'?'就绪':value||'就绪'}
function safeJson(value){if(value===undefined||value===null)return '';if(typeof value==='string')return value;try{return JSON.stringify(value,null,2)}catch{return String(value)}}
function messageText(value){if(typeof value==='string')return value;if(Array.isArray(value))return value.map(messageText).filter(Boolean).join('\\n');if(!value||typeof value!=='object')return '';if(typeof value.text==='string')return value.text;if(typeof value.content==='string')return value.content;if(value.content!==undefined)return messageText(value.content);if(value.message!==undefined)return messageText(value.message);return ''}
const INTERNAL_MARKERS=['<multi_agent_mode>','<environment_context>','<app-context>','<skills_instructions>','<permissions instructions>','<collaboration_mode>','<apps_instructions>','<plugins_instructions>','<recommended_plugins>'];
function isInternalMessage(message){if(message.role==='system')return true;if(message.role!=='assistant')return false;const value=(message.text||'').trim();return INTERNAL_MARKERS.some(marker=>value.includes(marker))||(value.includes('All agents share the same directory')&&value.includes('concurrency slots'))||(value.includes('Available tools are intentionally absent')&&value.includes('developer message'))}
function normalizeMessage(value,fallback={}){const source=value&&typeof value==='object'?value:{content:value};const role=source.role||fallback.role||'assistant';const normalized={id:source.id||fallback.id||('item-'+Date.now()+'-'+Math.random()),role,steering:source.steering??fallback.steering,sessionMessage:source.sessionMessage??fallback.sessionMessage,text:messageText(source.content??source),thinking:text(source.thinking),status:source.status||fallback.status||'complete',turnId:source.turnId||fallback.turnId,createdAt:source.createdAt||fallback.createdAt||new Date().toISOString(),displayTruncated:source.displayTruncated===true,responseDurationMs:source.responseDurationMs,toolDurationMs:source.toolDurationMs,toolCompletedAt:source.toolCompletedAt,hostedSearch:source.hostedSearch??fallback.hostedSearch,error:source.error??fallback.error,toolName:source.toolName||fallback.toolName,toolCallId:source.toolCallId||fallback.toolCallId,toolStatus:source.toolStatus||fallback.toolStatus,toolArgs:source.toolArgs??fallback.toolArgs,toolResult:source.toolResult??fallback.toolResult,isError:source.isError??fallback.isError,agentName:source.agentName||fallback.agentName,parentToolCallId:source.parentToolCallId||fallback.parentToolCallId,providerId:source.providerId||fallback.providerId,modelId:source.modelId||fallback.modelId,usage:source.usage||fallback.usage,attachments:Array.isArray(source.attachments)?source.attachments:(fallback.attachments||[])};return normalized}
function normalizeItem(item){if(!item)return null;if(item.itemType==='compaction'){const event=item.content||{};if(event.background===true)return null;const mark=event.mark||event.progress||event;return {id:'compaction-'+(mark.id||item.id),role:'compaction',text:event.ok===false?'上下文压缩失败':item.status==='streaming'?'正在压缩上下文…':'上下文压缩完成',status:item.status==='streaming'?'streaming':'complete',throughMessageId:mark.throughMessageId,createdAt:item.createdAt,turnId:item.turnId}};const value=item.content&&typeof item.content==='object'?item.content:{content:item.content};const fallback={id:item.id,turnId:item.turnId,status:item.status,createdAt:item.createdAt,agentName:item.agentName,parentToolCallId:item.parentToolCallId};if(item.itemType==='tool'&&!value.role)return normalizeMessage({id:item.id,role:'tool',toolCallId:value.toolCallId||item.id,toolName:value.toolName||'工具',toolArgs:value.args,toolResult:value.result,toolDurationMs:value.toolDurationMs,toolCompletedAt:value.toolCompletedAt,isError:value.isError,toolStatus:item.status==='streaming'?'running':value.isError?'error':'success',createdAt:item.createdAt,status:item.status},fallback);return normalizeMessage(value,fallback)}
function storableMessage(message){if(message?.role==='compaction')return true;return message&&['user','assistant','tool'].includes(message.role)&&!isInternalMessage(message)&&(message.role==='tool'||message.text||message.thinking||message.hostedSearch||message.error||message.attachments?.length||['streaming','aborted','error'].includes(message.status))}
function isMobileThinkingActive(message){return Boolean(turnState.active&&message?.thinking&&!message.text&&(message.status==='streaming'||message.status==='running'))}
function visibleMessage(message){return storableMessage(message)&&!(message.role==='user'&&message.status==='queued')&&(message.role==='tool'||message.text||message.thinking?.trim()||message.attachments?.length||message.status==='streaming'&&message.role==='user')}
function messageOrderTime(message){const value=message?.createdAt;if(value===undefined||value===null)return null;const time=typeof value==='number'?value:Date.parse(value);return Number.isFinite(time)?time:null}
function mergeTranscriptHistory(history,overlays,hasEarlierHistory,fromHistory=true,runningTurnId=null){
 const ordered=[],byId=new Map();
 for(const message of history){if(!storableMessage(message))continue;if(byId.has(message.id))continue;const row={...message,...(fromHistory&&message.turnId?{historyTurnId:message.historyTurnId||message.turnId}:{})};ordered.push(row);byId.set(row.id,row)}
 const firstTime=ordered.map(messageOrderTime).find(time=>time!==null);
 for(const message of overlays){
  if(!storableMessage(message))continue;
  const previous=byId.get(message.id);
  if(previous){
   const historyTurnId=message.historyTurnId||previous.historyTurnId;
   // A persisted snapshot may rename a known live item. Keep its live identity
   // as the bridge for later events, even when activeItems has no overlap.
   const liveTurnId=previous.turnId&&previous.turnId!==previous.historyTurnId?previous.turnId:undefined;
   const steering=message.steering??previous.steering;
   Object.assign(previous,message);
   if(steering!==undefined)previous.steering=steering;
   if(historyTurnId){previous.historyTurnId=historyTurnId;if(liveTurnId&&message.turnId===historyTurnId)previous.turnId=liveTurnId}
   continue
  }
  const time=messageOrderTime(message);
  // The live cache survives turns. A paged history window must not resurrect
  // completed messages from before that window at its end.
  // A still-running parallel tool can start before the oldest persisted row.
  const running=runningTurnId&&message.turnId===runningTurnId&&message.role==='tool'&&message.toolStatus==='running';
  if(!running&&hasEarlierHistory&&firstTime!==undefined&&time!==null&&time<firstTime)continue;
  const index=time===null?-1:ordered.findIndex(item=>{const other=messageOrderTime(item);return other!==null&&other>time});
  if(index<0)ordered.push(message);else ordered.splice(index,0,message);
  byId.set(message.id,message);
 }
 return new Map(ordered.map(message=>[message.id,message]));
}
function upsertMessage(message){if(!storableMessage(message))return;const previous=transcript.get(message.id);if(previous){transcript.set(message.id,{...previous,...message});return}const merged=mergeTranscriptHistory([...transcript.values()],[message],hasMoreHistory,false);transcript.clear();for(const [id,item] of merged)transcript.set(id,item)}
function formatElapsed(ms){const seconds=Math.max(0,Math.ceil(ms/1000));if(seconds<60)return seconds+'秒';const minutes=Math.floor(seconds/60)%60,hours=Math.floor(seconds/3600)%24,days=Math.floor(seconds/86400);if(seconds<3600)return minutes+'分'+(seconds%60)+'秒';if(seconds<86400)return hours+'小时'+minutes+'分'+(seconds%60)+'秒';return days+'天'+hours+'小时'+minutes+'分'+(seconds%60)+'秒'}
let submittedReading=null,submittedReserve=0,manualTranscriptScroll=false,followTranscriptBottom=true;
let transcriptScrollEpoch=0,pendingTailFollow=false,pendingSubmittedFollow=false;
function resetSubmittedReading(){transcriptScrollEpoch++;pendingTailFollow=false;pendingSubmittedFollow=false;submittedReading=null;submittedReserve=0;manualTranscriptScroll=false;const chat=$('#chat');if(chat)chat.style.paddingBottom=''}
function beginSubmittedReading(messageId,steering=false){resetSubmittedReading();followTranscriptBottom=true;submittedReading={sessionId:currentSession,messageId,steering,basePadding:parseFloat(getComputedStyle($('#chat')).paddingBottom)||0}}
function positionSubmittedReading(settle=true){
 const reading=submittedReading;if(!reading||manualTranscriptScroll||reading.sessionId!==currentSession)return false;
 const chat=$('#chat'),row=[...chat.querySelectorAll('[data-message-id]')].find(element=>element.dataset.messageId===reading.messageId);if(!row)return false;
 const root=scrollRoot(),header=$('.conversation-head'),composer=$('#composer'),last=chat.lastElementChild;
 const visibleTop=(header?.getBoundingClientRect().bottom||0)+16,visibleBottom=composer&&!composer.hidden?composer.getBoundingClientRect().top:window.innerHeight;
 const readingTop=visibleTop+(reading.steering?Math.max(0,visibleBottom-visibleTop)*0.2:0);
 const target=Math.max(0,root.scrollTop+row.getBoundingClientRect().top-readingTop),naturalHeight=root.scrollHeight-submittedReserve;
 // The initial prompt anchor must yield before the reply runs behind the input/queue.
 if(composer&&!composer.hidden&&last&&last.getBoundingClientRect().bottom+root.scrollTop-target>composer.getBoundingClientRect().top-16){resetSubmittedReading();scrollToLatest();return true}
 submittedReserve=Math.max(0,target+root.clientHeight-naturalHeight);chat.style.paddingBottom=(reading.basePadding+submittedReserve)+'px';
 if(settle)requestAnimationFrame(()=>{if(submittedReading===reading&&!manualTranscriptScroll)positionSubmittedReading(false)});
 root.scrollTo(0,target);const remaining=row.getBoundingClientRect().top-readingTop;if(remaining>1&&submittedReserve>0){submittedReserve+=remaining;chat.style.paddingBottom=(reading.basePadding+submittedReserve)+'px';root.scrollTo(0,target)}if(submittedReserve===0){submittedReading=null;scrollToLatest()}return true;
}
let lastTranscriptScrollTop=0;
function releaseSubmittedReading(event={}){
 const paging=historyPaging;
 paging.readingRevision=(paging.readingRevision||0)+1;
 lastTranscriptScrollTop=scrollRoot().scrollTop;
 manualTranscriptScroll=true;followTranscriptBottom=false;
 paging.inputUntil=Date.now()+1500;
 if(event.deltaY<0)maybeLoadOlderHistory(lastTranscriptScrollTop,true);
}
function beginHistoryPull(event){
 const paging=historyPaging,touch=event.touches[0];
 paging.pull=null;paging.inputUntil=0;
 if(event.touches.length!==1||event.target?.closest?.('dialog,textarea,input,select,[contenteditable=true]'))return;
 // A nested tool result owns its own vertical gestures.
 for(let el=event.target;el&&el!==scrollRoot();el=el.parentElement){
  if(el.scrollHeight>el.clientHeight+1&&/^(auto|scroll)$/.test(getComputedStyle(el).overflowY))return;
 }
 paging.pull={x:touch.clientX,y:touch.clientY,edge:scrollRoot().scrollTop<=0,used:loadingHistory};
}
async function refreshPulledSession(paging){
 if(paging.refreshing||!currentSession)return;
 paging.refreshing=true;
 const disc=$('#sessionRefresh');if(disc)disc.hidden=false;
 try{await reconcileSelectedSession(true)}finally{
  paging.refreshing=false;
  if(historyPaging===paging&&disc)disc.hidden=true;
 }
}
function moveHistoryPull(event){
 const paging=historyPaging,pull=paging.pull;
 if(!pull||event.touches.length!==1){paging.pull=null;return}
 const touch=event.touches[0],dy=touch.clientY-pull.y,dx=Math.abs(touch.clientX-pull.x);
 if(!pull.vertical&&dx>Math.max(4,Math.abs(dy))){paging.pull=null;return}
 const top=scrollRoot().scrollTop;
 if(top<=0&&dy>dx&&event.cancelable)event.preventDefault();
 if(!pull.vertical&&Math.abs(dy)<6)return;
 if(!pull.vertical){pull.vertical=true;releaseSubmittedReading(event)}
 paging.readingRevision++;paging.inputUntil=Date.now()+1500;
 if(pull.used||dy<6)return;
 if(hasMoreHistory)maybeLoadOlderHistory(top,true);
 else if(pull.edge&&top<=0&&dy>=44){pull.used=true;void refreshPulledSession(paging)}
}
function endHistoryPull(){
 if(historyPaging.pull?.used)historyPaging.inputUntil=0;
 historyPaging.pull=null;
}
function maybeLoadOlderHistory(top,up){
 if(!currentSession||!hasMoreHistory||loadingHistory||!up||!manualTranscriptScroll||top>800||Date.now()>(historyPaging.inputUntil||0)||Date.now()<historyPaging.nextAutoAt||!$('#chat')?.classList.contains('timeline'))return;
 if(historyPaging.pull?.used)return;
 if(historyPaging.pull)historyPaging.pull.used=true;
 historyPaging.inputUntil=0;
 return loadOlderHistory();
}
scrollRoot().addEventListener('scroll',()=>{const top=scrollRoot().scrollTop,previous=lastTranscriptScrollTop,down=top>previous+1;lastTranscriptScrollTop=top;maybeLoadOlderHistory(top,top<previous-1);if(manualTranscriptScroll&&down&&viewportNearBottom()){resetSubmittedReading();scrollToLatest()}},{passive:true});
scrollRoot().addEventListener('wheel',releaseSubmittedReading,{passive:true});
scrollRoot().addEventListener('touchstart',beginHistoryPull,{passive:true});
scrollRoot().addEventListener('touchmove',moveHistoryPull,{passive:false});
scrollRoot().addEventListener('touchend',endHistoryPull,{passive:true});
scrollRoot().addEventListener('touchcancel',endHistoryPull,{passive:true});
function scrollRoot(){return $('.conversation-scroll')}
function viewportNearBottom(){const chat=$('#chat'),last=chat?.lastElementChild,composer=$('#composer');if(!last)return true;const bottom=composer&&!composer.hidden?composer.getBoundingClientRect().top:window.innerHeight;return last.getBoundingClientRect().bottom-bottom<120}
function scrollToLatest(){
 if(pendingTailFollow)return;
 resetSubmittedReading();followTranscriptBottom=true;pendingTailFollow=true;
 const epoch=transcriptScrollEpoch;
 requestAnimationFrame(()=>requestAnimationFrame(()=>{
  if(epoch!==transcriptScrollEpoch)return;
  pendingTailFollow=false;
  if(manualTranscriptScroll)return;
  const chat=$('#chat'),last=chat?.lastElementChild;if(!last)return;
  const composer=$('#composer'),visibleBottom=composer&&!composer.hidden?composer.getBoundingClientRect().top:window.innerHeight;
  const bottom=last.getBoundingClientRect().bottom;if(bottom>visibleBottom-16)scrollRoot().scrollBy(0,bottom-visibleBottom+16);
 }));
}
function scrollIfPinned(wasPinned){
 if(manualTranscriptScroll)return;
 if(submittedReading){
  if(pendingSubmittedFollow)return;
  pendingSubmittedFollow=true;const epoch=transcriptScrollEpoch;
  requestAnimationFrame(()=>requestAnimationFrame(()=>{if(epoch!==transcriptScrollEpoch)return;pendingSubmittedFollow=false;positionSubmittedReading()}));return;
 }
 if(wasPinned||followTranscriptBottom)scrollToLatest();
}
function formatMessageTimestamp(value,now=Date.now()){const millis=Date.parse(value);if(!Number.isFinite(millis))return null;const date=new Date(millis),current=new Date(now);if(!Number.isFinite(current.getTime()))return null;const dateDay=new Date(date.getFullYear(),date.getMonth(),date.getDate()).getTime(),currentDay=new Date(current.getFullYear(),current.getMonth(),current.getDate()).getTime(),days=Math.round((dateDay-currentDay)/86400000);const clock=mobileTimestampFormats.clock.format(date);const day=days===0?'今天':days===-1?'昨天':mobileTimestampFormats.day.format(date);const full=mobileTimestampFormats.full.format(date);return {dateTime:date.toISOString(),short:day+' '+clock,full}}
function formatModelDisplayName(value){const name=text(value).trim();if(!name)return '';return name.replace(/^gpt(?=[-.\\s])/i,'GPT').replace(/-(sol|astra|luna|terra)$/i,(_,variant)=>' '+variant.charAt(0).toUpperCase()+variant.slice(1).toLowerCase())}
function messageModelLabel(modelId,providerId){if(!modelId)return '';const selected=models.find(model=>model.modelId===modelId&&(!providerId||model.providerId===providerId))||models.find(model=>model.modelId===modelId);return formatModelDisplayName(selected?.label||modelId)}
/* Tool classification and labels come from @asterdesk/chat-ui (shared with the
   desktop transcript) — do not reintroduce a local 5-bucket heuristic here. */
function toolActionLabel(action,running){const labels={read:running?'正在读取文件':'已读取文件','view-image':running?'正在查看图片':'已查看图片',list:running?'正在列出文件':'已列出文件',search:running?'正在搜索内容':'已搜索内容',write:running?'正在写入文件':'已写入文件',edit:running?'正在编辑文件':'已编辑文件',run:running?'正在运行命令':'已运行命令',script:running?'正在执行脚本':'已执行脚本',fetch:running?'正在获取内容':'已获取内容',fork:running?'正在切换分支':'已切换分支',delegate:running?'正在调用子代理':'已调用子代理',use:running?'正在调用工具':'已调用工具'};return labels[action]||labels.use}
function groupTranscriptTurns(values){return AsterDeskSidebar.groupHistoryTurns(values,[...historyTurns.values()])}
function turnProcessMetrics(group,active=false){const responses=group.responses||[],parts=[];let activity=[];const flush=()=>{if(activity.length){parts.push({kind:'activity',items:activity});activity=[]}};for(const message of responses){if(message.parentToolCallId||message.role==='user')continue;if(message.role==='tool'){if(!(typeof isHiddenTaskProgressTool==='function'&&isHiddenTaskProgressTool(message)))activity.push({kind:'tool'});continue}if(message.role!=='assistant')continue;const projected={content:message.text||'',thinking:message.thinking,status:message.status,error:message.error};if(projected.thinking?.trim())activity.push({kind:'thinking',message:projected});if(!message.error)for(const round of hostedSearchRounds(message.hostedSearch))activity.push({kind:'hostedSearch'});if(projected.content.trim()||!projected.thinking?.trim()&&(message.error||message.status==='streaming'||message.status==='aborted'||message.status==='error'||message.hostedSearch)){flush();parts.push({kind:'message',message:projected})}}flush();const last=parts.at(-1),answer=last?.kind==='message'&&(last.message.content.trim()||last.message.error||last.message.status==='aborted'||last.message.status==='error')?last:null,process=answer?parts.slice(0,-1):parts;const responseStarted=Boolean(answer?.message.content.trim());const steps=countTurnProcessSteps(process,active,responseStarted,false);
 const timed=responses.filter(message=>!message.parentToolCallId&&['assistant','tool'].includes(message.role));
 const starts=[group.request,...timed].filter(Boolean).map(message=>Date.parse(message.createdAt)).filter(Number.isFinite);
 const ends=timed.flatMap(message=>{
  const created=Date.parse(message.createdAt),completed=Date.parse(message.toolCompletedAt);
  const duration=message.role==='tool'?message.toolDurationMs:message.responseDurationMs;
  return [Number.isFinite(created)?created+(Number.isFinite(duration)?Math.max(0,duration):0):NaN,completed].filter(Number.isFinite);
 });
 const startedAt=starts.length?Math.min(...starts):undefined,endedAt=ends.length?Math.max(...ends):undefined;
 return {steps,durationMs:startedAt!==undefined&&endedAt>startedAt?endedAt-startedAt:0};
}
let transcriptScrollSignature=null;
function transcriptContentSignature(values){
 // Keep references to immutable payloads, including the previous text of a streaming row.
 const previous=transcriptScrollSignature;
 const rows=values.map(m=>[m.id,m.role,m.text,m.thinking,m.status,m.toolArgs,m.toolResult,m.toolStatus,m.attachments]);
 if(previous?.session===currentSession&&previous.rows.length===rows.length&&rows.every((row,i)=>row.every((value,j)=>value===previous.rows[i][j])))return previous;
 return {session:currentSession,rows};
}
function mobileGroupMetrics(group,active){
 const metrics=turnProcessMetrics(group,active);
 // Persisted rows contribute to the host total already. Only add the change
 // introduced by live overlays, including a previous answer becoming a step.
 if(group.history?.steps!=null&&group.responses.some(m=>!m.historyTurnId)){
  const persisted=group.responses.filter(m=>m.historyTurnId);
  const base=turnProcessMetrics({...group,responses:persisted});
  metrics.steps=Math.max(metrics.steps,group.history.steps+metrics.steps-base.steps);
 }
 return metrics;
}
function assistantChatAccess(){
 const selection=sessionSelection,socket=ws,sessionId=currentSession;
 const current=()=>connectionReady&&socket===ws&&sessionId===currentSession&&selection===sessionSelection&&currentView==='chat';
 async function request(method,input){
  if(!current())throw Error('会话已切换');
  const result=await rpc(socket,method,input);
  if(!current())throw Error('会话已切换');
  return result;
 }
 const session=id=>sessions.find(item=>item.id===id);
 return {selection,session,sessionId,
  snapshot:()=>request('assistant/snapshot',{}),
  read:messageIds=>request('assistant/snapshot',{chat:{sessionId,messageIds}}),
  command:input=>request('assistant/command',input),
  openProfile:()=>{if(current())setView('assistant','profile')},
  send:async text=>{
   const value=typeof text==='string'?text.trim():'';
   if(!value||!current()||creatingConversation)return false;
   return await sendComposerSubmission(value,[],false);
  },
  open:async id=>{
   try{
    const target=session(id)||(await request('session/get',{sessionId:id})).session;
    if(current()&&target?.id===id)await selectSession(target,null);
   }catch{if(current())showToast('工作会话已删除或当前无权访问')}
  }
 };
}
function renderTranscript(previewMessage=null){
 const renderStarted=Date.now();
 if(!currentSession&&!previewMessage)return;if(submittedReading&&submittedReading.sessionId!==currentSession)resetSubmittedReading();const chat=$('#chat'),wasPinned=viewportNearBottom();chat.className='thread-content timeline';
 const messages=previewMessage?[previewMessage]:[...transcript.values()];
 const personalAssistant=currentSessionMeta?.personalAssistant===true;
 const stored=positionCompactionMessages(messages.filter(storableMessage));
 const values=stored.filter(visibleMessage),signature=transcriptContentSignature(values),contentChanged=signature!==transcriptScrollSignature;transcriptScrollSignature=signature;
 const grouped=groupTranscriptTurns(stored);
 const groups=grouped.map((group,index)=>({
  ...group,
  responses:personalAssistant?group.responses:group.responses.filter(visibleMessage),
  metrics:personalAssistant?{steps:0,durationMs:0}:mobileGroupMetrics(group,turnState.active&&index===grouped.length-1)
 }));
 const assistantAccess=personalAssistant&&connectionReady?assistantChatAccess():undefined;
 historyPaging.showLoading=AsterDeskSidebar.renderTranscript(chat,{sessionKey:currentSession,renderRevision:JSON.stringify([new Date().toDateString(),models.map(model=>[model.providerId,model.modelId,model.label])]),groups,personalAssistant,assistantAccess,turnState,expandTools:mobilePreferences.expandTools,showThinking:mobilePreferences.showThinking===true,hasMoreHistory,loadingHistory,historyLoadError:historyPaging.error,
 displayText:displayMessageText,modelLabel:messageModelLabel,timestamp:formatMessageTimestamp,
 loadAttachmentImage:loadMobileAttachmentImage,toolAction:AsterDeskSidebar.getToolAction,toolLabel:toolActionLabel,onHistory:()=>void loadOlderHistory(),
 onTurnHistory:turnId=>{if(historyTurns.get(turnId)?.partialBefore){releaseSubmittedReading();void loadOlderHistory(turnId)}},onSideAsk:openSideAskForMessage,
 readMessageChunk:readMobileMessageChunk.bind(null,currentSession),
  retryPending:providerRetryRequest?.sessionId===currentSession&&providerRetryRequest?.selection===sessionSelection,onRetryNow:requestProviderRetry,
 onSource:async id=>{
  if(id===currentSession)return;
  const selection=sessionSelection,socket=ws,current=()=>selection===sessionSelection&&socket===ws;
  try{
   let target=sessions.find(item=>item.id===id);
   if(!target){await refresh();if(!current())return;target=sessions.find(item=>item.id===id)}
   if(target)await selectSession(target,null);else showToast('来源会话已删除或当前无权访问');
  }catch(error){if(current())showToast(error instanceof Error?error.message:String(error))}
 }});
 syncHeaderState();
 renderContext();if(contentChanged)scrollIfPinned(wasPinned);
 globalThis.__asterdeskMobileDiagnostics?.record('transcript-render',{sessionId:currentSession,turnId:activeTurnId,startedAt:turnState.startedAt,durationMs:Date.now()-renderStarted,count:values.length});
}
const mobileImageCache=new Map();
function loadMobileAttachmentImage(messageId,attachmentIndex){
 const sessionId=currentSession,key=JSON.stringify([sessionId,messageId,attachmentIndex]);
 if(mobileImageCache.has(key))return mobileImageCache.get(key);
 const imageStarted=Date.now();globalThis.__asterdeskMobileDiagnostics?.record('image-preview-start',{sessionId});
 const pending=call('session/attachment/preview',{sessionId,messageId,attachmentIndex}).then(result=>{if(!['png','jpeg','gif','webp'].some(type=>(result?.dataUrl||'').startsWith('data:image/'+type+';base64,')))throw new Error('图片预览不可用');globalThis.__asterdeskMobileDiagnostics?.record('image-preview-end',{sessionId,durationMs:Date.now()-imageStarted,outcome:'ok'});return result.dataUrl}).catch(error=>{globalThis.__asterdeskMobileDiagnostics?.record('image-preview-end',{sessionId,durationMs:Date.now()-imageStarted,outcome:'error'});mobileImageCache.delete(key);throw error});
 mobileImageCache.set(key,pending);while(mobileImageCache.size>24)mobileImageCache.delete(mobileImageCache.keys().next().value);return pending;
}
function formatTokens(value){const amount=Math.max(0,Number(value)||0);return amount>=1000000?(amount/1000000).toFixed(1)+'M':amount>=1000?Math.round(amount/1000)+'K':String(amount)}
function selectedModel(){const config=currentSessionMeta||newConversationConfig;return models.find(model=>model.providerId===config.providerId&&model.modelId===config.modelId)||models.find(model=>model.isDefault)||models[0]||null}
let remoteContextUsage=null;
function applyRemoteContextUsage(value){if(!value)return;const epoch=Number(value.contextGeneration??remoteContextUsage?.contextGeneration??0);if(epoch<Number(remoteContextUsage?.contextGeneration??0))return;const fresh=epoch>Number(remoteContextUsage?.contextGeneration??0);const tokens=value.contextTokens??value.contextDiagnostics?.durableTokens;remoteContextUsage={...(fresh?{display:remoteContextUsage?.display}:remoteContextUsage),...(value.display?{display:value.display}:{}),contextGeneration:epoch,...(Number.isFinite(tokens)&&tokens>=0?{contextTokens:tokens}:{}),...(Number.isFinite(value.contextWindow)&&value.contextWindow>0?{contextWindow:value.contextWindow}:{})}}
function isFirstConversationRequest(){return !hasMoreHistory&&![...transcript.values()].some(message=>message.role==='user'||message.role==='assistant')}
function latestUsage(){return [...transcript.values()].reverse().find(message=>!message.parentToolCallId&&message.usage)?.usage||null}
function renderContext(){const model=selectedModel();const usage=latestUsage();const windowSize=Number(remoteContextUsage?.contextWindow)||Number(model?.contextWindow)||128000;const componentTotal=usage?['inputTokens','outputTokens','reasoningTokens','cacheReadTokens','cacheWriteTokens'].reduce((sum,key)=>sum+(Number(usage[key])||0),0):0;const used=remoteContextUsage?.contextTokens??(componentTotal||Number(usage?.totalTokens)||0);const hasUsage=Boolean(usage)||remoteContextUsage?.contextTokens!==undefined;const usedPercent=used?Math.min(100,Math.max(1,Math.round(used/windowSize*100))):0;const percent=remoteContextUsage?.display==='used'?usedPercent:100-usedPercent;const level=!hasUsage?'unknown':usedPercent>=90?'critical':usedPercent>=75?'warning':'comfortable';$('#composer').style.setProperty('--pi-context-used-ratio',String(usedPercent/100));$('#context').dataset.level=level;$('#contextPanel').dataset.level=level;$('#contextValue').textContent=hasUsage?percent+'%':'--';$('#contextValue').title=remoteContextUsage?.display==='used'?'上下文已用':'上下文剩余';$('#contextRing').style.setProperty('--context-percent',percent+'%');$('#contextPercent').textContent=hasUsage?percent+'%':'--';$('#contextMeter').style.width=percent+'%';$('#contextDetail').textContent=hasUsage?formatTokens(used)+' / '+formatTokens(windowSize)+'，剩余 '+formatTokens(Math.max(0,windowSize-used)):'等待模型返回用量数据'}
function renderPendingAttachments(){if(pendingAttachments.length)clearPrediction();const root=$('#attachmentList');root.innerHTML='';root.hidden=!pendingAttachments.length;pendingAttachments.forEach((attachment,index)=>{const chip=document.createElement('div');chip.className='attachment-chip';const preview=typeof mobileAttachmentPreviewUrls!=='undefined'?mobileAttachmentPreviewUrls.get(attachment.id):null;const isImage=attachment.kind==='image'||attachment.mimeType?.startsWith('image/');if(isImage&&preview?.url){chip.classList.add('has-thumb');const thumb=document.createElement('img');thumb.className='attachment-thumb';thumb.src=preview.url;thumb.alt=attachment.name||'图片';chip.appendChild(thumb)}const label=document.createElement('span');label.textContent=attachment.name;const remove=document.createElement('button');remove.type='button';remove.textContent='×';remove.setAttribute('aria-label','移除 '+attachment.name);remove.onclick=()=>{pendingAttachments.splice(index,1);renderPendingAttachments()};chip.append(label,remove);root.appendChild(chip)});renderSubmitControl();if(typeof syncComposerInset==='function')syncComposerInset()}
function applyHistoryTurns(page,reset=false){
 if(reset)historyTurns=new Map();
 for(const header of page.historyTurns||[]){
  const previous=historyTurns.get(header.turnId);
  historyTurns.set(header.turnId,{
   ...header,
   toolActions:header.partialAfter?previous?.toolActions??header.toolActions:header.toolActions,
   steps:header.partialAfter?previous?.steps??header.steps:header.steps,
   durationMs:header.partialAfter?previous?.durationMs??header.durationMs:header.durationMs,
   liveTurnId:header.liveTurnId||previous?.liveTurnId,
   request:header.request?normalizeMessage(header.request):previous?.request,
   partialBefore:previous?.partialBefore===false?false:header.partialBefore,
   partialAfter:previous?.partialAfter===false?false:header.partialAfter
  });
 }
}
function readMobileMessageChunk(sessionId,messageId,offset){return call('session/message/read',{sessionId,messageId,offset,limit:16384})}
async function completeHistoryTurn(page,sessionId,isCurrent){
 if(!isCurrent())return null;
 return {...page,items:page.items||[],hasMore:Boolean(page.hasMore)};
}
function captureHistoryReading(){
 const root=scrollRoot(),anchors=[],visibleTop=document.querySelector?.('.conversation-head')?.getBoundingClientRect().bottom||80;
 // A repeated request header stays above inserted steps. Prefer the actual
 // visible process row over that header when both are on screen.
 const visibleBottom=root.getBoundingClientRect?.().bottom??Infinity;
 const requests=[];
 for(const row of document.querySelectorAll?.('#chat [data-message-id]')||[]){
  const rect=row.getBoundingClientRect();if(rect.bottom<=visibleTop||rect.height===0)continue;
  if(rect.top>=visibleBottom)break;
  const anchor={id:row.dataset.messageId,top:rect.top};
  if(row.closest?.('.turn-group')&&!row.closest('.turn-response'))requests.push(anchor);
  else anchors.push(anchor);
  if(anchors.length===3)break;
 }
 anchors.push(...requests);
 return {root,anchors,height:root.scrollHeight,top:root.scrollTop,input:historyPaging.readingRevision||0};
}
function restoreHistoryReading(reading,isCurrent){
 let restored=false;
 const restore=()=>{
  if(!isCurrent()||(historyPaging.readingRevision||0)!==reading.input)return;
  const rows=[...(document.querySelectorAll?.('#chat [data-message-id]')||[])];let delta;
  for(const anchor of reading.anchors){const row=rows.find(item=>item.dataset.messageId===anchor.id);if(row){delta=row.getBoundingClientRect().top-anchor.top;break}}
  // The fallback is measured immediately before this commit, never before I/O.
  if(delta===undefined&&!restored)delta=reading.root.scrollHeight-reading.height-(reading.root.scrollTop-reading.top);
  if(Number.isFinite(delta)&&Math.abs(delta)>0.5)reading.root.scrollBy(0,delta);
  restored=true;
 };
 restore();const top=reading.root.scrollTop;
 requestAnimationFrame(()=>{if(reading.root.scrollTop===top)restore()});
}
async function loadOlderHistory(expandedTurnId){
  if(!currentSession||!hasMoreHistory||loadingHistory)return;
  const sessionId=currentSession,selection=sessionSelection,socket=ws;
  const paging=historyPaging;paging.error=false;paging.inputUntil=0;
  paging.requestSocket=socket;
  const isCurrent=()=>sessionId===currentSession&&selection===sessionSelection&&socket===ws;
  const openingInput=paging.readingRevision||0;
  loadingHistory=true;
  if(paging.showLoading)paging.showLoading();
  else{
    // The assistant loading row occupies real space and needs an anchor.
    const reading=captureHistoryReading();renderTranscript();restoreHistoryReading(reading,isCurrent);
  }
  try{
    const requestedCursor=historyCursor;
    const page=await call('session/history',{sessionId,projection:'messages',...(requestedCursor?{beforeCursor:requestedCursor}:oldestItemId?{beforeItemId:oldestItemId}:{}),limit:100});
    if(!isCurrent())return;
    const result=await completeHistoryTurn(page,sessionId,isCurrent);
    if(!result||!isCurrent())return;
    if(result.hasMore&&((result.nextCursor&&result.nextCursor===requestedCursor)||(!result.nextCursor&&(!result.items?.length||result.items[0]?.id===oldestItemId))))throw new Error('历史消息分页未前进，请重试');
    applyHistoryTurns(result);historyCursor=result.nextCursor||null;
    const older=new Map();
    for(const item of result.items||[]){const message=normalizeItem(item);if(message&&storableMessage(message))older.set(message.id,{...message,historyTurnId:message.turnId})}
    for(const [id,message] of transcript){
      const historyTurnId=older.get(id)?.historyTurnId;
      older.set(id,historyTurnId?{...message,historyTurnId}:message);
    }
    transcript=older;
    oldestItemId=result.items?.[0]?.id||oldestItemId;
    hasMoreHistory=Boolean(result.hasMore);
  }catch(error){if(isCurrent())paging.error=true}
  finally{
    if(isCurrent()){
      paging.requestSocket=null;
      paging.nextAutoAt=paging.error?Date.now()+2000:0;
      const reading=captureHistoryReading();
      // When explicitly opening a summary, keep its request in place so the
      // new details are visible. A subsequent gesture owns the anchor instead.
      if(expandedTurnId&&reading.input===openingInput){
       const requestId=historyTurns.get(expandedTurnId)?.request?.id;
       const request=reading.anchors.find(anchor=>anchor.id===requestId);
       if(request)reading.anchors=[request];
      }
      loadingHistory=false;renderTranscript();restoreHistoryReading(reading,isCurrent);
    }else if(currentSession===sessionId&&sessionSelection===selection&&historyPaging===paging&&paging.requestSocket===socket){
      paging.requestSocket=null;loadingHistory=false;renderTranscript();
    }
  }
}
const submittedPrompts=new Map();
${mobileQueuePreviewsScript}
function confirmSubmittedTurn(turn){
 const submission=submittedPrompts.get(turn?.idempotencyKey);if(!submission)return;
 submission.accepted=true;submittedPrompts.delete(submission.key);
 if(currentSession===submission.sessionId){const message=transcript.get(submission.messageId);if(message){message.turnId=turn.id;message.status=turn.status==='queued'?'queued':'complete'}}
 if(submission.restored&&draftVersions.get(submission.sessionId)===submission.restoredVersion&&loadDraft(submission.sessionId)===submission.value){
  saveDraft(submission.sessionId,'');
  if(currentSession===submission.sessionId&&$('#prompt').value===submission.value){applyDraft('');pendingAttachments=pendingAttachments.filter(item=>!submission.attachments.includes(item));renderPendingAttachments()}
 }
}
function applyQueuedTurns(turns,snapshot=false){
 const previous=new Map(queuedTurns.map(turn=>[turn.id,turn]));
 queuedTurns=(turns||[]).filter(turn=>turn.status==='queued').map(turn=>({...previous.get(turn.id),...turn}));
 if(Array.isArray(turns))queuePreviews.reconcile(currentSession,queuedTurns,snapshot);
 for(const turn of queuedTurns)confirmSubmittedTurn(turn);
 renderQueue();
}
function updateQueuedTurn(turn){
  if(!turn?.id)return;
  queuePreviews.accept(currentSession,turn);
  confirmSubmittedTurn(turn);
  const index=queuedTurns.findIndex(item=>item.id===turn.id);
  if(turn.status!=='queued'){if(index>=0)queuedTurns.splice(index,1)}
  else if(index>=0)queuedTurns[index]={...queuedTurns[index],...turn};
  else queuedTurns.push(turn);
  queuedTurns.sort((a,b)=>(Number(a.queuePosition)||999)-(Number(b.queuePosition)||999));
  renderQueue();
}
function removeQueuedTurn(turnId){queuePreviews.remove(currentSession,turnId);const before=queuedTurns.length;queuedTurns=queuedTurns.filter(turn=>turn.id!==turnId);if(queuedTurns.length!==before)renderQueue()}
function queuedTurnCopy(turn){const message=[...transcript.values()].find(item=>item.role==='user'&&item.turnId===turn.id);const input=turn.queuedInput;const body=input?.text??message?.text??'';const names=input?.attachmentNames??(message?.attachments||[]).map(item=>item.name);return [body,...names.map(name=>'附件：'+name)].filter(Boolean).join('\\n')||'等待执行的消息'}
async function sendQueuedTurnNow(turn){
  if(queueBusy)return;const sessionId=currentSession,expectedTurnId=activeTurnId||null;queueBusy=true;renderQueue();
  try{
    const result=await call('turn/send-now',{turnId:turn.id,expectedTurnId});
    if(result.turn&&result.turn.status!=='queued')queuePreviews.remove(sessionId,turn.id);
    if(currentSession!==sessionId)return;
    if(result.turn){
      updateQueuedTurn(result.turn);
      if(result.turn.delivery!=='queued')for(const message of transcript.values())if(message.role==='user'&&message.turnId===turn.id){
        message.status='sent';
        if(result.turn.delivery==='steered'){message.steering=true;message.turnId=expectedTurnId||message.turnId}
        beginSubmittedReading(message.id,message.steering===true);
      }
    }
    renderTranscript();
  }catch(error){if(currentSession===sessionId)showToast('立即发送失败：'+error.message)}
  finally{queueBusy=false;renderQueue()}
}
async function cancelQueuedTurn(turn){
  const sessionId=currentSession;
  try{await call('turn/cancel',{turnId:turn.id});if(currentSession!==sessionId){queuePreviews.remove(sessionId,turn.id);return}removeQueuedTurn(turn.id);for(const [id,message] of transcript)if(message.turnId===turn.id&&message.status==='queued')transcript.delete(id);renderTranscript();showToast('已取消排队消息')}
  catch(error){if(currentSession===sessionId)showToast(error instanceof Error?error.message:String(error))}
}
let queueBusy=false;
function queueSummary(turn){const message=[...transcript.values()].find(item=>item.role==='user'&&item.turnId===turn.id);const input=turn.queuedInput;const body=input?.text??message?.text??'';return String(body).split(String.fromCharCode(10)).join(' ').split(String.fromCharCode(13)).join(' ')}
function queuedTurnImages(turn){
 const message=[...transcript.values()].find(item=>item.role==='user'&&item.turnId===turn.id);
 return queuePreviews.images(currentSession,turn,message?.attachments)}
function openQueueEditor(turn){
 if(queueBusy)return;const sessionId=currentSession,dialog=document.createElement('dialog');dialog.className='queue-editor';
 const title=document.createElement('h3');title.textContent='编辑消息';const input=document.createElement('textarea');input.value=turn.queuedInput?.text??[...transcript.values()].find(item=>item.turnId===turn.id&&item.role==='user')?.text??'';input.setAttribute('aria-label','编辑队列消息');
 const note=document.createElement('p');note.textContent=turn.queuedInput?.attachmentNames?.length?'原附件将保留':'';
 const error=document.createElement('p');error.setAttribute('role','alert');const actions=document.createElement('div');actions.className='queue-editor-actions';
 const close=document.createElement('button');close.type='button';close.textContent='返回';const save=document.createElement('button');save.type='button';save.textContent='保存';
 close.onclick=()=>dialog.close();dialog.onclose=()=>dialog.remove();dialog.addEventListener('cancel',event=>{if(save.disabled)event.preventDefault()});
 save.onclick=async()=>{if(currentSession!==sessionId){dialog.close();return}save.disabled=true;close.disabled=true;queueBusy=true;try{const result=await call('turn/edit',{turnId:turn.id,text:input.value});if(currentSession===sessionId){updateQueuedTurn(result.turn);const message=[...transcript.values()].find(item=>item.turnId===turn.id&&item.role==='user');if(message)message.text=input.value;renderTranscript()}dialog.close()}catch(failure){error.textContent=failure instanceof Error?failure.message:String(failure)}finally{queueBusy=false;save.disabled=false;close.disabled=false;renderQueue()}};
 actions.append(close,save);dialog.append(title,input,note,error,actions);document.body.appendChild(dialog);dialog.showModal();input.focus();
}
async function moveQueueTurn(turnId,targetIndex){
 if(queueBusy)return;const sessionId=currentSession,turns=queuedTurns.filter(isUserQueuedPrompt),index=turns.findIndex(turn=>turn.id===turnId),target=turns[targetIndex];if(index<0||index===targetIndex||!target)return;queueBusy=true;
 try{const result=await call('turn/reorder',{turnId,direction:{sessionId,targetId:target.id,placement:index>targetIndex?'before':'after'}});if(currentSession!==sessionId)return;if(result.queuedTurns)applyQueuedTurns(result.queuedTurns);if(!result.moved)showToast('队列已变化，当前消息无法移动到该位置')}catch(error){showToast(error instanceof Error?error.message:String(error))}finally{queueBusy=false;renderQueue()}
}
function bindQueueDrag(handle,card,turn){
 handle.onkeydown=event=>{if(event.key!=='ArrowUp'&&event.key!=='ArrowDown')return;event.preventDefault();const turns=queuedTurns.filter(isUserQueuedPrompt),index=turns.findIndex(item=>item.id===turn.id);void moveQueueTurn(turn.id,Math.max(0,Math.min(turns.length-1,index+(event.key==='ArrowUp'?-1:1))))};
 handle.onpointerdown=event=>{if(queueBusy||event.button!==0)return;event.preventDefault();const root=card.parentElement,cards=[...root.querySelectorAll('[data-turn-id]')],origin=cards.indexOf(card);let target=origin;handle.setPointerCapture(event.pointerId);card.classList.add('is-drag-source');root.classList.add('is-reordering');
 const clear=()=>{cards.forEach(item=>{delete item.dataset.dropPosition;item.classList.remove('is-drag-source')});root.classList.remove('is-reordering');handle.onpointermove=null;handle.onpointerup=null;handle.onpointercancel=null};
 handle.onpointermove=move=>{let distance=Infinity;cards.forEach((item,index)=>{const box=item.getBoundingClientRect(),next=Math.abs(move.clientY-(box.top+box.height/2));if(next<distance){distance=next;target=index}});cards.forEach((item,index)=>{if(index===target&&target!==origin)item.dataset.dropPosition=target<origin?'before':'after';else delete item.dataset.dropPosition});const box=root.getBoundingClientRect();if(move.clientY<box.top+24)root.scrollTop-=12;else if(move.clientY>box.bottom-24)root.scrollTop+=12};
 handle.onpointerup=()=>{clear();if(target!==origin)void moveQueueTurn(turn.id,target)};handle.onpointercancel=clear;
 };
}
function renderQueue(){
 const root=$('#queueStack'),userTurns=queuedTurns.filter(isUserQueuedPrompt);
 root.hidden=!userTurns.length;
 AsterDeskSidebar.renderQueuedPrompts(root,{
  items:userTurns.map(turn=>{const images=queuedTurnImages(turn);return {
   id:turn.id,summary:queueSummary(turn)||queuedTurnCopy(turn),title:queuedTurnCopy(turn),
   ...(images.length?{images}:{}),
   bindDrag:(handle,card)=>bindQueueDrag(handle,card,turn),
   onEdit:()=>openQueueEditor(turn),onRemove:()=>cancelQueuedTurn(turn),onSendNow:()=>void sendQueuedTurnNow(turn),
  }}),
  busy:queueBusy,
 });
 syncComposerInset();
}
function interactionKey(type,request){return type+':'+request.id}
function enqueueInteraction(type,request,responseId=null){
  if(!request?.id)return;
  const now=Date.now(),incomingExpired=isInteractionExpired({type,request},now);
  if(!incomingExpired){
    const targetSession=request.sessionId||currentSession;
    pendingInteractions=pendingInteractions.filter(item=>{
      const sameSession=(item.request.sessionId||currentSession)===targetSession;
      return !sameSession||!isInteractionExpired(item,now);
    });
  }
  const key=interactionKey(type,request);
  const index=pendingInteractions.findIndex(item=>item.key===key);
  const next={key,type,request,responseId:responseId??pendingInteractions[index]?.responseId??null};
  if(index>=0)pendingInteractions[index]=next;else pendingInteractions.push(next);
  renderInteractions();
}
function removeInteraction(type,id){pendingInteractions=pendingInteractions.filter(item=>item.key!==type+':'+id);renderInteractions()}
function interactionButton(label,className,onClick){const button=renderChatView(chatView({kind:'action',label,primary:className==='primary'}));button.onclick=onClick;return button}
function expiryLabel(value){const remaining=Math.max(0,Math.ceil((Date.parse(value)-Date.now())/1000));return remaining?'剩余 '+remaining+' 秒':'已过期'}
function interactionMeta(card,request){
  const meta=document.createElement('div');meta.className='interaction-meta';
  const source=document.createElement('span');source.textContent=request.agentName?'来自 '+request.agentName:'来自当前会话';
  const expiry=document.createElement('span');expiry.dataset.expiresAt=request.expiresAt||'';expiry.dataset.expired=String(Boolean(request.expiresAt&&Date.parse(request.expiresAt)<=Date.now()));expiry.textContent=request.expiresAt?expiryLabel(request.expiresAt):'等待处理';
  meta.append(source,expiry);card.appendChild(meta);
}
async function resolveInteraction(item,payload){
  if(resolvingInteractions.has(item.key))return;
  resolvingInteractions.add(item.key);renderInteractions();
  try{
    if(item.responseId!==null){
      if(!ws||ws.readyState!==WebSocket.OPEN)throw new Error('连接已断开，请重试');
      await sendSocket(ws,JSON.stringify({jsonrpc:'2.0',id:item.responseId,result:payload}));
    }else if(item.type==='approval'){
      await call('approval/respond',payload);
    }else{
      await call('input/respond',payload);
    }
    pendingInteractions=pendingInteractions.filter(candidate=>candidate.key!==item.key);
    showToast(item.type==='approval'?'审批已处理':'回答已提交');return true;
  }catch(error){showToast(error instanceof Error?error.message:String(error));return false}
  finally{resolvingInteractions.delete(item.key);renderInteractions()}
}
function renderInteractions(){
 const now=Date.now(),root=$('#interactionStack'),items=pendingInteractions.filter(isCurrentInteraction);
 const active=items.filter(candidate=>!isInteractionExpired(candidate,now));
 if(active.length&&active.length<items.length){
  pendingInteractions=pendingInteractions.filter(candidate=>!isCurrentInteraction(candidate)||!isInteractionExpired(candidate,now));
 }
 const item=active[0]||items[0]||null,queued=active.length?Math.max(0,active.length-1):0;
 root.hidden=!item;
 AsterDeskSidebar.renderInteractions(root,{item,queued,busy:!!item&&resolvingInteractions.has(item.key),connected:!!ws&&ws.readyState===WebSocket.OPEN,workspace:currentSessionMeta?.projectPath,
 resolve:payload=>resolveInteraction(item,payload),dismiss:()=>{if(!item)return;pendingInteractions=pendingInteractions.filter(candidate=>candidate.key!==item.key);renderInteractions()},onError:error=>showToast(error instanceof Error?error.message:String(error))});
 if(currentSessionMeta?.personalAssistant)syncHeaderState();
 syncComposerInset();
}
function isCurrentInteraction(item){return !item.request.sessionId||item.request.sessionId===currentSession}
function isInteractionExpired(item,now=Date.now()){const expiry=item?.type==='approval'&&item.request.expiresAt?Date.parse(item.request.expiresAt):NaN;return Number.isFinite(expiry)&&expiry<=now}
function tickInteractions(){
 const now=Date.now(),items=pendingInteractions.filter(isCurrentInteraction);
 if(!items.length)return;
 const hasExpired=items.some(item=>isInteractionExpired(item,now));
 if(!hasExpired)return;
 const hasActive=items.some(item=>!isInteractionExpired(item,now));
 if(hasActive){renderInteractions();return}
 if(currentSessionMeta?.personalAssistant)syncHeaderState();
}
function renderSubmitControl(){const button=$('#send');const hasDraft=Boolean($('#prompt').value.trim()||pendingAttachments.length);const stopping=turnState.active&&!hasDraft;button.dataset.action=stopping?'stop':'send';button.disabled=creatingConversation||!stopping&&(!hasDraft||!ws||ws.readyState!==WebSocket.OPEN);button.setAttribute('aria-label',stopping?'停止':'发送');button.title=stopping?'停止':'发送';}
const PERMISSION_LABELS={ask:'请求批准','accept-edits':'自动编辑',auto:'完全访问',inherit:'跟随默认'};const THINKING_LABELS={off:'关闭',minimal:'最少',low:'低',medium:'中',high:'高',xhigh:'极高',max:'最大',ultra:'超高'};
function closeControlMenus(except){for(const [menu,trigger] of [[$('#permissionMenu'),$('#permissionTrigger')],[$('#modelThinkingMenu'),$('#modelThinkingTrigger')]]){if(menu===except)continue;menu.hidden=true;trigger.setAttribute('aria-expanded','false');if(menu.id==='modelThinkingMenu'){modelMenuProviderId=null;modelMenuPage='root'}}}
function toggleControlMenu(menu,trigger){const opening=menu.hidden;closeControlMenus(opening?menu:null);menu.hidden=!opening;trigger.setAttribute('aria-expanded',String(opening));if(opening&&menu.id==='modelThinkingMenu')renderComposerControls()}
function menuOption(label,current,onSelect){const button=document.createElement('button');button.type='button';button.className='menu-option'+(current?' is-current':'');button.setAttribute('role','option');button.setAttribute('aria-selected',String(current));const copy=document.createElement('span');copy.textContent=label;const check=document.createElement('span');check.className='menu-check';if(current)check.innerHTML='<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.3l2.7 2.7 6.3-6.3"/></svg>';button.append(copy,check);button.onclick=event=>{event.stopPropagation();closeControlMenus();onSelect()};return button}
function menuTitle(value){const title=document.createElement('div');title.className='menu-section-title';title.textContent=value;return title}
function groupedModels(){const groups=[];const byProvider=new Map();for(const model of models){let group=byProvider.get(model.providerId);if(!group){group={providerId:model.providerId,providerName:text(model.providerName).trim()||model.providerId,models:[]};byProvider.set(model.providerId,group);groups.push(group)}group.models.push(model)}return groups}
function providerOption(group,current,onSelect){const button=document.createElement('button');button.type='button';button.className='model-provider-option'+(current?' is-current':'');const check=document.createElement('span');check.className='menu-check';if(current)check.innerHTML='<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.3l2.7 2.7 6.3-6.3"/></svg>';const name=document.createElement('span');name.className='model-provider-name';name.textContent=group.providerName;const count=document.createElement('span');count.className='model-provider-count';count.textContent=String(group.models.length);const chevron=document.createElement('span');chevron.className='model-provider-chevron';chevron.innerHTML='<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4.5L9.5 8 6 11.5"/></svg>';button.append(check,name,count,chevron);button.onclick=event=>{event.stopPropagation();onSelect()};return button}
function modelMenuBack(label,onSelect){const button=document.createElement('button');button.type='button';button.className='model-menu-back';const chevron=document.createElement('span');chevron.innerHTML='<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 4.5L6.5 8l3.5 3.5"/></svg>';const copy=document.createElement('span');copy.textContent=label;button.append(chevron,copy);button.onclick=event=>{event.stopPropagation();onSelect()};return button}
function resetModelMenu(menu){const slider=menu.querySelector('.mobile-thinking-slider');if(slider)AsterDeskSidebar.clearThinkingSlider(slider);menu.replaceChildren()}
function renderModelMenu(chosen,levels){
 const config=currentSessionMeta||newConversationConfig;
 const selectedThinking=levels.includes(config.thinkingLevel)?config.thinkingLevel:levels[0];
 const menu=$('#modelThinkingMenu'),groups=groupedModels();
 const activeGroup=groups.find(group=>group.providerId===modelMenuProviderId);
 if(modelMenuPage!=='root'){
  resetModelMenu(menu);
  if(activeGroup){
   menu.appendChild(modelMenuBack(activeGroup.providerName,()=>{modelMenuProviderId=null;renderModelMenu(chosen,levels)}));
   for(const model of activeGroup.models){
    const current=Boolean(chosen&&model.providerId===chosen.providerId&&model.modelId===chosen.modelId);
    menu.appendChild(menuOption(formatModelDisplayName(model.label||model.modelId),current,()=>void configureSession({providerId:model.providerId,modelId:model.modelId,thinkingLevel:model.thinkingLevels?.includes(config.thinkingLevel)?config.thinkingLevel:(model.thinkingLevels?.[0]||'off')},'模型')));
   }
  }else{
   menu.appendChild(modelMenuBack('模型',()=>{modelMenuPage='root';renderModelMenu(chosen,levels)}));
   for(const group of groups)menu.appendChild(providerOption(group,group.providerId===chosen?.providerId,()=>{modelMenuProviderId=group.providerId;renderModelMenu(chosen,levels)}));
  }
  return;
 }
 let summary=menu.querySelector('.mobile-model-summary'),slider=menu.querySelector('.mobile-thinking-slider');
 if(!summary||!slider){resetModelMenu(menu);summary=document.createElement('div');summary.className='mobile-model-summary';slider=document.createElement('div');slider.className='mobile-thinking-slider';menu.append(summary,slider)}
 summary.replaceChildren();
 const entry=document.createElement('button');entry.type='button';entry.className='mobile-model-entry';entry.setAttribute('role','menuitem');entry.setAttribute('aria-haspopup','menu');
 const name=document.createElement('span');name.textContent='模型';const value=document.createElement('span');value.className='mobile-model-value';value.textContent=chosen?formatModelDisplayName(chosen.label||chosen.modelId):'无可用模型';
 const arrow=document.createElement('span');arrow.className='model-provider-chevron';arrow.innerHTML='<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4.5L9.5 8 6 11.5"/></svg>';
 entry.append(name,value,arrow);entry.onclick=event=>{event.stopPropagation();modelMenuPage='models';renderModelMenu(chosen,levels)};summary.append(entry);
 const selection=sessionSelection,sessionId=currentSessionMeta?.id;
 AsterDeskSidebar.renderThinkingSlider(slider,{levels,value:selectedThinking,modelKey:(chosen?.providerId||'')+'/'+(chosen?.modelId||''),active:!menu.hidden,labels:THINKING_LABELS,onChange:async level=>{
  if(selection!==sessionSelection||sessionId!==currentSessionMeta?.id||!ws||ws.readyState!==WebSocket.OPEN)return;
  await configureSession({thinkingLevel:level},'思考强度');
 }});
}
function renderControlMenus(chosen,levels,permissionMode,disabled){
  $('#permissionLabel').textContent=PERMISSION_LABELS[permissionMode]||permissionMode;
  const permissionMenu=$('#permissionMenu');permissionMenu.replaceChildren();
  const isAssistant=currentSessionMeta?.personalAssistant===true;
  for(const [value,label] of Object.entries(PERMISSION_LABELS)){
    if(value==='inherit'&&!isAssistant)continue;
    const option=menuOption(label,value===permissionMode,()=>{
      if(isAssistant&&(value==='auto'||value==='inherit')){closeChatSheet();setView('assistant','settings');showToast('请在助手设置中确认授权后切换权限');return}
      void configureSession({permissionMode:value},'审批模式');
    });if(value==='auto')option.classList.add('is-full-access');permissionMenu.appendChild(option);
  }
  const config=currentSessionMeta||newConversationConfig;const selectedThinking=levels.includes(config.thinkingLevel)?config.thinkingLevel:levels[0];
  $('#modelLabel').textContent=chosen?formatModelDisplayName(chosen.label||chosen.modelId):'无可用模型';
  $('#thinkingLabel').textContent=THINKING_LABELS[selectedThinking]||selectedThinking;
  $('#assistantModel span').textContent=chosen?$('#modelLabel').textContent:'模型';
  $('#assistantModel small').textContent=chosen&&levels.length>1?$('#thinkingLabel').textContent:'';
  renderModelMenu(chosen,levels);
  $('#permissionTrigger').disabled=disabled;$('#modelThinkingTrigger').disabled=disabled||!models.length;if(disabled)closeControlMenus();
}
function renderComposerControls(){const modelSelect=$('#model');const chosen=selectedModel();modelSelect.innerHTML='';if(!models.length){const option=document.createElement('option');option.textContent='无可用模型';modelSelect.appendChild(option)}else models.forEach((model,index)=>{const option=document.createElement('option');option.value=String(index);option.textContent=formatModelDisplayName(model.label||model.modelId);if(chosen&&model.providerId===chosen.providerId&&model.modelId===chosen.modelId)option.selected=true;modelSelect.appendChild(option)});const thinking=$('#thinking');thinking.innerHTML='';const levels=chosen?.thinkingLevels?.length?chosen.thinkingLevels:['off'];for(const level of levels){const option=document.createElement('option');option.value=level;option.textContent=THINKING_LABELS[level]||level;thinking.appendChild(option)}const config=currentSessionMeta||newConversationConfig;if(levels.includes(config.thinkingLevel))thinking.value=config.thinkingLevel;const permissionMode=config.permissionMode||mobilePreferences.defaultPermission||'ask';$('#permission').value=permissionMode;$('#permissionControl').classList.toggle('is-full-access',permissionMode==='auto');const controlsDisabled=creatingConversation||!ws||ws.readyState!==WebSocket.OPEN;const disabled=controlsDisabled||turnState.active;modelSelect.disabled=disabled||!models.length;thinking.disabled=disabled;$('#permission').disabled=disabled;$('#compact').textContent=turnState.active?(turnState.activity==='compaction'?'正在压缩上下文…':'任务结束后可压缩'):'压缩上下文';$('#attach').disabled=!currentSessionMeta||serverCapabilities.attachments!==true;$('#enhance').disabled=disabled||!currentSessionMeta;renderControlMenus(chosen,levels,permissionMode,controlsDisabled);renderContext();renderSubmitControl()}
function queuePendingSessionConfiguration(sessionId,changes){
 pendingSessionConfigurations.set(sessionId,{...(pendingSessionConfigurations.get(sessionId)||{}),...changes})}
async function flushPendingSessionConfiguration(sessionId){
 const changes=pendingSessionConfigurations.get(sessionId);if(!sessionId||!changes)return;
 pendingSessionConfigurations.delete(sessionId);
 try{
  const result=await call('session/configure',{sessionId,...changes});
  const session=result.session||result,index=sessions.findIndex(item=>item.id===sessionId);
  if(index>=0)sessions[index]={...sessions[index],...session};
  if(currentSessionMeta?.id===sessionId){currentSessionMeta={...session,...(pendingSessionConfigurations.get(sessionId)||{})};renderComposerControls();if(currentSession===sessionId)renderTranscript()}
 }catch(error){queuePendingSessionConfiguration(sessionId,changes);if(currentSession===sessionId)showToast(error instanceof Error?error.message:String(error))}
}
async function configureSession(changes,label){
 if(!currentSessionMeta){newConversationConfig={...newConversationConfig,...changes};renderComposerControls();return;}
 const previous={...currentSessionMeta},selection=sessionSelection,sessionId=previous.id;
 let payload=changes;
 if(turnState.active){
  const {permissionMode,...deferred}=changes;
  if(Object.keys(deferred).length){
   queuePendingSessionConfiguration(sessionId,deferred);
   currentSessionMeta={...currentSessionMeta,...deferred};
   const queuedIndex=sessions.findIndex(session=>session.id===sessionId);
   if(queuedIndex>=0)sessions[queuedIndex]={...sessions[queuedIndex],...deferred};
   renderComposerControls();
   if(permissionMode===undefined){showToast(label+'将在本轮结束后生效');return}
  }
  payload=permissionMode===undefined?{}:{permissionMode};
 }
 try{
  const result=await call('session/configure',{sessionId,...payload});
  if(currentSessionMeta?.id!==sessionId||sessionSelection!==selection)return;
  const merged={...(result.session||result),...(pendingSessionConfigurations.get(sessionId)||{})};
  currentSessionMeta=merged;const index=sessions.findIndex(session=>session.id===sessionId);
  if(index>=0)sessions[index]={...sessions[index],...merged};renderComposerControls();showToast(label+'已更新');
 }catch(error){
  if(currentSessionMeta?.id!==sessionId||sessionSelection!==selection)return;
  currentSessionMeta={...previous,...(pendingSessionConfigurations.get(sessionId)||{})};renderComposerControls();showToast(error instanceof Error?error.message:String(error));
 }
}
function sha256Bytes(bytes){const constants=[0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];const rotate=(value,bits)=>(value>>>bits)|(value<<(32-bits));const bitLength=bytes.length*8;const length=Math.ceil((bytes.length+9)/64)*64;const padded=new Uint8Array(length);padded.set(bytes);padded[bytes.length]=0x80;const view=new DataView(padded.buffer);view.setUint32(length-8,Math.floor(bitLength/0x100000000));view.setUint32(length-4,bitLength>>>0);const hash=new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);const words=new Uint32Array(64);for(let offset=0;offset<length;offset+=64){for(let index=0;index<16;index+=1)words[index]=view.getUint32(offset+index*4);for(let index=16;index<64;index+=1){const a=words[index-15],b=words[index-2];const s0=rotate(a,7)^rotate(a,18)^(a>>>3);const s1=rotate(b,17)^rotate(b,19)^(b>>>10);words[index]=(words[index-16]+s0+words[index-7]+s1)>>>0}let [a,b,c,d,e,f,g,h]=hash;for(let index=0;index<64;index+=1){const s1=rotate(e,6)^rotate(e,11)^rotate(e,25);const choice=(e&f)^(~e&g);const t1=(h+s1+choice+constants[index]+words[index])>>>0;const s0=rotate(a,2)^rotate(a,13)^rotate(a,22);const majority=(a&b)^(a&c)^(b&c);const t2=(s0+majority)>>>0;h=g;g=f;f=e;e=(d+t1)>>>0;d=c;c=b;b=a;a=(t1+t2)>>>0}hash[0]=(hash[0]+a)>>>0;hash[1]=(hash[1]+b)>>>0;hash[2]=(hash[2]+c)>>>0;hash[3]=(hash[3]+d)>>>0;hash[4]=(hash[4]+e)>>>0;hash[5]=(hash[5]+f)>>>0;hash[6]=(hash[6]+g)>>>0;hash[7]=(hash[7]+h)>>>0}return [...hash].map(value=>value.toString(16).padStart(8,'0')).join('')}
async function sha256(file){const buffer=await file.arrayBuffer();if(globalThis.crypto?.subtle){const digest=await globalThis.crypto.subtle.digest('SHA-256',buffer);return [...new Uint8Array(digest)].map(value=>value.toString(16).padStart(2,'0')).join('')}return sha256Bytes(new Uint8Array(buffer))}
async function uploadFiles(files){
 if(!currentSessionMeta)return showToast('请先选择会话');
 if(serverCapabilities.attachments!==true)return showToast('桌面端未启用附件上传');
 const sessionId=currentSession,selection=sessionSelection,socket=ws;
 const current=()=>currentSession===sessionId&&selection===sessionSelection&&socket===ws;
 const selected=[...files];$('#attachmentInput').value='';
 for(const file of selected){
  if(!current())break;
  try{
   showToast('正在上传 '+file.name);
   const hash=await sha256(file);if(!current())break;
   const created=await call('attachment/create',{sessionId,name:file.name,mimeType:file.type||'application/octet-stream',sizeBytes:file.size,sha256:hash});
   if(!current())break;
   const response=await fetch(created.uploadTarget,{method:'PUT',credentials:'same-origin',headers:{'content-type':'application/octet-stream'},body:file});
   if(!current())break;
   if(!response.ok)throw new Error((await response.json().catch(()=>null))?.error||'附件上传失败');
   const completed=await call('attachment/complete',{attachmentId:created.attachment.id,sizeBytes:file.size,sha256:hash});
   if(!current())break;
   rememberAttachmentPreview(completed.attachment,file);pendingAttachments.push(completed.attachment);renderPendingAttachments();showToast(file.name+' 已添加');
  }catch(error){if(current())showToast(error instanceof Error?error.message:String(error))}
 }
}
function envelopeTime(envelope){const value=Date.parse(envelope?.occurredAt);return Number.isFinite(value)?value:serverNow()}
let serverClockOffset=0;
function serverNow(){return Date.now()+serverClockOffset}
function applyServerTime(pong,sentAt,receivedAt){const server=Date.parse(pong?.serverTime);if(!Number.isFinite(server)||!Number.isFinite(sentAt)||!Number.isFinite(receivedAt))return;serverClockOffset=server-(sentAt+receivedAt)/2}
function updateElapsed(){AsterDeskSidebar.updateTranscriptClock(serverNow());syncHeaderState()}
function startTimer(startedAt,status='正在工作',activity='turn',render=true){globalThis.__asterdeskMobileDiagnostics?.record('timer-start',{sessionId:currentSession,turnId:activeTurnId,previousStartedAt:turnState.startedAt,startedAt:startedAt||serverNow(),phase:activity});turnState={active:true,startedAt:startedAt||serverNow(),endedAt:0,visibleEndedAt:0,standaloneCompaction:activity==='compaction'&&!activeTurnId,status,activity};clearInterval(timerHandle);
 if(render){renderTranscript();renderComposerControls()}
}
function finishTimer(label,endedAt,activity=turnState.activity||'turn'){globalThis.__asterdeskMobileDiagnostics?.record('timer-finish',{sessionId:currentSession,turnId:activeTurnId,startedAt:turnState.startedAt,endedAt:turnState.visibleEndedAt||endedAt||serverNow(),phase:activity});turnState.providerReconnect=undefined;turnState.providerWaiting=undefined;turnState.active=false;turnState.endedAt=turnState.visibleEndedAt||endedAt||serverNow();turnState.status=label;turnState.activity=activity;if(activity!=='compaction')activeTurnId=null;clearInterval(timerHandle);renderTranscript();renderComposerControls();if(currentSessionMeta?.id)void flushPendingSessionConfiguration(currentSessionMeta.id)}
function positionCompactionMessages(messages){
 const ids=new Set(messages.filter(message=>message.role!=='compaction').map(message=>message.id)),boundaries=new Map();
 for(const message of messages)if(message.role==='compaction'&&ids.has(message.throughMessageId)){const marks=boundaries.get(message.throughMessageId)||[];marks.push(message);boundaries.set(message.throughMessageId,marks)}
 const values=[];
 for(const message of messages){if(message.role==='compaction'&&ids.has(message.throughMessageId))continue;values.push(message);if(boundaries.has(message.id))values.push(...boundaries.get(message.id))}
 return values;
}
function recordCompaction(envelope,event,completed=false){
 if(event?.background===true)return;
 const mark=event?.mark||event?.progress,progressId=event?.progress?.id,rows=[...transcript.values()].filter(value=>value.role==='compaction');
 const compatible=value=>(!envelope?.turnId||!value.turnId||value.turnId===envelope.turnId)&&(!event?.reason||!value.reason||value.reason===event.reason);
 let message=mark?.id?rows.find(value=>value.id==='compaction-'+mark.id||value.progressId===mark.id):undefined;
 if(!message)message=rows.findLast(value=>value.status==='streaming'&&compatible(value)&&(!progressId||!value.progressId||value.progressId===progressId));
 if(!message){const latest=[...transcript.values()].filter(visibleMessage).findLast(value=>value.role!=='compaction');const id='compaction-'+(mark?.id||envelope?.sequence||envelopeTime(envelope)+'-'+transcript.size);message={id,role:'compaction',throughMessageId:mark?.throughMessageId??latest?.id,createdAt:new Date(envelopeTime(envelope)).toISOString(),turnId:envelope?.turnId};transcript.set(id,message)}
 if(!completed&&message.status==='complete')return message;
 if(mark?.id&&message.id!=='compaction-'+mark.id){const values=[...transcript.values()];message.id='compaction-'+mark.id;transcript.clear();for(const value of values)transcript.set(value.id,value)}
 if(!message.progressId&&event?.progress?.throughMessageId)message.throughMessageId=event.progress.throughMessageId;
 message.progressId=progressId||message.progressId;message.reason=event?.reason||message.reason;message.turnId=envelope?.turnId||message.turnId;
 message.status=completed?'complete':'streaming';message.text=completed?(event?.ok===false?'上下文压缩失败':'上下文压缩完成'):'正在压缩上下文…';
 return message;
}
function syncCompactionProgress(status,envelope={}){
 const progress=status?.compactionProgress;
 if(!progress||typeof progress.id!=='string'||!progress.id||typeof progress.throughMessageId!=='string'||!['running','failed','interrupted'].includes(progress.phase))return false;
 const existing=transcript.get('compaction-'+progress.id);
 // A completed receipt wins over a delayed running status snapshot.
 if(existing?.status==='complete')return false;
 const running=progress.phase==='running';
 const activeManual=turnState.active&&turnState.activity==='compaction'&&turnState.standaloneCompaction;
 // Ignore stale terminal compaction snapshots from earlier attempts while a new
 // standalone manual compaction is starting, and never relabel standalone
 // manual compaction as a working agent turn.
 if(!running&&activeManual){
  const activeRow=[...transcript.values()].findLast(value=>value.role==='compaction'&&value.status==='streaming');
  if(!activeRow?.progressId||activeRow.progressId!==progress.id)return false;
 }
 const message=recordCompaction(envelope,{progress,ok:false},!running);
 if(!running)message.text=progress.phase==='interrupted'?'上下文压缩已中断':'上下文压缩失败';
 if(running){turnState.visibleEndedAt=0;turnState.compactionStartedAt=Date.parse(message.createdAt)||turnState.startedAt;turnState.activity='compaction';turnState.status='正在压缩上下文…'}
 else if(turnState.activity==='compaction'){
  if(turnState.standaloneCompaction){finishTimer(progress.phase==='interrupted'?'上下文压缩已中断':'上下文压缩失败',envelopeTime(envelope),'compaction');return true}
  turnState.activity='';turnState.status=turnState.active?'正在工作':turnState.status
 }
 return true;
}
function startCompaction(envelope,event){if(event?.background===true)return;const message=recordCompaction(envelope,event);if(message.status==='complete')return;const startedAt=Date.parse(message.createdAt)||envelopeTime(envelope);if(turnState.active){turnState.visibleEndedAt=0;turnState.compactionStartedAt=startedAt;turnState.status='正在压缩上下文…';turnState.activity='compaction';renderTranscript();renderComposerControls();return}startTimer(startedAt,'正在压缩上下文…','compaction');turnState.compactionStartedAt=startedAt;renderComposerControls()}
function finishCompaction(envelope,event){if(event?.background===true)return;recordCompaction(envelope,event,true);if([...transcript.values()].some(message=>message.role==='compaction'&&message.status==='streaming')){renderTranscript();return}if(event?.reason!=='manual'&&activeTurnId){turnState.status='正在工作';turnState.activity='turn';turnState.visibleEndedAt=0;renderTranscript();renderComposerControls();return}finishTimer(event?.ok===false?'上下文压缩失败':'上下文压缩完成',envelopeTime(envelope),'compaction')}
async function requestProviderRetry(){
 const sessionId=currentSession,selection=sessionSelection;if(!sessionId||!turnState.active||!turnState.providerReconnect)return;
 if(providerRetryRequest?.sessionId===sessionId&&providerRetryRequest?.selection===selection)return;
 const request={sessionId,selection};providerRetryRequest=request;renderTranscript();
 const isCurrent=()=>currentSession===sessionId&&sessionSelection===selection;
 try{const result=await call('session/retry-now',{sessionId});if(isCurrent())showToast(result.requested?'已请求立即重试':'当前没有等待重试的请求')}
 catch(error){if(isCurrent())showToast(error instanceof Error?error.message:String(error))}
 finally{if(providerRetryRequest===request){providerRetryRequest=null;if(isCurrent())renderTranscript()}}
}
async function requestCompaction(){
 const sessionId=currentSession,selection=sessionSelection;if(!sessionId||turnState.active)return;
 startCompaction({occurredAt:new Date().toISOString()},{reason:'manual'});const requestState=turnState;
 const isCurrent=()=>currentSession===sessionId&&sessionSelection===selection;
 try{
  const result=await call('session/compact',{sessionId});if(!isCurrent())return;
  if(!result.accepted&&turnState===requestState&&turnState.active&&turnState.activity==='compaction'){recordCompaction({occurredAt:new Date().toISOString()},{reason:'manual',ok:false},true);finishTimer('暂时无法压缩',serverNow(),'compaction')}
  showToast(result.accepted?'压缩请求已接收':'暂时无法压缩');
 }catch(error){if(isCurrent()){
  if(turnState===requestState&&turnState.active&&turnState.activity==='compaction'){recordCompaction({occurredAt:new Date().toISOString()},{reason:'manual',ok:false},true);finishTimer('上下文压缩失败',serverNow(),'compaction')}
  showToast(error instanceof Error?error.message:String(error));
 }}
}
function trackVisibleTurnBoundary(event,envelope){if(!turnState.active||!event)return;const startsVisibleItem=(event.type==='message_start'&&event.message?.role==='assistant')||event.type==='message_update'||event.type==='tool_start'||event.type==='tool_update';if(startsVisibleItem){turnState.visibleEndedAt=0;return}const completesVisibleItem=(event.type==='message_end'&&event.message?.role==='assistant')||event.type==='tool_end';if(completesVisibleItem)turnState.visibleEndedAt=envelopeTime(envelope)}
function applyMessageEvent(event,status,envelope={}){
 if(!event)return;
 const attribution={...(envelope.parentToolCallId?{parentToolCallId:envelope.parentToolCallId}:{}),...(envelope.agentName?{agentName:envelope.agentName}:{}),...(envelope.turnId?{turnId:envelope.turnId}:{})};
 if(event.type==='message_start'||event.type==='message_end'){
  const previous=transcript.get(event.message?.id),message=normalizeMessage({...event.message,...attribution},{...previous,status});
  if(message.role==='user'&&!message.steering&&queuedTurns.some(turn=>turn.id===message.turnId))message.status='queued';
  upsertMessage(message);
  if(message.role==='user'&&!message.parentToolCallId&&!message.sessionMessage&&message.status!=='queued'&&(!activeTurnId||message.turnId===activeTurnId)&&!queuedTurns.some(turn=>turn.id===message.turnId)&&(!previous||previous.status==='queued'))beginSubmittedReading(message.id,message.steering===true);
  return
 }
 if(event.type==='message_update'){if(!event.message?.id)return;const previous=transcript.get(event.message.id);const seed=previous?{...previous,content:previous.text}:undefined;const message=applyMessageUpdate(seed,event);upsertMessage(normalizeMessage({...message,...attribution,status:'streaming'}));return}
 if(event.type==='tool_start'){upsertMessage(normalizeMessage({id:event.toolCallId,role:'tool',toolCallId:event.toolCallId,toolName:event.toolName,toolArgs:event.args,toolStatus:'running',status:'streaming',...attribution}));return}
 if(event.type==='tool_update'||event.type==='tool_end'){
  const previous=transcript.get(event.toolCallId)||normalizeMessage({id:event.toolCallId,role:'tool',toolCallId:event.toolCallId,toolName:event.toolName||'工具',createdAt:envelope.occurredAt,...attribution});
  const running=event.type==='tool_update';
  upsertMessage({...previous,...attribution,toolResult:running?event.partialResult:event.result,...(!running?{isError:Boolean(event.isError)}:{}),toolStatus:running?'running':event.isError?'error':'success',status:running?'streaming':'complete'});
 }
}
function applyProviderReconnect(status,envelope){if(envelope?.parentToolCallId||envelope?.turnId&&activeTurnId&&envelope.turnId!==activeTurnId)return;if(!turnState.active)return;turnState.providerReconnect=status?.isRunning===false?undefined:providerReconnectState(status?.activity);turnState.providerWaiting=status?.isRunning===false?undefined:providerWaitingState(status?.activity)||undefined;if(turnState.providerReconnect||turnState.providerWaiting)turnState.visibleEndedAt=0;scheduleTranscriptRender()}
function clearProviderReconnectOnOutput(event,envelope){if(envelope?.parentToolCallId||envelope?.turnId&&activeTurnId&&envelope.turnId!==activeTurnId)return;for(const key of ['providerReconnect','providerWaiting'])if(turnState[key]&&providerOutputClearsReconnect(event,turnState[key].since,envelopeTime(envelope)))turnState[key]=undefined}
const selectedSessionSync={revision:0,lastEventAt:0,lastAttemptAt:0,pending:null};
const recentHistory=new WeakMap();
const HISTORY_PREVIEW_SESSIONS=10;
let blockedPreviewSelection=null;
function discardHistoryPreview(socket,id){
 recentHistory.get(socket)?.delete(id);
 // A late attach or recovery must not make a removed selection cacheable again.
 if(socket===ws&&id===currentSession)blockedPreviewSelection=sessionSelection;
}
function pruneHistoryPreviews(socket,catalog){
 const cache=recentHistory.get(socket);
 if(currentSession&&!catalog.some(session=>session.id===currentSession))discardHistoryPreview(socket,currentSession);
 if(!cache?.size)return;
 const visible=new Set(catalog.map(session=>session.id));
 for(const id of cache.keys())if(!visible.has(id))discardHistoryPreview(socket,id);
}
const eventDelivery={subscriptions:new Map(),cursors:new Map(),seenIds:new Set(),timer:null,count:0};
function rememberEventId(id){
 if(!id)return false;
 if(eventDelivery.seenIds.has(id))return true;
 eventDelivery.seenIds.add(id);
 if(eventDelivery.seenIds.size>256)eventDelivery.seenIds.delete(eventDelivery.seenIds.values().next().value);
 return false;
}
function trackEventSubscription(socket,id,scope,sessionId){
 if(!id||socket!==ws)return;
 eventDelivery.subscriptions.set(id,{socket,scope,sessionId});flushEventAcknowledgements();
}
function acknowledgeSessionEvent(socket,envelope){
 if(socket!==ws||!envelope?.epoch||!Number.isInteger(envelope.sequence))return;
 const key=envelope.scope==='host'?'host':envelope.sessionId,previous=eventDelivery.cursors.get(key);
 if(!previous||previous.epoch!==envelope.epoch||envelope.sequence>previous.sequence)eventDelivery.cursors.set(key,{epoch:envelope.epoch,sequence:envelope.sequence});
 if(++eventDelivery.count>=50)flushEventAcknowledgements();
 else if(!eventDelivery.timer)eventDelivery.timer=setTimeout(flushEventAcknowledgements,100);
}
function flushEventAcknowledgements(){
 clearTimeout(eventDelivery.timer);eventDelivery.timer=null;eventDelivery.count=0;
 for(const [subscriptionId,subscription] of eventDelivery.subscriptions){
  const cursor=eventDelivery.cursors.get(subscription.scope==='host'?'host':subscription.sessionId);
  if(!cursor||subscription.socket!==ws||subscription.socket.readyState!==WebSocket.OPEN||subscription.acking||subscription.ackRejected||subscription.acknowledged?.epoch===cursor.epoch&&subscription.acknowledged.sequence>=cursor.sequence)continue;
  subscription.acking=true;
  void rpc(subscription.socket,'events/ack',{subscriptionId,sequence:cursor.sequence})
   .then(()=>{subscription.acknowledged=cursor})
   .catch(error=>{if(eventDelivery.subscriptions.get(subscriptionId)!==subscription)return;if(error?.code===-32600||error?.code===-32601||error?.code===-32602){subscription.ackRejected=true;console.warn('Mobile event acknowledgement rejected',error.code)}})
   .finally(()=>{subscription.acking=false;const latest=eventDelivery.cursors.get(subscription.scope==='host'?'host':subscription.sessionId);if(eventDelivery.subscriptions.get(subscriptionId)===subscription&&!subscription.ackRejected&&subscription.socket===ws&&subscription.socket.readyState===WebSocket.OPEN&&(subscription.acknowledged?.epoch!==latest?.epoch||subscription.acknowledged?.sequence<latest?.sequence||!subscription.acknowledged)&&!eventDelivery.timer)eventDelivery.timer=setTimeout(flushEventAcknowledgements,100)});
 }
}
function receiveEventNotification(socket,message){
 if(socket!==ws)return;
 if(message.method==='session/event'){
  const envelope=message.params;
  if(envelope?.kind==='resync.required'){void reconcileSelectedSession(true);return}
  // Activity and deltas may age a preview, but attach always replaces it.
  if(envelope?.sessionId&&(envelope.kind==='session.archived'||envelope.kind==='session.deleted'))discardHistoryPreview(socket,envelope.sessionId);
  if(envelope?.kind==='session.created')recentHistory.get(socket)?.delete(envelope.sessionId);
  if(envelope?.scope==='session'&&rememberEventId(envelope.eventId))return;
  try{handleSessionEvent(envelope)}finally{acknowledgeSessionEvent(socket,envelope)}
 }else if(message.method==='events/closed'){
  const id=message.params?.subscriptionId,subscription=eventDelivery.subscriptions.get(id);eventDelivery.subscriptions.delete(id);
  if(id===currentSubscription){currentSubscription=null;void reconcileSelectedSession(true)}
  else if(subscription?.scope==='host'){hostSubscription=null;void subscribeHost().catch(()=>{if(socket===ws)socket.close(1000,'事件订阅恢复失败')})}
 }
}
function handleSessionEvent(envelope){
  if(!envelope)return;
  if(envelope.scope==='host'){if(envelope.kind==='session.activity')applySessionActivity(envelope);else if(envelope.kind==='host.changed'&&envelope.payload?.resource==='assistant'){document.dispatchEvent(new Event('asterdesk:assistantchange'));if(currentView==='chat'&&currentSessionMeta?.personalAssistant&&!historyPaging?.refreshing)void reconcileSelectedSession(true)}else if(['session.created','session.changed','session.archived'].includes(envelope.kind))void refresh();return}
  if(envelope.sessionId!==currentSession)return;
  selectedSessionSync.revision++;selectedSessionSync.lastEventAt=Date.now();
  if(envelope.kind==='session.changed'&&Array.isArray(envelope.payload?.queuedTurns)){applyQueuedTurns(envelope.payload.queuedTurns);return}
  if(envelope.kind==='session.changed'&&envelope.payload?.session?.id===currentSession&&typeof renderComposerControls==='function'){
    const updated=envelope.payload.session;
    const deferred=typeof pendingSessionConfigurations!=='undefined'?pendingSessionConfigurations.get(currentSession):null;
    currentSessionMeta={...(currentSessionMeta||{}),...updated,...(deferred||{})};
    if(Array.isArray(sessions)){const idx=sessions.findIndex(item=>item.id===currentSession);if(idx>=0)sessions[idx]={...sessions[idx],...updated}}
    const titleNode=typeof $==='function'?$('#sessionTitle'):null;
    if(titleNode&&updated.title)titleNode.textContent=updated.title;
    renderComposerControls();
    return;
  }
  const event=envelope.payload?.event;
  if(event?.type==='status'){applyRemoteContextUsage(event.status);renderContext();applyProviderReconnect(event.status,envelope);if(syncCompactionProgress(event.status,envelope)){scheduleTranscriptRender();renderComposerControls()}const runtimeStarted=Date.parse(event.status?.turnStartedAt);if(turnState.active&&turnState.activity!=='compaction'&&Number.isFinite(runtimeStarted)&&runtimeStarted!==turnState.startedAt){turnState={...turnState,startedAt:runtimeStarted};renderTranscript()}}
  if(envelope.kind==='approval.requested'){enqueueInteraction('approval',envelope.payload);return}
  if(envelope.kind==='approval.resolved'){removeInteraction('approval',envelope.payload?.approvalId||envelope.payload?.id);return}
  if(envelope.kind==='input.requested'){enqueueInteraction('input',envelope.payload);return}
  if(envelope.kind==='input.resolved'){removeInteraction('input',envelope.payload?.inputId||envelope.payload?.id);return}
  if(envelope.kind==='turn.queued'){const turn=envelope.payload?.turn;if(turn)updateQueuedTurn(turn);else if(envelope.turnId){const sessionId=currentSession,socket=ws,selection=sessionSelection;void call('turn/get',{turnId:envelope.turnId}).then(result=>{if(currentSession===sessionId&&ws===socket&&sessionSelection===selection)updateQueuedTurn(result.turn)}).catch(()=>{})}return}
  if(envelope.kind==='turn.started'){
    clearPrediction();
    const turnId=envelope.turnId||event?.turnId||activeTurnId;removeQueuedTurn(turnId);
    const continuing=turnState.active&&activeTurnId===turnId;
    for(const message of transcript.values())if(message.turnId===turnId&&message.status==='queued'){message.status='complete';if(!continuing&&message.role==='user'&&!message.parentToolCallId)beginSubmittedReading(message.id,message.steering===true)}
    activeTurnId=turnId;
    if(!continuing)startTimer(envelopeTime(envelope));
    else{
      const authoritative=Date.parse(envelope.occurredAt);
      if(Number.isFinite(authoritative)&&turnState.startedAt!==authoritative){turnState={...turnState,startedAt:authoritative};renderTranscript()}
      else scheduleTranscriptRender()
    }
    return
  }
  if(['turn.completed','turn.interrupted','turn.canceled','turn.failed'].includes(envelope.kind)){
    removeQueuedTurn(envelope.turnId);
    if(envelope.turnId===activeTurnId||!envelope.turnId){
      const label=envelope.kind==='turn.completed'?'已完成':envelope.kind==='turn.failed'?'运行失败':'已停止';
      finishTimer(label,envelopeTime(envelope));
      if(envelope.kind==='turn.completed')requestPrediction(envelope.turnId);
    }else{
      scheduleTranscriptRender();
      if(envelope.kind==='turn.completed'&&!turnState.active)requestPrediction(envelope.turnId);
    }
    return
  }
  if(envelope.kind==='item.started'&&event?.type==='compaction_start'){startCompaction(envelope,event);return}
  if(envelope.kind==='item.completed'&&event?.type==='compaction_end'){finishCompaction(envelope,event);return}
  if(['item.started','item.delta','item.completed','tool.progress'].includes(envelope.kind)){clearProviderReconnectOnOutput(event,envelope);if(!envelope.parentToolCallId)trackVisibleTurnBoundary(event,envelope);applyMessageEvent(event,envelope.kind==='item.completed'?'complete':'streaming',envelope);scheduleTranscriptRender()}
}
let transcriptRenderPending=false;
function scheduleTranscriptRender(){
 if(typeof requestAnimationFrame!=='function'){renderTranscript();return}
 if(transcriptRenderPending)return;
 transcriptRenderPending=true;
 requestAnimationFrame(()=>{transcriptRenderPending=false;renderTranscript()});
}
function rpc(socket,method,params={},timeoutMs=30000){return new Promise((resolve,reject)=>{
  if(!socket||socket.readyState!==WebSocket.OPEN||navigator.onLine===false)return reject(new Error('连接尚未就绪'));
  const id=rpcId++;let timer;
  const finish=(callback,value)=>{clearTimeout(timer);pending.delete(id);callback(value)};
  const request={resolve:value=>finish(resolve,value),reject:error=>finish(reject,error),socket};
  pending.set(id,request);
  if(method!=='turn/start')timer=setTimeout(()=>request.reject(new Error('加载超时，请检查连接后重试')),timeoutMs);
  void sendSocket(socket,JSON.stringify({jsonrpc:'2.0',id,method,params})).catch(request.reject)
})}
function call(method,params={}){if(!ws)return Promise.reject(new Error('尚未连接'));return rpc(ws,method,params)}
function rejectSocketPending(socket,reason){for(const [key,value] of pending){if(value.socket===socket){pending.delete(key);value.reject(reason)}}}
async function subscribeHost(){if(hostSubscription)return;const socket=ws,result=await rpc(socket,'events/subscribe',{scope:'host'});if(socket!==ws)return;hostSubscription=result.subscriptionId;trackEventSubscription(socket,hostSubscription,'host')}
async function connect(options={}){
  clearConnectionRetry();
  if(options.reauthorized){
    connectionControl.onIdentity?.();
    connectionControl.cancel?.();
    if(ws){const previous=ws;detachMobileSocket(previous);previous.close()}
    connectionControl.generation++;connectionControl.promise=null;connectionControl.recovery=null;
    connectionControl.blocked=false;connectionControl.attempt=0;
  }
  if(connectionControl.blocked)throw connectionAuthError();
  if(connectionControl.promise)return connectionControl.promise;
  if(document.hidden||navigator.onLine===false){setConnectionState('paused');throw new Error('网络不可用或页面在后台')}
  if(connectionReady&&ws?.readyState===WebSocket.OPEN)return;
  const generation=++connectionControl.generation;
  const work=establishMobileConnection(generation);
  connectionControl.promise=work;
  try{return await work}
  catch(error){
    if(generation===connectionControl.generation){
      if(error?.code==='DEVICE_AUTH_REQUIRED'){connectionControl.blocked=true;setConnectionState('auth')}
      else setConnectionState(document.hidden||navigator.onLine===false?'paused':'unreachable');
    }
    throw error;
  }finally{
    if(connectionControl.promise===work){connectionControl.promise=null;connectionControl.cancel=null}
    if(generation===connectionControl.generation&&!connectionReady)scheduleConnectionRetry();
  }
}
// One owner for attempts, lifecycle probes and retry timers; never store credentials here.
const connectionControl={generation:0,promise:null,recovery:null,cancel:null,attempt:0,blocked:false,state:'idle',lastProbeAt:0,lastActivityAt:0,failure:''};
function connectionAuthError(){return Object.assign(new Error(hasConnected?'需要重新配对':'尚未配对，请在设置中配对桌面'),{code:'DEVICE_AUTH_REQUIRED'})}
function clearConnectionRetry(){if(reconnectTimer!==null){clearTimeout(reconnectTimer);reconnectTimer=null}}
function setConnectionState(state){
  connectionControl.state=state;
  connectionControl.onConnectionChange?.();
  if(state==='auth')connectionControl.onIdentity?.();
  if(currentView==='assistant'&&state==='ready')mountAssistantView(undefined,true);
  if(state==='ready'&&currentSessionMeta?.personalAssistant)renderTranscript();
  if(state==='ready'||state==='auth')connectionControl.failure='';
  const labels={connecting:hasConnected?'正在恢复':'连接中',ready:'已连接',paused:navigator.onLine===false?'网络不可用':'已暂停',unreachable:'桌面暂时不可达',auth:hasConnected?'需要重新配对':'尚未配对'};
  setStatus(labels[state]||'已断开',state==='ready'?'connected':state==='connecting'?'connecting':'disconnected');
  const retry=$('#settingsRetry'),hint=$('#settingsConnectionHint');
  if(retry){retry.hidden=state==='ready'||state==='auth';retry.disabled=state==='connecting'||navigator.onLine===false}
  if(hint){hint.hidden=state==='ready';hint.textContent=state==='auth'?'请使用桌面端当前的配对信息重新连接。':state==='paused'?'网络或页面恢复后会自动重连。':(connectionControl.failure?connectionControl.failure+'。':'')+'将自动重试。请检查桌面是否开启、设备是否同网，以及桌面连接地址是否变化。'}
  const recovery=$('#settingsRecovery');if(recovery)recovery.hidden=state==='ready';
  globalThis.__asterdeskMobileDiagnostics?.record('connection-state',{generation:connectionControl.generation,state,attempt:connectionControl.attempt});
  renderDisconnectedHome();
}
function scheduleConnectionRetry(){
  if(reconnectTimer!==null||connectionControl.blocked||connectionReady||document.hidden||navigator.onLine===false)return;
  const base=Math.min(15000,1500*2**Math.min(connectionControl.attempt++,4));
  const delay=Math.min(15000,Math.round(base*(0.9+Math.random()*0.2)));
  globalThis.__asterdeskMobileDiagnostics?.record('connection-retry',{generation:connectionControl.generation,attempt:connectionControl.attempt,delayMs:delay});
  reconnectTimer=setTimeout(()=>{reconnectTimer=null;void connect().catch(()=>{})},delay);
}
async function checkDeviceSession(generation){
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),5000);
  const cancel=()=>controller.abort();connectionControl.cancel=cancel;
  try{
    const response=await fetch('/v1/device-session',{credentials:'same-origin',cache:'no-store',signal:controller.signal});
    if(generation!==connectionControl.generation)throw new Error('连接已被替换');
    if(response.status===401)throw connectionAuthError();
    if(!response.ok)throw new Error('暂时无法确认桌面连接');
    const result=await response.json();
    if(result.authenticated!==true)throw new Error('桌面连接状态响应无效');
  }finally{clearTimeout(timer);if(connectionControl.cancel===cancel)connectionControl.cancel=null}
}
function detachMobileSocket(socket){
  if(ws!==socket)return;
  recentHistory.delete(socket);historyPreviewSocket=null;
  saveCurrentDraft();connectionReady=false;ws=null;clearPrediction();sessionSelection+=1;hostSubscription=null;currentSubscription=null;
  connectionControl.onConnectionChange?.();
  clearTimeout(eventDelivery.timer);eventDelivery.timer=null;eventDelivery.subscriptions.clear();eventDelivery.seenIds?.clear();
  rejectSocketPending(socket,new Error('连接已断开'));
  if(currentSessionMeta?.personalAssistant)renderTranscript();
  if(currentView==='assistant')mountAssistantView(undefined,true);
}
async function restoreConnectionSession(socket,generation,sessionId,selection){
  const isCurrent=()=>socket===ws&&generation===connectionControl.generation&&sessionId===currentSession&&selection===sessionSelection;
  const attached=await rpc(socket,'session/attach',{sessionId,includeSnapshot:true,deferContextUsage:true});
  if(!isCurrent())return;
  historyPreviewSocket=socket;const {snapshot}=applySelectedSnapshot(attached,true);
  const subscribed=await rpc(socket,'events/subscribe',{scope:'session',sessionId,...(snapshot.cursor?{after:snapshot.cursor}:{})});
  if(!isCurrent()){void rpc(socket,'events/unsubscribe',{subscriptionId:subscribed.subscriptionId}).catch(()=>{});return}
  currentSubscription=subscribed.subscriptionId;trackEventSubscription(socket,currentSubscription,'session',sessionId);
  $('#composer').hidden=false;renderQueue();renderInteractions();renderComposerControls();
  if(snapshot.contextUsageDeferred)void refreshContextUsage(socket,sessionId,isCurrent);
}
const LAN_TRANSPORT_STORAGE_KEY='asterdesk.lan.transport.v1';
function loadLanTransportMode(){
  try{return typeof localStorage!=='undefined'&&localStorage.getItem(LAN_TRANSPORT_STORAGE_KEY)==='http'?'http':'ws'}
  catch{return 'ws'}
}
function saveLanTransportMode(mode){
  lanTransportMode=mode;
  try{
    if(typeof localStorage==='undefined')return;
    if(mode==='http')localStorage.setItem(LAN_TRANSPORT_STORAGE_KEY,'http');
    else localStorage.removeItem(LAN_TRANSPORT_STORAGE_KEY);
  }catch{}
}
let lanTransportMode=loadLanTransportMode();
${mobileHttpTransportScript}
async function establishMobileConnection(generation){
  setConnectionState('connecting');
  if(TRANSPORT_MODE==='relay'){
    relayPair=relayPair||loadRelayPair();
    if(!relayPair)throw connectionAuthError();
    relayKey=relayKey||await relayAesKey(b64ToBytes(relayPair.key));
  }
  if(generation!==connectionControl.generation||document.hidden||navigator.onLine===false)throw new Error('连接已暂停');
  const path=TRANSPORT_MODE==='relay'?'/v1/pair/'+encodeURIComponent(relayPair.pairId)+'/ws':'/v1/racp/ws';
  const socketUrl=(location.protocol==='https:'?'wss://':'ws://')+location.host+path;
  const canUseLanHttp=()=>TRANSPORT_MODE==='lan'&&typeof EventSource==='function';
  clearTimeout(eventDelivery.timer);eventDelivery.timer=null;eventDelivery.subscriptions.clear();eventDelivery.seenIds?.clear();eventDelivery.cursors.clear();eventDelivery.count=0;
  return new Promise((resolve,reject)=>{
    let settled=false,failing=false,opened=false,fallbackTried=false,receiveChain=Promise.resolve(),resolveRelayPeer=()=>{};
    let activeSocket=null,activeKind='ws',handshakeTimer,wsFallbackTimer=null,phase='WebSocket 握手';
    const isCurrent=socket=>socket===activeSocket&&ws===socket&&generation===connectionControl.generation;
    const relayPeerReady=TRANSPORT_MODE==='relay'?new Promise(done=>{resolveRelayPeer=done}):Promise.resolve();
    const clearTimers=()=>{clearTimeout(handshakeTimer);if(wsFallbackTimer!==null){clearTimeout(wsFallbackTimer);wsFallbackTimer=null}};
    const finalizeFailure=(error,auth=false)=>{
      clearTimers();
      connectionControl.failure=error.message||'桌面连接失败';
      if(auth){connectionControl.blocked=true;setConnectionState('auth')}
      else setConnectionState(document.hidden||navigator.onLine===false?'paused':'unreachable');
      if(!settled){settled=true;reject(auth?connectionAuthError():error)}
      else scheduleConnectionRetry();
    };
    const cancelAttempt=()=>{
      if(failing)return;
      failing=true;
      clearTimers();resolveRelayPeer();
      if(activeSocket){const current=activeSocket;detachMobileSocket(current);activeSocket=null;try{current.close()}catch{}}
      finalizeFailure(new Error('连接已暂停'),false);
    };
    const tryLanHttpFallback=(reason,fallbackError)=>{
      if(failing||settled||opened||fallbackTried||!canUseLanHttp())return false;
      fallbackTried=true;
      if(wsFallbackTimer!==null){clearTimeout(wsFallbackTimer);wsFallbackTimer=null}
      const stalled=activeSocket;
      if(stalled){detachMobileSocket(stalled);try{stalled.close()}catch{}}
      activeSocket=null;
      globalThis.__asterdeskMobileDiagnostics?.record('lan-ws-fallback',{generation,reason});
      void checkDeviceSession(generation).then(
        ()=>{
          if(generation!==connectionControl.generation||settled||failing)return;
          if(document.hidden||navigator.onLine===false){finalizeFailure(new Error('连接已暂停'),false);return}
          saveLanTransportMode('http');
          attachSocket(createLanHttpSocket(),'http','HTTP 流式连接');
        },
        probeError=>{
          if(generation!==connectionControl.generation||settled||failing)return;
          if(probeError?.code==='DEVICE_AUTH_REQUIRED')finalizeFailure(probeError,true);
          else finalizeFailure(fallbackError,false);
        }
      );
      return true;
    };
    const fail=(socket,error,auth=false,cancelled=false)=>{
      if(failing||!isCurrent(socket))return;
      if(!settled&&!opened&&!auth&&!cancelled&&activeKind==='ws'&&canUseLanHttp()&&!document.hidden&&navigator.onLine!==false&&tryLanHttpFallback('ws-error',error))return;
      failing=true;
      const failedUnopenedHttp=!opened&&activeKind==='http';
      clearTimers();resolveRelayPeer();detachMobileSocket(socket);activeSocket=null;
      try{socket.close()}catch{}
      if(!settled&&!auth&&!cancelled&&TRANSPORT_MODE==='lan'&&!document.hidden&&navigator.onLine!==false){
        void checkDeviceSession(generation).then(
          ()=>{
            if(generation!==connectionControl.generation)return;
            // Server is healthy over HTTP but the stream endpoint failed before opening; fall back to WebSocket on retry.
            if(failedUnopenedHttp)saveLanTransportMode('ws');
            finalizeFailure(error,false);
          },
          probeError=>{if(generation===connectionControl.generation)finalizeFailure(probeError?.code==='DEVICE_AUTH_REQUIRED'?probeError:error,probeError?.code==='DEVICE_AUTH_REQUIRED')}
        );
        return;
      }
      finalizeFailure(error,auth);
    };
    const attachSocket=(socket,kind,initialPhase)=>{
      activeSocket=socket;activeKind=kind;ws=socket;phase=initialPhase;
      connectionControl.cancel=cancelAttempt;
      if(wsFallbackTimer!==null){clearTimeout(wsFallbackTimer);wsFallbackTimer=null}
      if(kind==='ws'&&canUseLanHttp()){
        wsFallbackTimer=setTimeout(()=>{
          if(isCurrent(socket)&&!opened&&!settled&&!failing){
            tryLanHttpFallback('ws-handshake-timeout',new Error('建立桌面连接超时（WebSocket 握手未完成）'));
          }
        },3500);
      }
      socket.onmessage=event=>{receiveChain=receiveChain.then(async()=>{
        try{
          if(!isCurrent(socket))return;
          connectionControl.lastActivityAt=Date.now();
          if(TRANSPORT_MODE==='relay'){
            let control=null;
            try{control=JSON.parse(event.data)}catch{}
            if(control?.relay==='asterdesk-relay.v1'){
              if(control.type==='peer.online'||control.type==='peer.joined')resolveRelayPeer();
              if(control.type==='peer.offline'||control.type==='peer.left')fail(socket,new Error('桌面暂时离线'));
              if(control.type==='pair.revoked'||control.type==='pair.expired')fail(socket,connectionAuthError(),true);
              return;
            }
          }
          const frame=TRANSPORT_MODE==='relay'?await decryptRelayFrame(event.data):event.data;
          if(!frame||!isCurrent(socket))return;
          const message=JSON.parse(frame);
          if(message.id&&pending.has(message.id)){
            const operation=pending.get(message.id);
            if(operation.socket===socket){
              pending.delete(message.id);
              if(message.error&&['DEVICE_AUTH_REQUIRED','UNAUTHENTICATED','AUTH_REQUIRED'].includes(message.error.code)){fail(socket,connectionAuthError(),true);operation.reject(connectionAuthError());return}
              message.error?operation.reject(Object.assign(new Error(message.error.message||'桌面请求失败'),{code:message.error.code})):operation.resolve(message.result);
            }
          }else if(message.id&&message.result?.subscriptionId){
            void rpc(socket,'events/unsubscribe',{subscriptionId:message.result.subscriptionId}).catch(()=>{});
          }
          if(message.id&&message.method==='approval/request')enqueueInteraction('approval',message.params||{},message.id);
          if(message.id&&message.method==='input/request')enqueueInteraction('input',message.params||{},message.id);
          receiveEventNotification(socket,message);
        }catch(error){if(isCurrent(socket)){if(!settled)fail(socket,new Error('桌面消息处理失败（'+phase+'）'));else showToast('桌面消息解析失败')}}
      })};
      socket.onerror=()=>fail(socket,new Error('无法建立桌面连接（'+phase+'）'));
      socket.onclose=event=>{if(isCurrent(socket))fail(socket,new Error('桌面连接被关闭（'+phase+'，关闭码 '+event.code+'）'),event.code===1008)};
      socket.onopen=async()=>{
        try{
          if(!isCurrent(socket))return;
          opened=true;
          if(wsFallbackTimer!==null){clearTimeout(wsFallbackTimer);wsFallbackTimer=null}
          connectionControl.lastActivityAt=Date.now();
          phase=TRANSPORT_MODE==='relay'?'等待桌面接入中转':'桌面初始化';
          await relayPeerReady;
          if(!isCurrent(socket))return;
          phase='桌面初始化';
          const initialized=await rpc(socket,'connection/initialize',{protocolVersion:'1.0',client:{name:TRANSPORT_MODE==='relay'?'asterdesk-relay-mobile':'asterdesk-lan-mobile',version:CLIENT_VERSION},bindings:['RACP-WS'],capabilities:{eventReplay:true,approvals:true,inputRequests:true,turnQueue:true,hostEvents:true,history:true,attachments:TRANSPORT_MODE!=='relay'}});
          if(!isCurrent(socket))return;
          serverCapabilities=initialized.capabilities||{};
          connectionControl.onIdentity?.(TRANSPORT_MODE==='lan'?initialized:null);
          await sendSocket(socket,JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'}));
          if(!isCurrent(socket))return;
          phase='恢复会话';
          const sessionId=currentSession,selection=sessionSelection;
          await subscribeHost();if(!isCurrent(socket))return;
          await refresh();if(!isCurrent(socket))return;
          if(sessionId&&sessionId===currentSession&&selection===sessionSelection){
            try{await restoreConnectionSession(socket,generation,sessionId,selection)}
            catch(error){
              if(error?.code!=='NOT_FOUND')throw error;
              if(isCurrent(socket)&&sessionId===currentSession&&selection===sessionSelection){
                saveCurrentDraft();currentSession=null;currentSessionMeta=null;clearPrediction();sessionSelection++;
                pendingInteractions=[];renderInteractions();renderComposerControls();
                showToast('此会话已被删除，原草稿已保留。请返回列表选择其他会话。');
              }
            }
          }
          if(!isCurrent(socket))return;
          clearTimers();
          connectionReady=true;hasConnected=true;connectionControl.attempt=0;connectionControl.lastActivityAt=Date.now();setConnectionState('ready');
          if(!settled){settled=true;resolve()}
        }catch(error){fail(socket,error,['DEVICE_AUTH_REQUIRED','UNAUTHENTICATED','AUTH_REQUIRED'].includes(error?.code))}
      };
    };
    connectionControl.cancel=cancelAttempt;
    handshakeTimer=setTimeout(()=>{
      if(activeSocket)fail(activeSocket,new Error('建立桌面连接超时（'+phase+'未完成）'));
      else if(!failing&&!settled){failing=true;finalizeFailure(new Error('建立桌面连接超时（'+phase+'未完成）'),false)}
    },20000);
    if(canUseLanHttp()&&lanTransportMode==='http')attachSocket(createLanHttpSocket(),'http','HTTP 流式连接');
    else attachSocket(TRANSPORT_MODE==='relay'?new WebSocket(socketUrl):new WebSocket(socketUrl,RACP_SUBPROTOCOL),'ws','WebSocket 握手');
  });
}
async function resumeMobileConnection(reason='resume'){
  clearConnectionRetry();
  if(connectionControl.blocked)throw connectionAuthError();
  if(document.hidden||navigator.onLine===false){connectionControl.cancel?.();if(!connectionReady)setConnectionState('paused');return}
  if(connectionControl.promise)return connectionControl.promise;
  if(connectionControl.recovery)return connectionControl.recovery;
  if(!connectionReady||!ws||ws.readyState!==WebSocket.OPEN)return connect();
  // pageshow/visibility/online often arrive together. One probe and refresh is enough.
  if(reason!=='manual'&&Date.now()-connectionControl.lastProbeAt<1000)return;
  connectionControl.lastProbeAt=Date.now();
  const socket=ws,generation=connectionControl.generation;
  const work=(async()=>{
    try{
      const sentAt=Date.now();
      const pong=await rpc(socket,'connection/ping',{},2000);applyServerTime(pong,sentAt,Date.now());
      if(socket!==ws||generation!==connectionControl.generation)return;
      await refresh();
      if(socket!==ws||generation!==connectionControl.generation)return;
      if(currentView==='chat')await reconcileSelectedSession(true);
    }catch(error){
      if(generation!==connectionControl.generation||connectionControl.blocked||document.hidden||navigator.onLine===false)return;
      if(socket===ws){detachMobileSocket(socket);socket.close()}
      if(!ws&&!connectionControl.promise)await connect();
    }
  })();
  connectionControl.recovery=work;
  try{return await work}finally{if(connectionControl.recovery===work)connectionControl.recovery=null}
}
let keepalivePending=null;
async function keepaliveMobileConnection(){
  if(keepalivePending||!connectionReady||document.hidden||navigator.onLine===false||connectionControl.promise||connectionControl.recovery||!ws||ws.readyState!==WebSocket.OPEN)return;
  if(Date.now()-connectionControl.lastActivityAt<25000)return;
  const socket=ws,generation=connectionControl.generation;
  const work=(async()=>{
    try{const sentAt=Date.now();const pong=await rpc(socket,'connection/ping',{},3000);applyServerTime(pong,sentAt,Date.now())}
    catch{
      if(generation!==connectionControl.generation||connectionControl.blocked||document.hidden||navigator.onLine===false)return;
      if(socket===ws){detachMobileSocket(socket);socket.close()}
      if(!ws&&!connectionControl.promise)await connect().catch(()=>{});
    }
  })();
  keepalivePending=work;
  try{await work}finally{if(keepalivePending===work)keepalivePending=null}
}
async function selectSession(session,element,options={}){
  globalThis.__asterdeskMobileDiagnostics?.record('select-session',{previousSessionId:currentSession,sessionId:session.id,previousTurnId:activeTurnId,previousStartedAt:turnState.startedAt,view:currentView,selection:sessionSelection});
  if(options.openView!==false)setDrawer(false);
  if(sessionLoad?.sessionId===session.id&&sessionLoad.socket===ws&&sessionLoad.selection===sessionSelection)return sessionLoad.promise;
  const load={sessionId:session.id,socket:ws,promise:null,selection:0};sessionLoad=load;
  load.promise=loadSelectedSession(session,element,options).finally(()=>{if(sessionLoad===load)sessionLoad=null});
  load.selection=sessionSelection;
  return load.promise
}
// A preview is never a replay cursor or a source of interactive state.
const HISTORY_PREVIEW_LIMIT=50;
let historyPreviewSocket=null;
function rememberViewedHistory(socket){
 if(!socket||!currentSession||!transcript.size)return;
 let cache=recentHistory.get(socket);
 if(!cache){cache=new Map();recentHistory.set(socket,cache)}
 const messages=[];
 let skip=transcript.size-HISTORY_PREVIEW_LIMIT;
 for(const message of transcript.values())if(skip--<=0)messages.push({...message});
 const ids=new Set(messages.map(message=>message.id)),turns=new Set();
 for(const message of messages){
  if(message.turnId)turns.add(message.turnId);
  if(message.historyTurnId)turns.add(message.historyTurnId);
 }
 const headers=[];
 for(const header of historyTurns.values()){
  if(turns.has(header.turnId)||turns.has(header.liveTurnId)||ids.has(header.request?.id))
   headers.push({...header,request:header.request?{...header.request}:undefined});
 }
 cache.delete(currentSession);
 cache.set(currentSession,{assistant:currentSessionMeta?.personalAssistant,messages,hasMore:hasMoreHistory||transcript.size>HISTORY_PREVIEW_LIMIT,historyTurns:headers});
 if(cache.size>HISTORY_PREVIEW_SESSIONS)cache.delete(cache.keys().next().value);
}
// Start the network request first, but keep the preview synchronous and
// observe both failures even if rendering throws before the reply arrives.
async function paintSelectionPreview(session,socket,options,chat){
  const cache=recentHistory.get(socket),preview=cache?.get(session.id);
  // Consume once: an empty replacement snapshot must not revive old rows.
  cache?.delete(session.id);
  if(options.initialMessage){upsertMessage(options.initialMessage);renderTranscript()}
  else if(preview&&preview.assistant===session.personalAssistant){
    historyTurns=new Map((preview.historyTurns||[]).filter(header=>header?.turnId).map(header=>[header.turnId,{...header,request:header.request?{...header.request}:undefined}]));
    transcript=mergeTranscriptHistory(preview.messages||[],[],Boolean(preview.hasMore));
    historyPreviewSocket=socket;renderTranscript();scrollToLatest();
    globalThis.__asterdeskMobileDiagnostics?.record('history-preview',{sessionId:session.id});
  }
  else{chat.className='thread-content timeline placeholder';chat.textContent='正在加载历史对话…'}
}
async function loadSelectedSession(session,element,options={}){
  const loadStarted=Date.now();globalThis.__asterdeskMobileDiagnostics?.record('load-start',{sessionId:session.id});
  resetSubmittedReading();remoteContextUsage=null;
  saveCurrentDraft();
  const socket=ws;
  if(historyPreviewSocket===socket&&blockedPreviewSelection!==sessionSelection)rememberViewedHistory(socket);
  clearPrediction();const selection=++sessionSelection;
  const isCurrent=()=>selection===sessionSelection&&socket===ws;
  hideSelectionToolbar(true);if(!$('#sideAskOverlay').hidden)closeSideAskPanel();
  const previousSubscription=currentSubscription;currentSubscription=null;
  if(previousSubscription)eventDelivery.subscriptions.delete(previousSubscription);
  if(previousSubscription)void rpc(socket,'events/unsubscribe',{subscriptionId:previousSubscription}).catch(()=>{});
  transcript=new Map();historyTurns=new Map();historyCursor=null;historyPreviewSocket=null;
  currentSession=session.id;currentSessionMeta=session;pendingAttachments=[];queuedTurns=[];openToolGroups.clear();hasMoreHistory=false;oldestItemId=null;loadingHistory=false;renderPendingAttachments();renderQueue();
  syncSessionContext();
  historyPaging={error:false,nextAutoAt:0};
  $('#sessionRefresh').hidden=true;
  openProjects.add(projectKeyFor(session));activeTurnId=null;turnState={active:false,startedAt:0,endedAt:0,visibleEndedAt:0,status:'',activity:''};clearInterval(timerHandle);
  // Defer the hidden list's selection update until it is visible again.
  if(currentView==='list')renderProjects();
  $('#sessionTitle').textContent=session.title||session.id;
  const chat=$('#chat');AsterDeskSidebar.clearTranscript(chat);
  scrollRoot().scrollTop=0;
  transcriptScrollSignature=null;
  // Bind the input before the first await so a second selection saves the right draft.
  applyDraft(loadDraft(session.id));
  pendingInteractions=pendingInteractions.filter(item=>item.request.sessionId!==session.id);
  renderInteractions();
  $('#composer').hidden=true;
  try{
    const [attached]=await Promise.all([
      rpc(socket,'session/attach',{sessionId:session.id,includeSnapshot:true,deferContextUsage:true}),
      paintSelectionPreview(session,socket,options,chat),
    ]);
    globalThis.__asterdeskMobileDiagnostics?.record('attach-end',{sessionId:session.id,durationMs:Date.now()-loadStarted,outcome:isCurrent()?'current':'stale'});
    if(!isCurrent())return;
    historyPreviewSocket=socket;const {snapshot}=applySelectedSnapshot(attached,false,options.initialMessage);
    const subscribeStarted=Date.now();globalThis.__asterdeskMobileDiagnostics?.record('subscribe-start',{sessionId:session.id});
    const subscribed=await rpc(socket,'events/subscribe',{scope:'session',sessionId:session.id,...(snapshot.cursor?{after:snapshot.cursor}:{})});
    globalThis.__asterdeskMobileDiagnostics?.record('subscribe-end',{sessionId:session.id,durationMs:Date.now()-subscribeStarted,outcome:isCurrent()?'current':'stale'});
    if(!isCurrent()){void rpc(socket,'events/unsubscribe',{subscriptionId:subscribed.subscriptionId}).catch(()=>{});return}
    currentSubscription=subscribed.subscriptionId;trackEventSubscription(socket,currentSubscription,'session',session.id);
    $('#composer').hidden=false;$('#main').classList.add('with-composer');applyDraft(loadDraft(session.id));renderComposerControls();renderQueue();renderInteractions();syncComposerInset();scrollToLatest()
    if(!turnState.active)requestPrediction();
    globalThis.__asterdeskMobileDiagnostics?.record('composer-ready',{sessionId:session.id,turnId:activeTurnId,startedAt:turnState.startedAt,durationMs:Date.now()-loadStarted});
    if(snapshot.contextUsageDeferred)void refreshContextUsage(socket,session.id,isCurrent);
  }catch(error){if(isCurrent()||(sessionLoad?.selection===selection&&socket===ws&&currentSession===session.id)){
    recentHistory.get(socket)?.delete(session.id);transcript=new Map();historyTurns=new Map();historyPreviewSocket=null;AsterDeskSidebar.clearTranscript(chat);
    chat.className='thread-content timeline placeholder';chat.textContent=error instanceof Error?error.message:String(error);
    const retry=document.createElement('button');retry.type='button';retry.textContent='重试';retry.onclick=()=>void selectSession(session,null);chat.appendChild(retry)
  }}
}
// A recovered tail may be shorter than the live transcript. Retained rows
// preceding that tail belong to its whole-turn total, not the live delta.
// Use grouped order (including live aliases), never the phone's wall clock.
function reconcileHistoryCoverage(restored){
 for(const group of groupTranscriptTurns([...transcript.values()])){
  const header=group.history;
  if(header?.steps==null||header.partialAfter)continue;
  const boundary=group.responses.findIndex(row=>restored.get(row.id)?.historyTurnId===header.turnId);
  for(let i=0;i<boundary;i++){
   const row=group.responses[i];
   // Explicit active items can precede a persisted sibling (parallel tools).
   if(row.historyTurnId||restored.has(row.id))continue;
   transcript.set(row.id,{...transcript.get(row.id),historyTurnId:header.turnId});
  }
 }
}
function applySelectedSnapshot(attached,preserveHistory=false,initialMessage=null){
 currentSessionMeta=attached.session||currentSessionMeta;
 const snapshot=attached.snapshot||{},history={items:snapshot.items||[],hasMore:Boolean(snapshot.hasMoreHistory),nextCursor:snapshot.historyCursor,historyTurns:snapshot.historyTurns},activeItems=snapshot.activeItems||[];
 applyHistoryTurns(history,!preserveHistory);
 const previousTurn=activeTurnId,previousStartedAt=turnState.startedAt;
 remoteContextUsage=null;applyRemoteContextUsage(snapshot.contextUsage);
 const restored=mergeTranscriptHistory(history.items.map(normalizeItem),activeItems.map(normalizeItem),history.hasMore,true,snapshot.activeTurn?.id);
 // A recovery snapshot is authoritative for matching IDs. Keep older pages and
 // the draft in place; stale local streaming rows must not overwrite its results.
 transcript=preserveHistory?mergeTranscriptHistory([...transcript.values()],[...restored.values()],false,false):restored;
 if(initialMessage)upsertMessage(initialMessage);
 if(snapshot.activeTurn?.historyTurnId){
  const active=snapshot.activeTurn,header=historyTurns.get(active.historyTurnId)||{turnId:active.historyTurnId,partialBefore:true,partialAfter:true};
  historyTurns.set(active.historyTurnId,{...header,liveTurnId:active.id});
 }
 if(!preserveHistory){oldestItemId=history.items[0]?.id||null;hasMoreHistory=history.hasMore;historyCursor=history.nextCursor||null}
 if(preserveHistory)reconcileHistoryCoverage(restored);
 applyQueuedTurns(snapshot.queuedTurns,true);
 if(snapshot.activeTurn)confirmSubmittedTurn(snapshot.activeTurn);
 for(const message of restored.values())if(message.role==='user')confirmSubmittedTurn({idempotencyKey:'mobile-'+message.id,id:message.turnId,status:message.status==='queued'?'queued':'completed'});
 pendingInteractions=pendingInteractions.filter(item=>item.request.sessionId!==currentSession);
 for(const request of snapshot.pendingApprovals||[])enqueueInteraction('approval',request);
 for(const request of snapshot.pendingInputs||[])enqueueInteraction('input',request);
 const active=snapshot.activeTurn;
 activeTurnId=active?.id||attached.session?.activeTurnId||null;
 const foregroundItems=activeItems.filter(item=>item.itemType!=='compaction'||item.content?.background!==true),activeCompaction=foregroundItems.find(item=>item.itemType==='compaction');
 if((active&&['running','waiting_approval','waiting_input'].includes(active.status))||attached.session?.status==='running'||foregroundItems.length){
  const startedAt=Date.parse(active?.startedAt)||Math.min(...foregroundItems.map(item=>Date.parse(item.createdAt)).filter(Number.isFinite));
  if(activeCompaction)recordCompaction({occurredAt:activeCompaction.createdAt,turnId:activeCompaction.turnId,sequence:activeCompaction.id},activeCompaction.content);
  startTimer(Number.isFinite(startedAt)?startedAt:previousTurn===activeTurnId&&previousStartedAt?previousStartedAt:Date.now(),activeCompaction?'正在压缩上下文…':'正在工作',activeCompaction?'compaction':'turn',false);
  if(activeCompaction)turnState.compactionStartedAt=Date.parse(activeCompaction.createdAt)||turnState.startedAt;
  turnState.providerReconnect=snapshot.providerReconnect;turnState.providerWaiting=snapshot.providerWaiting;
  if(turnState.providerReconnect||turnState.providerWaiting)turnState.visibleEndedAt=0;
  if(active?.status==='waiting_approval')turnState.status='等待审批';
  if(active?.status==='waiting_input')turnState.status='等待输入';
 }else{
  activeTurnId=null;clearInterval(timerHandle);turnState={active:false,startedAt:0,endedAt:0,visibleEndedAt:0,status:'已完成',activity:'turn'};
 }
 syncCompactionProgress(attached.status);
 globalThis.__asterdeskMobileDiagnostics?.record('snapshot-applied',{sessionId:currentSession,previousTurnId:previousTurn,turnId:activeTurnId,previousStartedAt,startedAt:turnState.startedAt,count:restored.size,phase:preserveHistory?'recovery':'selection'});
 renderTranscript();renderComposerControls();
 return {snapshot,history};
}
async function refreshContextUsage(socket,sessionId,isCurrent){
 const previous=remoteContextUsage;
 try{
  const {contextUsage}=await rpc(socket,'session/history',{sessionId,projection:'usage'});
  if(!isCurrent()||!contextUsage)return;
  applyRemoteContextUsage(previous===remoteContextUsage?contextUsage:{display:contextUsage.display});
  renderContext();
 }catch{
  if(isCurrent())globalThis.__asterdeskMobileDiagnostics?.record('context-usage',{sessionId,outcome:'error'});
 }
}
async function reconcileSelectedSession(force=false){
 const socket=ws,sessionId=currentSession,selection=sessionSelection,now=Date.now();
 if(!sessionId||document.hidden||currentView!=='chat'||!socket||socket.readyState!==WebSocket.OPEN||sessionLoad)return;
 if(!force&&!turnState.active&&currentSubscription)return;
 const running=selectedSessionSync.pending;
 if(running&&running.socket===socket&&running.sessionId===sessionId&&running.selection===selection)return running.promise;
 if(!force&&now-Math.max(selectedSessionSync.lastEventAt,selectedSessionSync.lastAttemptAt)<15000)return;
 selectedSessionSync.lastAttemptAt=now;
 const revision=selectedSessionSync.revision,isCurrent=()=>ws===socket&&currentSession===sessionId&&sessionSelection===selection;
 const work={socket,sessionId,selection,promise:null};selectedSessionSync.pending=work;
 work.promise=(async()=>{
  try{
   const attached=await rpc(socket,'session/attach',{sessionId,includeSnapshot:true,deferContextUsage:true});
   if(!isCurrent()||selectedSessionSync.revision!==revision)return;
   historyPreviewSocket=socket;const {snapshot}=applySelectedSnapshot(attached,true);
   renderQueue();renderInteractions();
   // Keep the old subscription until replay from the recovered cursor is ready.
   const previous=currentSubscription;
   const subscribed=await rpc(socket,'events/subscribe',{scope:'session',sessionId,...(snapshot.cursor?{after:snapshot.cursor}:{})});
   if(!isCurrent()){void rpc(socket,'events/unsubscribe',{subscriptionId:subscribed.subscriptionId}).catch(()=>{});return}
   currentSubscription=subscribed.subscriptionId;trackEventSubscription(socket,currentSubscription,'session',sessionId);
   if(previous&&previous!==currentSubscription){eventDelivery.subscriptions.delete(previous);void rpc(socket,'events/unsubscribe',{subscriptionId:previous}).catch(()=>{})}
   selectedSessionSync.lastEventAt=Date.now();
   if(!turnState.active&&predictionBar.hidden)requestPrediction();
   if(snapshot.contextUsageDeferred)void refreshContextUsage(socket,sessionId,isCurrent);
  }catch(error){
   if(isCurrent()&&error instanceof Error&&error.message.includes('加载超时'))socket.close(1000,'状态同步超时');
  }finally{if(selectedSessionSync.pending===work)selectedSessionSync.pending=null}
 })();
 return work.promise;
}
function projectLabelFor(session){if(session.projectId){const project=projects.find(item=>item.id===session.projectId);if(project)return project.label}return session.workspaceLabel||'无项目会话'}
function projectKeyFor(session){return session.projectId||('workspace:'+projectLabelFor(session))}
function closeSwipeRow(row=openSwipeRow){if(!row)return;row.classList.remove('open');const content=row.querySelector('.swipe-content');if(content)content.style.transform='';if(openSwipeRow===row)openSwipeRow=null}
function swipeShouldOpen(wasOpen,dx,width=76){return (wasOpen?-width:0)+dx<-width/2}
function bindSwipe(row,content){let pointerId=null,startX=0,startY=0,dragging=false,suppressClick=false;const width=Number(row.dataset.swipeWidth)||76;content.addEventListener('pointerdown',event=>{if(event.pointerType==='mouse'&&event.button!==0)return;pointerId=event.pointerId;startX=event.clientX;startY=event.clientY;dragging=false;suppressClick=false;content.setPointerCapture?.(pointerId)});content.addEventListener('pointermove',event=>{if(event.pointerId!==pointerId)return;const dx=event.clientX-startX,dy=event.clientY-startY;if(!dragging){if(Math.abs(dx)<10&&Math.abs(dy)<10)return;if(Math.abs(dy)>=Math.abs(dx)){pointerId=null;return}dragging=true;row.classList.add('dragging');if(openSwipeRow&&openSwipeRow!==row)closeSwipeRow()}event.preventDefault();const base=row.classList.contains('open')?-width:0;content.style.transition='none';content.style.transform='translateX('+Math.max(-width,Math.min(0,base+dx))+'px)'});const finish=event=>{if(event.pointerId!==pointerId)return;row.classList.remove('dragging');const dx=event.clientX-startX;if(dragging){suppressClick=true;content.style.transition='';content.style.transform='';const shouldOpen=swipeShouldOpen(row.classList.contains('open'),dx,width);if(shouldOpen){row.classList.add('open');openSwipeRow=row}else closeSwipeRow(row);setTimeout(()=>{suppressClick=false},0)}pointerId=null};content.addEventListener('pointerup',finish);content.addEventListener('pointercancel',finish);content.addEventListener('click',event=>{if(suppressClick){event.preventDefault();event.stopImmediatePropagation();return}if(!row.classList.contains('open'))return;event.preventDefault();event.stopImmediatePropagation();closeSwipeRow(row)},true)}
function swipeRow(content,items,kind){const row=document.createElement('div');const width=items.length>1?136:76;row.className='swipe-row '+kind+'-swipe';row.dataset.swipeWidth=String(width);row.style.setProperty('--swipe-width',width+'px');const actions=document.createElement('div');actions.className='swipe-actions';for(const item of items){const button=document.createElement('button');button.type='button';button.className='swipe-action '+item.className;button.textContent=item.text;button.setAttribute('aria-label',item.label);button.onclick=event=>{event.stopPropagation();closeSwipeRow(row);void item.onClick()};actions.appendChild(button)}content.classList.add('swipe-content');row.append(actions,content);bindSwipe(row,content);return row}
function persistPinnedSessions(){localStorage.setItem(PINNED_SESSIONS_KEY,JSON.stringify([...pinnedSessions]))}
function toggleSessionPinned(session){const pinned=!pinnedSessions.has(session.id);if(pinned)pinnedSessions.add(session.id);else pinnedSessions.delete(session.id);persistPinnedSessions();renderProjects();showToast(pinned?'会话已置顶':'已取消置顶')}
function showNewConversation(){
  syncSessionContext();
  resetSubmittedReading();remoteContextUsage=null;
  $('#sessionTitle').textContent='新对话';
  const chat=$('#chat');AsterDeskSidebar.clearTranscript(chat);chat.className='thread-content timeline placeholder new-conversation';chat.textContent='有什么我可以帮你的吗？';
  $('#composer').hidden=false;$('#main').classList.add('with-composer');
  applyDraft(loadDraft(NEW_CONVERSATION_DRAFT));renderComposerControls();syncComposerInset();setDrawer(false);
}
async function prepareConversation(value,initialMessage=null){
  if(currentSession)return true;
  if(creatingConversation)return false;
  creatingConversation=true;renderSubmitControl();
  const selection=sessionSelection,config={...newConversationConfig};
  let ownedSelection=selection,ownedSession=currentSession;
  const ownsPreparation=()=>sessionSelection===ownedSelection&&currentSession===ownedSession;
  try{
    if(initialMessage)renderTranscript(initialMessage);
    const result=await call('session/create',{title:Array.from(sessionLinkDisplayText(value).trim().replace(/\\s+/g,' ')).slice(0,40).join('').trimEnd()||'新对话',permissionMode:config.permissionMode||mobilePreferences.defaultPermission||'ask'});
    const created=result.session;if(!created?.id)throw new Error('创建会话未返回有效结果');
    saveDraft(created.id,value);
    if(selection!==sessionSelection){showToast('新会话已创建，草稿已保留');return false}
    sessions=[created,...sessions.filter(session=>session.id!==created.id)];renderProjects();
    const loading=selectSession(created,null,{initialMessage});ownedSelection=sessionSelection;ownedSession=created.id;
    await loading;
    if(!ownsPreparation()||!currentSubscription)return false;
    if(Object.keys(config).length){const configured=await call('session/configure',{sessionId:created.id,...config});if(!ownsPreparation())return false;currentSessionMeta=configured.session||configured;renderComposerControls()}
    saveDraft(NEW_CONVERSATION_DRAFT,'');return true;
  }catch(error){if(ownsPreparation()){applyDraft(value);saveCurrentDraft();if(initialMessage){transcript.delete(initialMessage.id);renderTranscript({...initialMessage,status:'error'})}}showToast(error instanceof Error?error.message:String(error));return false}
  finally{creatingConversation=false;renderComposerControls()}
}
async function clearSelectedSession(){clearPrediction();sessionSelection+=1;saveCurrentDraft();hideSelectionToolbar(true);if(!$('#sideAskOverlay').hidden)closeSideAskPanel();if(currentSubscription){void call('events/unsubscribe',{subscriptionId:currentSubscription}).catch(()=>{});currentSubscription=null}currentSession=null;currentSessionMeta=null;activeTurnId=null;pendingAttachments=[];queuedTurns=[];hasMoreHistory=false;oldestItemId=null;transcript=new Map();turnState={active:false,startedAt:0,endedAt:0,visibleEndedAt:0,status:'',activity:''};clearInterval(timerHandle);renderPendingAttachments();renderQueue();renderInteractions();showNewConversation()}
async function deleteSession(session){const title=session.title||'未命名会话';if(!window.confirm('确定删除会话“'+title+'”吗？\\n此操作会删除该会话及其历史记录。'))return;try{
 const socket=ws;
 await call('session/delete',{sessionId:session.id});
 if(socket!==ws)return;
 discardHistoryPreview(socket,session.id);
 pinnedSessions.delete(session.id);persistPinnedSessions();if(currentSession===session.id)await clearSelectedSession();await refresh();showToast('会话已删除')}catch(error){showToast(error instanceof Error?error.message:String(error))}}
async function deleteProject(group){if(!group.projectId)return;const message='确定移除项目“'+group.label+'”吗？\\n项目下的 '+group.sessions.length+' 个会话会一并删除，但不会删除电脑上的项目文件。';if(!window.confirm(message))return;try{
 const socket=ws;
 await call('project/delete',{projectId:group.projectId});
 if(socket!==ws)return;
 for(const session of group.sessions)discardHistoryPreview(socket,session.id);
 if(currentSessionMeta?.projectId===group.projectId)await clearSelectedSession();openProjects.delete(group.key);await refresh();showToast('项目已移除')}catch(error){showToast(error instanceof Error?error.message:String(error))}}
let sidebarSnapshot=null;
/* Flatten ordinary sessions for Messages; retain the full catalog for Assistant navigation. */
function messageListSessions(){return sessions.filter(item=>!item.personalAssistant)}
function flatSidebarSnapshot(){if(!sidebarSnapshot)return null;return {version:1,pinned:[],projects:[],sessions:messageListSessions().map(item=>item.id)}}
let renderedListSelection=null;
function renderProjects(){AsterDeskSidebar.renderSidebar($('#sessions'),{snapshot:flatSidebarSnapshot(),sessions:messageListSessions(),selected:currentSession,onSelect:id=>{const session=sessions.find(item=>item.id===id);if(session)void selectSession(session,null)},onDelete:id=>{const session=sessions.find(item=>item.id===id);if(session)void deleteSession(session)}});renderedListSelection=currentSession;decorateSessionRows()}
function renderDisconnectedHome(){
 if(connectionReady||sessions.length)return;
 const needsPairing=connectionControl.blocked,root=$('#sessions');
 root.innerHTML='<div class="connection-empty"><strong>'+(needsPairing?(hasConnected?'需要重新配对':'尚未配对'):'正在恢复桌面连接')+'</strong><span>'+(needsPairing?${pairingRecoveryHelp}:'将自动重试。请检查桌面是否开启、设备网络和连接地址。')+'</span><button type="button" class="secondary" id="emptyPair">'+(needsPairing?'前往设置配对':'查看连接状态')+'</button></div>';
 $('#emptyPair').onclick=()=>{setView('settings');if(needsPairing)openPairingDialog()};
 const count=$('#listCount');if(count)count.textContent='未连接';
}
function renderProjectSelect(){const select=$('#newSessionProject');const value=select.value;select.innerHTML='<option value="">无项目</option>';for(const project of projects){const option=document.createElement('option');option.value=project.id;option.textContent=project.label;select.appendChild(option)}if([...select.options].some(option=>option.value===value))select.value=value}
let catalogRefreshSequence=0,activityVersion=0,activityRenderTimer=null;
const activityUpdates=new Map();
function applySessionActivity(envelope){
 const id=envelope.payload?.sessionId||envelope.sessionId,session=sessions.find(item=>item.id===id);
 if(!session)return;
 const activity=envelope.payload?.activity||undefined;
 activityUpdates.set(id,{version:++activityVersion,activity});
 if(activity)session.activity=activity;else delete session.activity;
 if(activityRenderTimer===null)activityRenderTimer=setTimeout(()=>{activityRenderTimer=null;decorateSessionRows()},150);
}
async function refresh(){const sequence=++catalogRefreshSequence,socket=ws,startedActivityVersion=activityVersion;const [sessionResult,projectResult,modelResult,appearanceResult]=await Promise.all([call('session/list'),call('project/list'),call('model/list'),call('appearance/get').catch(()=>({appearance:null}))]);if(sequence!==catalogRefreshSequence||socket!==ws)return;appearanceSnapshot=appearanceResult&&appearanceResult.appearance||null;paintMobileTheme();renderMobilePreferences();sidebarSnapshot=sessionResult.sidebar||null;sessions=AsterDeskSidebar.orderSessions(sessionResult.sessions||[]);
pruneHistoryPreviews(socket,sessions);
for(const session of sessions){const update=activityUpdates.get(session.id);if(update&&update.version>startedActivityVersion){if(update.activity)session.activity=update.activity;else delete session.activity}}for(const [id,update] of activityUpdates)if(update.version<=startedActivityVersion||!sessions.some(session=>session.id===id))activityUpdates.delete(id);projects=(projectResult.projects||[]).filter(project=>!project.archived);models=modelResult.models||[];if(currentSession){const updated=sessions.find(session=>session.id===currentSession);if(updated)currentSessionMeta={...currentSessionMeta,...updated}}renderProjectSelect();renderProjects();renderComposerControls()}
async function createSession(){const button=$('#createSession');button.disabled=true;$('#createMessage').textContent='正在创建…';try{const title=$('#newSessionTitle').value.trim()||'新建任务';const projectId=$('#newSessionProject').value;const result=await call('session/create',{title,...(projectId?{projectId}:{}),permissionMode:mobilePreferences.defaultPermission});openProjects.add(projectKeyFor(result.session));await refresh();const created=sessions.find(session=>session.id===result.session.id)||result.session;const row=[...document.querySelectorAll('.session')].find(item=>item.dataset.sessionId===created.id);$('#newSessionForm').hidden=true;$('#newSessionTitle').value='';$('#createMessage').textContent='';showToast('会话已创建');await selectSession(created,row||null)}catch(error){$('#createMessage').textContent=error instanceof Error?error.message:String(error)}finally{button.disabled=false}}
function pairingTokenFromInput(value){const input=value.trim();if(!/^https?:[/][/]/i.test(input))return input;const url=new URL(input);if(url.origin!==location.origin)throw new Error('配对链接与当前桌面地址不同，请使用当前桌面生成的链接');const token=url.searchParams.get('pair');if(!token)throw new Error('链接中没有配对码');return token;}
function finishLanBootstrap(){
 const meta=document.querySelector('meta[name="asterdesk-browser-handoff"]'),id=meta?.content,expiresAt=Number(meta?.dataset.expiresAt);
 const clear=()=>history.replaceState(null,'/',location.pathname);
 if(TRANSPORT_MODE==='lan'&&id&&/^[A-Za-z0-9_-]{43}$/.test(id)&&expiresAt>Date.now()){
  // Replace the reusable QR invite with a bounded, one-use transfer. Safari
  // receives only this transfer when a scanner opens its current URL externally.
  history.replaceState(null,'/',location.pathname+'?handoff='+encodeURIComponent(id));
  showToast('已连接，可在两分钟内从扫码器转到系统浏览器');
  setTimeout(()=>{if(new URLSearchParams(location.search).get('handoff')===id)clear()},Math.min(120000,expiresAt-Date.now()));
 }else clear();
}
async function pairFromToken(token){
 if(pairingBusy)return;
 const button=$('#pairBtn');if(!token)return setPairMessage('请识别二维码，或输入配对信息','error');
 pairingBusy=true;stopPairingScan();button.disabled=true;button.textContent='正在配对…';setPairMessage('正在验证配对信息…');
 try{
  if(TRANSPORT_MODE==='relay')await claimRelayFromHash(pairingRelayHash(token));
  else{const code=token.normalize('NFKC').replace(/[\\s-]/g,'');const input=/^[0-9]{6}$/.test(code)?{code,label:$('#label').value}:{token,label:$('#label').value};const response=await fetch('/pair',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(input)});if(!response.ok)throw new Error(await response.text())}
  setPairMessage('配对成功，正在连接桌面…','success');await connect({reauthorized:true});history.replaceState(null,'/',location.pathname);setPairMessage('已连接','success');closePairingDialog();showToast('桌面已连接');return true
 }catch(error){setPairMessage(error instanceof Error?error.message:String(error),'error');return false}
 finally{pairingBusy=false;button.disabled=false;button.textContent='连接桌面'}
}
let pairingScanner=null,pairingScanGeneration=0,pairingFocus=null;
function getPairingScanner(){return pairingScanner||(pairingScanner=AsterDeskSidebar.createPairingScanner())}
function pairingRelayHash(value){const url=new URL(value,location.origin);if(url.origin!==location.origin)throw new Error('配对链接与当前桌面地址不同，请使用当前桌面生成的链接');const hash=new URLSearchParams(url.hash.slice(1));if(!hash.get('pair')||!hash.get('pk'))throw new Error('请粘贴完整的公网配对链接');return url.hash}
function stopPairingScan(){pairingScanGeneration++;pairingScanner?.stop();$('#pairVideo').hidden=true;$('#pairStopScan').hidden=true}
function openPairingDialog(){
 closeChatSheet();pairingFocus=document.activeElement;
 const dialog=$('#pair');if(!dialog.open)dialog.showModal();
 const camera=getPairingScanner().supportsCamera();$('#pairLiveScan').hidden=!camera;
 $('#pairScanHelp').textContent=camera?'可实时扫描，也可拍照或选择二维码图片；图片仅在本机识别。':'当前页面不能使用网页实时相机；可拍照识码或从相册选择二维码，图片不会上传。';
}
function closePairingDialog(){stopPairingScan();$('#token').value='';$('#pair').close()}
function acceptPairingScan(value){
 if(TRANSPORT_MODE==='relay')pairingRelayHash(value);else pairingTokenFromInput(value);
 stopPairingScan();$('#token').value=value;setPairMessage('二维码已识别，点击“连接桌面”完成配对。','success');$('#pairBtn').focus();
}
async function scanPairingFile(file){
 if(!file||pairingBusy)return;stopPairingScan();const generation=pairingScanGeneration;setPairMessage('正在本机识别二维码…');
 try{const value=await getPairingScanner().readFile(file);if(generation===pairingScanGeneration&&$('#pair').open)acceptPairingScan(value)}
 catch(error){if(generation===pairingScanGeneration)setPairMessage(error instanceof Error?error.message:String(error),'error')}
}
async function startPairingCamera(){
 if(pairingBusy)return;stopPairingScan();const generation=pairingScanGeneration;$('#pairVideo').hidden=false;$('#pairStopScan').hidden=false;setPairMessage('请将桌面上的二维码放入取景框。');
 const failed=error=>{if(generation!==pairingScanGeneration)return;stopPairingScan();setPairMessage((error instanceof Error?error.message:String(error))+'；也可以拍照或从相册识别。','error')};
 try{await getPairingScanner().start($('#pairVideo'),value=>{if(generation!==pairingScanGeneration)return;try{acceptPairingScan(value)}catch(error){failed(error)}},failed)}catch(error){failed(error)}
}
function bindPairingDialog(){
 $('#pairBtn').onclick=()=>{try{void pairFromToken(TRANSPORT_MODE==='relay'?$('#token').value.trim():pairingTokenFromInput($('#token').value))}catch(error){setPairMessage(error instanceof Error?error.message:String(error),'error')}};
 $('#closePair').onclick=closePairingDialog;$('#pairLiveScan').onclick=()=>void startPairingCamera();$('#pairStopScan').onclick=stopPairingScan;
 $('#pairPhoto').onclick=()=>$('#pairPhotoInput').click();$('#pairImage').onclick=()=>$('#pairImageInput').click();
 for(const id of ['pairPhotoInput','pairImageInput'])$('#'+id).onchange=event=>{const file=event.target.files?.[0];event.target.value='';void scanPairingFile(file)};
 $('#pairReconnect').onclick=()=>{if(pairingBusy)return;pairingBusy=true;stopPairingScan();const button=$('#pairReconnect');button.disabled=true;setPairMessage('正在恢复连接…');void resumeMobileConnection('manual').then(()=>{if(connectionReady){closePairingDialog();showToast('桌面已连接')}}).catch(error=>setPairMessage(error.message,'error')).finally(()=>{pairingBusy=false;button.disabled=false})};
 $('#pair').addEventListener('close',()=>{if($('#pair').open)return;stopPairingScan();$('#token').value='';pairingFocus?.focus?.()});
 $('#pair').addEventListener('cancel',stopPairingScan);
 $('#pair').addEventListener('click',event=>{if(event.target!==$('#pair'))return;const r=event.target.getBoundingClientRect();if(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom)closePairingDialog()});
 window.addEventListener('pagehide',stopPairingScan);document.addEventListener('visibilitychange',()=>{if(document.hidden)stopPairingScan()});
}
let sidebarRefreshBusy=false;
setInterval(()=>{if(sidebarRefreshBusy||document.hidden||currentView!=='list'||!connectionReady||!ws||ws.readyState!==WebSocket.OPEN)return;sidebarRefreshBusy=true;void refresh().catch(()=>{}).finally(()=>{sidebarRefreshBusy=false})},2000);
setInterval(()=>{if(connectionReady){void reconcileSelectedSession();void keepaliveMobileConnection()}},5000);
function pauseMobileConnection(offline=false){
 clearConnectionRetry();connectionControl.cancel?.();
 if(offline&&ws){const socket=ws;detachMobileSocket(socket);socket.close()}
 if(!connectionReady)setConnectionState('paused');
}
document.addEventListener('visibilitychange',()=>{if(document.hidden)pauseMobileConnection();else void resumeMobileConnection('visible').catch(()=>{})});
window.addEventListener('pagehide',()=>pauseMobileConnection());
window.addEventListener('pageshow',()=>void resumeMobileConnection('pageshow').catch(()=>{}));
window.addEventListener('offline',()=>pauseMobileConnection(true));
window.addEventListener('online',()=>void resumeMobileConnection('online').catch(()=>{}));
$('#refresh').onclick=()=>void refresh().then(()=>showToast('会话已刷新')).catch(error=>showToast(error.message));
$('#openSessions').onclick=()=>setView(chatOrigin);$('#closeSessions').onclick=()=>setDrawer(false);$('#drawerScrim').onclick=()=>setDrawer(false);
$('#openMobileSettings').onclick=()=>setMobileSettingsOpen(true);$('#closeMobileSettings').onclick=()=>setMobileSettingsOpen(false);$('#themeToggle').onclick=()=>updateMobilePreference('theme',mobilePreferences.theme==='light'?'dark':'light');document.querySelectorAll('[data-mobile-pref]').forEach(button=>{button.onclick=()=>updateMobilePreference(button.dataset.mobilePref,button.dataset.value)});$('#expandToolsSetting').onclick=()=>updateMobilePreference('expandTools',!mobilePreferences.expandTools);renderMobilePreferences();
$('#copySelection').onclick=()=>void copySelectedMessageText();$('#sideAskSelection').onclick=()=>openSideAskPanel(true);$('#headerSideAsk').onclick=openSideAskHistory;$('#closeSideAsk').onclick=closeSideAskPanel;$('#cancelSideAsk').onclick=closeSideAskPanel;$('#sideAskBackdrop').onclick=closeSideAskPanel;$('#submitSideAsk').onclick=()=>void submitSideAskBranch();$('#selectionToolbar').addEventListener('pointerdown',event=>event.preventDefault());$('#chat').addEventListener('pointerup',scheduleSelectionToolbar);document.addEventListener('selectionchange',scheduleSelectionToolbar);window.addEventListener('scroll',()=>hideSelectionToolbar(),{passive:true});$('#sideAskQuestion').addEventListener('keydown',event=>{if((event.ctrlKey||event.metaKey)&&event.key==='Enter'){event.preventDefault();void submitSideAskBranch()}});document.addEventListener('keydown',event=>{if(event.key==='Escape'&&!$('#sideAskOverlay').hidden)closeSideAskPanel()});
function showNewSessionForm(){setDrawer(true);$('#newSessionForm').hidden=false;requestAnimationFrame(()=>$('#newSessionTitle').focus())}
$('#newSessionButton').onclick=showNewSessionForm;$('#headerNewSession').onclick=()=>void clearSelectedSession();$('#cancelNewSession').onclick=()=>{$('#newSessionForm').hidden=true};$('#newSessionForm').onsubmit=event=>{event.preventDefault();void createSession()};
$('#send').onclick=async()=>{
  const value=$('#prompt').value.trim();const attachments=[...pendingAttachments];
  if(value.startsWith('/')&&handleSlashSubmission(value))return;
  if(turnState.active&&!value&&!attachments.length){
    if(!activeTurnId)return showToast('当前没有运行中的任务');
    try{await call('turn/interrupt',{turnId:activeTurnId});showToast('已请求停止')}catch(error){showToast(error instanceof Error?error.message:String(error))}
    return
  }
  await sendComposerSubmission(value,attachments,true);
};
async function sendComposerSubmission(value,attachments,clearDraft=true){
  if(!value&&!attachments.length)return false;
  if(creatingConversation)return false;
  const optimistic=normalizeMessage({id:mobileUuid(),role:'user',content:value,attachments:attachments.map(item=>({id:item.id,name:item.name,kind:item.mimeType?.startsWith('image/')?'image':'file'})),createdAt:new Date().toISOString(),status:'complete'});
  if(!currentSession&&!await prepareConversation(value,optimistic))return false;
  const wasActive=turnState.active,sessionId=currentSession,selection=sessionSelection;
  const isCurrent=()=>currentSession===sessionId&&sessionSelection===selection;
  const submission={key:'mobile-'+optimistic.id,messageId:optimistic.id,sessionId,value,attachments,accepted:false,restored:false,restoredVersion:0};submittedPrompts.set(submission.key,submission);
  while(submittedPrompts.size>64)submittedPrompts.delete(submittedPrompts.keys().next().value);
  if(!wasActive)beginSubmittedReading(optimistic.id);else optimistic.status='queued';
  upsertMessage(optimistic);
  if(clearDraft){applyDraft('');saveDraft(sessionId,'');pendingAttachments=[];renderPendingAttachments()}
  const admission=call('turn/start',{sessionId,idempotencyKey:submission.key,admission:'queue',input:{text:value,messageId:optimistic.id,...(attachments.length?{attachments:attachments.map(item=>({id:item.id}))}:{})},context:{requestId:submission.key}});
  queuePreviews.submit(submission,wasActive);
  if(!wasActive)startTimer(serverNow());else renderTranscript();
  try{
    const result=await admission;
    queuePreviews.accept(sessionId,result.turn,submission.key);
    submission.accepted=true;submittedPrompts.delete(submission.key);
    if(!isCurrent())return true;
    const turn=result.turn||{};optimistic.turnId=turn.id;optimistic.status=turn.status==='queued'?'queued':'complete';upsertMessage({...optimistic});
    if(turn.status==='queued'){
      if(!wasActive)resetSubmittedReading();
      updateQueuedTurn(turn);
      if(!wasActive&&!activeTurnId){turnState={active:false,startedAt:0,endedAt:0,visibleEndedAt:0,status:'',activity:''};clearInterval(timerHandle)}
    }else activeTurnId=turn.id||activeTurnId;
    renderTranscript();
    return true;
  }catch(error){
    if(submission.accepted)return true;
    submission.failed=true;
    if(['AGENT_BUSY','INVALID_ARGUMENT','IDEMPOTENCY_CONFLICT','PAYLOAD_TOO_LARGE','FORBIDDEN','NOT_FOUND'].includes(error?.code))queuePreviews.remove(sessionId,null,submission.key);
    if(clearDraft&&!loadDraft(sessionId)&&(!isCurrent()||!$('#prompt').value)){
      saveDraft(sessionId,value);submission.restored=true;submission.restoredVersion=draftVersions.get(sessionId);
      if(currentSession===sessionId){applyDraft(value);pendingAttachments=[...attachments,...pendingAttachments];renderPendingAttachments()}
    }
    if(!isCurrent())return false;
    if(!wasActive)resetSubmittedReading();
    optimistic.status='error';upsertMessage({...optimistic});if(!wasActive)finishTimer('发送失败',serverNow());else renderTranscript();
    showToast(error instanceof Error?error.message:String(error));
    return false;
  }
}
$('#attach').onclick=()=>$('#attachmentInput').click();$('#attachmentInput').onchange=event=>void uploadFiles(event.target.files||[]);
$('#permissionTrigger').onclick=event=>{event.stopPropagation();toggleControlMenu($('#permissionMenu'),$('#permissionTrigger'))};
$('#modelThinkingTrigger').onclick=event=>{event.stopPropagation();const menu=$('#modelThinkingMenu');if(menu.hidden){modelMenuProviderId=null;modelMenuPage='root';renderComposerControls()}toggleControlMenu(menu,$('#modelThinkingTrigger'))};
$('#enhance').onclick=async()=>{const prompt=$('#prompt');const draft=prompt.value.trim();if(!draft)return showToast('请先输入要增强的内容');const button=$('#enhance');button.disabled=true;button.classList.add('is-busy');button.setAttribute('aria-label','正在增强提示词');try{const result=await call('prompt/enhance',{sessionId:currentSession,draft,providerId:currentSessionMeta?.providerId,modelId:currentSessionMeta?.modelId,thinkingLevel:currentSessionMeta?.thinkingLevel});prompt.value=result.enhancedDraft||draft;prompt.style.height='auto';prompt.style.height=Math.min(prompt.scrollHeight,126)+'px';renderSubmitControl();showToast('提示词已增强')}catch(error){showToast(error instanceof Error?error.message:String(error))}finally{button.classList.remove('is-busy');button.setAttribute('aria-label','增强提示词');button.disabled=!currentSessionMeta||turnState.active}};
${mobileComposerCommandsScript}
${companionPredictionScript}
document.addEventListener('click',event=>{if(openSwipeRow&&!event.target.closest('.swipe-row'))closeSwipeRow();if(!event.target.closest('.menu-control'))closeControlMenus();if($('#contextPanel').hidden||$('#contextPanel').contains(event.target)||$('#context').contains(event.target))return;$('#contextPanel').hidden=true});
$('#prompt').addEventListener('input',event=>{event.target.style.height='auto';event.target.style.height=Math.min(event.target.scrollHeight,126)+'px';saveDraft(currentSession,event.target.value);renderSubmitControl();syncComposerInset()});
$('#prompt').addEventListener('keydown',event=>{if(event.key==='Enter'&&(event.ctrlKey||event.metaKey)){event.preventDefault();$('#send').click()}});
interactionTimer=setInterval(tickInteractions,1000);if(globalThis.ResizeObserver){new ResizeObserver(syncComposerInset).observe($('#composer'));new ResizeObserver(()=>scrollIfPinned(followTranscriptBottom)).observe($('#chat'))}
document.addEventListener('visibilitychange',restoreComposerInset);
window.addEventListener('pageshow',restoreComposerInset);
window.addEventListener('pagehide',()=>clearTimeout(composerSettleTimer));
window.addEventListener('focus',restoreComposerInset);
$('#prompt').addEventListener('focus',restoreComposerInset);
$('#prompt').addEventListener('blur',restoreComposerInset);
window.addEventListener('resize',syncComposerInset);
window.visualViewport?.addEventListener('resize',syncComposerInset);
window.visualViewport?.addEventListener('scroll',syncComposerInset);
async function restoreDesktopConnection(){
 const queryToken=TRANSPORT_MODE==='lan'?new URLSearchParams(location.search).get('pair')?.trim():'';
 if(queryToken)$('#token').value=queryToken;
 try{
  if(TRANSPORT_MODE==='relay')await claimRelayFromHash();
  await connect();
  if(TRANSPORT_MODE==='lan'&&(queryToken||new URLSearchParams(location.search).has('handoff'))){finishLanBootstrap();$('#token').value=''}
 }catch(error){
  // A camera-opened browser may not retain the GET response's device cookie.
  // Re-exchange the explicit invitation once only on confirmed auth failure;
  // transient handshake/network timeouts must not mint duplicate devices or pop pairing.
  if(queryToken&&error?.code==='DEVICE_AUTH_REQUIRED'){if(await pairFromToken(queryToken))return;setView('settings');openPairingDialog()}
  else setPairMessage('连接失败：'+error.message,'error');
  renderDisconnectedHome()
 }
}
/* ---------- 三屏视图（列表 / 会话 / 设置） ---------- */
const VIEW_NAMES=new Set(['list','assistant','chat','settings']);
let currentView='list';
/* 头像底色由会话 id 稳定派生：同一会话永远同色，不随排序或改名变化。 */
function toneOf(id){let hash=0x811c9dc5;for(let index=0;index<id.length;index+=1){hash^=id.charCodeAt(index);hash=Math.imul(hash,0x01000193)}return (hash>>>0)%6}
function timeLabel(value){const date=new Date(value);if(Number.isNaN(date.getTime()))return '';const now=new Date();
  const startOf=day=>{const copy=new Date(day);copy.setHours(0,0,0,0);return copy.getTime()};
  const days=Math.round((startOf(now)-startOf(date))/86400000);
  if(days<=0)return String(date.getHours()).padStart(2,'0')+':'+String(date.getMinutes()).padStart(2,'0');
  if(days===1)return '昨天';if(days<7)return '周'+'日一二三四五六'[date.getDay()];
  if(date.getFullYear()===now.getFullYear())return (date.getMonth()+1)+'月'+date.getDate()+'日';
  return date.getFullYear()+'年'+(date.getMonth()+1)+'月'}
function sessionMetaLine(session){
  if(session.personalAssistant)return '个人助手 · '+statusLabel(session.status||'idle');
  const activity=AsterDeskSidebar.sessionActivityPreview(session.activity);if(activity)return activity;
  const project=session.projectId?projectLabelFor(session):'';
  const state=statusLabel(session.status||'idle');
  return project?project+' · '+state:state}
/* 列表仍由共享 React 侧栏渲染，这里只补数据属性，再交给 CSS 排成 Telegram 行。 */
function decorateSessionRows(){
  const byId=new Map(sessions.map(session=>[session.id,session]));
  let pending=0;
  for(const row of document.querySelectorAll('#sessions [data-sidebar-session-row]')){
    const id=row.dataset.sidebarSessionRow||'';
    const session=byId.get(id);
    const title=(row.querySelector('.thread-item-title-label')?.textContent||session?.title||'未命名会话').trim();
    row.dataset.avatar=Array.from(title)[0]||'会';
    row.dataset.tone=String(toneOf(id||title));
    row.dataset.time=session?timeLabel(session.listOrderAt||session.lastTurnStartedAt||session.updatedAt):'';
    row.dataset.state=session?(session.status||'idle'):'idle';
    if(session&&(session.status==='waiting_approval'||session.status==='waiting_input'))pending+=1;
    const main=row.querySelector('.thread-item-main');
    if(main)main.dataset.meta=session?sessionMetaLine(session):'';
    if(!row.open)row.classList.remove('open');
    // Selected-state plate: a real element, because both pseudo-elements are taken by
    // the avatar and the timestamp. Inserted once and reused across re-renders.
    if(!row.querySelector(':scope > .row-plate')){
      const plate=document.createElement('span');
      plate.className='row-plate';
      plate.setAttribute('aria-hidden','true');
      row.prepend(plate);
    }
  }
  const count=$('#listCount');
  if(count)count.textContent=messageListSessions().length+' 个会话'+(pending?' · '+pending+' 待确认':'');
  const search=$('#sessions .remote-sidebar-list>input[type="search"]');
  if(search&&search.getAttribute('placeholder')!=='搜索会话')search.setAttribute('placeholder','搜索会话');
  bindListSwipe()}
/* 左滑删除：复用共享侧栏已有的 .mobile-row-delete 按钮，手势在这里实现。 */
function bindListSwipe(){
  const width=76;
  for(const row of document.querySelectorAll('#sessions .thread-item')){
    if(row.dataset.swipeBound==='1')continue;
    row.dataset.swipeBound='1';
    let pointerId=null,startX=0,startY=0,base=0,dragging=false,suppress=false;
    const shift=value=>row.style.setProperty('--shift',value+'px');
    row.addEventListener('pointerdown',event=>{
      if(event.pointerType==='mouse'&&event.button!==0)return;
      pointerId=event.pointerId;startX=event.clientX;startY=event.clientY;dragging=false;suppress=false;
      base=row.classList.contains('open')?-width:0});
    row.addEventListener('pointermove',event=>{
      if(event.pointerId!==pointerId)return;
      const dx=event.clientX-startX,dy=event.clientY-startY;
      if(!dragging){
        if(Math.abs(dx)<10&&Math.abs(dy)<10)return;
        if(Math.abs(dy)>=Math.abs(dx)){pointerId=null;return}
        dragging=true;row.classList.add('dragging');
        /* 只在确认是横向拖动后才捕获指针，否则 pointerup 会被行截走，
           内层会话按钮永远收不到 click，整行就点不进去。 */
        row.setPointerCapture?.(pointerId);
        if(openSwipeRow&&openSwipeRow!==row)closeSwipeRow()}
      shift(Math.max(-width,Math.min(0,base+dx)))});
    const finish=event=>{
      if(event.pointerId!==pointerId)return;
      row.classList.remove('dragging');row.style.removeProperty('--shift');
      const dx=event.clientX-startX;
      if(dragging){
        suppress=true;setTimeout(()=>{suppress=false},0);
        if(base+dx<-width/2){row.classList.add('open');openSwipeRow=row}else closeSwipeRow(row)}
      pointerId=null};
    row.addEventListener('pointerup',finish);row.addEventListener('pointercancel',finish);
    row.addEventListener('click',event=>{
      if(suppress){event.preventDefault();event.stopImmediatePropagation();return}
      if(!row.classList.contains('open'))return;
      event.preventDefault();event.stopImmediatePropagation();closeSwipeRow(row)},true)}}
/* 会话页头部的状态行：运行中 / 等待确认 / 失败都只用一个点 + 短语。 */
/** Mirror the desktop docked composer hint unless a personal assistant owns the session. */
function syncComposerPlaceholder(){
  const prompt=$('#prompt');
  if(prompt)prompt.setAttribute('placeholder',currentSessionMeta?.personalAssistant?'发送消息':'输入 / 使用命令 · @ 引用文件')}
function syncHeaderState(){
  $('#composer').classList.toggle('model-input',currentSessionMeta?.personalAssistant!==true);
  syncComposerPlaceholder();
  const tasksButton=$('#assistantTasks');if(tasksButton)tasksButton.hidden=!currentSessionMeta?.personalAssistant;
  const node=$('#headerState'),text=$('#headerStateText');
  if(!node||!text)return;
  let label='',kind='idle',live=false;
  if(turnState.active){label=turnState.status||'正在工作';kind='running';live=true}
  else if(currentSessionMeta&&currentSessionMeta.status==='error'){label='执行失败';kind='error'}
  else if(currentSessionMeta&&['waiting_approval','waiting_input'].includes(currentSessionMeta.status)){
    label='等待确认';kind='waiting';live=true}
  else if(currentSessionMeta&&currentSessionMeta.status==='running'){label='运行中';kind='running';live=true}
  node.hidden=!label;node.dataset.kind=kind;text.textContent=label;
  if(currentSessionMeta?.personalAssistant){
    const pending=pendingInteractions.find(item=>isCurrentInteraction(item)&&!isInteractionExpired(item));
    if(pending){
      node.hidden=false;node.dataset.kind='waiting';
      text.textContent=pending.type==='approval'?'等待审批':'等待输入';
    }else if(live&&kind==='running')text.textContent='处理中';
    return;
  }
  if(live&&turnState.active&&turnState.startedAt){
    const startedAt=turnState.activity==='compaction'?turnState.compactionStartedAt||turnState.startedAt:turnState.startedAt;
    const seconds=AsterDeskSidebar.elapsedSeconds(AsterDeskSidebar.getTranscriptClock()-startedAt);
    text.textContent=label+' · '+String(Math.floor(seconds/60)).padStart(2,'0')+':'+String(seconds%60).padStart(2,'0')}}
function syncSettingsMeta(){
  const host=$('#settingsHost'),origin=$('#settingsOrigin'),state=$('#settingsState'),transport=$('#settingsTransport');
  if(host)host.textContent=location.host||'桌面端';
  if(origin)origin.textContent=location.origin?location.origin+'/':'--';
  if(transport)transport.textContent=TRANSPORT_MODE==='relay'?'公网中转 · 端到端加密':lanTransportMode==='http'?'局域网直连 · HTTP 流式':'局域网直连 · 同一 Wi-Fi';
  if(state){state.textContent=$('#status').textContent||'已断开';state.classList.toggle('ok',$('#status').classList.contains('connected'))}}
/* 审批模式 / 模型搬进 ··· 弹层，上下文占比保留在输入框工具栏。 */
function mountSheetControls(){
  const slots={permission:'#permissionControl',model:'#modelThinkingControl'};
  for(const [slot,selector] of Object.entries(slots)){
    const node=document.querySelector(selector),target=document.querySelector('[data-slot="'+slot+'"]');
    if(node&&target&&node.parentElement!==target)target.appendChild(node)}}
function chatSheetOpen(){return $('#chatSheet')?.dataset.open==='true'}
function openChatSheet(){
  mountSheetControls();
  const sheet=$('#chatSheet');if(!sheet)return;
  $('#chatSheetTitle').textContent=$('#sessionTitle').textContent||'会话';
  const copyRow=$('#chatSheetCopyLinkRow');
  if(copyRow)copyRow.hidden=!currentSession||currentSessionMeta?.personalAssistant===true;
  sheet.dataset.open='true';$('#chatSheetScrim').dataset.open='true';
  $('#chatMore').setAttribute('aria-expanded','true');
}
function closeChatSheet(){
  const sheet=$('#chatSheet');if(!sheet||sheet.dataset.open!=='true')return;
  sheet.dataset.open='false';$('#chatSheetScrim').dataset.open='false';
  $('#chatMore')?.setAttribute('aria-expanded','false')}
function toggleChatSheet(){chatSheetOpen()?closeChatSheet():openChatSheet()}
let chatOrigin='list',assistantCleanup=null,assistantGeneration=0;
function mountAssistantView(initial='home',preservePage=false){
  const element=$('#mobileAssistant'),generation=++assistantGeneration;
  if(!element)return;
  element.hidden=currentView!=='assistant';
  if(element.hidden){assistantCleanup?.();assistantCleanup=null;return}
  const socket=connectionReady?ws:null;
  const current=()=>socket===ws&&generation===assistantGeneration&&currentView==='assistant';
  assistantCleanup=AsterDeskSidebar.mountAssistant(element,{
    initial:preservePage?undefined:initial,models,settings:()=>setView('settings'),
    api:socket?{
      snapshot:()=>rpc(socket,'assistant/snapshot'),
      settings:()=>rpc(socket,'assistant/snapshot',{settings:true}),
      profile:(offset,versionId)=>rpc(socket,'assistant/profile',{offset,...(versionId?{versionId}:{})}),
      command:input=>rpc(socket,'assistant/command',input)
    }:null,
    navigate:async id=>{
      if(!current())return;
      const session=sessions.find(item=>item.id===id)||(await rpc(socket,'session/get',{sessionId:id})).session;
      if(current())await selectSession(session,null);
    }
  });
}
function setView(name,section='home'){
  if(!VIEW_NAMES.has(name))name='list';
  const app=$('#app');if(!app)return;
  const previous=currentView;currentView=name;
  syncSessionContext();
  if(name==='chat'&&previous!=='chat')chatOrigin=previous==='assistant'?'assistant':'list';
  $('#openSessions')?.setAttribute('aria-label',chatOrigin==='assistant'?'返回助手':'返回会话列表');
  if(previous!==name&&name!=='chat')document.activeElement?.blur();
  if($('#tabbar'))$('#tabbar').inert=name==='chat';
  globalThis.__asterdeskMobileDiagnostics?.record('view-change',{previousView:previous,view:name,sessionId:currentSession,turnId:activeTurnId,startedAt:turnState.startedAt});
  app.dataset.view=name;document.body.dataset.view=name;
  /* 兼容锚点：drawer-open 与「正在看列表」等价。 */
  app.classList.toggle('drawer-open',name==='list');
  const main=$('#drawerMain'),settings=$('#mobileSettings');
  if(main)main.hidden=name!=='list';
  if(name==='assistant'||previous==='assistant')mountAssistantView(section);
  if(settings)settings.hidden=name!=='settings';
  for(const tab of document.querySelectorAll('#tabbar .tab'))tab.setAttribute('aria-selected',String(tab.dataset.goto===name));
  if(name!=='chat')closeChatSheet();
  closeSwipeRow();
  if(name==='settings'){renderMobilePreferences();syncSettingsMeta()}
  if(name==='list'){
    if(connectionReady&&renderedListSelection!==currentSession)renderProjects();
    else decorateSessionRows();
  }
  if(name==='chat')syncComposerInset()
  syncHeaderState();
  if(previous!==name)document.dispatchEvent(new Event('asterdesk:viewchange'))}
/* Mobile navigation and conversation controls. */
const TAB_MSG_ICON='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 2C4.8 2 1 5.3 1 9.5c0 2.3 1.2 4.4 3.1 5.8L3 19l4.5-2.2 2 .2C14.2 17 18 13.7 18 9.5S14.2 2 9.5 2Z"/><path d="M19 6.6a9 9 0 0 1-8.4 12c1.3.9 3 1.4 4.9 1.4l2-.2 4.5 2.1-1.1-3.7a7.2 7.2 0 0 0-1.9-11.6Z"/></svg>';
const TAB_ASSISTANT_ICON='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 2c1.8 7.1 3.8 9.1 10 11-6.2 1.9-8.2 3.9-10 10C8.2 16.9 6.2 14.9 0 13 6.2 11.1 8.2 9.1 10 2ZM19 0q1 4 5 5-4 1-5 5-1-4-5-5 4-1 5-5Z"/></svg>';
const TAB_SET_ICON='<svg viewBox="0 0 24 24" aria-hidden="true"><path fill-rule="evenodd" d="m9 1-.6 2.5-2 .9-2.3-1.1L1 8l1.9 1.8v4.4L1 16l3.1 4.7 2.3-1.1 2 .9L9 23h6l.6-2.5 2-.9 2.3 1.1L23 16l-1.9-1.8V9.8L23 8l-3.1-4.7-2.3 1.1-2-.9L15 1ZM16.5 12a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0Z"/></svg>';
const COMPOSE_ICON='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13.5 5H6.8A2.8 2.8 0 004 7.8v9.4A2.8 2.8 0 006.8 20h9.4a2.8 2.8 0 002.8-2.8v-6.7"/><path d="M10 14l.5-3 7.7-7.7a1.4 1.4 0 012 2L12.5 13l-2.5 1z"/></svg>';
function injectMobileChrome(){
  const app=$('#app'),drawer=$('#drawerMain');
  if(!app||!drawer||$('#tabbar'))return;
  const head=document.createElement('div');head.className='list-head';
  head.innerHTML='<div class="list-copy"><h2 class="list-title">消息</h2><p class="list-sub" id="listCount">正在载入…</p></div><div class="list-actions"><button id="listNewSession" class="icon-btn" type="button" aria-label="新建会话">'+COMPOSE_ICON+'</button></div>';
  drawer.insertBefore(head,drawer.firstChild);
  syncComposerPlaceholder();
  const heading=document.querySelector('.conversation-heading');
  if(heading&&!$('#headerState')){
    const state=document.createElement('span');state.id='headerState';state.dataset.kind='idle';state.hidden=true;
    state.innerHTML='<i></i><span id="headerStateText"></span>';heading.appendChild(state)}
  const chatHead=document.querySelector('.conversation-head');
  if(chatHead&&!$('#chatMore')){
    const back=$('#openSessions');
    if(back){back.setAttribute('aria-label','返回会话列表');const path=back.querySelector('path');if(path)path.setAttribute('d','M15 5l-7 7 7 7')}
    const more=document.createElement('button');more.id='chatMore';more.type='button';more.className='icon-button';
    more.setAttribute('aria-label','会话选项');more.setAttribute('aria-haspopup','dialog');more.setAttribute('aria-expanded','false');
    more.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>';
    const tasks=document.createElement('button');tasks.type='button';tasks.id='assistantTasks';tasks.hidden=true;
    tasks.setAttribute('aria-label','任务与汇报');tasks.onclick=()=>setView('assistant','tasks');
    tasks.innerHTML='<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5H5v16h14V5h-4M9 3h6v4H9zM8 12l1 1 2-2m2 1h3M8 17l1 1 2-2m2 1h3"/></svg>';
    chatHead.append(tasks,more)}
  const settings=$('#mobileSettings');
  if(settings&&!$('#settingsHost')){
    const extra=document.createElement('div');
    extra.innerHTML='<div class="group-label">连接</div><div class="mobile-settings-group"><div class="mobile-setting-row"><div class="mobile-setting-copy"><strong>桌面端</strong><span id="settingsHost">--</span></div><span class="settings-kv" id="settingsState">已断开</span></div><div class="mobile-setting-row"><div class="mobile-setting-copy"><strong>固定访问地址</strong><span id="settingsOrigin">--</span></div><button id="settingsCopyOrigin" class="settings-copy-btn" type="button">复制</button></div><div class="mobile-setting-row"><div class="mobile-setting-copy"><strong>连接方式</strong><span id="settingsTransport">--</span></div></div>'
      +'<button id="settingsPair" class="mobile-setting-row pair-setting" type="button"><span class="mobile-setting-copy"><strong>配对桌面</strong><span>${pairingEntryHint}</span></span><span aria-hidden="true">›</span></button></div>'
      +'<div class="mobile-setting-row" id="settingsRecovery"><div class="mobile-setting-copy"><span id="settingsConnectionHint" role="status" aria-live="polite">将自动重试。请检查桌面是否开启、设备是否同网，以及桌面连接地址是否变化。</span></div><button class="secondary" id="settingsRetry" type="button">重试连接</button></div>'
      +'<div class="group-label">外观</div><div class="mobile-settings-group"><div class="mobile-setting-row"><div class="mobile-setting-copy"><strong>主题</strong><span>仅影响当前浏览器。</span></div><select id="settingsTheme" aria-label="主题"><option value="light">浅色</option><option value="dark">深色</option><option value="desktop">跟随桌面</option><option value="aurora">彩虹极光</option><option value="winter">Winter Glass</option></select></div></div>';
    settings.appendChild(extra)}
  const nav=document.createElement('nav');nav.id='tabbar';
  nav.innerHTML='<span class="tab-indicator" aria-hidden="true"></span><button class="tab" type="button" aria-selected="true" data-goto="list">'+TAB_MSG_ICON+'<span class="tab-label">消息</span></button><button class="tab" type="button" aria-selected="false" data-goto="assistant">'+TAB_ASSISTANT_ICON+'<span class="tab-label">助手</span></button><button class="tab" type="button" aria-selected="false" data-goto="settings">'+TAB_SET_ICON+'<span class="tab-label">设置</span></button>';
  nav.setAttribute('role','tablist');nav.setAttribute('aria-label','主导航');
  for(const button of nav.querySelectorAll('button'))button.setAttribute('role','tab');
  app.appendChild(nav);
  const syncNavInset=()=>document.documentElement.style.setProperty('--mobile-tab-height',nav.offsetHeight+'px');
  syncNavInset();
  if(globalThis.ResizeObserver)new ResizeObserver(syncNavInset).observe(nav);
  window.addEventListener('resize',syncNavInset);
  const scrim=document.createElement('button');scrim.type='button';scrim.id='chatSheetScrim';scrim.className='sheet-scrim';
  scrim.dataset.open='false';scrim.setAttribute('aria-label','关闭会话选项');
  const sheet=document.createElement('div');sheet.id='chatSheet';sheet.className='sheet';sheet.dataset.open='false';
  sheet.setAttribute('role','dialog');sheet.setAttribute('aria-label','会话选项');
  sheet.innerHTML='<div class="sheet-panel"><div class="sheet-grip"><i></i></div><div class="sheet-title" id="chatSheetTitle"></div>'
    +'<div class="sheet-row"><div class="label"><b>审批模式</b><small>改完立刻对当前会话生效</small></div><div class="sheet-slot" data-slot="permission"></div></div>'
    +'<div class="sheet-row"><div class="label"><b>模型</b><small>仅影响当前会话的后续输出</small></div><div class="sheet-slot" data-slot="model"></div></div>'
    +'<div class="sheet-row" id="chatSheetCopyLinkRow"><div class="label"><b>复制会话链接</b><small>粘贴到其他对话即可引用当前会话</small></div><div class="sheet-slot"><button type="button" id="chatSheetCopyLink" class="settings-copy-btn">复制</button></div></div>'
    +'</div><div class="sheet-cancel"><button type="button" id="chatSheetCancel">取消</button></div>';
  app.append(scrim,sheet);
  mountSheetControls()}
function syncThemeSwitch(){const node=$('#settingsTheme');if(node)node.value=mobilePreferences.theme}
function bindMobileChrome(){
  const more=$('#chatMore');if(more)more.onclick=toggleChatSheet;
  $('#assistantModel').onclick=()=>{$('#prompt').blur();openChatSheet()};
  const scrim=$('#chatSheetScrim');if(scrim)scrim.onclick=closeChatSheet;
  const cancel=$('#chatSheetCancel');if(cancel)cancel.onclick=closeChatSheet;
  const copyLink=$('#chatSheetCopyLink');if(copyLink)copyLink.onclick=async()=>{
    if(!currentSession)return;
    let value='';
    try{value=formatSessionLink(currentSession,currentSessionMeta?.title||$('#sessionTitle')?.textContent||currentSession)}catch{return showToast('无法生成会话链接')}
    let copied=false;
    try{if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(value);copied=true}}catch{}
    if(!copied)copied=copyTextFallback(value);
    closeChatSheet();
    showToast(copied?'已复制会话链接':'复制失败');
  };
  const compose=$('#listNewSession');if(compose)compose.onclick=()=>void clearSelectedSession();
  const pair=$('#settingsPair');if(pair)pair.onclick=openPairingDialog;
  const copyOrigin=$('#settingsCopyOrigin');if(copyOrigin)copyOrigin.onclick=async()=>{const value=location.origin?location.origin+'/':'';if(!value)return;let copied=false;try{if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(value);copied=true}}catch{}if(!copied)copied=copyTextFallback(value);showToast(copied?'已复制固定访问地址':'复制失败')};
  const retry=$('#settingsRetry');if(retry)retry.onclick=()=>void resumeMobileConnection('manual').catch(error=>showToast(error.message));

  const theme=$('#settingsTheme');if(theme)theme.onchange=()=>updateMobilePreference('theme',theme.value);
  for(const tab of document.querySelectorAll('#tabbar .tab'))tab.onclick=()=>{
    const name=tab.dataset.goto||'list';
    tab.classList.remove('pressed');void tab.offsetWidth;tab.classList.add('pressed');
    if(name!==currentView)setView(name)};
  document.addEventListener('keydown',event=>{if(event.key==='Escape')closeChatSheet()})}
${sessionContextScript}
connectionControl.onConnectionChange=syncSessionContext;
injectMobileChrome();
bindMobileChrome();
syncThemeSwitch();
connectionControl.onIdentity=queuePreviews.identify;
bindPairingDialog();setView('list');renderDisconnectedHome();void restoreDesktopConnection();
setInterval(updateElapsed,1000);

</script>
</body>
</html>`;
}
