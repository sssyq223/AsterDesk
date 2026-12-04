"use strict";
const { randomUUID } = require("node:crypto");
const { MAX_APPROVAL_MS } = require("./deadline");
const approvalError = (code, message) => Object.assign(new Error(message), { code });

// Owns one volatile UI decision. It never runs code or creates reusable grants.
class ApprovalGate {
  constructor({ now = Date.now, schedule = setTimeout, unschedule = clearTimeout } = {}) {
    this.now = now;
    this.schedule = schedule;
    this.unschedule = unschedule;
    this.pending = null;
  }

  wait({ request, key, sessionId, cliPath, nodePath, deadline, signal }) {
    if (this.pending) throw approvalError("BUSY", "An approval is already pending.");
    return new Promise((resolve, reject) => {
      const entry = {
        id: randomUUID(), key, request, sessionId, cliPath, nodePath,
        expiresAt: Math.min(deadline, this.now() + MAX_APPROVAL_MS),
        inputGranted: false, finalGranted: false, resolve, reject, signal
      };
      entry.abort = () => this.cancel("ABORTED", "Approval cancelled with the tool invocation.");
      this.pending = entry;
      if (signal?.aborted) return entry.abort();
      signal?.addEventListener("abort", entry.abort, { once: true });
      entry.timer = this.schedule(() => this.cancel("APPROVAL_EXPIRED", "Approval expired. Nothing was executed."), Math.max(0, entry.expiresAt - this.now()));
    });
  }

  snapshot() {
    const entry = this.pending;
    if (!entry) return null;
    return {
      id: entry.id, sessionId: entry.sessionId, cliPath: entry.cliPath, nodePath: entry.nodePath,
      description: entry.request.approvalDescription || "",
      script: entry.request.script, args: JSON.stringify(entry.request.args, null, 2),
      browser: entry.request.browser, mode: entry.request.mode,
      timeoutMs: entry.request.timeoutMs, expiresAt: entry.expiresAt,
      inputRequired: entry.request.allowInput, finalRequired: entry.request.allowFinal,
      inputGranted: entry.inputGranted, finalGranted: entry.finalGranted
    };
  }

  current(id) {
    const entry = this.pending;
    if (!entry || typeof id !== "string" || entry.id !== id) {
      throw approvalError("STALE_APPROVAL", "No matching active approval. The request changed or ended.");
    }
    if (entry.expiresAt <= this.now()) {
      this.cancel("APPROVAL_EXPIRED", "Approval expired. Nothing was executed.");
      throw approvalError("APPROVAL_EXPIRED", "Approval expired. Nothing was executed.");
    }
    return entry;
  }

  approve(id, kind) {
    const entry = this.current(id);
    if (!["input", "final"].includes(kind) || !entry.request[kind === "input" ? "allowInput" : "allowFinal"]) {
      throw approvalError("INVALID_ARGS", "This permission was not requested.");
    }
    entry[kind === "input" ? "inputGranted" : "finalGranted"] = true;
    if ((!entry.request.allowInput || entry.inputGranted) && (!entry.request.allowFinal || entry.finalGranted)) {
      this.finish(entry);
      entry.resolve({ key: entry.key, expiresAt: entry.expiresAt });
    }
  }

  deny(id) {
    this.current(id);
    this.cancel("APPROVAL_DENIED", "The user rejected this request. Nothing was executed; do not retry automatically.");
  }

  fail(id, message) {
    if (this.pending?.id === id) this.cancel("APPROVAL_UI_FAILED", "Could not open the approval window: " + message);
  }

  finish(entry) {
    this.unschedule(entry.timer);
    entry.signal?.removeEventListener("abort", entry.abort);
    this.pending = null;
  }

  cancel(code = "STOPPED", message = "Approval cancelled. Nothing was executed.") {
    const entry = this.pending;
    if (!entry) return;
    this.finish(entry);
    entry.reject(approvalError(code, message));
  }
}
module.exports = { ApprovalGate };
