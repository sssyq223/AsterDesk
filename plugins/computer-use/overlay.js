"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { resolvePowerShell } = require("./powershell");

const BANNER_TEXT = "AsterDesk 正在控制你的电脑 · Esc 中断";

// The frame outlives the process that raised it.
//
// It used to be a plain child: stdin carried the caption and the instructions, and
// the frame existed exactly as long as the plugin process that owned it. That made
// the hand-over signal a lie. Reloading the plugin (which the dev watcher does
// whenever a file in the plugin directory changes) replaced the process, so the
// frame died and came back -- sometimes mid-task, sometimes not at all -- and "the
// desktop is handed over" flickered on screen while the user was still being
// controlled.
//
// So the frame no longer depends on a live parent. Everything it needs to hear is
// on disk, in one directory it polls: the caption, the heartbeat, and the stop
// markers. The parent writes files; the frame reads them. A replacement parent
// picks up the same directory, refreshes the heartbeat, and the frame does not
// notice anything happened.
//
// The one thing that must never regress is Escape. It used to travel up stdin to a
// parent that had to be alive to read it. Now the frame records the press as a file
// in the same directory, and whoever is running reads it before the next action.
// The frame itself turns red on the press, so the acknowledgement is immediate even
// though the action stops one call later -- which is what the physical Escape key
// can promise without the plugin being in the loop.

/** Everything a frame and a runtime need to find each other. */
const FILES = {
  text: "banner-text.txt",
  heartbeat: "banner-heartbeat",
  owner: "banner-owner",
  stop: "banner-stop",
  escape: "banner-escape",
};

// A frame with no heartbeat for this long tears itself down. This is the guard
// against a ghost: if the plugin process is gone for good (crash, unload without a
// reload, machine left alone), nothing is handed over any more, and a frame that
// stayed up would be claiming otherwise.
const DEFAULT_STALE_MS = 15000;
const HEARTBEAT_INTERVAL_MS = 3000;

class ControlBanner {
  constructor() {
    this.child = null;
    this.buf = "";
    this.text = BANNER_TEXT;
    this._exiting = null;
    this._dir = null;
    this._heartbeat = null;
    this._consumedEscape = "";
    this._generation = 0;
  }

  get active() {
    // An adopted frame is up even though this process never spawned it: after a
    // reload the border is on screen and the lease is still held. Reporting "down"
    // here would let the panel claim nothing is happening while it is.
    return Boolean(this.child) || Boolean(this._adoptedPid);
  }
  /** The directory the frame is told about. Same contract as `setTempDir`. */
  setDir(dir) {
    if (!dir) return;
    this._dir = String(dir);
    this._ensureDir();
  }

  _ensureDir() {
    if (!this._dir) return false;
    try {
      fs.mkdirSync(this._dir, { recursive: true });
      return true;
    } catch {
      return false;
    }
  }

  _file(name) {
    return this._dir ? path.join(this._dir, name) : "";
  }

  _write(name, body) {
    const file = this._file(name);
    if (!file) return false;
    try {
      fs.writeFileSync(file, String(body), "utf8");
      return true;
    } catch {
      return false;
    }
  }

  _read(name) {
    const file = this._file(name);
    if (!file) return "";
    try {
      return fs.readFileSync(file, "utf8").trim();
    } catch {
      return "";
    }
  }

  _remove(name) {
    const file = this._file(name);
    if (!file) return;
    try {
      fs.unlinkSync(file);
    } catch {
      /* already gone */
    }
  }

  /** Is the process that raised the frame still there? Used to adopt, never to kill. */
  _frameAlive(pid) {
    const n = Number(pid);
    if (!Number.isSafeInteger(n) || n <= 0) return false;
    try {
      process.kill(n, 0);
      return true;
    } catch {
      return false;
    }
  }

  setText(text) {
    const next = String(text == null ? "" : text).trim();
    if (!next || next === this.text) return;
    this.text = next;
    // On disk as well as in memory: a replacement process starts with only what is
    // written, and the caption must not snap back to the default when it arrives.
    if (this.child || this._adoptedPid) this._write(FILES.text, next);
  }

