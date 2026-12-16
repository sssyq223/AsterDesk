import { describe, expect, it } from "vitest";
import { mobileClientHtml } from "./mobile-client";

describe("mobile composer session scope", () => {
  it.each(["lan", "relay"] as const)("updates the model toolbar when switching session kinds over %s", mode => {
    const html = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode });
    const script = html.match(/<script>([\s\S]*)<\/script>/)![1];
    const sync = script.slice(script.indexOf("function syncHeaderState("), script.indexOf("function syncSettingsMeta("));
    const classes = new Set<string>();
    const composer = { classList: { toggle(name: string, enabled: boolean) { enabled ? classes.add(name) : classes.delete(name); } } };
    const tasks = { hidden: true };
    const run = new Function("$", `let currentSessionMeta=null;const turnState={active:false};${sync};return session=>{currentSessionMeta=session;syncHeaderState()}`)(
      (selector: string) => selector === "#composer" ? composer : selector === "#assistantTasks" ? tasks : null,
    );
    for (const session of [null, { personalAssistant: true }, { personalAssistant: false }, { personalAssistant: true }, {}]) {
      run(session);
      const assistant = session?.personalAssistant === true;
      expect(classes.has("model-input")).toBe(!assistant);
      expect(tasks.hidden).toBe(!assistant);
    }
    expect(html).toContain(".model-input #assistantModel{display:flex");
    expect(html).toContain("#assistantModel{display:none}");
  });
});
