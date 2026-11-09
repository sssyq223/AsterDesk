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
    const OCU_REFS = (globalThis.__ocuRefs ||= new Map());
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
      // Keep a live handle so the click can hit-test the *same* element it
      // inventoried, rather than re-deriving one from coordinates. A Map on the
      // page keeps that exact reference with no DOM footprint; if the app
      // re-renders, the entry goes stale and the hit test says so.
      OCU_REFS.set(ref, el);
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
//
// The hover is advisory: some apps only arm their handlers after a mousemove. Its
// acknowledgement, however, can be held until the compositor produces another frame,
// and a window that is not on screen never does - which made one click cost exactly
// five seconds while the press and release answered in milliseconds. The click is
// what delivers, so the move is sent without waiting for its answer.
const HOVER_ACK_CAP_MS = 250;

async function clickPoint(session, x, y, { settleMs = CLICK_SETTLE_MS } = {}) {
  const hover = session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, buttons: 0 })
    .catch(() => {});
  const base = { x, y, button: "left", clickCount: 1, buttons: 1 };
  await session.send("Input.dispatchMouseEvent", { type: "mousePressed", ...base });
  await session.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...base });
  // Give the hover a bounded head start at most; never block the click on it.
  await Promise.race([hover, new Promise((resolve) => {
    const timer = setTimeout(resolve, HOVER_ACK_CAP_MS);
    if (typeof timer.unref === "function") timer.unref();
  })]);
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
//
// A name match on a container is the trap here: a page whose whole text begins with
// the requested words matches too, and it is the largest element on screen. Taking
// the first match clicked the middle of the page and reported success. So a name
// search prefers the smallest match, which is the control rather than the wrapper
// around it. An oid or ref is exact and keeps document order.
function targetArea(node) {
  const w = Number(node && node.w);
  const h = Number(node && node.h);
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? w * h : Number.MAX_SAFE_INTEGER;
}

function resolveTarget(inventory, target, { index = 0, role } = {}) {
  const matches = (inventory.nodes || []).filter((node) => {
    if (!node.visible) return false;
    if (role && node.role !== role) return false;
    return matcherFor(target)(node);
  });
  const byName = typeof target !== "string" && target && (target.name || target.text);
  if (byName && matches.length > 1) {
    const ranked = [...matches].sort((a, b) => targetArea(a) - targetArea(b));
    return ranked[index] || null;
  }
  return matches[index] || null;
}

// Find a control by the text it shows, for anything that was never given a name.
//
// List rows, song titles and menu entries frequently carry no aria-label, role or
// test id - only text. Matching an inventory label would not help, because a
// container's label is the concatenation of everything inside it, so the search here
// runs over the live DOM and keeps the smallest visible element whose text contains
// the request. Smallest is the point: a page-sized wrapper also contains the text,
// and picking it would click the middle of the page.
const MAX_TEXT_TARGET_LENGTH = 400;
function textExpression(text) {
  return `(() => {
    const OCU_REFS = (globalThis.__ocuRefs ||= new Map());
    const want = ${JSON.stringify(String(text))}.trim().toLowerCase();
    if (!want) return { found: false };
    const skip = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'HTML', 'BODY']);
    let best = null;
    let key = 0;
    for (const el of document.querySelectorAll('*')) {
      if (skip.has(el.tagName)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) continue;
      if (rect.bottom < 0 || rect.right < 0) continue;
      if (rect.top > innerHeight || rect.left > innerWidth) continue;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') continue;
      const shown = (el.innerText || el.textContent || '').trim().toLowerCase();
      if (!shown || shown.length > ${MAX_TEXT_TARGET_LENGTH}) continue;
      if (!shown.includes(want)) continue;
      const area = rect.width * rect.height;
      if (!best || area < best.area) {
        const textRef = 'text:' + (++key);
        OCU_REFS.set(textRef, el);
        best = {
          found: true, area,
          key: textRef,
          tag: el.tagName.toLowerCase(),
          label: (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 40),
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          w: Math.round(rect.width),
          h: Math.round(rect.height),
          exact: shown === want,
        };
      }
    }
    return best || { found: false };
  })()`;
}

async function findText(session, text) {
  const hit = await session.evaluate(textExpression(text));
  return hit && hit.found ? hit : null;

}

