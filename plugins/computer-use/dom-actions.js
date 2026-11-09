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

// Read every addressable control. Runs in the page: keep it self-contained and
// free of Node references.
function inventoryExpression({ limit = 400 } = {}) {
  return `(() => {
    const out = [];
    const seen = new Set();
    const nodes = document.querySelectorAll('[data-log]');
    for (const node of nodes) {
      let meta = null;
      try { meta = JSON.parse(node.getAttribute('data-log') || 'null'); } catch { }
      const oid = meta && typeof meta.oid === 'string' ? meta.oid : '';
      if (!oid) continue;
      const rect = node.getBoundingClientRect();
      const style = window.getComputedStyle(node);
      const visible = rect.width > 0 && rect.height > 0
        && style.visibility !== 'hidden' && style.display !== 'none'
        && Number(style.opacity || '1') > 0;
      const label = (node.getAttribute('aria-label') || node.getAttribute('title')
        || (node.textContent || '').trim()).replace(/\\s+/g, ' ').slice(0, 40);
      out.push({
        oid,
        tag: node.tagName.toLowerCase(),
        role: node.getAttribute('role') || '',
        label,
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        visible,
        enabled: node.getAttribute('aria-disabled') !== 'true' && !node.disabled,
      });
      if (out.length >= ${limit}) break;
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

// Click a control by its stable id. Returns the node that was clicked so the
// caller can report what actually happened instead of "ok".
async function clickOid(session, oid, { index = 0, settleMs = CLICK_SETTLE_MS } = {}) {
  const inventory = await session.evaluate(inventoryExpression());
  const node = findNode(inventory, oid, { index });
  if (!node) {
    return {
      ok: false,
      code: "target_not_found",
      oid,
      available: [...new Set((inventory.nodes || []).filter((n) => n.oid && n.visible).map((n) => n.oid))].slice(0, 40),
    };
  }
  if (!node.enabled) return { ok: false, code: "target_disabled", oid, node };
  await clickPoint(session, node.x, node.y, { settleMs });
  return { ok: true, code: "clicked", oid, node };
}

// Type into a control by id. Input.insertText is what CDP offers for text input;
// it bypasses the keyboard layout, which is exactly right for "type this string".
async function typeIntoOid(session, oid, text, { index = 0, commitWithEnter = false } = {}) {
  const inventory = await session.evaluate(inventoryExpression());
  const node = findNode(inventory, oid, { index });
  if (!node) return { ok: false, code: "target_not_found", oid };
  await clickPoint(session, node.x, node.y);
  await session.send("Input.insertText", { text: String(text) });
  if (commitWithEnter) {
    for (const type of ["rawKeyDown", "char", "keyUp"]) {
      await session.send("Input.dispatchKeyEvent", {
        type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: "\r",
      });
    }
  }
  const value = await session.evaluate(
    `(() => { const el = document.activeElement; return el && 'value' in el ? el.value : null; })()`,
  );
  return { ok: true, code: "typed", oid, node, value };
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
  inventoryExpression, clickOid, typeIntoOid, clickPoint, readNowPlaying, findNode, CLICK_SETTLE_MS,
};
