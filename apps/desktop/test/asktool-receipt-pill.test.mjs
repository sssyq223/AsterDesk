import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const messageStyle = readFileSync(
  new URL("../../../packages/chat-ui/src/messages.css", import.meta.url),
  "utf8",
);
const workLinkStyle = readFileSync(
  new URL("../src/components/assistant-work-links.css", import.meta.url),
  "utf8",
);

/** Pull one rule body so assertions cannot drift into a neighbouring selector. */
const ruleBody = (css, selector) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\})${escaped}\\s*\\{([^}]*)\\}`, "m").exec(css);
  assert.ok(match, `missing rule ${selector}`);
  return match[1];
};

test("a settled asktool receipt is a content-width pill, never a full-bleed card", () => {
  const receipt = ruleBody(messageStyle, ".asktool-decision-receipt");
  const trigger = ruleBody(messageStyle, ".asktool-decision-trigger");

  // A 100% receipt would paint a one-line acknowledgement across the whole
  // transcript band and outweigh the prose it refers to. Anchor at the
  // declaration start so `max-width: 100%` is not mistaken for `width: 100%`.
  assert.doesNotMatch(receipt, /(?:^|[;{\n])\s*width:\s*100%/);
  assert.doesNotMatch(trigger, /(?:^|[;{\n])\s*width:\s*100%/);
  assert.match(trigger, /max-width:\s*100%/);
  assert.match(trigger, /display:\s*inline-flex/);
});

test("the receipt pill reuses the dispatch-row geometry instead of the tile defaults", () => {
  const trigger = ruleBody(messageStyle, ".asktool-decision-trigger");
  const title = ruleBody(messageStyle, ".asktool-decision-title");

  assert.match(trigger, /gap:\s*9px/);
  assert.match(trigger, /padding:\s*9px 14px/);
  assert.match(trigger, /border-radius:\s*var\(--radius-2xl\)/);
  assert.match(trigger, /font-size:\s*var\(--text-base\)/);
  assert.match(trigger, /border:\s*1px solid var\(--ds-border-subtle\)/);
  assert.match(trigger, /background:\s*var\(--ds-bg-primary\)/);

  // The title caps before ellipsis so the pill never runs to the column edge.
  assert.match(title, /max-width:\s*340px/);
  assert.match(title, /text-overflow:\s*ellipsis/);
});

test("the compact dispatch row keeps its shared shell", () => {
  const pill = ruleBody(workLinkStyle, ".assistant-work-pill");
  const link = ruleBody(workLinkStyle, ".assistant-work-link");
  const title = ruleBody(workLinkStyle, ".assistant-work-title");

  // The shared shell now encloses both the link and any continuation action.
  assert.match(pill, /display:\s*inline-flex/);
  assert.match(pill, /max-width:\s*100%/);
  assert.match(pill, /border-radius:\s*var\(--radius-2xl\)/);
  assert.match(pill, /border:\s*1px solid var\(--ds-border-subtle\)/);
  assert.match(pill, /background:\s*var\(--ds-bg-primary\)/);
  assert.match(pill, /overflow:\s*hidden/);
  assert.match(link, /border:\s*0/);
  assert.match(link, /border-radius:\s*inherit/);
  assert.match(link, /gap:\s*9px/);
  assert.match(link, /padding:\s*9px 14px/);
  assert.match(link, /font-size:\s*var\(--text-base\)/);
  assert.match(title, /max-width:\s*340px/);
  assert.match(title, /text-overflow:\s*ellipsis/);

  // --radius-2xl must resolve to the dispatch shell's literal 24px.
  const tokens = readFileSync(
    new URL("../src/styles/tokens.css", import.meta.url),
    "utf8",
  );
  assert.match(tokens, /--radius-2xl:\s*24px/);
});

test("the live pending question keeps its own docked surface", () => {
  const composerStyle = readFileSync(
    new URL("../src/styles/composer.css", import.meta.url),
    "utf8",
  );
  // Restyling the historical receipt must not shrink the Composer's live card.
  assert.match(
    composerStyle,
    /\.composer-stack > \.asktool-card \{[^}]*width:\s*100%/,
  );
});
