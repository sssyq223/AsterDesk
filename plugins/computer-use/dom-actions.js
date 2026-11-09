"use strict";
// Semantic actions over the protocol channel.
//
// The pixel route has to answer "where is the play button" by looking at a
// screenshot, which depends on the display scale factor, the monitor the window
// is on, the window size, and whether anything is drawn on top. A CEF app already
// knows the answer: it labels its controls with stable ids. This module asks.
//
// 网易云 marks every interactive node with a `data-log` JSON attribute whose `oid`
// is the control name ("btn_pc_playall", "cell_pc_search_nav_bar"). That attribute
// is the addressing scheme; it does not change with resolution or window position.
//
// Clicks go through Input.dispatchMouseEvent at the element's own viewport centre
// rather than element.click(), because these apps rely on real pointer sequences
// for hover state, ripple effects and their own event delegation.
const CLICK_SETTLE_MS = 120;
// Text input is the one CDP call that can be accepted and then never answered (a
// renderer with no input target). It must not be able to hang a caller.
const TYPE_TIMEOUT_MS = 4_000;

// Read every addressable control. Runs in the page: keep it self-contained and
// free of Node references.
//
// Nothing here assumes any particular application. Controls are collected from the
// standard ways a web UI names itself - ARIA roles, native interactive tags, and the
// test ids teams put on their own components - and only then from an app-specific
// adapter. `oid` (网易云's data-log convention) is one such adapter: it is useful
// when present and irrelevant when not, because a control found by role or by its
// visible text is addressable the same way.
function inventoryExpression({ limit = 400 } = {}) {
  return `(() => {
    const out = [];
    const seen = new Set();
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();

    const INTERACTIVE_ROLES = ['button', 'link', 'tab', 'menuitem', 'menuitemcheckbox',
      'menuitemradio', 'checkbox', 'radio', 'switch', 'option', 'slider', 'spinbutton',
      'searchbox', 'textbox', 'combobox', 'treeitem'];
    const TAGS = ['button', 'a', 'select', 'textarea', 'summary', 'input'];

    // The accessible name, in the order the spec prefers.
    const nameOf = (el) => {
      const direct = el.getAttribute('aria-label');
      if (norm(direct)) return norm(direct);
      const ids = el.getAttribute('aria-labelledby');
      if (ids) {
        const named = norm(ids.split(/\\s+/)
          .map((id) => document.getElementById(id))
          .filter(Boolean).map((n) => n.textContent).join(' '));
        if (named) return named;
      }
      for (const attribute of ['title', 'placeholder', 'alt', 'aria-valuetext']) {
        const value = el.getAttribute(attribute);
        if (norm(value)) return norm(value);
      }
      if (el.tagName === 'INPUT' && /^(submit|button|reset)$/i.test(el.type || '')) return norm(el.value);
      return norm(el.textContent).slice(0, 60);
    };

    // Implicit ARIA roles: an input with type=search carries no role attribute but
    // is a searchbox, and treating it as a plain input would make role-scoped
    // addressing miss it in every app that relies on native semantics.
    const IMPLICIT = {
      button: 'button', a: 'link', select: 'combobox', textarea: 'textbox',
      summary: 'button', option: 'option',
    };
    const INPUT_ROLES = {
      search: 'searchbox', text: 'textbox', email: 'textbox', tel: 'textbox',
      url: 'textbox', password: 'textbox', number: 'spinbutton', range: 'slider',
      checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button',
      reset: 'button', file: 'button', color: 'button',
    };
    const roleOf = (el) => {
      const explicit = el.getAttribute('role');
      if (explicit) return explicit.trim();
      const tag = el.tagName.toLowerCase();
      if (tag === 'input') {
        const type = String(el.getAttribute('type') || 'text').toLowerCase();
        return INPUT_ROLES[type] || 'textbox';
      }
      if (tag === 'a' && !el.hasAttribute('href')) return '';
      return IMPLICIT[tag] || '';
    };

    const add = (el, source, key) => {
      if (!el || el.nodeType !== 1) return;
      const ref = source + ':' + key;
      if (seen.has(ref)) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const style = window.getComputedStyle(el);
      const visible = style.visibility !== 'hidden' && style.display !== 'none'
        && Number(style.opacity || '1') > 0;
      seen.add(ref);
      out.push({
        ref,
        source,
        oid: source === 'app' ? key : '',
        tag: el.tagName.toLowerCase(),
        role: roleOf(el),
        label: nameOf(el).slice(0, 40),
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        visible,
        enabled: el.getAttribute('aria-disabled') !== 'true' && !el.disabled,
      });
    };

    const addAll = (selector, source) => {
      let index = 0;
      for (const el of document.querySelectorAll(selector)) {
        if (out.length >= ${limit}) return;
        add(el, source, String(index++) + '|' + (nameOf(el) || el.tagName.toLowerCase()));
      }
    };

    // 1. Native interactive elements and ARIA widgets: the portable layer.
    addAll(TAGS.join(','), 'tag');
    addAll(INTERACTIVE_ROLES.map((role) => '[role="' + role + '"]').join(','), 'role');
    // 2. Test ids, which are the closest thing to a stable public name.
    addAll('[data-testid],[data-test-id],[data-qa],[data-e2e],[data-automation-id]', 'testid');
    // 3. Anything else that bothered to carry an accessible name.
    addAll('[aria-label]', 'aria');
    // 4. App-specific adapter: 网易云 puts an oid inside the data-log JSON attribute.
    for (const node of document.querySelectorAll('[data-log]')) {
      if (out.length >= ${limit}) break;
      let meta = null;
      try { meta = JSON.parse(node.getAttribute('data-log') || 'null'); } catch { }
      const oid = meta && typeof meta.oid === 'string' ? meta.oid : '';
      if (oid) add(node, 'app', oid);
    }

    return { url: location.href, title: document.title, nodes: out };
  })()`;
}