// Which element would actually receive this click?
//
// elementFromPoint alone cannot tell "the dialog is covering it" from "you aimed
// at empty space": with a full-viewport mask both return the same node, and for an
// empty area it returns <body>. The discriminating fact is whether the hit lands
// inside the *intended* element, so the answer needs the element, not just the
// point. Codex's browser skill hit-tests the same way (and compares against the
// target's chain), and so does Playwright, so this is the portable shape rather
// than a 网易云 specific guess.
//
// Two details are easy to get wrong:
//  - Hit-test the *visible* rect. A control scrolled half out of view has a
//    geometric centre that is not on screen, and testing there reports a block
//    that does not exist.
//  - Do not give up on the first blocked point. An inner span or label may sit a
//    few pixels off centre and be perfectly clickable.
const HIT_INSET = 3;
function hitTestExpression(key, hint) {
  return `(() => {
    const OCU_REFS = (globalThis.__ocuRefs ||= new Map());
    const el = OCU_REFS.get(${JSON.stringify(String(key || ""))});
    const describe = (node) => {
      if (!node) return null;
      const st = window.getComputedStyle(node);
      const r = node.getBoundingClientRect();
      return {
        tag: node.tagName ? node.tagName.toLowerCase() : '',
        class: String(node.className || '').slice(0, 60),
        zIndex: st.zIndex,
        position: st.position,
        pointerEvents: st.pointerEvents,
        // An overlay is rarely where the hit lands: the face of a modal is a plain
        // static box, and the element that actually owns the window is an ancestor.
        // Nor is the parent of the hit often the interesting one.
        area: Math.round(r.width * r.height),
      };
    };
    // Was this hit swallowed by a layer that owns the whole window? Answer from the
    // whole ancestor chain, because the mask sits above the thing it hit.
    const overlayOf = (node) => {
      let found = null;
      for (let n = node; n && n.nodeType === 1; n = n.parentElement) {
        const st = window.getComputedStyle(n);
        if (st.position !== 'fixed' && st.position !== 'absolute') continue;
        const r = n.getBoundingClientRect();
        if (r.width < innerWidth * 0.9 || r.height < innerHeight * 0.9) continue;
        found = describe(n); // keep walking: the outermost layer owns the window
      }
      return found;
    };
    if (!el || !el.isConnected) return { verdict: 'unpositioned', reason: 'stale_ref' };
    const raw = el.getBoundingClientRect();
    if (raw.width < 1 || raw.height < 1) return { verdict: 'unpositioned', reason: 'no_geometry' };
    // Only the part that is actually on screen can receive a click.
    const vx1 = Math.max(raw.left, 0), vy1 = Math.max(raw.top, 0);
    const vx2 = Math.min(raw.right, innerWidth), vy2 = Math.min(raw.bottom, innerHeight);
    if (vx2 - vx1 < 1 || vy2 - vy1 < 1) {
      return { verdict: 'unpositioned', reason: 'offscreen', rect: [Math.round(raw.left), Math.round(raw.top), Math.round(raw.width), Math.round(raw.height)] };
    }
    const cx = (vx1 + vx2) / 2, cy = (vy1 + vy2) / 2;
    const ix = Math.min(${HIT_INSET}, (vx2 - vx1) / 4);
    const iy = Math.min(${HIT_INSET}, (vy2 - vy1) / 4);
    const candidates = [
      { x: cx, y: cy },
      { x: vx1 + ix, y: vy1 + iy },
      { x: vx2 - ix, y: vy1 + iy },
      { x: vx1 + ix, y: vy2 - iy },
      { x: vx2 - ix, y: vy2 - iy },
    ];
    // <label> forwards clicks to its control, so a hit inside it still counts.
    const related = new Set([el]);
    if (el.labels) for (const l of el.labels) related.add(l);
    if (el.htmlFor) { const c = document.getElementById(el.htmlFor); if (c) related.add(c); }
    const accepts = (node) => {
      if (!node) return false;
      for (const base of related) if (base === node || base.contains(node)) return true;
      // The control may be *inside* the element we aimed at (an icon in a button).
      if (node.contains && node.contains(el)) return true;
      return false;
    };
    const hits = [];
    for (const c of candidates) {
      const px = Math.round(c.x), py = Math.round(c.y);
      const node = document.elementFromPoint(px, py);
      hits.push({ point: [px, py], node });
      if (accepts(node)) return { verdict: 'clear', point: [px, py], target: describe(el) };
    }
    const first = hits[0] || { point: null, node: null };
    const blocker = describe(first.node);
    const intended = describe(el);
    // Report the layer that owns the window, not just the pixel under the cursor:
    // "a dialog is open" is actionable, "this div is in the way" is not.
    const overlay = overlayOf(first.node);
    // A modal often lives in a child document (payments, logins, ads). Those never
    // appear in this page's tree or the accessibility tree, so the caller has to be
    // told that re-reading the tree is pointless here.
    // Deliberately NOT hunting for the close button: a guessed dismiss target is a
    // click we would be recommending, and a wrong guess sends the caller to click
    // something else entirely. Naming the blocker is the honest part; choosing the
    // way out belongs to whoever can see the screen.
    return {
      verdict: 'blocked',
      point: first.point,
      intended,
      blocker: overlay ? { ...overlay, hit: blocker } : blocker,
      coversViewport: Boolean(overlay),
      separateDocument: Boolean(first.node && first.node.tagName === 'IFRAME'),
    };
  })()`;
}

