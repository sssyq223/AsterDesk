import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { UiMessage } from "@asterdesk/shared";
import { useTranscriptScroll } from "../../apps/desktop/src/features/chat/transcript/hooks/useTranscriptScroll";

declare global { var submittedRunwayProbe: () => Promise<unknown>; }
const message = (id: string, role: UiMessage["role"], height: number): UiMessage => ({
  id, role, content: String(height), createdAt: "2026-11-05T00:00:00Z",
});
const settle = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms));
function assert(value: unknown, label: string): asserts value { if (!value) throw Error(label); }

function Fixture({ messages, running }: { messages: UiMessage[]; running: boolean }) {
  const s = useTranscriptScroll({ sessionId: "runway-fixture", messages, hasMoreBefore: false,
    sessionLoading: false, settleInitial: false, isRunning: running, askPending: false,
    approvalPending: false, paneVisible: true, searchTarget: null, readingWindow: false });
  return <div ref={s.wrapRef} style={{ position: "relative", height: 600 }}>
    <div ref={s.scrollRef} data-scroll-owner="transcript" onScroll={s.handleScroll}
      style={{ height: "100%", overflowY: "auto", overflowAnchor: "none" }}>
      <div ref={s.contentRef} style={{ paddingBottom: "calc(100px + var(--submitted-turn-runway, 0px))" }}>
        {messages.map(m => <div key={m.id} data-message-id={m.id} style={{ height: Number(m.content) }}>{m.id}</div>)}
      </div>
    </div>
    <button onClick={s.jumpToLatest} data-jump style={{ position: "absolute", right: 0, bottom: 0 }}>Latest</button>
  </div>;
}

globalThis.submittedRunwayProbe = async () => {
  const results = [];
  for (const scenario of ["wheel-down-at-end", "wheel-up", "history", "explicit-jump", "touch", "keyboard"]) {
    const host = document.createElement("div");
    host.style.width = "700px";
    document.body.append(host);
    const root = createRoot(host);
    let rows = [message("old-user", "user", 600), message("old-answer", "assistant", 600)];
    const render = (running = true) => flushSync(() => root.render(<Fixture messages={rows} running={running} />));
    try {
      render(false);
      await settle();
      rows = [...rows, message("submitted-user", "user", 56)];
      render();
      const startup = performance.now();
      while (performance.now() - startup < 4000) {
        await settle(80);
        const el = host.querySelector<HTMLElement>('[data-scroll-owner="transcript"]')!;
        if (performance.now() - startup > 600 && Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) < 2) break;
      }
      rows = [...rows, message("answer", "assistant", 40)];
      render();
      await settle();
      const scroller = host.querySelector<HTMLElement>('[data-scroll-owner="transcript"]')!;
      const content = scroller.firstElementChild as HTMLElement;
      const sample = () => ({ top: scroller.scrollTop,
        runway: parseFloat(content.style.getPropertyValue("--submitted-turn-runway")) || 0,
        gap: scroller.getBoundingClientRect().bottom - 100 - host.querySelector('[data-message-id="answer"]')!.getBoundingClientRect().bottom,
        distance: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop });
      const before = sample();
      assert(before.gap > 200, `initial answer space missing: ${JSON.stringify(before)}`);
      if (scenario === "explicit-jump") {
        host.querySelector<HTMLButtonElement>('[data-jump]')!.click();
        await settle(350);
        assert(sample().runway === 0 && Math.abs(sample().distance) < 2, "explicit jump must still reach the bottom");
        results.push({ scenario, before, after: sample() });
        continue;
      }
      if (scenario === "touch") scroller.dispatchEvent(new Event("touchmove", { bubbles: true }));
      else if (scenario === "keyboard") scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      else scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: scenario === "wheel-down-at-end" ? 80 : -160, bubbles: true }));
      const movement = scenario === "wheel-down-at-end" ? 0 : scenario === "history" ? -600 : -160;
      scroller.scrollTop += movement;
      const selectedTop = scroller.scrollTop;
      await settle(250);
      const held = sample();
      assert(Math.abs(held.top - selectedTop) < 2, `gesture jumped viewport (${scenario}): ${JSON.stringify({ selectedTop, held })}`);
      assert(held.runway > 0, `gesture deleted answer space (${scenario})`);
      rows = [...rows.slice(0, -1), message("answer", "assistant", 120)];
      render(); await settle(250);
      const growing = sample();
      assert(Math.abs(growing.top - held.top) < 2, `early streaming moved selected position (${scenario})`);
      if (scenario === "history") {
        rows = [...rows.slice(0, -1), message("answer", "assistant", 800)];
        render(); await settle(250);
        assert(Math.abs(sample().top - held.top) < 2, "history reader was pulled to the tail");
      } else {
        assert(Math.abs((held.gap - growing.gap) - 80) < 2, "output did not consume the remaining space naturally");
        // Cross the boundary in small streaming increments: before exhaustion
        // no movement, afterwards exactly the incremental overflow follows.
        for (let height = 140; height <= 800; height += 20) {
          rows = [...rows.slice(0, -1), message("answer", "assistant", height)];
          render(); await settle(35);
          const expected = held.top + Math.max(0, height - 40 - held.gap);
          assert(Math.abs(sample().top - expected) < 2, `stream boundary jumped (${scenario}, height=${height}): ${JSON.stringify(sample())}`);
        }
        assert(sample().runway === 0 && Math.abs(sample().distance) < 2, `natural exhaustion did not start follow (${scenario}): ${JSON.stringify(sample())}`);
      }
      results.push({ scenario, before, held, growing, after: sample() });
    } finally { root.unmount(); host.remove(); }
  }
  return { ok: true, results };
};
