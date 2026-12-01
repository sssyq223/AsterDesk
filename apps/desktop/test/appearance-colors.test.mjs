import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { APPEARANCE_PRESETS, normalizeHex, resolveAppearanceColor, resolveAppearanceForeground, resolveSendButtonColor, resolveAgentAccent, contrastText, applyAppearanceColors } = await import('../src/lib/appearance-colors.ts');

test('custom colors accept only complete six-digit HEX, not arbitrary CSS or partial input', () => {
  assert.equal(normalizeHex(' #3a83f7 '), '#3A83F7');
  for (const value of ['#123', '#12345', '#12345678', 'red', 'url(test)', 'var(--x)', '#GGGGGG', '']) assert.equal(normalizeHex(value), null);
  assert.equal(resolveAppearanceColor('default'), null);
  assert.equal(resolveAppearanceColor(undefined), null);
  assert.equal(resolveAppearanceColor('blue'), '#E7F2FF');
});
test('every preset chooses the more readable black or white foreground', () => {
  assert.equal(contrastText('#000000'), '#FFFFFF');
  assert.equal(contrastText('#FFFFFF'), '#000000');
  for (const color of Object.values(APPEARANCE_PRESETS)) {
    const channels = [1,3,5].map(i => parseInt(color.slice(i,i+2),16)/255).map(c => c<=0.04045?c/12.92:((c+0.055)/1.055)**2.4);
    const luminance = channels[0]*0.2126+channels[1]*0.7152+channels[2]*0.0722;
    const ratio = contrastText(color)==='#000000'?(luminance+0.05)/0.05:1.05/(luminance+0.05);
    assert.ok(ratio>=4.5, color);
  }
});
test('two independently scoped palettes apply and reset to theme defaults', () => {
  const vars = new Map(), attrs = new Set();
  const root = { style: { setProperty: (k,v)=>vars.set(k,v), removeProperty:k=>vars.delete(k) }, toggleAttribute:(k,on)=>on?attrs.add(k):attrs.delete(k) };
  const settings=JSON.parse(JSON.stringify({userMessageColor:'black', shellColor:'yellow'}));
  applyAppearanceColors(root,settings);
  assert.equal(vars.get('--appearance-user-bg'),'#000000');
  assert.equal(vars.get('--appearance-user-fg'),'#FFFFFF');
  assert.equal(vars.get('--appearance-send-bg'),'#000000');
  // The shell choice is a hue, not a surface pair: it writes the seed and one
  // fixed strength, and the light ladder derives the three columns from them.
  assert.equal(vars.get('--ds-shell-seed'),'#FCF5DC');
  assert.equal(vars.get('--ds-shell-chroma'),'0.015');
  assert.equal(attrs.has('data-color-user'),true);
  assert.equal(attrs.has('data-color-shell'),false,'the shell seed has no attribute of its own');
  applyAppearanceColors(root,{});
  // The agent accent is not user-scoped: it always resolves, so a surface that
  // says "an agent is driving" never falls back to an unrelated colour.
  assert.deepEqual([...vars.keys()],['--ds-text-link']);
  assert.equal(vars.get('--ds-text-link'),'#5186d8');
  assert.equal(attrs.size,0);
});
test('a retired cross-session palette parses but paints nothing', () => {
  const vars = new Map(), attrs = new Set();
  const root = { style: { setProperty: (k,v)=>vars.set(k,v), removeProperty:k=>vars.delete(k) }, toggleAttribute:(k,on)=>on?attrs.add(k):attrs.delete(k) };
  // An older profile still carries the key. It must not resurrect a second
  // palette for turns that answer a user message.
  applyAppearanceColors(root,{userMessageColor:'black', sessionMessageColor:'#3A83F7'});
  assert.equal(vars.get('--appearance-user-bg'),'#000000');
  assert.equal([...vars.keys()].some(k=>k.startsWith('--appearance-session')),false);
  assert.equal(attrs.has('data-color-session'),false);
});
test('settings expose independent menus and a HEX text input, never a native palette', () => {
  const source=readFileSync(new URL('../src/components/settings/AppearanceColorRows.tsx',import.meta.url),'utf8');
  assert.match(source,/type="text"/);assert.doesNotMatch(source,/type="color"/);
  assert.match(source,/role="menuitemradio"/);assert.match(source,/aria-checked/);
  assert.match(source,/while \(queued.current !== null\)/);
  const css=readFileSync(new URL('../src/styles/settings.css',import.meta.url),'utf8');
  // The rows are generated from APPEARANCE_TARGETS, so a per-target rule here
  // would be a second source of truth for which surfaces follow a colour.
  assert.doesNotMatch(css,/:root\[data-color-sidebar\]/);
  assert.doesNotMatch(css,/:root\[data-color-session\]/);
  const messages=readFileSync(new URL('../../../packages/chat-ui/src/messages.css',import.meta.url),'utf8');
  // Cross-session turns answer a user message, so they read the user palette
  // rather than a second one that could drift from it.
  assert.match(messages,/var\(--appearance-user-bg, var\(--ds-bg-sidebar\)\)/);
  assert.doesNotMatch(messages,/var\(--appearance-session-bg/);
});


test('send and stop share the soft bubble background and ink; custom colors and resets stay linked', () => {
  const vars = new Map();
  const root = { style: { setProperty: (k,v)=>vars.set(k,v), removeProperty:k=>vars.delete(k) }, toggleAttribute:()=>{} };
  applyAppearanceColors(root,{userMessageColor:'yellow'});
  assert.equal(vars.get('--appearance-user-bg'),'#FCF5DC');
  assert.equal(vars.get('--appearance-send-bg'),'#FCF5DC');
  assert.equal(vars.get('--appearance-send-fg'),'#6B4F2A');
  for (const color of [...Object.keys(APPEARANCE_PRESETS), '#123456', '#FCF5DC']) {
    applyAppearanceColors(root,{userMessageColor:color,sidebarColor:'black',sessionMessageColor:'pink'});
    assert.equal(vars.get('--appearance-send-bg'),resolveSendButtonColor(color));
    assert.equal(vars.get('--appearance-send-fg'),resolveAppearanceForeground(color));
    assert.equal(vars.get('--appearance-send-bg'),vars.get('--appearance-user-bg'));
    assert.equal(vars.get('--appearance-send-fg'),vars.get('--appearance-user-fg'));
  }
  applyAppearanceColors(root,{userMessageColor:'default',sidebarColor:'yellow',sessionMessageColor:'blue'});
  assert.equal(vars.has('--appearance-send-bg'),false);
  assert.equal(vars.has('--appearance-send-fg'),false);
  const css=readFileSync(new URL('../src/styles/composer.css',import.meta.url),'utf8');
  assert.match(css, /:root\[data-color-user\] \.composer-toolbar \.send-btn:not\(:disabled\),\s*:root\[data-color-user\] \.composer-toolbar \.stop-btn:not\(:disabled\) \{\s*background: var\(--appearance-send-bg\);\s*color: var\(--appearance-send-fg\);\s*\}/);
});

// The agent accent is one family per appearance preset: the same two OKLCh
// slots every time, hue rotated to that preset's ink. A preset that silently
// kept the blue pair would look like the feature was off, so pin every row.
test('every preset owns an agent accent pair, and only the neutral preset repeats blue', () => {
  const expected = {
    blue: ['#1A5CE0', '#5186d8'],
    green: ['#007E43', '#319E5E'],
    yellow: ['#8F5D01', '#B67700'],
    pink: ['#B90C79', '#C26091'],
    orange: ['#A14F01', '#C56C28'],
    purple: ['#7A3FD1', '#9073CE'],
    black: ['#1A5CE0', '#5186d8'],
  };
  assert.deepEqual(Object.keys(expected).sort(), Object.keys(APPEARANCE_PRESETS).sort());
  for (const [preset, [strong, link]] of Object.entries(expected)) {
    assert.deepEqual(resolveAgentAccent(preset), { strong, link }, preset);
  }
  // `strong` is the hand-over frame, `link` the browser AI tab: same family, and
  // a deliberate step apart so the two never read as one surface.
  for (const preset of Object.keys(expected)) {
    const { strong, link } = resolveAgentAccent(preset);
    assert.notEqual(strong, link, preset);
  }
  // Anything that is not a preset (custom HEX, `default`, absent) has no hue to
  // rotate to, so it keeps the shipped pair instead of inventing one.
  for (const value of ['default', undefined, '#123456', 'nonsense']) {
    assert.deepEqual(resolveAgentAccent(value), { strong: '#1A5CE0', link: '#5186d8' });
  }
});
