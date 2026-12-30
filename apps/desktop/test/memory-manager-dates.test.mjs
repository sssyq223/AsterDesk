import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/components/UnifiedMemoryManager.tsx", import.meta.url), "utf8");
const compile = (text, require = () => { throw new Error("Unexpected import"); }) => {
  const exported = {};
  const code = ts.transpileModule(text, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function("require", "exports", code)(require, exported);
  return exported;
};
const catalogs = Object.fromEntries(["en", "zh-CN", "zh-TW"].map(locale => {
  const exported = compile(readFileSync(new URL(`../../../packages/i18n/src/locales/${locale}/index.ts`, import.meta.url), "utf8"), name => {
    assert.equal(name, "../en/index.ts");
    return compile(readFileSync(new URL("../../../packages/i18n/src/locales/en/index.ts", import.meta.url), "utf8"));
  });
  return [locale, exported[({ en: "en", "zh-CN": "zhCN", "zh-TW": "zhTW" })[locale]]];
}));
const dateOptions = { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" };
const createdAt = Date.parse("2026-12-18T06:07:00Z");
const updatedAt = Date.parse("2026-12-19T08:09:00Z");
const fixture = (overrides = {}) => ({
  id: "memory", title: "Stored preference", content: "Keep concise replies.",
  scope: "global", scopeKey: "", kind: "preference", status: "active", source: "user",
  pinned: false, revision: 1, accessedAt: updatedAt, createdAt, updatedAt, ...overrides,
});
const walk = root => Array.isArray(root) ? root.flatMap(walk)
  : root && typeof root === "object" ? [root, ...walk(root.props?.children)] : [];
const text = root => root == null || typeof root === "boolean" ? ""
  : Array.isArray(root) ? root.map(text).join("")
    : typeof root === "object" ? text(root.props?.children) : String(root);

// Exercise the production component and its effects. Replace only the external
// host/store, i18n and rendering boundaries, matching memory-manager-reading.
async function run({ records = [fixture()], candidates = [], entries = [], locale = "en" } = {}, body) {
  const slots = [], effects = [], calls = [];
  let cursor = 0, tree;
  const react = {
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
      return [slots[i], value => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }];
    },
    useRef(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i];
    },
    useEffect(effect, deps) {
      const i = cursor++, previous = slots[i];
      if (!previous || deps.some((value, j) => !Object.is(value, previous.deps[j]))) {
        const next = { deps, cleanup: previous?.cleanup };
        slots[i] = next;
        effects.push(() => { next.cleanup?.(); next.cleanup = effect(); });
      }
    },
  };
  const t = key => key.split(".").reduce((value, part) => value?.[part], catalogs[locale]) ?? key;
  const origin = { sessionId: "source", title: "Original evidence", deleted: true };
  const api = {
    async personalProfileHistory() { return { versions: [], currentVersionId: null }; },
    async personalProfileDocument() { return { document: null }; },
    async memorySettingsGet() { return { enabled: true, sessionIds: [], assistant: true }; },
    async manageMemory(args) {
      calls.push(args);
      const base = { memories: [], candidates: [], origins: [], sources: [], partitions: [], total: 0, candidateTotal: 0 };
      if (args.action === "audit") return { ...base, entries };
      if (args.action === "update") {
        const memory = records.find(item => item.id === args.id);
        assert.equal(args.revision, memory.revision);
        Object.assign(memory, { content: args.content, profileSection: args.profileSection, updatedAt: updatedAt + 60_000, revision: memory.revision + 1 });
        return { ...base, memory: { ...memory }, origin };
      }
      assert.equal(args.action, "list");
      const memories = records.filter(item => (!args.scope || item.scope === args.scope) && (!args.status || item.status === args.status));
      return { ...base, memories: memories.slice(args.offset ?? 0, (args.offset ?? 0) + 50), candidates, total: memories.length, candidateTotal: candidates.length,
        origins: [...memories, ...candidates].map(item => ({ ...origin, entityId: item.id })) };
    },
  };
  const useAppStore = select => select({ sessions: [] });
  useAppStore.getState = () => ({ refreshNotifications: async () => {} });
  const jsx = (type, props) => typeof type === "function" ? type(props) : ({ type, props });
  const resolve = name => {
    if (name === "react") return react;
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
    if (name === "react-i18next") return { useTranslation: () => ({ t, i18n: { language: locale, resolvedLanguage: locale } }) };
    if (name === "./PersonalProfileDocument" || name === "./personal-profile" || name === "./use-personal-profile-document") {
      const extension = name === "./PersonalProfileDocument" ? "tsx" : "ts";
      return compile(readFileSync(new URL(`../src/components/${name.slice(2)}.${extension}`, import.meta.url), "utf8"), resolve);
    }
    if (name.endsWith("/api")) return { api };
    if (name.endsWith("/app-store")) return { useAppStore };
    if (name.endsWith("/blocking-overlay")) return { useBlockingOverlay() {} };
    if (name.endsWith("/CentralDialog")) return { CentralDialog: "CentralDialog" };
    if (name.endsWith("/Markdown")) return { Markdown: "Markdown" };
    if (name.endsWith("/ui")) return { Button: "Button", Input: "Input", Textarea: "Textarea" };
    if (name.endsWith(".css")) return {};
    throw new Error(`Unexpected component import: ${name}`);
  };
  const component = compile(source, resolve);
  const before = { document: globalThis.document, HTMLElement: globalThis.HTMLElement };
  globalThis.HTMLElement = class HTMLElement {};
  globalThis.document = { activeElement: null, addEventListener() {}, removeEventListener() {} };
  const nodes = () => walk(tree);
  const flush = async () => {
    for (let pass = 0; pass < 8; pass++) {
      cursor = 0;
      tree = component.UnifiedMemoryManager({ sessionId: "assistant", onClose() {} });
      while (effects.length) effects.shift()();
      await Promise.resolve();
      await Promise.resolve();
    }
  };
  const h = {
    nodes, calls, t, flush,
    rows: () => nodes().filter(node => String(node.props.className).split(" ").includes("memory-manager-row")),
    facts: () => nodes().find(node => node.type === "dl" && node.props.className === "memory-manager-facts"),
    async click(label) {
      const button = nodes().find(node => ["Button", "button"].includes(node.type)
        && (text(node) === label || node.props.children?.[0] === label || walk(node).some(child => child.type === "strong" && text(child) === label)));
      assert.ok(button, `Missing button: ${label}`);
      assert.ok(!button.props.disabled);
      button.props.onClick();
      await flush();
    },
    async change(label, value) {
      const field = nodes().find(node => node.props["aria-label"] === label);
      assert.ok(field, `Missing field: ${label}`);
      field.props.onChange({ target: { value } });
      await flush();
    },
  };
  try { await flush(); await body(h); } finally {
    for (const slot of slots) slot?.cleanup?.();
    globalThis.document = before.document;
    globalThis.HTMLElement = before.HTMLElement;
  }
}
const fact = (h, label) => walk(h.facts()).find(node => node.type === "div"
  && node.props.children?.[0]?.type === "dt" && text(node.props.children[0]) === label)?.props.children[1];
