"use strict";
const $ = id => document.getElementById(id);
let locale = "zh-CN", hostLocale = navigator.language || "en", language = "zh-CN";
try { language = window.localStorage?.getItem("slipwing-native.language") || "zh-CN"; } catch {}
if (!["zh-CN", "en", "auto"].includes(language)) language = "zh-CN";
let lastState = null, current = null, actionBusy = false, polling = false;
let sequence = 0, renderedSequence = 0, disposed = false;
const t = (en, zh) => locale.startsWith("zh") ? zh : en;
const bridge = () => window.pluginBridge;
function labels() {
  document.documentElement.lang = locale;
  $("heading").textContent = t("Operation approval", "操作授权");
  $("intro").textContent = t("Background needs no input approval. Permission below is for this request only.", "后台操作无需键鼠授权；以下权限仅限本次请求。");
  $("language-label").textContent = t("Language", "语言");
  $("language").value = language;
  $("permissionTitle").textContent = t("Confirm operation", "确认本次操作");
  $("permissionNote").textContent = current?.inputRequired
    ? t("May focus the app and use your mouse or keyboard. Avoid input while running.", "可能置前窗口并使用真实鼠标或键盘，执行时请勿操作。")
    : t("This can send, delete or perform another final action. Check the target and content before approving.", "这可能发送、删除或执行其他最终操作；请先核对目标与内容。");
  $("input").textContent = current?.inputGranted ? t("Input confirmed", "键鼠已确认") : t("Allow input once", "允许本次操作");
  $("final").textContent = current?.finalGranted ? t("Final action confirmed", "最终操作已确认") : t("Allow final action once", "允许本次发送／删除等操作");
  $("reject").textContent = t("Reject", "拒绝");
  $("detailsTitle").textContent = t("Script details · model-written description", "脚本详情 · 操作说明由模型填写");
  $("scriptTitle").textContent = t("Script", "脚本");
  $("argsTitle").textContent = t("Arguments", "参数");
  $("statusTitle").textContent = t("Status", "运行状态");
  $("start").textContent = t("Start", "启动");
  $("stop").textContent = t("Stop", "停止");
  $("refresh").textContent = t("Refresh", "刷新");
  $("help").textContent = t("Approval continues this call. Reject cancels approval; Stop cancels running work. Closing attempts to cancel; requests also expire.", "允许后直接继续，无需回对话确认。拒绝取消授权，停止取消任务；关闭会尝试取消，请求也会到期失效。");
}
function errorMessage(error) {
  $("bridgeError").hidden = false;
  $("bridgeError").textContent = error?.message || String(error);
}
function buttons() {
  $("input").hidden = !current?.inputRequired;
  $("final").hidden = !current?.finalRequired;
  $("input").disabled = actionBusy || !current || current.inputGranted;
  $("final").disabled = actionBusy || !current || current.finalGranted;
  $("reject").disabled = actionBusy || !current;
}
function render(state, seq) {
  if (disposed || seq < renderedSequence) return;
  renderedSequence = seq;
  const previous = current?.id;
  current = state.approval || null;
  lastState = state;
  hostLocale = state.locale || navigator.language || "en";
  locale = language === "auto" ? hostLocale : language;
  labels();
  document.body.dataset.awaiting = String(!!current);
  $("approval").hidden = !current;
  if (current) {
    $("description").textContent = current.description || t("Review the exact script below before allowing this operation.", "本次未提供操作说明，请先展开核对完整脚本。");
    $("requestMeta").textContent = [
      t("Session: ", "会话：") + current.sessionId,
      t("Mode: ", "模式：") + current.mode + " · " + current.browser,
      t("Engine: ", "引擎：") + current.cliPath,
      t("Node: ", "Node：") + (current.nodePath || "node")
    ].join("\n");
    $("script").textContent = current.script;
    $("args").textContent = current.args;
    $("grants").textContent = t("All requested permissions are required.", "全部所需权限确认后才执行。");
    $("countdown").textContent = Math.max(0, Math.ceil((current.expiresAt - Date.now()) / 1000)) + t(" s remaining", " 秒内确认");
    if (previous !== current.id) {
      $("requestDetails").open = !current.description;
      $("approval").scrollIntoView?.({ block: "start" });
      // Never focus Allow: an unrelated Enter press must not grant consent.
      $("reject").focus?.({ preventScroll: true });
    }
  }
  buttons();
  const statuses = {
    AWAITING_APPROVAL: t("Waiting for approval. Nothing executed.", "等待确认，尚未执行。"),
    RUNNING: t("Running. Stop cancels this operation.", "正在执行；可点停止取消。"),
    READY: t("Ready", "待命"), COMPLETED: t("Completed. Check the tool result.", "已完成，请查看工具结果。"),
    APPROVAL_DENIED: t("Rejected. Nothing was executed.", "已拒绝，未执行。"),
    APPROVAL_EXPIRED: t("Approval expired. Nothing was executed.", "授权已过期，未执行。"),
    APPROVAL_CHANGED: t("Configuration changed. Nothing was executed.", "配置已变化，未执行。"),
    TIMEOUT: t("Time budget expired; cancellation finished. Inspect the tool result and current app before resuming.", "已超时，取消流程已结束；请核对工具结果和应用状态后再继续。"),
    NATIVE_ERROR: t("Original Slipwing returned an error. Check the tool result.", "原版 Slipwing 返回错误，请查看工具结果。"),
    STOPPED: t("Stopped. Click Start before another operation.", "已停止，下次操作前请点启动。")
  };
  $("grants").hidden = !current || !(current.inputRequired && current.finalRequired);
  $("status").textContent = current ? statuses.AWAITING_APPROVAL : (state.active && state.lastCode === "AWAITING_APPROVAL" ? statuses.RUNNING : statuses[state.lastCode] || state.last || t("Ready", "待命"));
  $("start").hidden = !state.stopped;
  $("start").disabled = actionBusy || state.active;
  $("stop").disabled = actionBusy || state.stopped;
  $("refresh").disabled = actionBusy;
}
async function poll() {
  if (disposed || polling || actionBusy) return;
  polling = true;
  const seq = ++sequence;
  try {
    if (!bridge()) throw new Error(t("Preview only — open inside AsterDesk.", "当前是预览，请在 AsterDesk 内打开。"));
    render(await bridge().invoke("slipwing.state", {}), seq);
  } catch (error) { if (!disposed && seq >= renderedSequence) errorMessage(error); }
  finally { polling = false; }
}
async function action(channel, payload = {}) {
  if (disposed || actionBusy) return;
  actionBusy = true;
  buttons();
  const seq = ++sequence;
  renderedSequence = seq;
  $("bridgeError").hidden = true;
  try { render(await bridge().invoke(channel, payload), seq); }
  catch (error) { if (!disposed) errorMessage(error); }
  finally { actionBusy = false; buttons(); if (!disposed) await poll(); }
}
$("input").onclick = () => current && action("slipwing.grant", { id: current.id, kind: "input" });
$("final").onclick = () => current && action("slipwing.grant", { id: current.id, kind: "final" });
$("reject").onclick = () => current && action("slipwing.reject", { id: current.id });
$("language").onchange = () => {
  language = $("language").value;
  if (!["zh-CN", "en", "auto"].includes(language)) language = "zh-CN";
  try { window.localStorage?.setItem("slipwing-native.language", language); } catch {}
  locale = language === "auto" ? hostLocale : language;
  if (lastState) render(lastState, renderedSequence); else labels();
};
locale = language === "auto" ? hostLocale : language;
labels();
$("start").onclick = () => action("slipwing.start");
$("stop").onclick = () => action("slipwing.stop");
$("refresh").onclick = () => { $("bridgeError").hidden = true; return poll(); };
const timer = setInterval(poll, 750);
window.addEventListener("pagehide", () => {
  disposed = true;
  clearInterval(timer);
  // Window destruction can interrupt IPC. A bounded server-side expiry remains authoritative.
  if (current && bridge()) bridge().invoke("slipwing.reject", { id: current.id }).catch(() => {});
}, { once: true });
labels();
poll();
