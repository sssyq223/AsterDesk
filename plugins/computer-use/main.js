"use strict";

const path = require("node:path");
const { ComputerUseRuntime } = require("./runtime");
const { parseAllowlist } = require("./policy");
const { OCU_TOOLS, STOP_TOOL, makeExecutors } = require("./tools");
const { runInstall, probe } = require("./cua");
const { setCacheDir: setCatalogDir } = require("./app-catalog");

const COMMAND_ID = "computer-use.open";
const runtime = new ComputerUseRuntime();
const ALL_TOOLS = [...OCU_TOOLS, STOP_TOOL];

async function loadSettings() {
  try {
    return (await pi.plugin.getSettings()) || {};
  } catch {
    return {};
  }
}

function fail(error) {
  return {
    ok: false,
    isError: true,
    error: error instanceof Error ? error.message : String(error),
    ...(error?.rpcError ? { rpcError: error.rpcError } : {}),
  };
}

const TURN_ENDED_EVENT = "session:turnEnded";
const APPEARANCE_CHANGED_EVENT = "appearance:changed";

// `pi` is injected by the plugin host and absent in unit tests; a missing API is a
// no-op, never a throw.
function pluginEvents() {
  try {
    if (typeof pi === "undefined" || !pi) return null;
    const events = pi.events;
    if (!events || typeof events.on !== "function") return null;
    return events;
  } catch {
    return null;
  }
}

function onTurnEnded(payload) {
  try {
    runtime.handleTurnEnded(payload);
  } catch {
    /* an event must never take the plugin process down */
  }
}

function registerTurnEndListener() {
  const events = pluginEvents();
  if (!events) return false;
  events.on(TURN_ENDED_EVENT, onTurnEnded);
  return true;
}

function unregisterTurnEndListener() {
  const events = pluginEvents();
  if (!events || typeof events.off !== "function") return;
  events.off(TURN_ENDED_EVENT, onTurnEnded);
}

// The hand-over frame is the host's agent accent, so it follows the user's
// appearance preset the same way the browser AI tab does. The env copy covers
// the value at plugin start; this listener covers every change after that.
function onAppearanceChanged(payload) {
  try {
    runtime.setAgentAccent(payload && payload.agentAccent);
    void runtime.setCursorAppearance(payload);
  } catch {
    /* a theme must never take the plugin process down */
  }
}

function registerAppearanceListener() {
  const events = pluginEvents();
  if (!events) return false;
  events.on(APPEARANCE_CHANGED_EVENT, onAppearanceChanged);
  return true;
}

function unregisterAppearanceListener() {
  const events = pluginEvents();
  if (!events || typeof events.off !== "function") return;
  events.off(APPEARANCE_CHANGED_EVENT, onAppearanceChanged);
}

async function panelState(options = {}) {
  const settings = await loadSettings();
  const snap = options.compact ? runtime.compactSnapshot() : runtime.snapshot();
  return {
    ...snap,
    enabled: settings.enabled !== false,
    autoStart: settings.autoStart !== false,
    allowlist: String(settings.allowlist || ""),
    allowlistItems: parseAllowlist(settings.allowlist),
  };
}

async function onLoad() {
  try {
    const dataPath = await pi.plugin.getDataPath();
    runtime.setTempDir(path.join(dataPath, "ocu-tmp"));
    // The catalog cannot live in the user's app data dir: a plugin process is
    // launched with a curated environment that excludes LOCALAPPDATA, so its own
    // cacheFile() fell back to the temp dir and every lookup saw an empty catalog.
    // The plugin's data dir is writable and already holds its temp files, so the
    // catalog goes here -- written by launch_app and read by everything else.
    setCatalogDir(path.join(dataPath, "app-catalog"));
  } catch {
    /* plugin data path is optional during tests */
  }
  const executors = makeExecutors(runtime, loadSettings);
  // The host broadcasts `session:turnEnded` to every loaded plugin when a turn
  // reaches a terminal state. This is the signal that ends the hand-over: no
  // timer has to guess whether the agent is thinking or gone, and the blue frame
  // stops outliving the work that raised it. Delivery is documented as
  // best-effort; a replacement turn or explicit stop also releases the indicator.
  // Tool inactivity alone never expires a known, still-active turn.
  registerTurnEndListener();
  registerAppearanceListener();
  try { onAppearanceChanged(await pi.app.getAppearance()); } catch { /* older host */ }
  // Compile the native helper assemblies in the background once the plugin is
  // live. Each keystroke otherwise pays ~263ms of C# compilation; after this it
  // loads a cached DLL instead. Detached, silent, never on the action path.
  runtime.warmNative?.();

  await pi.commands.register({
    id: COMMAND_ID,
    title: "Computer Use: Open Panel",
    keywords: ["computer use", "cua", "desktop", "自动化", "桌面"],
    run: async () => {
      await pi.ui.openPanel({ title: "Computer Use" });
    },
  });

  for (const tool of ALL_TOOLS) {
    await pi.agent.registerTool({
      name: tool.name,
      description: tool.description,
      risk: tool.risk,
      schema: tool.schema,
      execute: async (args, context) => {
        try {
          return await executors[tool.name](args, context);
        } catch (error) {
          return fail(error);
        }
      },
    });
  }

  const settings = await loadSettings();
  if (settings.enabled !== false && settings.autoStart !== false && process.platform === "win32") {
    runtime.start().catch((error) => {
      runtime.lastError = error instanceof Error ? error.message : String(error);
    });
  }
}

async function onUnload() {
  unregisterTurnEndListener();
  unregisterAppearanceListener();
  runtime.stop("plugin unload");
  await pi.commands.unregister(COMMAND_ID);
  for (const tool of ALL_TOOLS) {
    await pi.agent.unregisterTool(tool.name);
  }
}

async function onPanelInvoke(channel, payload) {
  if (channel === "cu.state") return panelState({ compact: payload?.compact === true });
  if (channel === "cu.start") {
    const settings = await loadSettings();
    if (settings.enabled === false) return fail(new Error("Plugin is disabled in settings."));
    await runtime.start();
    return panelState();
  }
  if (channel === "cu.stop") {
    runtime.stop("stopped from panel");
    return panelState();
  }
  if (channel === "cu.doctor") {
    const doctor = await runtime.doctor();
    return { ...(await panelState()), doctor };
  }
  if (channel === "cu.probe") {
    return { ...(await panelState()), probe: probe() };
  }
  if (channel === "cu.install") {
    const installed = await runInstall();
    return { ...(await panelState()), doctor: { text: installed.text }, probe: installed.probe };
  }
  if (channel === "cu.setAllowlist") {
    const allowlist = String(payload?.allowlist ?? "");
    const settings = await loadSettings();
    await pi.plugin.setSettings({ ...settings, allowlist });
    return panelState();
  }
  throw Object.assign(new Error(`unsupported panel channel: ${channel}`), { code: "UNSUPPORTED" });
}

module.exports = { onLoad, onUnload, onPanelInvoke };