const times = root => walk(root).filter(node => node.type === "time");

for (const locale of ["en", "zh-CN", "zh-TW"]) {
  test(`${locale}: dates appear only in details with localized labels and evidence`, () => run({ locale }, async h => {
    const row = h.rows()[0];
    for (const [label, value] of [[h.t("memoryManager.createdAt"), createdAt], [h.t("memoryManager.updatedAt"), updatedAt]]) {
      assert.ok(!label.startsWith("memoryManager."), "translated date label exists");
      assert.ok(!text(row).includes(label));
      const expected = new Date(value).toLocaleString(locale, dateOptions);
      assert.equal(times(row).length, 0);
      assert.equal(text(fact(h, label)), expected);
    }
    await h.click("Stored preference");
    assert.ok(text(h.facts()).includes("Original evidence"));
    assert.ok(text(h.facts()).includes(h.t("memoryManager.deletedConversationSuffix")));
  }));
}

test("numeric memory dates use milliseconds, including zero and second-shaped numbers", () => run({
  records: [fixture({ createdAt: 0, updatedAt: 1_700_000_000 })],
}, h => {
  assert.equal(times(h.rows()[0]).length, 0);
  assert.equal(times(fact(h, "Updated"))[0].props.dateTime, "1970-01-20T16:13:20.000Z");
  assert.equal(times(fact(h, "Created"))[0].props.dateTime, "1970-01-01T00:00:00.000Z");
}));

test("invalid timestamps render a localized fallback without invalid time elements or audit crashes", async () => {
  for (const invalid of [NaN, Infinity, -Infinity, 8.64e15 + 1, undefined, null, "2026-12-19"]) {
    await run({ records: [fixture({ createdAt: invalid, updatedAt: invalid })], entries: [{ id: 1, kind: "memory_updated", ts: invalid }] }, async h => {
      assert.equal(times(h.rows()[0]).length, 0);
      assert.ok(!text(h.rows()[0]).includes(h.t("memoryManager.dateUnavailable")));
      assert.equal(text(fact(h, "Created")), h.t("memoryManager.dateUnavailable"));
      assert.equal(text(fact(h, "Updated")), h.t("memoryManager.dateUnavailable"));
      await h.click("Audit");
      assert.equal(h.nodes().filter(node => node.type === "time").length, 0);
      assert.ok(h.nodes().some(node => text(node) === h.t("memoryManager.dateUnavailable")));
    });
  }
});