async function hitTest(session, key, hint) {
  if (!key) return null;
  try {
    const result = await session.evaluate(hitTestExpression(key, hint));
    return result && result.verdict ? result : null;
  } catch {
    return null;
  }
}

// A hit test that says the click would land elsewhere is a refusal, not a warning:
// the action is only safe to deliver when its outcome can be attributed to it.
function blockedClick(hit, node, matchedBy) {
  if (!hit || hit.verdict === "clear") return null;
  const base = {
    ok: false,
    code: hit.verdict === "unpositioned" ? "target_unpositioned" : "click_blocked",
    node,
    matched_by: matchedBy,
    hit_test: hit,
    sent: 0,
    // A hit test is proof, not a guess: another route would aim at the same point
    // and be eaten by the same blocker. Falling back would silently undo the
    // refusal, so the caller has to be told instead.
    terminal: true,
  };
  if (hit.verdict === "blocked") {
    const blocker = hit.blocker || {};
    const where = [blocker.tag, blocker.class].filter(Boolean).join(".");
    const hitTag = blocker.hit && blocker.hit.tag ? blocker.hit.tag : "";
    // Say what blocked the click and what kind of thing the caller is dealing with.
    // Do not prescribe the way out: the caller can see the screen, and a guessed
    // "click here to dismiss" is the kind of advice that gets a purchase confirmed.
    const advice = hit.separateDocument
      ? "The click would land in a <" + hitTag + ">: a separate document (payment, login or ad dialog) that is not part of this page's tree, so no amount of re-reading the tree will ever show or dismiss it. Either close it the way a user would, or observe the screen and click it by pixel."
      : hit.coversViewport
        ? "A modal layer <" + where + "> covers the whole window, so every click lands on it. Deal with the dialog first, then retry this click."
        : "<" + where + "> would receive this click instead of the target. Dismiss it, or aim at a different control.";
    return { ...base, reason: "occluded", advice };
  }
  if (hit.verdict === "aim_miss") {
    return {
      ...base,
      reason: hit.reason || "point_outside_target",
      advice: "The computed point is not inside the element you named, so the coordinates are wrong -- re-read the tree and use the element's own frame instead of guessing a position.",
    };
  }
  return {
    ...base,
    reason: hit.reason || "no_geometry",
    advice: "The element has no box on screen (zero size, or scrolled out of view). Re-observe before clicking.",
  };
}