// Click at an element's centre using a real pointer sequence.
async function clickPoint(session, x, y, { settleMs = CLICK_SETTLE_MS } = {}) {
  const base = { x, y, button: "left", clickCount: 1, buttons: 1 };
  await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, buttons: 0 });
  await session.send("Input.dispatchMouseEvent", { type: "mousePressed", ...base });
  await session.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...base });
  if (settleMs) await new Promise((resolve) => setTimeout(resolve, settleMs));
}

function findNode(inventory, oid, { index = 0 } = {}) {
  const matches = (inventory.nodes || []).filter((node) => node.oid === oid && node.visible);
  return matches[index] || null;
}

// Turn whatever the caller has into a predicate over the inventory.
//
// Callers reason in different terms depending on what they know: an app adapter
// knows an oid, a generic caller knows a visible name or a role, and a retrying
// caller knows the ref it saw last time. All three resolve to the same node.
function matcherFor(target) {
  if (typeof target === "string") return (node) => node.oid === target;
  const want = target || {};
  return (node) => {
    if (want.ref && node.ref !== want.ref) return false;
    if (want.oid && node.oid !== want.oid) return false;
    if (want.role && node.role !== want.role) return false;
    if (want.source && node.source !== want.source) return false;
    if (want.name) {
      const name = String(want.name).trim().toLowerCase();
      if (!node.label.toLowerCase().includes(name)) return false;
    }
    return true;
  };
}

// Resolve a target to exactly one visible node, or to a reason it could not be.
function resolveTarget(inventory, target, { index = 0, role } = {}) {
  const matches = (inventory.nodes || []).filter((node) => {
    if (!node.visible) return false;
    if (role && node.role !== role) return false;
    return matcherFor(target)(node);
  });
  return matches[index] || null;
}