test("daily partition dates stay distinct from record creation and do not expose the assistant ID as a project", () => run({
  records: [fixture({ scope: "daily", scopeKey: '["assistant-private-id","2025-04-03"]' })],
}, h => {
  assert.doesNotMatch(text(h.rows()[0]), /Partition date|2025-04-03/);
  assert.equal(text(fact(h, "Partition date")), "2025-04-03");
  assert.equal(text(fact(h, "Partition date")), "2025-04-03");
  assert.equal(times(fact(h, "Created"))[0].props.dateTime, new Date(createdAt).toISOString());
  assert.ok(!text(h.facts()).includes("assistant-private-id"));
}));

test("malformed daily partitions do not become creation dates or crash the manager", async () => {
  for (const scopeKey of ["null", "{}", "not-json", '["assistant","2026-02-30"]']) {
    await run({ records: [fixture({ scope: "daily", scopeKey })] }, h => {
      assert.equal(text(fact(h, "Partition date")), "Daily partition");
      assert.equal(times(fact(h, "Created"))[0].props.dateTime, new Date(createdAt).toISOString());
    });
  }
});

test("personal profile opens as one complete five-section document", () => {
  const sections = ["work_learning", "personal", "stable_preferences", "current_focus", "recent_activity"];
  const labels = ["Work and learning background", "Personal background", "Stable preferences", "Current focus", "Recent activity"];
  return run({ records: [...sections].reverse().map(section => fixture({ id: section, title: section, content: `Complete prose for ${section}`, profileSection: section })) }, async h => {
    await h.click("Personal profile");
    assert.equal(h.rows().length, 0, "profile has no selectable memory-card list");
    const document = h.nodes().find(node => node.type === "article" && node.props.className === "memory-profile-document");
    assert.ok(document, "profile opens directly as a document");
    assert.deepEqual(walk(document).filter(node => node.type === "h4").map(text), labels);
    assert.equal(walk(document).filter(node => node.type === "Markdown").length, 5);
    assert.ok(!h.nodes().some(node => node.props.className === "memory-manager-pages"));
    await h.click("Edit");
    const inputs = h.nodes().filter(node => node.type === "Textarea");
    assert.equal(inputs.length, 1, "only the active chapter is editable");
    await h.change("Work and learning background", "Focus on reliable dates.");
    inputs[0].props.onKeyDown({ key: "Escape", nativeEvent: { isComposing: false }, preventDefault() {}, stopPropagation() {} });
    await h.flush();
    assert.equal(h.nodes().filter(node => node.type === "Textarea").length, 0);
    assert.equal(h.rows().length, 0);
    assert.equal(h.nodes().some(node => node.type === "footer" || node.type === "details"), false);
    assert.equal(h.nodes().some(node => text(node).includes("Original evidence")), false);
    await h.click("All memories");
    assert.equal(h.rows().length, 5, "other memory categories keep their existing list");
  });
});

test("pending candidates show their own dates without implying confirmation", () => run({
  records: [], candidates: [fixture({ id: "candidate", sessionId: "source", status: "pending" })],
}, async h => {
  await h.click("Awaiting confirmation");
  await h.click("Stored preference");
  assert.equal(times(h.rows()[0]).length, 0);
  assert.equal(times(fact(h, "Created"))[0].props.dateTime, new Date(createdAt).toISOString());
  assert.ok(!text(h.rows()[0]).includes("Confirmed"));
  assert.ok(h.nodes().some(node => text(node) === catalogs.en.memoryManager.candidateReview));
}));

for (const locale of ['en', 'zh-CN', 'zh-TW']) {
  test(`${locale}: an empty profile retains all five localized section headings`, () => run({ locale, records: [] }, async h => {
    await h.click(h.t('memoryManager.profile'));
    assert.equal(h.rows().length, 0);
    assert.equal(h.nodes().filter(n => n.type === 'h4').length, 5);
    assert.equal(h.nodes().filter(n => n.props.className === 'memory-profile-section-empty').length, 5);
    assert.ok(h.nodes().every(n => !text(n).includes('memoryManager.profileSectionEmpty')));
  }));
}

test('profile includes full content beyond 10 and 50 records with legacy section fallback', () => run({
  records: Array.from({ length: 61 }, (_, i) => fixture({ id: `record-${i}`, content: `Full passage ${i}: ${'Long prose. '.repeat(30)}`, profileSection: i === 60 ? undefined : 'stable_preferences' })),
}, async h => {
  await h.click('Personal profile');
  const passages = h.nodes().filter(n => n.type === 'Markdown');
  assert.equal(passages.length, 61);
  assert.ok(passages.some(n => n.props.source.startsWith('Full passage 60:') && n.props.source.length > 240));
  assert.deepEqual(h.calls.filter(c => c.status === 'active').map(c => c.offset), [0, 50]);
  assert.equal(h.nodes().some(n => n.type === 'footer' || n.type === 'details'), false);
  assert.equal(h.nodes().filter(n => n.type === 'time').length, 0);
}));
