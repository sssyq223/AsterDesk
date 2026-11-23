const $ = (id) => document.getElementById(id);

const applyAppearance = (appearance) => {
  const base = appearance?.base;
  document.documentElement.dataset.base =
    base === "light" || base === "dark"
      ? base
      : window.matchMedia("(prefers-color-scheme: light)").matches
        ? "light"
        : "dark";
};

window.pluginBridge?.on?.("appearance:changed", applyAppearance);
window.pluginBridge?.invoke("app.getAppearance").then(applyAppearance).catch(() => applyAppearance(null));

async function invoke(channel, payload) {
  if (!window.pluginBridge?.invoke) throw new Error("pluginBridge unavailable");
  return window.pluginBridge.invoke(channel, payload || {});
}

// Six phases, no more: every extra shade has to earn a distinct colour in the
// badge, and anything finer belongs in the timeline instead.
const PHASES = {
  stopped: { label: "已停止" },
  starting: { label: "启动中" },
  idle: { label: "待命" },
  acting: { label: "执行中" },
  waiting: { label: "等待中" },
  interrupted: { label: "已中断" },
  error: { label: "出错" },
};

function phaseOf(state) {
  if (state.stoppedByUser || state.interruption) return "interrupted";
  if (state.status === "stopped") return "stopped";
  if (state.status === "starting") return "starting";
  const current = state.activity?.current;
  if (current?.waiting) return "waiting";
  if (current) return "acting";
  if (state.lastError) return "error";
  return "idle";
}

function renderProbe(state) {
  const probe = state.probe || {};
  const install = state.install || {};
  const line = $("probeLine");
  const hint = $("installHint");
  const installBtn = $("install");
  if (probe.installed) {
    line.textContent = probe.version
      ? `已安装 cua-driver ${probe.version} · ${probe.path || probe.mcpCommand || ""}`
      : `已安装 cua-driver · ${probe.path || ""}`;
    hint.hidden = true;
    installBtn.hidden = true;
  } else {
    line.textContent = "未检测到 cua-driver";
    hint.hidden = false;
    hint.textContent = `将运行官方安装脚本（从 ${install.sourceUrl || "https://cua.ai/driver/install.ps1"} 下载）。命令：${install.display || ""}`;
    installBtn.hidden = false;
  }
}

let liveAction = null;
let timelineSignature = "";

function formatMs(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value < 1000) return `${value}ms`;
  return `${(value / 1000).toFixed(1)}s`;
}

function formatClock(at) {
  try {
    return new Date(at).toLocaleTimeString();
  } catch {
    return "";
  }
}

function tickActionTimer() {
  if (!liveAction) return;
  const elapsed = Date.now() - Number(liveAction.startedAt || Date.now());
  $("actionTimer").textContent = `${Math.max(0, elapsed / 1000).toFixed(1)}s`;
}

function timelineRow(step) {
  const row = document.createElement("li");
  row.className = step.ok ? "step" : "step failed";
  const label = document.createElement("span");
  label.className = "step-label";
  label.textContent = step.label || step.name || "";
  label.title = step.error || `${step.name} · ${formatClock(step.startedAt)}`;
  const time = document.createElement("span");
  time.className = "step-ms";
  time.textContent = formatMs(step.ms);
  row.append(label, time);
  return row;
}

function renderLive(state) {
  const phase = phaseOf(state);
  const badge = $("liveState");
  badge.dataset.phase = phase;
  $("liveStateText").textContent = PHASES[phase].label;

  const target = state.target;
  $("liveTarget").textContent = target?.app
    ? `${target.app}${target.windowId ? ` \u00b7 \u7a97\u53e3 ${target.windowId}` : ""}`
    : "\u6ca1\u6709\u76ee\u6807\u7a97\u53e3";

  // Show which route served the last action. "protocol" means the action was
  // addressed by control name, so the screen resolution and monitor never entered
  // into it; a fallback says why, which is what makes a slow action diagnosable
  // instead of merely annoying.
  const route = state.route;
  if (route && route.route === "protocol") {
    $("liveTarget").textContent += " \u00b7 \u534f\u8bae";
  } else if (route && route.reason) {
    $("liveTarget").textContent += ` \u00b7 \u56de\u9000`;
  }

  const current = state.activity?.current || null;
  liveAction = current;
  $("actionCard").hidden = !current;
  if (current) {
    $("actionLabel").textContent = current.label || current.name || "";
    tickActionTimer();
  }

  const steps = state.activity?.steps || [];
  $("timelineEmpty").hidden = steps.length > 0;
  const list = $("timeline");
  list.hidden = steps.length === 0;
  // Rebuild only when the rows actually changed; rewriting this every poll
  // would reset scroll position and force a full relayout four times a second.
  const signature = steps.map((step) => `${step.id}:${step.ms}:${step.ok ? 1 : 0}`).join("|");
  if (signature !== timelineSignature) {
    timelineSignature = signature;
    list.textContent = "";
    for (const step of steps) list.appendChild(timelineRow(step));
  }
}

