// Real Chromium decoder/lifecycle checks in a throwaway profile. No app, provider,
// system notification, production identity or user settings are started/touched.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite/package.json"))("esbuild");
const directory = mkdtempSync(join(tmpdir(), "asterdesk-sound-electron-"));
const resultFile = join(directory, "result.json");
const main = join(directory, "main.cjs");
const source = `
import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createNotificationAudioPlayer } from ${JSON.stringify(resolve("electron/main/notification-audio-player.ts"))};
import { importNotificationSound, readNotificationSound } from ${JSON.stringify(resolve("electron/main/notification-sound.ts"))};
app.setPath('userData',${JSON.stringify(join(directory, "profile"))});
app.commandLine.appendSwitch('mute-audio');
const checks=[];
const check=(value,label)=>{assert.ok(value,label);checks.push(label);};
const player=createNotificationAudioPlayer();
app.on('window-all-closed',()=>{});
(async()=>{try{
 await app.whenReady();
 // 50 ms PCM WAV, so completion is a real decoder edge, not a test sleep.
 const wav=Buffer.alloc(44+800);wav.write('RIFF',0);wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);
 wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(8000,24);
 wav.writeUInt32LE(16000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(800,40);
 const data='data:audio/wav;base64,'+wav.toString('base64');
 await player.play(data);
 check(BrowserWindow.getAllWindows().length===0,'decoder completion destroys its hidden window');
 const pending=player.play(data);
 const window=BrowserWindow.getAllWindows()[0];
 check(window && !window.isVisible(),'playback never shows or focuses a window');
 const prefs=window.webContents.getLastWebPreferences();
 check(prefs.sandbox && prefs.contextIsolation && !prefs.nodeIntegration && prefs.webSecurity,'audio stays sandboxed with web security');
 player.stop();await pending;
 check(BrowserWindow.getAllWindows().length===0,'stop during navigation releases the player');
 const first=player.play(data);const second=player.play(data);await Promise.all([first,second]);
 check(BrowserWindow.getAllWindows().length===0,'replacement playback releases both decoders');
 await assert.rejects(player.play('data:audio/mpeg;base64,SUQzYmFk'));
 check(BrowserWindow.getAllWindows().length===0,'decode failures are observable and release the player');
 if(process.env.ASTERDESK_TEST_NOTIFICATION_AUDIO){
   const imported=await importNotificationSound(process.env.ASTERDESK_TEST_NOTIFICATION_AUDIO,${JSON.stringify(join(directory, "assets"))});
   const data=await readNotificationSound(imported,${JSON.stringify(join(directory, "assets"))});
   await player.play(data);
   check(BrowserWindow.getAllWindows().length===0,'the explicitly supplied MP3 imports and completes real decoder playback');
 }
 writeFileSync(${JSON.stringify(resultFile)},JSON.stringify({ok:true,checks}));
}catch(error){writeFileSync(${JSON.stringify(resultFile)},JSON.stringify({ok:false,checks,error:String(error.stack||error)}));process.exitCode=1;}
finally{player.stop();app.exit(process.exitCode||0);}})();
`;
try {
  await build({ stdin: { contents: source, resolveDir: process.cwd(), sourcefile: "notification-sound-fixture.ts", loader: "ts" }, bundle: true, platform: "node", format: "cjs", outfile: main, external: ["electron"] });
  const environment = { ...process.env };
  delete environment.ELECTRON_RUN_AS_NODE;
  const executable = process.env.ASTERDESK_TEST_ELECTRON ?? require("electron");
  const child = spawn(executable, [main], { env: environment, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", data => { output += data; });
  child.stderr.on("data", data => { output += data; });
  const timeout = setTimeout(() => child.kill(), 45000);
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); }).finally(() => clearTimeout(timeout));
  const result = JSON.parse(readFileSync(resultFile, "utf8"));
  assert.equal(result.ok, true, JSON.stringify({ ...result, output }));
  assert.equal(code, 0, output);
  console.log(JSON.stringify(result, null, 2));
} finally {
  rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
