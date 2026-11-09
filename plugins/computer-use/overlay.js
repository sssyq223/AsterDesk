"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { resolvePowerShell } = require("./powershell");

const BANNER_TEXT = "AsterDesk 正在控制你的电脑 · 按 Esc 中断";

class ControlBanner {
  constructor() {
    this.child = null;
    this.buf = "";
    this.text = BANNER_TEXT;
    this._exiting = null;
  }

  get active() {
    return Boolean(this.child);
  }

  setText(text) {
    const next = String(text == null ? "" : text).trim();
    if (!next || next === this.text) return;
    this.text = next;
    const child = this.child;
    if (!child || !child.stdin || child.stdin.destroyed) return;
    // Newlines would desync the ps1 line reader; collapse them.
    const line = next.replace(/[\r\n]+/g, " ");
    try { child.stdin.write(`text=${line}\n`); } catch { /* ignore */ }
  }

  start({ env, onEsc, text }) {
    if (process.platform !== "win32") return;
    if (this.child) {
      if (text) this.setText(text);
      return;
    }
    const script = path.join(__dirname, "scripts", "windows-banner.ps1");
    if (!fs.existsSync(script)) return;
    if (text) this.text = text;
    const childEnv = { ...(env || process.env), OCU_BANNER_TEXT: this.text };
    const child = spawn(resolvePowerShell({
      env: childEnv,
      powershellPath: env && env.powershellPath,
      powershellExe: env && env.powershellExe,
    }), [
      "-NoProfile",
      "-STA",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      script,
    ], {
      env: childEnv,
      // stdin stays open so captions can be retargeted without a respawn.
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.buf = "";
    if (child.stdin) child.stdin.on("error", () => { /* the child may exit first */ });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      this.buf += chunk;
      for (;;) {
        const i = this.buf.indexOf("\n");
        if (i < 0) return;
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (line === "esc" || line.toLowerCase() === "esc") {
          try { onEsc && onEsc(); } catch { /* ignore */ }
        }
      }
    });
    const clear = () => {
      if (this.child === child) this.child = null;
    };
    child.on("exit", clear);
    child.on("error", clear);
  }

  stop() {
    const child = this.child;
    this.child = null;
    // Kept so drain() can wait on the process we just asked to die. "We sent
    // kill" is not the same claim as "the frame is gone": the frame is the
    // hand-over signal, so its removal has to be observable, not assumed.
    this._exiting = child || this._exiting;
    if (!child) return null;
    try { child.stdin.end("quit\n"); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
    return child;
  }

  // Resolves once the overlay process is actually gone, or after timeoutMs.
  // Never rejects: a teardown that cannot be confirmed is reported, not thrown.
  drain(timeoutMs = 2000) {
    const child = this._exiting;
    this._exiting = null;
    if (!child) return Promise.resolve({ drained: true, reason: "nothing_to_drain" });
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve({ drained: true, reason: "exited" });
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (drained, reason) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ drained, reason });
      };
      const timer = setTimeout(() => finish(false, "timeout"), timeoutMs);
      if (timer.unref) timer.unref();
      child.once("exit", () => finish(true, "exited"));
      child.once("error", () => finish(true, "error"));
    });
  }
}

module.exports = { ControlBanner, BANNER_TEXT };
