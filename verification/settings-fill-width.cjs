/*
  Isolated width check for the Settings destinations that cap their reading
  column (`General`, `AI`).

  Loads a fixture built from the real Settings markup with the real source
  stylesheets in an offscreen Electron window, then measures how much of the
  content pane the cards leave unused on the right. Nothing here touches the
  user profile or any session data.

    apps/desktop/node_modules/electron/dist/electron.exe verification/settings-fill-width.cjs

  `before` is measured against the settings.css snapshot taken before the
  change (scratch/settings-width/settings.before.css), `after` against the live
  source. Both are driven at several app widths; the shell is a flex row, so the
  host element's width stands in for the window width.
*/
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

app.commandLine.appendSwitch("no-sandbox");
app.commandLine.appendSwitch("disable-gpu");
app.commandLine.appendSwitch("disable-gpu-compositing");
app.commandLine.appendSwitch("in-process-gpu");

const REPO = path.resolve(__dirname, "..");
const STYLES = path.join(REPO, "apps", "desktop", "src", "styles");
const SCRATCH = "C:/Users/LENOVO/WorkBuddy AI/2026-09-22-14-41-27/scratch/settings-width";
const WIDTHS = [1024, 1280, 1440, 1600, 1920, 2560];
const read = (file) => fs.readFileSync(file, "utf8");
const shell = ["tokens.css", "base.css", "settings.css", "chat-shell.css"]
  .map((file) => read(path.join(STYLES, file))).join("\n");
const sheet = (variant) => {
  const snapshot = path.join(SCRATCH, "settings.before.css");
  if (variant !== "before" || !fs.existsSync(snapshot)) return shell;
  return shell.replace(read(path.join(STYLES, "settings.css")), read(snapshot));
};

const row = (title, description, control) =>
  `<div class="settings-row"><div class="settings-row-copy"><div class="settings-row-title">${title}</div>` +
  (description ? `<div class="settings-row-desc">${description}</div>` : "") +
  `</div><div class="settings-row-control">${control}</div></div>`;
const card = (heading, rows) =>
  `<section class="settings-card-block">${heading ? `<h3 class="settings-card-heading">${heading}</h3>` : ""}` +
  `<div class="settings-panel">${rows}</div></section>`;
const segment = (labels) =>
  `<div class="settings-segment" role="group">${labels
    .map((label, index) => `<button type="button" class="settings-segment-item${index === 0 ? " active" : ""}">${label}</button>`)
    .join("")}</div>`;
const picker = (label) =>
  `<button type="button" class="settings-language-trigger"><span class="settings-language-trigger-label">${label}</span></button>`;

const nav = `<aside class="settings-nav sidebar-surface"><div class="settings-nav-top">` +
  `<button type="button" class="settings-back">返回应用</button>` +
  `<div class="settings-search-wrap"><input class="settings-search" placeholder="搜索设置"></div></div>` +
  `<div class="settings-nav-scroll">` +
  `<div class="settings-nav-group"><div class="settings-nav-group-label">偏好</div>` +
  ["常规", "AI", "快捷键"].map((label, index) =>
    `<button type="button" class="settings-nav-item${index === 0 ? " active" : ""}">` +
    `<span class="settings-nav-icon"></span><span class="settings-nav-label">${label}</span></button>`).join("") +
  `</div></div></aside>`;

const page = (title, stackClass, cards) =>
  `<div class="settings-shell settings-shell-full"><div class="settings-titlebar"></div>${nav}` +
  `<div class="settings-content"><div class="settings-content-inner"><div class="settings-content-enter">` +
  `<h1 class="settings-section-title"><span>${title}</span></h1>` +
  `<div class="settings-stack ${stackClass}">${cards}</div>` +
  `</div></div></div></div>`;