function render(state, options = {}) {
  const full = options.full !== false;
  $("meta").textContent = [
    state.version ? `runtime ${state.version}` : null,
    state.arch,
    state.exe,
    state.lastError,
    state.cursorStyleError ? `Cursor style: ${state.cursorStyleError}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  $("allowlist").value = state.allowlist || "";
  renderProbe(state);
  renderLive(state);
  const log = $("log");
  if (state.doctor?.text || state.stderrTail) {
    log.hidden = false;
    log.textContent = state.doctor?.text || state.stderrTail;
  }
  if (!full) return;
  const frame = state.lastFrame;
  const img = $("frame");
  const tree = $("tree");
  if (frame?.imageDataUrl) {
    img.hidden = false;
    img.src = frame.imageDataUrl;
  } else {
    img.hidden = true;
    img.removeAttribute("src");
  }
  if (frame?.text) {
    tree.hidden = false;
    tree.textContent = frame.text;
  } else {
    tree.hidden = true;
    tree.textContent = "";
  }
  $("frameMeta").textContent = frame
    ? `${frame.app || "app"} · ${new Date(frame.at).toLocaleTimeString()}`
    : "还没有截图。Agent 调用 get_app_state 后会出现在这里。";
}

async function refresh() {
  const state = await invoke("cu.state");
  render(state);
  return state;
}

function bind(id, fn) {
  $(id).addEventListener("click", async () => {
    $(id).disabled = true;
    try {
      const state = await fn();
      render(state);
      schedulePoll(state);
    } catch (error) {
      $("log").hidden = false;
      $("log").textContent = error instanceof Error ? error.message : String(error);
    } finally {
      $(id).disabled = false;
    }
  });
}

// Poll cadence: fast while something is in flight, slow when idle. The host only
// pushes fixed events, so the panel has to ask; 400ms is responsive enough to
// watch an action run without hammering the main process.
const POLL_ACTIVE_MS = 400;
const POLL_IDLE_MS = 1500;
let pollHandle = null;
let polling = false;

function nextDelay(state) {
  if (state?.activity?.current || state?.status === "starting") return POLL_ACTIVE_MS;
  return POLL_IDLE_MS;
}

function schedulePoll(state) {
  if (!polling) return;
  if (pollHandle) clearTimeout(pollHandle);
  pollHandle = setTimeout(pollOnce, nextDelay(state));
}

async function pollOnce() {
  pollHandle = null;
  if (!polling) return;
  if (document.hidden) {
    schedulePoll(null);
    return;
  }
  try {
    const state = await invoke("cu.state", { compact: true });
    render(state, { full: false });
    schedulePoll(state);
  } catch {
    schedulePoll(null);
  }
}

function startPolling(state) {
  polling = true;
  schedulePoll(state);
}

document.addEventListener("visibilitychange", () => {
  if (!polling) return;
  if (!document.hidden) pollOnce();
});

bind("refresh", async () => {
  const state = await invoke("cu.state");
  render(state);
  return state;
});
bind("start", () => invoke("cu.start"));
bind("stop", () => invoke("cu.stop"));
bind("halt", () => invoke("cu.stop"));
bind("doctor", () => invoke("cu.doctor"));
bind("probe", () => invoke("cu.probe"));
bind("install", async () => {
  const ok = window.confirm("将从 cua.ai 下载并执行官方安装脚本。继续？");
  if (!ok) return invoke("cu.state");
  return invoke("cu.install");
});
bind("saveAllowlist", () =>
  invoke("cu.setAllowlist", { allowlist: $("allowlist").value }),
);

setInterval(tickActionTimer, 100);

refresh()
  .then((state) => startPolling(state))
  .catch((error) => {
    $("statusText").textContent = "error";
    $("log").hidden = false;
    $("log").textContent = error instanceof Error ? error.message : String(error);
    startPolling(null);
  });
