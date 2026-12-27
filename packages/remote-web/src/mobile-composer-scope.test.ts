import { describe, expect, it } from "vitest";
import { mobileClientHtml } from "./mobile-client";

describe("mobile composer session scope", () => {
  it.each(["lan", "relay"] as const)("updates the model toolbar when switching session kinds over %s", mode => {
    const html = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode });
    const script = html.match(/<script>([\s\S]*)<\/script>/)![1];
    const sync = script.slice(script.indexOf("function syncComposerPlaceholder("), script.indexOf("function syncSettingsMeta("));
    const classes = new Set<string>();
    const composer = { classList: { toggle(name: string, enabled: boolean) { enabled ? classes.add(name) : classes.delete(name); } } };
    const tasks = { hidden: true };
    const prompt = { placeholder: "", setAttribute(name: string, value: string) { if (name === "placeholder") this.placeholder = value; } };
    const run = new Function("$", `let currentSessionMeta=null;const turnState={active:false};${sync};return session=>{currentSessionMeta=session;syncHeaderState()}`)(
      (selector: string) => selector === "#composer" ? composer : selector === "#assistantTasks" ? tasks : selector === "#prompt" ? prompt : null,
    );
    for (const session of [null, { personalAssistant: true }, { personalAssistant: false }, { personalAssistant: true }, {}]) {
      run(session);
      const assistant = session?.personalAssistant === true;
      expect(classes.has("model-input")).toBe(!assistant);
      expect(tasks.hidden).toBe(!assistant);
      expect(prompt.placeholder).toBe(assistant ? "发送消息" : "输入 / 使用命令 · @ 引用文件");
    }
    expect(html).toContain(".model-input #assistantModel{display:flex");
    expect(html).toContain("#assistantModel{display:none}");
    expect(html).not.toContain("prompt.setAttribute('placeholder','发送消息')");
    expect(html).toContain("grid-template-columns:auto minmax(0,1fr)");
  });

  it.each(["lan", "relay"] as const)("orders upload, context meter, and model like the desktop toolbar over %s", mode => {
    const html = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode });
    const left = html.slice(html.indexOf('<div class="toolbar-left">'), html.indexOf('<div class="toolbar-right">'));
    const right = html.slice(html.indexOf('<div class="toolbar-right">'), html.indexOf('<div id="contextPanel"'));
    expect(left).toContain('id="attach"');
    expect(left).not.toContain('id="assistantModel"');
    const positions = ['id="context"', 'id="assistantModel"', 'id="modelThinkingControl"', 'id="enhance"', 'id="send"']
      .map(token => right.indexOf(token));
    expect(positions.every(index => index >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(html).toContain('id="chatSheetCopyLink"');
    expect(html).toContain(".attachment-thumb{width:28px;height:28px");
    expect(html).toContain(".composer-toolbar #send{width:26px;height:26px");
  });
});