/* General: appearance pickers, the network proxy block, and close behaviour. */
const general = page("常规", "settings-general",
  card("外观",
    row("主题", "选择界面主题，跟随系统或固定为浅色/深色。", picker("跟随系统")) +
    row("语言", "界面语言，自动跟随系统语言。", picker("简体中文")) +
    row("字体", "界面字体族。", picker("系统默认")) +
    row("字号", "界面基础字号，影响正文与控件。", segment(["小", "中", "大"]) + `<div class="settings-font-size-slider"><span class="settings-font-size-percent">100%</span></div>`)) +
  card("网络代理",
    row("代理模式", "决定请求是否经过代理服务器。", segment(["直连", "系统", "自定义"])) +
    row("代理地址", "自定义代理的地址与端口。", `<input class="settings-proxy-input" value="http://127.0.0.1:7890">`) +
    row("绕过列表", "不走代理的域名，逗号分隔。", `<input class="settings-proxy-input" value="localhost,127.0.0.1">`)) +
  card("关闭行为",
    row("关闭窗口时", "决定点关闭按钮后的动作。", segment(["最小化到托盘", "退出应用"]))));

/* AI: permission mode, default mode, and behaviour defaults. */
const ai = page("AI", "settings-ai",
  card("权限",
    row("权限模式", "决定工具调用前是否需要确认。", segment(["每次询问", "自动接受编辑", "全自动"]))) +
  card("默认值",
    row("模式", "新会话默认使用的模式。", segment(["Agent", "Plan", "Goal"])) +
    row("行为模式", "回答风格与详细程度。", segment(["默认", "简洁", "详细"]))) +
  card("上下文",
    row("上下文用量显示", "环形指示器显示剩余还是已用。", segment(["剩余", "已用"])) +
    row("大段粘贴阈值", "超过该行数的粘贴会折叠为附件。", `<input class="settings-number-control" value="50">`)));

const FIXTURES = { general, ai };

const MEASURE = (stackSelector) => {
  const content = document.querySelector(".settings-content");
  const contentStyle = getComputedStyle(content);
  const contentRect = content.getBoundingClientRect();
  // Inner edge of the content pane's padding box: where cards may end.
  const paneRight = Number((contentRect.right - parseFloat(contentStyle.paddingRight)).toFixed(2));
  const paneLeft = Number((contentRect.left + parseFloat(contentStyle.paddingLeft)).toFixed(2));
  const stack = document.querySelector(stackSelector);
  const stackRect = stack.getBoundingClientRect();
  const cards = [...stack.children].map((node) => {
    const rect = node.getBoundingClientRect();
    return { right: Number((rect.right - paneLeft).toFixed(2)), width: Number(rect.width.toFixed(2)) };
  });
  const rows = [...stack.querySelectorAll(".settings-row")];
  const controls = rows.map((node) => {
    const rect = node.querySelector(".settings-row-control").getBoundingClientRect();
    const cardRect = node.closest(".settings-card-block").getBoundingClientRect();
    // Distance from the control to its own card's right edge.
    return Number((cardRect.right - rect.right).toFixed(2));
  });
  const hostRect = document.getElementById("host").getBoundingClientRect();
  return {
    hostWidth: Number(hostRect.width.toFixed(2)),
    paneWidth: Number((paneRight - paneLeft).toFixed(2)),
    stackWidth: Number(stackRect.width.toFixed(2)),
    cardWidths: cards.map((entry) => entry.width),
    cardRight: cards.map((entry) => entry.right),
    controlInset: controls,
    // Unused pane width to the right of the cards — the reported whitespace.
    rightGap: Number((paneRight - paneLeft - cards[0].width).toFixed(2)),
  };
};