// Click a control. `target` is an oid string (app adapter), or an object with any
// of { ref, oid, role, name, source }. Returns the node that was clicked so the
// caller can report what actually happened instead of "ok".
async function clickTarget(session, target, { index = 0, settleMs = CLICK_SETTLE_MS } = {}) {
  const inventory = await session.evaluate(inventoryExpression());
  const node = resolveTarget(inventory, target, { index });
  if (!node) {
    // A named control that is not in the inventory is the common failure: rows and
    // list entries are often text-only. Try the text before giving up, so "click the
    // song called X" works in apps whose rows were never labelled.
    const wanted = typeof target === "string"
      ? ""
      : String(target?.name || (target?.text != null ? target.text : "") || "").trim();
    const byText = wanted ? await findText(session, wanted).catch(() => null) : null;
    if (byText) {
      const hit = await hitTest(session, byText.key, wanted);
      const blocked = blockedClick(hit, byText, "text");
      if (blocked) return blocked;
      await clickPoint(session, hit && hit.point ? hit.point[0] : byText.x,
        hit && hit.point ? hit.point[1] : byText.y, { settleMs });
      return { ok: true, code: "clicked", node: { ...byText, matched_by: "text", hit_verdict: hit ? hit.verdict : "unchecked" } };
    }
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
  // A bare container is not a click target even when its text matches: clicking its
  // centre means clicking whatever happens to be in the middle of that box. When the
  // only thing that matched by name is a container, the text layer is asked for the
  // actual element that shows the words.
  if (isBareContainer(node)) {
    const wanted = typeof target === "string"
      ? ""
      : String(target?.name || (target?.text != null ? target.text : "") || "").trim();
    const byText = wanted ? await findText(session, wanted).catch(() => null) : null;
    if (byText) {
      const hit = await hitTest(session, byText.key, wanted);
      const blocked = blockedClick(hit, byText, "text");
      if (blocked) return blocked;
      await clickPoint(session, hit && hit.point ? hit.point[0] : byText.x,
        hit && hit.point ? hit.point[1] : byText.y, { settleMs });
      return { ok: true, code: "clicked", node: { ...byText, matched_by: "text", hit_verdict: hit ? hit.verdict : "unchecked" } };
    }
  }
  // Never fire a click we can already prove will land on something else. A delivered
  // click whose outcome cannot be attributed is worse than a refusal: the caller
  // cannot tell "it worked but the tree did not change" from "a dialog ate it", and
  // whatever it does next is a guess.
  const hit = await hitTest(session, node.ref, node.label);
  const blocked = blockedClick(hit, node, "inventory");
  if (blocked) return blocked;
  const point = hit && hit.point ? hit.point : [node.x, node.y];
  await clickPoint(session, point[0], point[1], { settleMs });
  return { ok: true, code: "clicked", node: { ...node, matched_by: "inventory", hit_verdict: hit ? hit.verdict : "unchecked" } };
}

const CONTAINER_TAGS = new Set(["div", "p", "section", "main", "nav", "header", "footer", "article"]);

// Interactive only through its text: no role, no click affordance of its own.
function isBareContainer(node) {
  if (!node) return false;
  if (node.role) return false;
  if (!CONTAINER_TAGS.has(String(node.tag || "").toLowerCase())) return false;
  return true;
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
async function typeIntoTarget(session, target, text, { index = 0, commitWithEnter = false, timeoutMs = TYPE_TIMEOUT_MS, replace = true } = {}) {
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
  // A search box keeps what was there before: inserting text would leave it holding
  // "old query" plus "new query", which searches for neither. The existing content
  // is selected first so the insert replaces it. The selection is set on the control
  // rather than with Ctrl+A, because a synthetic select-all is itself a keyboard
  // gesture that many apps claim for their own shortcuts.
  let previous = null;
  if (replace) {
    previous = await session.evaluate(`(() => {
      const el = document.activeElement;
      if (!el) return null;
      if ('value' in el && typeof el.value === 'string') {
        const before = el.value;
        try { el.setSelectionRange(0, before.length); } catch { }
        return before;
      }
      if (el.isContentEditable) {
        const before = el.textContent || '';
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        return before;
      }
      return null;
    })()`).catch(() => null);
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
  return { ok: true, code: "typed", node, value, previous };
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
//
// A document-wide "[class*=title]" picks whatever happens to be first on the page,
// which reads as a confident answer that is simply wrong. Only the player region is
// considered, and a field that cannot be found there comes back empty rather than
// borrowed from somewhere else.
async function readNowPlaying(session) {
  return session.evaluate(`(() => {
    const clean = (value) => String(value || '').trim().replace(/\\s+/g, ' ');
    const near = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top > innerHeight * 0.6;
    };
    // The player strip is the bottom of the window; within it, the control that
    // names the track is the first non-empty one of these shapes.
    const playerOf = (patterns) => {
      for (const pattern of patterns) {
        for (const el of document.querySelectorAll(pattern)) {
          if (!near(el)) continue;
          const name = clean(el.getAttribute('aria-label') || el.textContent);
          if (name) return name;
        }
      }
      return '';
    };
    const playing = [...document.querySelectorAll('[aria-label],[title]')]
      .some((el) => /暂停|pause/i.test(el.getAttribute('aria-label') || el.getAttribute('title') || ''));
    return {
      title: playerOf(['[class*="songName"]', '[class*="SongName"]', '[class*="audioname"]', '[class*="song-name"]']),
      artist: playerOf(['[class*="artist"]', '[class*="Artist"]']),
      playing,
    };
  })()`);
}

module.exports = {
  inventoryExpression, clickTarget, clickOid, typeIntoTarget, typeIntoOid, clickPoint,
  readNowPlaying, findNode, resolveTarget, matcherFor, CLICK_SETTLE_MS,
  textExpression, findText,
};