  /**
   * Raised by whichever runtime is controlling now. Idempotent: an existing frame is
   * adopted, never restarted, so a reload does not blink the hand-over signal.
   */
  start({ env, onEsc, text, dir } = {}) {
    if (process.platform !== "win32") return;
    if (dir) this.setDir(dir);
    if (text) {
      this.text = String(text).trim() || BANNER_TEXT;
    }
    if (!this._ensureDir()) return;

    if (this.child) {
      // Adopt: refresh the caption and keep beating. The frame keeps running.
      if (this._write(FILES.text, this.text)) this._beat();
      this._onEsc = onEsc;
      return;
    }
    this._generation++;

    // A frame started by a process that has since been replaced. This is the case the
    // whole file channel exists for, and the one a plain "do I hold a child" check
    // cannot see: the handle died with the previous process, the frame did not. If a
    // live frame is already up and beating, adopt it instead of raising a second one;
    // two frames would paint two borders and neither could be torn down safely.
    const owner = this._read(FILES.owner);
    const beat = Number(this._read(FILES.heartbeat));
    const beating = Number.isFinite(beat) && beat > 0 && Date.now() - beat < DEFAULT_STALE_MS;
    if (owner && beating && this._frameAlive(owner)) {
      this._adoptedPid = owner;
      if (this._write(FILES.text, this.text)) this._beat();
      this._onEsc = onEsc;
      return;
    }

    const script = path.join(__dirname, "scripts", "windows-banner.ps1");
    if (!fs.existsSync(script)) return;

    // Clear markers from an earlier session before the frame can read them, so a
    // press recorded thirty minutes ago cannot stop a task that just started.
    this._remove(FILES.stop);
    this._remove(FILES.escape);
    this._write(FILES.text, this.text);

    const childEnv = {
      ...(env || process.env),
      OCU_BANNER_TEXT: this.text,
      OCU_BANNER_DIR: this._dir,
      OCU_BANNER_STALE_MS: String(
        Number((env && env.OCU_BANNER_STALE_MS) || DEFAULT_STALE_MS) || DEFAULT_STALE_MS,
      ),
    };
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
      // stdin stays connected only so the frame can be told to leave immediately on
      // teardown; nothing functional depends on it any more, and a frame whose
      // parent dies simply keeps reading its directory.
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // Not `detached`. With piped stdio a detached child gets no console of its own
      // and exits immediately, and detachment was never what made the frame outlive
      // its parent anyway: `unref` is. The frame's own file watcher decides when it
      // leaves, so sharing a process group is harmless -- teardown never uses it.
    });
    // Ref the stdio but not the child: this process must be able to exit while the
    // frame keeps running, yet the pipes have to stay open while we are here. Plain
    // `unref()` on a piped child hands the pipes back early, the frame reads EOF on
    // stdin and leaves within a second -- which is exactly what happened the first
    // time this was written.
    if (child.stdin && typeof child.stdin.ref === "function") child.stdin.ref();
    child.unref();
    if (child.stdin) child.stdin.on("error", () => { /* the child may exit first */ });

    this.child = child;
    this.buf = "";
    this._onEsc = onEsc;
    // Which process owns the frame. A replacement reads this to decide whether it can
    // adopt (frame alive) or must raise a new one (frame gone).
    this._write(FILES.owner, String(child.pid));
    this._beat();

    // stdout still carries Escape, because the frame's keyboard hook is the only
    // thing that can notice a physical key while it is up. It is now a fast path on
    // top of the file marker, not the only path: after a reload this process is gone
    // and the marker is what the next one reads.
    if (child.stdout) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        if (this.child !== child) return;
        this.buf += chunk;
        for (;;) {
          const i = this.buf.indexOf("\n");
          if (i < 0) return;
          const line = this.buf.slice(0, i).trim();
          this.buf = this.buf.slice(i + 1);
          if (line.toLowerCase() === "esc") this._fireEsc(onEsc);
        }
      });
    }
    const clear = () => {
      if (this.child === child) {
        this.child = null;
        this._stopHeartbeat();
      }
    };
    child.on("exit", clear);
    child.on("error", clear);
  }

  _fireEsc(onEsc) {
    // The frame writes the marker itself. Recording it here too costs nothing and
    // means the press is still visible to a process that never saw this stdout.
    this._write(FILES.escape, String(Date.now()));
    const handler = onEsc || this._onEsc;
    try {
      handler && handler();
    } catch {
      /* a handler that throws must not take the frame down */
    }
  }

  _beat() {
    this._write(FILES.heartbeat, String(Date.now()));
    if (this._heartbeat) return;
    this._heartbeat = setInterval(() => {
      if (!this._write(FILES.heartbeat, String(Date.now()))) return;
    }, HEARTBEAT_INTERVAL_MS);
    if (typeof this._heartbeat.unref === "function") this._heartbeat.unref();
  }

  _stopHeartbeat() {
    if (!this._heartbeat) return;
    clearInterval(this._heartbeat);
    this._heartbeat = null;
  }

  /**
   * True when a frame has recorded an Escape press this process has not yet acted
   * on. Reading is destructive: one press stops one task, and it must not stop the
   * next one as well.
   */
  takeEscape() {
    const marker = this._read(FILES.escape);
    if (!marker || marker === this._consumedEscape) return 0;
    if (!this.active) {
      // An unhandled press survives a process replacement only while its frame
      // has a recent owner record. A cold task must not consume orphaned files.
      const owner = this._read(FILES.owner);
      const beat = Number(this._read(FILES.heartbeat));
      const age = Date.now() - beat;
      if (!owner || !Number.isFinite(beat) || beat <= 0 || age < 0 || age >= DEFAULT_STALE_MS) {
        this.clearEscape();
        return 0;
      }
    }
    this._consumedEscape = marker;
    const at = Number(marker);
    return Number.isFinite(at) ? at : Date.now();
  }

  clearEscape() {
    this._consumedEscape = this._read(FILES.escape) || this._consumedEscape;
    this._remove(FILES.escape);
  }

  /** Ask the frame to leave. Safe to call with no frame up. */
  stop() {
    const child = this.child;
    const adopted = this._adoptedPid || (!child ? this._read(FILES.owner) : null);
    this._generation++;
    this.child = null;
    this._adoptedPid = null;
    this._stopHeartbeat();
    // The marker is what a frame actually watches. Killing the child is only a shortcut
    // for the case where this process spawned it; an adopted frame has no handle here
    // at all, and the marker is the only way to reach it.
    this._write(FILES.stop, String(Date.now()));
    this.clearEscape();
    this._remove(FILES.heartbeat);
    this._remove(FILES.owner);
    if (child) {
      try {
        if (child.stdin) child.stdin.end("quit\n");
      } catch {
        /* the pipe may already be closed */
      }
      this._exiting = child;
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      return child;
    }
    if (adopted) {
      this._exitingPid = adopted;
    }
    return null;
  }

  drain(timeoutMs = 2000) {
    const generation = this._generation;
    return this._drain(timeoutMs).then(result => {
      // Keep the shutdown request on timeout. A late teardown must never clear
      // the files of a replacement frame that started while we were waiting.
      if (result.drained && !this.active && generation === this._generation) {
        this.clearEscape();
        for (const name of [FILES.stop, FILES.heartbeat, FILES.owner]) this._remove(name);
      }
      return result;
    });
  }

  _drain(timeoutMs) {
    const child = this._exiting;
    const adoptedPid = this._exitingPid;
    this._exiting = null;
    this._exitingPid = null;
    if (!child && !adoptedPid) {
      // No handle and no pid. The marker was written; a frame started by an earlier
      // process reads it on its next poll, which is bounded by the same timeout.
      return Promise.resolve({ drained: true, reason: "nothing_to_drain" });
    }
    if (!child) {
      // An adopted frame: no handle to wait on, so poll the pid. "Asked to leave" and
      // "gone" are different claims, and the border is the hand-over signal.
      const limit = Math.max(0, Number(timeoutMs) || 0);
      const started = Date.now();
      return new Promise((resolve) => {
        const tick = () => {
          if (!this._frameAlive(adoptedPid)) return resolve({ drained: true, reason: "exited" });
          if (Date.now() - started >= limit) return resolve({ drained: false, reason: "timeout" });
          setTimeout(tick, 100);
        };
        tick();
      });
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve({ drained: true, reason: "already_exited" });
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      child.once("exit", () => finish({ drained: true, reason: "exited" }));
      const timer = setTimeout(
        () => finish({ drained: false, reason: "timeout" }),
        Math.max(0, Number(timeoutMs) || 0),
      );
      if (typeof timer.unref === "function") timer.unref();
    });
  }
}

module.exports = { ControlBanner, BANNER_TEXT, FILES, DEFAULT_STALE_MS };