async function run(win, pageName, variant, keys) {
  const stackSelector = pageName === "general" ? ".settings-general" : ".settings-ai";
  for (const key of keys.splice(0)) await win.webContents.removeInsertedCSS(key);
  keys.push(await win.webContents.insertCSS(
    `html,body{margin:0;background:#fff}
     #host{height:900px;display:flex}
     #host > .settings-shell{flex:1}` + "\n" + sheet(variant),
    { cssOrigin: "author" },
  ));

  const samples = [];
  for (const width of WIDTHS) {
    await win.webContents.executeJavaScript(
      `document.documentElement.setAttribute("data-theme","light");
       document.documentElement.setAttribute("data-platform","win32");
       document.body.innerHTML = '<div id="host" style="width:${width}px">' + ${JSON.stringify(FIXTURES[pageName])} + '</div>';`,
    );
    await new Promise((r) => setTimeout(r, 120));
    const measured = await win.webContents.executeJavaScript(`(${MEASURE.toString()})(${JSON.stringify(stackSelector)})`);
    samples.push(measured);
  }

  const shotWidth = 1600;
  await win.webContents.executeJavaScript(
    `document.body.innerHTML = '<div id="host" style="width:${shotWidth}px">' + ${JSON.stringify(FIXTURES[pageName])} + '</div>';`,
  );
  await new Promise((r) => setTimeout(r, 250));
  const shotGeometry = await win.webContents.executeJavaScript(`(${MEASURE.toString()})(${JSON.stringify(stackSelector)})`);
  /* A hidden window throttles frame production, so a capture can hand back the
   * previous layout. Keep taking frames until two agree. */
  let image = await win.webContents.capturePage();
  let settled = false;
  for (let attempt = 0; attempt < 6 && !settled; attempt += 1) {
    await new Promise((r) => setTimeout(r, 150));
    const next = await win.webContents.capturePage();
    settled = next.toPNG().equals(image.toPNG());
    image = next;
  }
  fs.writeFileSync(path.join(SCRATCH, `${pageName}-${variant}.png`), image.toPNG());
  return {
    samples, sheetHasCap: sheet(variant).includes("max-width: 1040px"),
    shotGeometry, shotSize: image.getSize(), shotSettled: settled,
  };
}

app.whenReady().then(async () => {
  // Wide enough that the screenshot covers the whole 1600px layout instead of
  // being clipped at the window edge.
  const win = new BrowserWindow({
    width: 1640, height: 1000, show: false,
    webPreferences: { backgroundThrottling: false },
  });
  const keys = [];
  await win.loadURL("about:blank");
  const results = {};
  for (const pageName of ["general", "ai"]) {
    for (const variant of ["before", "after"]) {
      results[`${pageName}-${variant}`] = await run(win, pageName, variant, keys);
    }
  }
  win.destroy();
  fs.writeFileSync(path.join(__dirname, "settings-fill-width.json"), JSON.stringify(results, null, 2));

  const lines = [];
  for (const [key, entry] of Object.entries(results)) {
    const samples = entry.samples;
    lines.push(`== ${key}`);
    lines.push(`  sheet still caps at 1040px: ${entry.sheetHasCap ? "yes" : "no"}` +
      `  shot ${entry.shotSize.width}x${entry.shotSize.height} settled ${entry.shotSettled ? "yes" : "no"}` +
      `  shot host ${entry.shotGeometry.hostWidth} pane ${entry.shotGeometry.paneWidth}` +
      `  card ${entry.shotGeometry.cardWidths[0]} rightGap ${entry.shotGeometry.rightGap}`);
    for (const sample of samples) {
      lines.push(
        `  host ${String(sample.hostWidth).padStart(7)}  pane ${String(sample.paneWidth).padStart(7)}` +
        `  stack ${String(sample.stackWidth).padStart(7)}  card ${String(sample.cardWidths[0]).padStart(7)}` +
        `  rightGap ${String(sample.rightGap).padStart(7)}` +
        `  controlInset ${JSON.stringify(sample.controlInset)}`,
      );
    }
    const gaps = samples.map((sample) => sample.rightGap);
    const filled = gaps.every((gap) => Math.abs(gap) <= 1);
    const uniform = new Set(samples.map((sample) => sample.cardWidths[0])).size === 1;
    lines.push(`  cards fill the pane at every width: ${filled ? "yes" : "no"}  (max unused ${Math.max(...gaps)}px)`);
    lines.push(`  card width is a fixed cap: ${uniform ? "yes" : "no"}`);
    lines.push("");
  }
  fs.writeFileSync(path.join(__dirname, "settings-fill-width.log"), lines.join("\n") + "\n");
  console.log(lines.join("\n"));
  app.exit(0);
});
