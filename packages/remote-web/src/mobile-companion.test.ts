import { afterEach, expect, it, vi } from "vitest";
import { companionPredictionScript } from "./mobile-companion.js";

class Control extends EventTarget {
  value = "";
  textContent = "";
  hidden = true;
  onclick?: () => void;
  focus() {}
}

afterEach(() => { vi.useRealTimers(); });

it.each(["edit", "switch", "attachment", "disconnect", "new turn"])(
  "ignores a late prediction after %s", async action => {
    vi.useFakeTimers();
    const controls = new Map<string, Control>();
    function select(id: string) {
      if (!controls.has(id)) controls.set(id, new Control());
      return controls.get(id)!;
    }
    let resolve!: (result: { prediction: string }) => void;
    const pending = new Promise<{ prediction: string }>(done => { resolve = done; });
    const call = vi.fn(() => pending);
    const change = new Function("$", "call", `
      let currentSession='a',sessionSelection=1,ws={},pendingAttachments=[],turnState={active:false};
      ${companionPredictionScript}
      requestPrediction('t');
      return action=>{
        if(action==='switch')sessionSelection++;
        if(action==='attachment')pendingAttachments.push({});
        if(action==='disconnect')ws=null;
        if(action==='new turn')turnState.active=true;
      }
    `)(select, call);
    await vi.advanceTimersToNextTimerAsync();
    expect(call).toHaveBeenCalledWith("session/get", { sessionId: "a", predictionTurnId: "t" });
    if (action === "edit") {
      const input = select("#prompt");
      input.value = "draft";
      input.dispatchEvent(new Event("input"));
      input.value = "";
    }
    change(action);
    resolve({ prediction: "late" });
    await vi.advanceTimersByTimeAsync(0);
    expect(select("#predictionBar").hidden).toBe(true);
    expect(select("#takePrediction").textContent).toBe("");
  },
);
