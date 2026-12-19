"use strict";
const path = require("node:path");
const { createHash } = require("node:crypto");
const { prepareStateDirectory } = require("./state-directory");
const { NativeRunner } = require("./runner");
const { ApprovalGate, TurnGrants } = require("./approval");
const { InvocationDeadline, MAX_APPROVAL_MS } = require("./deadline");
const { RUN, GUIDE, STOP, validateRun, validateGuide } = require("./tools");
const COMMAND = "slipwing-native.open";
const error = (code, message) => Object.assign(new Error(message), { code });

function createPlugin(api, { runner = new NativeRunner(), now = Date.now, prepareState = prepareStateDirectory } = {}) {
  let stopped = false, unloaded = false, epoch = 0, busy = false;
  let last = "", lastCode = "", dataPath = "", locale = "en";
  let preparation = null, preparationController = null, activeDeadline = null;
  const approvals = new ApprovalGate({ now });
  const grants = new TurnGrants({ now });
  const state = () => {
    const approval = approvals.snapshot();
    const grant = grants.snapshot();
    return { stopped, active: busy, awaitingApproval: !!approval, approval, locale, last, lastCode,
      turnGrant: grant ? { sessionId: grant.sessionId, expiresAt: grant.expiresAt } : null };
  };
  const keyFor = (request, settings, sessionId) => createHash("sha256").update(JSON.stringify({
    sessionId, request, cli: settings.cliPath, node: settings.nodePath || "node"
  })).digest("hex");
  const checkAlive = (generation, signal) => {
    if (unloaded || stopped || generation !== epoch || signal?.aborted) throw error("STOPPED", "Cancelled before process start.");
  };
  async function stop() {
    stopped = true;
    epoch++;
    approvals.cancel();
    grants.revoke();
    activeDeadline?.cancel(error("STOPPED", "Cancelled by Stop."));
    preparationController?.abort();
    if (preparation) await preparation.catch(() => {});
    await runner.stop();
    last = "Stopped. Use Start in this panel to resume.";
    lastCode = "STOPPED";
    return state();
  }
  async function execute(name, raw = {}, context = {}) {
    if (context.mode && context.mode !== "agent") return { ok: false, isError: true, code: "MODE_RESTRICTED", error: "Slipwing tools require Agent mode." };
    if (name === "stop") return stop();
    if (busy) return { ok: false, isError: true, code: "BUSY", error: "One Slipwing call is already running." };
    const generation = epoch, sessionId = context.sessionId ?? "unscoped";
    const turnId = typeof context.turnId === "string" && context.turnId && context.sessionId ? context.turnId : "";
    const startedAt = now();
    busy = true;
    let receipt = null, budget = null, nativeReply = null;
    const checkCurrent = () => { checkAlive(generation, context.signal); budget?.check(); };
    try {
      checkAlive(generation, context.signal);
      // Detach from caller-owned objects before waiting for a user decision.
      const request = JSON.parse(JSON.stringify(name === "run" ? validateRun(raw) : validateGuide(raw)));
      budget = new InvocationDeadline(request.timeoutMs, { now, startedAt, signal: context.signal });
      activeDeadline = budget;
      const settings = await budget.read(() => api.plugin.getSettings());
      checkCurrent();
      if (settings.enabled === false) throw error("DISABLED", "Plugin disabled in settings.");
      const needsApproval = request.allowInput || request.allowFinal;
      // A user-issued turn grant skips the per-call confirmation for this exact session and turn only.
      const requiresConfirmation = needsApproval && !grants.covers({ sessionId, turnId });
      const stateDir = path.join(dataPath, "native-state");
      preparationController = new AbortController();
      const cancelPreparation = () => preparationController?.abort();
      budget.signal.addEventListener("abort", cancelPreparation, { once: true });
      try {
        if (budget.signal.aborted) preparationController.abort();
        preparation = Promise.resolve().then(() => prepareState(stateDir, { signal: preparationController.signal }));
        await preparation;
      } finally {
        budget.signal.removeEventListener("abort", cancelPreparation);
        preparation = null;
        preparationController = null;
      }
      checkCurrent();
      if (requiresConfirmation) {
        if (budget.remaining() < 5000) throw error("APPROVAL_EXPIRED", "Not enough time remains for confirmation. Nothing was executed.");
        last = "Waiting for approval in the Slipwing window. Opening it may take focus.";
        lastCode = "AWAITING_APPROVAL";
        const waiting = approvals.wait({ request, key: keyFor(request, settings, sessionId), sessionId, turnId, cliPath: settings.cliPath || "", nodePath: settings.nodePath || "node", deadline: Math.min(budget.deadline - 1000, now() + MAX_APPROVAL_MS), signal: budget.signal });
        const pendingId = approvals.snapshot()?.id;
        if (pendingId) {
          Promise.resolve().then(() => {
            if (approvals.snapshot()?.id === pendingId) return api.ui.openPanel({ title: "Slipwing Native" });
          }).catch(e => approvals.fail(pendingId, e.message || String(e)));
        }
        receipt = await waiting;
        checkCurrent();
      }
      if (receipt) {
        const currentSettings = await budget.read(() => api.plugin.getSettings());
        checkCurrent();
        if (currentSettings.enabled === false || receipt.key !== keyFor(request, currentSettings, sessionId)) {
          throw error("APPROVAL_CHANGED", "Configuration changed after approval. Nothing was executed.");
        }
        if (receipt.expiresAt <= now()) throw error("APPROVAL_EXPIRED", "Approval expired before dispatch. Nothing was executed.");
        // The receipt belongs only to this invocation and is never cached or retried.
        receipt = null;
      }
      const timeoutMs = budget.remaining();
      if (timeoutMs < (requiresConfirmation ? 5000 : 1000)) throw error(requiresConfirmation ? "APPROVAL_EXPIRED" : "TIMEOUT", "The request budget expired before dispatch. Nothing was executed.");
      last = "Running " + name + (request.mode ? " (" + request.mode + ")" : "");
      lastCode = "RUNNING";
      const reply = await runner.invoke({ ...request, timeoutMs, nodePath: settings.nodePath || "node", cliPath: settings.cliPath || "", stateDir }, { signal: budget.signal });
      nativeReply = reply;
      if (runner.lastCleanupError) throw error("CLEANUP_FAILED", "Owned process or temporary input cleanup failed. Inspect cleanupError and current app state before resuming.");
      checkCurrent();
      last = reply.ok ? "Completed. Inspect the returned result to verify the task." : "Original Slipwing returned an error.";
      lastCode = reply.ok ? "COMPLETED" : "NATIVE_ERROR";
      return { ok: reply.ok, isError: !reply.ok, result: reply.result, exitCode: reply.exitCode, ...(reply.stderr ? { stderr: reply.stderr } : {}) };
    } catch (e) {
      if (budget?.signal.reason?.code === "TIMEOUT" && ["ABORTED", "TIMEOUT"].includes(e.code)) {
        // Preserve partial native output and cleanup evidence on timeout.
        e.code = "TIMEOUT";
        e.message = budget.signal.reason.message;
      }
      if (context.signal?.aborted || budget?.signal.aborted || runner.lastCleanupError || e.details?.cleanup === "TREE_KILL_UNCONFIRMED" || e.details?.cancelFailure || ["ABORTED", "TIMEOUT", "OUTPUT_LIMIT", "CLEANUP_FAILED", "CANCEL_FAILED", "STREAM_ERROR"].includes(e.code)) {
        stopped = true; epoch++; approvals.cancel();
      }
      last = e.message || String(e);
      lastCode = e.code || "RUN_FAILED";
      return { ok: false, isError: true, code: lastCode, error: last, retry_safe: false,
        ...(e.partialOutput ? { partialOutput: e.partialOutput } : {}),
        ...(e.partialStderr ? { stderr: e.partialStderr } : {}),
        ...(nativeReply ? { nativeResult: nativeReply } : {}),
        ...(e.details?.cleanup ? { cleanup: e.details.cleanup, cleanupReason: e.details.cleanupReason } : {}),
        ...(budget?.signal.reason?.code === "TIMEOUT" && e.code !== "TIMEOUT" ? { deadlineExpired: true } : {}),
        ...(e.details?.cancelFailure ? { cancelFailure: e.details.cancelFailure } : {}),
        ...(runner.lastCleanupError ? { cleanupError: runner.lastCleanupError.message } : {}) };
    } finally {
      budget?.dispose();
      activeDeadline = null;
      busy = false;
    }
  }
  async function onLoad() {
    dataPath = await api.plugin.getDataPath();
    if (api.app?.getLocale) locale = await api.app.getLocale();
    await api.commands.register({ id: COMMAND, title: "Slipwing: Open Panel", keywords: ["slipwing", "desktop", "browser"], run: () => api.ui.openPanel({ title: "Slipwing Native" }) });
    for (const tool of [RUN, GUIDE, STOP]) await api.agent.registerTool({ ...tool, execute: (args, ctx) => execute(tool.name, args, ctx) });
  }
  async function onUnload() {
    unloaded = true;
    await stop();
    for (const tool of [RUN, GUIDE, STOP]) await api.agent.unregisterTool(tool.name);
    await api.commands.unregister(COMMAND);
  }
  async function onPanelInvoke(channel, payload = {}) {
    if (channel === "slipwing.state") return state();
    if (channel === "slipwing.stop") return stop();
    if (channel === "slipwing.start") {
      if (unloaded || busy) throw error("BUSY", "Wait for the current run to stop.");
      stopped = false; epoch++; approvals.cancel(); grants.revoke(); last = "Ready."; lastCode = "READY";
      return state();
    }
    if (channel === "slipwing.grant") {
      const rememberTurn = payload.rememberTurn === true;
      const granted = approvals.approve(payload.id, payload.kind, { all: rememberTurn });
      if (rememberTurn) grants.issue({ sessionId: granted.sessionId, turnId: granted.turnId });
      return state();
    }
    if (channel === "slipwing.revokeTurnGrant") { grants.revoke(); return state(); }
    if (channel === "slipwing.reject") {
      grants.revoke();
      approvals.deny(payload.id);
      last = "The user rejected this request. Nothing was executed.";
      lastCode = "APPROVAL_DENIED";
      return state();
    }
    throw error("UNSUPPORTED", "Unknown panel channel.");
  }
  return { onLoad, onUnload, onPanelInvoke, execute };
}
const plugin = typeof pi !== "undefined" ? createPlugin(pi) : null;
module.exports = { createPlugin, onLoad: () => plugin.onLoad(), onUnload: () => plugin.onUnload(), onPanelInvoke: (...args) => plugin.onPanelInvoke(...args) };
