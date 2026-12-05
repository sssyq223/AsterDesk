import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { Markdown } from "../../src/components/Markdown";
import { ToolDetailBlocks } from "../../src/components/ToolDetails";
import { TranscriptSearchContext } from "../../src/lib/transcript-search-context";
import { locateTranscriptSearch } from "../../src/lib/transcript-search-highlight";
import { renderedTextPage, textPageCount, MAX_RENDERED_TEXT_PAGE_CODE_UNITS as PAGE } from "../../src/lib/render-content-limits";
import { en } from "../../../../packages/i18n/src/locales/en/index";
import { zhCN } from "../../../../packages/i18n/src/locales/zh-CN/index";

export async function verifyRenderBudget() {
  const checks: string[] = [];
  const check = (ok: unknown, label: string) => {
    if (!ok) throw new Error(label);
    checks.push(label);
  };
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: en }, "zh-CN": { translation: zhCN } } });
  const host = document.getElementById("root")!;
  const root = createRoot(host);
  let source = "**settled**\n\ntail";
  let streaming = true;
  let tool = false;
  let target: { sessionId: string; messageId: string; query: string; requestId: number } | null = null;
  const render = () => flushSync(() => root.render(
    <I18nextProvider i18n={i18n}><TranscriptSearchContext.Provider value={target}>
      <div data-message-id="fixture">{tool
        ? <ToolDetailBlocks streaming={streaming} blocks={[{ kind: "code", role: "stdout", text: source, lang: "js", highlight: true }]} />
        : <Markdown source={source} animateStreaming={streaming} />}</div>
    </TranscriptSearchContext.Provider></I18nextProvider>,
  ));
  const preview = () => host.querySelector<HTMLPreElement>(".large-text-preview pre")!;
  const controls = () => [...host.querySelectorAll<HTMLButtonElement>(".large-text-preview button")];
  const click = (index: number) => flushSync(() => controls()[index].click());
  const bounded = () => check(preview().textContent!.length <= PAGE, "display stays within one page");
  const mapped = () => {
    const node = preview();
    check(node.textContent === source.slice(Number(node.dataset.sourceStart), Number(node.dataset.sourceEnd)), "exact original source offsets");
  };
  try {
    render();
    const settled = host.querySelector("strong");
    check(settled?.textContent === "settled", "normal Markdown renders emphasis");
    source += "x".repeat(PAGE + 20);
    render(); bounded(); mapped();
    check(host.querySelector("strong") === settled, "settled block DOM survives oversized tail");
    check(controls()[1].disabled, "streaming starts on latest page");
    click(0);
    const readerStart = preview().dataset.sourceStart;
    source += "y".repeat(PAGE);
    render(); bounded(); mapped();
    check(preview().dataset.sourceStart === readerStart, "append does not move reader");
    source += "z".repeat(128 * 1024);
    render(); bounded(); mapped();
    check(preview().dataset.sourceStart === readerStart, "full-source threshold preserves the exact reader offset");
    streaming = false; render();
    check(!controls()[1].disabled, "completion does not resume following");

    source = "s".repeat(20000) + "\n\nt"; streaming = true; render();
    source += "t".repeat(40000); render(); click(0);
    const anchoredText = preview().textContent;
    check(preview().dataset.sourceStart === "20002", "manual tail reading starts at the selected source offset");
    source += "t".repeat(80000); render(); bounded(); mapped();
    check(preview().dataset.sourceStart === "20002" && preview().textContent === anchoredText,
      "expanding to full source preserves the exact selected page and content");

    source = "```js\n" + "r".repeat(PAGE * 2); streaming = true; render();
    bounded(); mapped();
    check(controls()[1].disabled, "source replacement resets to streaming latest");
    source += "appended"; render();
    check(preview().textContent?.endsWith("appended"), "uninterrupted stream follows append");
    streaming = false; render();
    check(controls()[1].disabled, "completion retains latest page");
    click(0); const completedStart = preview().dataset.sourceStart;
    render(); check(preview().dataset.sourceStart === completedStart, "completed reader navigation stays stable");

    for (const isTool of [false, true]) {
      tool = isTool; streaming = true;
      source = "s".repeat(PAGE * 5); render();
      check(controls().length === 2, "following stream does not show a redundant Latest action");
      click(0);
      check(controls()[2]?.textContent === "Latest", "reader navigation exposes a localized Latest action");
      const manualStart = preview().dataset.sourceStart;
      source += "t".repeat(PAGE); render(); bounded(); mapped();
      check(preview().dataset.sourceStart === manualStart, "Latest action does not implicitly resume follow on append");
      while (!controls()[1].disabled) click(1);
      check(controls()[2]?.textContent === "Latest", "manual navigation to the last page still permits resuming follow");
      source += "u".repeat(PAGE) + "LATEST_MARKER"; render();
      check(!preview().textContent?.endsWith("LATEST_MARKER"), "manual last-page navigation remains reader owned");
      click(2); bounded(); mapped();
      check(controls().length === 2 && preview().textContent?.endsWith("LATEST_MARKER"), "Latest returns to the live tail and clears manual ownership");
      source += "v".repeat(PAGE) + "FOLLOW_MARKER"; render(); bounded(); mapped();
      check(controls()[1].disabled && preview().textContent?.endsWith("FOLLOW_MARKER"), "Latest resumes following across a newly appended page");
      click(0); const resumedReaderStart = preview().dataset.sourceStart;
      source += "w".repeat(PAGE); render();
      check(preview().dataset.sourceStart === resumedReaderStart, "navigation can take ownership again after Latest");
      streaming = false; render();
      check(controls().length === 2, "completed output has no streaming follow action");
    }

    tool = true; streaming = false;
    source = "x".repeat(PAGE - 2) + "😀\r\n" + "中文".repeat(PAGE) + "\nEND";
    render();
    let reconstructed = "";
    do {
      bounded(); mapped(); reconstructed += preview().textContent;
      if (controls()[1].disabled) break;
      click(1);
    } while (true);
    check(reconstructed === source, "tool pages exactly reconstruct Unicode and CRLF source");
    let copied = "";
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { copied = text; } } });
    try {
      const button = host.querySelector<HTMLButtonElement>(".tool-row-copy")!;
      flushSync(() => button.click());
      await Promise.resolve();
      check(copied === source, "tool Copy sends the complete original source, not the page");
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    }
    // Put a query across an ordinary page edge; source-aware navigation must
    // reveal the whole match, not just whichever half happened to be mounted.
    tool = false;
    source = "q".repeat(PAGE * 4 - 6) + "NEEDLE" + "p".repeat(PAGE);
    render();
    target = { sessionId: "test", messageId: "fixture", query: "needle", requestId: 1 };
    render(); bounded(); mapped();
    check(preview().textContent?.includes("NEEDLE"), "search navigates to an unmounted, page-crossing hit");
    const match = locateTranscriptSearch(host, "needle", source);
    check(match.ranges.length === 1 && match.ranges[0].toString() === "NEEDLE", "production search highlighter finds original-source hit");
    click(0); const searchReaderStart = preview().dataset.sourceStart;
    source += "append"; render();
    check(preview().dataset.sourceStart === searchReaderStart, "existing search does not repin reader on append");
    target = { ...target }; render();
    check(preview().dataset.sourceStart === searchReaderStart, "same search request with new object identity does not repin reader");
    await i18n.changeLanguage("zh-CN"); render();
    check(controls()[0].textContent === "上一页" && controls()[1].textContent === "下一页", "Chinese pager labels");
    streaming = true; render();
    check(controls()[2]?.textContent === "最新", "Chinese Latest action is translated after search navigation");
    click(2); bounded(); mapped();
    check(controls().length === 2, "Latest clears search navigation ownership");
    source += "z".repeat(PAGE) + "AFTER_SEARCH"; render(); bounded(); mapped();
    check(preview().textContent?.endsWith("AFTER_SEARCH"), "Latest after search resumes follow without repinning to the old hit");
    const unicode = "a".repeat(PAGE - 2) + "😀" + "b".repeat(PAGE - 2) + "😀";
    const pages = Array.from({ length: textPageCount(unicode.length) }, (_, index) => renderedTextPage(unicode, index));
    check(pages.every(page => page.text.length <= PAGE) && pages.map(page => page.text).join("") === unicode, "surrogate-boundary helper reconstruction");
    target = null; streaming = false; tool = false;
    source = "a".repeat(32766) + "😀" + "b".repeat(131072); render();
    target = { sessionId: "test", messageId: "fixture", query: "😀", requestId: 2 };
    render(); bounded(); mapped();
    check(preview().textContent?.includes("😀"), "search reveals an emoji on an adjusted surrogate boundary");
    const emojiMatch = locateTranscriptSearch(host, "😀", source);
    check(emojiMatch.ranges.length === 1 && emojiMatch.ranges[0].toString() === "😀",
      "production highlighter selects the complete boundary emoji");
    check(Number(preview().dataset.sourceStart) === 32766, "emoji search preserves the exact source start");
    target = null;
    while (!controls()[0].disabled) click(0);
    let emojiReconstruction = "";
    do {
      bounded(); mapped(); emojiReconstruction += preview().textContent;
      if (controls()[1].disabled) break;
      click(1);
    } while (true);
    check(emojiReconstruction === source, "pages after emoji search reconstruct the entire exact source");
    return checks;
  } finally { root.unmount(); }
}
