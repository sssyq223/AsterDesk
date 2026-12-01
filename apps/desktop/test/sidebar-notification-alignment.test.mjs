import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const css = readFileSync(new URL('../src/styles/chrome.css', import.meta.url), 'utf8');
const kit = readFileSync(new URL('../src/styles/ui-kit.css', import.meta.url), 'utf8');
const tokens = readFileSync(new URL('../src/styles/tokens.css', import.meta.url), 'utf8');

test('sidebar notification wrapper removes inline baseline space and matches square controls', () => {
  const wrapper = /\.sidebar-header-actions \.notification-center\s*\{([^}]+)\}/.exec(css)?.[1];
  const trigger = /\.sidebar-header-actions \.notification-trigger\s*\{([^}]+)\}/.exec(css)?.[1];
  assert.match(wrapper, /display: flex;/);
  for (const rule of [wrapper, trigger]) {
    assert.match(rule, /height: var\(--ds-control-size\);/);
    assert.match(rule, /width: var\(--ds-control-size\);/);
    assert.match(rule, /align-items: center;/);
  }
  assert.match(trigger, /padding: 0;/);
  assert.match(kit, /\.icon-btn\.icon-btn-square\s*\{[^}]*height: var\(--ds-control-size\)/);
  assert.match(tokens, /--ds-control-size\s*:/);
  assert.match(css, /\.sidebar-header-actions \.notification-trigger > svg,\s*\.sidebar-header-actions \.icon-btn-square > svg\s*\{[^}]*display: block;[^}]*width: var\(--ds-sidebar-icon-size\);[^}]*height: var\(--ds-sidebar-icon-size\);/);
});