// Click a control. `target` is an oid string (app adapter), or an object with any
// of { ref, oid, role, name, source }. Returns the node that was clicked so the
// caller can report what actually happened instead of "ok".
async function clickTarget(session, target, { index = 0, settleMs = CLICK_SETTLE_MS } = {}) {
  const inventory = await session.evaluate(inventoryExpression());
  const node = resolveTarget(inventory, target, { index });
  if (!node) {
    return {
      ok: false,
      code: "target_not_found",
      target: typeof target === "string" ? { oid: target } : target,
      // Offer what is actually reachable, so the caller can correct itself instead
      // of guessing again. Names first, because those exist in every app.
      available: (inventory.nodes || []).filter((n) => n.visible && n.label)
        .slice(0, 40).map((n) => ({ ref: n.ref, role: n.role, label: n.label })),
    };
  }
  if (!node.enabled) return { ok: false, code: "target_disabled", node };
  await clickPoint(session, node.x, node.y, { settleMs });
  return { ok: true, code: "clicked", node };
}

// Back-compat for the app-adapter call sites and their tests: an oid is a target.
async function clickOid(session, oid, options = {}) {
  return clickTarget(session, oid, options);
}

// Type into a control. Input.insertText is what CDP offers for text input; it
// bypasses the keyboard layout, which is right for "type this string".
//
// The click first is not optional: these apps only wire their own handlers to a
// focused control, so text inserted into an unfocused element is silently dropped.
async function typeIntoTarget(session, target, text, { index = 0, commitWithEnter = false, timeoutMs = TYPE_TIMEOUT_MS } = {}) {
  const inventory = await session.evaluate(inventoryExpression());
  const node = resolveTarget(inventory, target, { index });
  if (!node) return { ok: false, code: "target_not_found", target };
  // Every pointer and key delivery is wrapped: a renderer without an input target
  // answers with a protocol error rather than doing nothing, and that must reach
  // the caller as a reason to fall back, never as a thrown exception.
  try {
    await clickPoint(session, node.x, node.y);
  } catch {
    return { ok: false, code: "input_rejected", target, node };
  }
  // Two ways this can fail without telling us anything useful: a renderer with no
  // input target answers Input.insertText with a protocol error, and one that never
  // surfaces focus never answers at all. Both must come back as a reason, not hang
  // or throw, so the caller can fall back to the semantic or pixel route.
  let failure = null;
  try {
    await withTimeout(
      session.send("Input.insertText", { text: String(text) }),
      timeoutMs,
      "input_timeout",
    );
  } catch (error) {
    failure = /input_timeout/.test(String(error && error.message)) ? "input_timeout" : "input_rejected";
  }
  if (failure) return { ok: false, code: failure, target, node };
  if (commitWithEnter) {
    for (const type of ["rawKeyDown", "char", "keyUp"]) {
      await session.send("Input.dispatchKeyEvent", {
        type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: "\r",
      }).catch(() => {});
    }
  }
  const value = await session.evaluate(
    `(() => { const el = document.activeElement; return el && 'value' in el ? el.value : null; })()`,
  ).catch(() => null);
  if (value === null || value === undefined) {
    return { ok: false, code: "no_focus", target, node, value };
  }
  return { ok: true, code: "typed", node, value };
}

function withTimeout(promise, ms, message) {
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(message)), ms);
      if (typeof timer.unref === "function") timer.unref();
    }),
  ]);
}

async function typeIntoOid(session, oid, text, options = {}) {
  return typeIntoTarget(session, oid, text, options);
}

// What the app is showing right now, read from its own DOM.
async function readNowPlaying(session) {
  return session.evaluate(`(() => {
    const text = (el) => (el ? (el.textContent || '').trim().replace(/\\s+/g, ' ') : '');
    const pick = (selectors) => {
      for (const selector of selectors) {
        const el = document.querySelector(selector);
        if (el && text(el)) return text(el);
      }
      return '';
    };
    const playing = document.querySelector('[aria-label*="暂停"], [title*="暂停"]');
    return {
      title: pick(['[class*="songName"]', '[class*="SongName"]', '[class*="title"]']),
      artist: pick(['[class*="artist"]', '[class*="Artist"]']),
      playing: Boolean(playing),
    };
  })()`);
}

module.exports = {
  inventoryExpression, clickTarget, clickOid, typeIntoTarget, typeIntoOid, clickPoint,
  readNowPlaying, findNode, resolveTarget, matcherFor, CLICK_SETTLE_MS,
};
