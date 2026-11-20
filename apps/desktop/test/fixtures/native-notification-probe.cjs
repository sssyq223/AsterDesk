// Run with Electron and a temporary compiled delivery module. No Host or renderer
// is started, and no production profile/shortcut is read or changed.
const { app, Notification, shell } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const [deliveryModule, profile, icon] = process.argv.slice(2);
if (!deliveryModule || !profile || !icon) throw new Error("Expected delivery module, isolated profile, and icon");
const { createNativeNotificationDelivery } = require(deliveryModule);
fs.mkdirSync(profile, { recursive: true });
app.setPath("userData", profile);
app.setName("AsterDesk Notification Test");
const appId = `net.aiuo.asterdesk.notification-test.${process.pid}`;
app.setAppUserModelId(appId);
let shortcut;
const evidence = { supported: false, created: 0, logs: [], result: null };
function finish(code = 0) {
  if (shortcut && fs.existsSync(shortcut)) fs.unlinkSync(shortcut);
  fs.writeFileSync(path.join(profile, "result.json"), JSON.stringify(evidence, null, 2));
  app.exit(code);
}
app.whenReady().then(async () => {
  shortcut = path.join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs", `AsterDesk Notification Test ${process.pid}.lnk`);
  fs.mkdirSync(path.dirname(shortcut), { recursive: true });
  evidence.shortcut = shell.writeShortcutLink(shortcut, "create", {
    target: process.execPath, args: process.argv[1], appUserModelId: appId, icon, iconIndex: 0,
  });
  evidence.supported = Notification.isSupported();
  const delivery = createNativeNotificationDelivery({
    supported: () => evidence.supported,
    allowed: () => true,
    icon: () => icon,
    create: options => {
      evidence.created += 1;
      evidence.options = options;
      return new Notification(options);
    },
    activate: () => { evidence.clicked = true; },
    log: (event, data) => evidence.logs.push({ event, ...data }),
    timeoutMs: 8000,
  });
  const notice = {
    id: "isolated-completion", sessionId: "isolated-session", kind: "task",
    title: "AsterDesk 通知测试", body: "正在验证任务完成通知和提示音。当前应用不受影响。",
  };
  const first = delivery.show(notice);
  const duplicate = delivery.show(notice);
  evidence.sharedPromise = first === duplicate;
  evidence.result = await first;
  setTimeout(() => finish(evidence.result.shown ? 0 : 1), 1500);
}).catch(error => { evidence.error = String(error); finish(1); });
