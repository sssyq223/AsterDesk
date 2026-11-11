"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { ControlBanner } = require("../overlay");
const { windowsPowerShellHosts } = require("./powershell-hosts");

// Exercise the production file writer, C# reader and layered caption on a real
// UI thread. Only fixture captions are shown; no hooks or app input are started.
const enabled = process.platform === "win32" && process.env.COMPUTER_USE_BANNER_TEST === "1";
const source = fs.readFileSync(path.join(__dirname, "../scripts/windows-banner.ps1"), "utf8");
const compileOnly = source.slice(0, source.lastIndexOf("$text = $env:OCU_BANNER_TEXT"));
const fixture = `
public static class CaptionFixture {
  public static void Run() {
    System.Type type = typeof(OcuBanner);
    var flags = System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static;
    var caption = type.GetField("_text", flags);
    var pill = type.GetField("_pill", flags);
    type.GetField("_dir", flags).SetValue(null, System.Environment.GetEnvironmentVariable("OCU_BANNER_DIR"));
    caption.SetValue(null, "fixture initial");
    using (var anchor = new System.Windows.Forms.Form())
    using (var timer = new System.Windows.Forms.Timer()) {
      var handle = anchor.Handle;
      var start = type.GetMethod("StartFileWatcher", flags);
      start.Invoke(null, new object[] { anchor });
      int seen = 0;
      System.IntPtr pillHandle = System.IntPtr.Zero;
      System.Drawing.Rectangle pillBounds = System.Drawing.Rectangle.Empty;
      System.IntPtr dib = System.IntPtr.Zero;
      uint previousPixels = 0;
      string previous = "fixture initial";
      var deadline = System.DateTime.UtcNow.AddSeconds(10);
      System.Exception failure = null;
      timer.Interval = 25;
      timer.Tick += delegate {
        try {
          if (System.DateTime.UtcNow > deadline) throw new System.Exception("caption update timeout");
          string text = (string)caption.GetValue(null);
          if (text == previous) return;
          object surface = pill.GetValue(null);
          if (surface == null) throw new System.Exception("updated caption has no rendered pill");
          var form = (System.Windows.Forms.Form)surface.GetType().GetField("Form").GetValue(surface);
          if (!form.IsHandleCreated || form.InvokeRequired) throw new System.Exception("pill is not owned by the UI thread");
          if (seen == 0) { pillHandle = form.Handle; pillBounds = form.Bounds; }
          else if (form.Handle != pillHandle || form.Bounds != pillBounds)
            throw new System.Exception("caption replaced or resized the persistent pill");
          var instanceFlags = System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance;
          var currentDib = (System.IntPtr)surface.GetType().GetField("_hBmp", instanceFlags).GetValue(surface);
          if (seen == 0) dib = currentDib;
          else if (dib != currentDib) throw new System.Exception("caption replaced the persistent DIB");
          var bits = (System.IntPtr)surface.GetType().GetField("_bits", instanceFlags).GetValue(surface);
          byte[] pixels = new byte[form.Width * form.Height * 4];
          System.Runtime.InteropServices.Marshal.Copy(bits, pixels, 0, pixels.Length);
          uint hash = 2166136261;
          foreach (byte pixel in pixels) hash = unchecked((hash ^ pixel) * 16777619);
          if (seen > 0 && hash == previousPixels) throw new System.Exception("caption did not update rendered pixels");
          previousPixels = hash;
          if (seen == 0) {
            form.HandleDestroyed += delegate { if (seen < 3) failure = new System.Exception("pill destroyed during control"); };
            form.VisibleChanged += delegate { if (seen < 3 && !form.Visible) failure = new System.Exception("pill hidden during control"); };
          }
          previous = text;
          System.Console.WriteLine("caption:" + text);
          if (++seen == 3) System.Windows.Forms.Application.ExitThread();
        } catch (System.Exception error) {
          failure = error;
          System.Windows.Forms.Application.ExitThread();
        }
      };
      timer.Start();
      System.Console.WriteLine("ready");
      try { System.Windows.Forms.Application.Run(); }
      finally { type.GetMethod("DropPill", flags).Invoke(null, null); }
      if (failure != null) throw failure;
    }
  }
}
`;

for (const host of windowsPowerShellHosts) {
  test(`live caption updates and rendering: ${host.name}`, { skip: !enabled, timeout: 40000 }, async () => {
    const dir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), "ocu-caption-"));
    const script = path.join(dir, "fixture.ps1");
    // Compile the fixture in the same assembly as the unchanged production C#.
    fs.writeFileSync(script, "\ufeff" + compileOnly.replace(/\r?\n"@\s*$/, `\n${fixture}\n"@\n`) + "[CaptionFixture]::Run()\n");
    const banner = new ControlBanner();
    banner.setDir(dir);
    const captions = ["AsterDesk 正在打开 记事本 · Esc 中断", "AsterDesk 正在输入 一段很长很长的测试文字 · Esc 中断", "AsterDesk 正在控制你的电脑 · Esc 中断"];
    const child = spawn(host.executable, ["-NoProfile", "-NonInteractive", "-STA", "-File", script], {
      windowsHide: true, env: { ...process.env, OCU_BANNER_DIR: dir }, stdio: ["pipe", "pipe", "pipe"],
    });
    banner.child = child;
    let stderr = "", buffer = "", seen = [];
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1);
        if (line.startsWith("caption:")) seen.push(line.slice(8));
        if (line === "ready" || line.startsWith("caption:")) {
          if (seen.length < captions.length) banner.setText(captions[seen.length]);
        }
      }
    });
    const deadline = setTimeout(() => child.kill(), 30000);
    try {
      const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
      assert.equal(code, 0, stderr);
      assert.deepEqual(seen, captions);
    } finally {
      clearTimeout(deadline);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      banner.child = null;
      assert.equal(path.dirname(dir), path.resolve(process.env.PI_SCRATCH_DIR || os.tmpdir()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
