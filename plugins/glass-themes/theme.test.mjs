import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sanitizeThemeCss, normalizeThemeAssetPath, themeAssetUrl } from '../../packages/plugin-sdk/dist/theme-css.js';
import { check } from '../../packages/plugin-devkit/dist/check.js';
const dir = new URL('./', import.meta.url);
const css = await readFile(new URL('themes/winter-night.css', dir), 'utf8');
const manifest = JSON.parse(await readFile(new URL('manifest.json', dir), 'utf8'));
const winter = manifest.contributes.themes.find((theme) => theme.id === 'winter-night');
const declaredAssets = winter?.assets ?? [];
// Artwork ships as separate SVG files under assets/ and is declared in the
// manifest, so the sheet carries paths instead of inline image bytes. The
// host rewrites each declared reference to its plugin-asset:// URL.
const artwork = await Promise.all(declaredAssets.map((asset) => readFile(new URL(asset, dir), 'utf8')));
const resolveAsset = (target) => {
  const normalized = normalizeThemeAssetPath(target);
  return normalized && declaredAssets.includes(normalized) ? themeAssetUrl(manifest.id, normalized) : null;
};
const sheet = sanitizeThemeCss(css, undefined, resolveAsset);

test('host installer accepts the theme directory and minimum permission', async () => {
  const { fileURLToPath } = await import('node:url');
  const result = await check(fileURLToPath(dir));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.manifest.permissions, ['ui.theme']);
});
test('theme CSS keeps artwork out of the sheet and passes the host sanitizer', () => {
  assert.ok(!css.includes('data:image'), 'no inline image bytes in the theme sheet');
  assert.equal(sanitizeThemeCss(css).ok, false, 'undeclared relative assets must be refused');
  assert.equal(sheet.ok, true, sheet.error);
  const targets = [...css.matchAll(/url\("([^"]+)"\)/g)].map((match) => match[1]);
  assert.ok(targets.length > 0);
  for (const target of targets) assert.ok(declaredAssets.includes(target), `undeclared asset ${target}`);
  for (const asset of declaredAssets) assert.ok(existsSync(new URL(asset, dir)), `missing asset ${asset}`);
  assert.ok(sheet.css.includes('url("plugin-asset://local.glass-themes/assets/village.svg")'));
  assert.equal(resolveAsset('assets/undeclared.svg'), null);
});
test('decorative selectors are scoped, pointer-transparent, and motion-aware', () => {
  const scope = ':root[data-plugin-theme="plugin:local.glass-themes:winter-night"]';
  for (const line of css.split('\n')) {
    if (line.trimStart().startsWith(':root')) assert.ok(line.trimStart().startsWith(scope));
  }
  assert.ok(css.includes('pointer-events: none'));
  assert.ok(css.includes('prefers-reduced-motion: reduce'));
  assert.ok(!css.includes('winter-glass-accumulate'));
});
test('winter-night text tokens stay neutral gray and match tool-meta ink', () => {
  const scope = ':root[data-plugin-theme="plugin:local.glass-themes:winter-night"] {';
  const start = css.indexOf(scope);
  assert.notEqual(start, -1);
  const root = css.slice(start, css.indexOf('}', start));
  for (const token of ['--ds-text-primary', '--ds-text-secondary', '--ds-text-muted', '--ds-text-faint']) {
    const value = root.match(new RegExp(`${token}:\\s*#([0-9a-f]{6});`, 'i'))?.[1];
    assert.ok(value, `missing hex for ${token}`);
    assert.equal(value.slice(0, 2), value.slice(2, 4), `${token} has chroma: #${value}`);
    assert.equal(value.slice(2, 4), value.slice(4, 6), `${token} has chroma: #${value}`);
  }
  assert.match(root, /--ds-text-muted:\s*#afafaf;/i);
});
test('snow uses dense irregular depth fields with independently paced foreground', () => {
  assert.ok(css.includes('winter-glass-snow-depth 64s linear infinite'));
  assert.ok(css.includes('winter-glass-snow-near 14s linear infinite'));
  const fields = artwork.filter((svg) => svg.includes('data-snow-layer'));
  assert.equal(fields.length, 3);
  assert.deepEqual(fields.map((svg) => (svg.match(/<circle /g) || []).length), [160, 90, 18]);
  assert.ok(fields[2].includes('data-crystal'));
  assert.ok(css.includes('background-position: 0 1024px, 83px 2631px'));
});
test('composer glass mirrors the prototype and exposes the snowfield behind it', () => {
  assert.ok(css.includes('.app-shell .chat-surface .composer-dock-docked'));
  assert.ok(css.includes('background: transparent;'));
  assert.ok(css.includes('backdrop-filter: blur(1px) saturate(130%)'));
  assert.ok(css.includes('-webkit-backdrop-filter: blur(1px) saturate(130%)'));
  assert.ok(css.includes('rgb(20 20 22 / 26%)'));
  assert.ok(css.includes('rgb(255 255 255 / 7%) 0%'));
  assert.ok(css.includes('inset 0 1px rgb(255 255 255 / 22%)'));
  assert.ok(css.includes('inset 0 0 0 1px rgb(255 255 255 / 8%)'));
  assert.ok(css.includes('inset 0 -1px rgb(255 255 255 / 16%)'));
  assert.ok(css.includes('inset 0 -14px 22px -12px rgb(255 255 255 / 26%)'));
  assert.ok(css.includes('radial-gradient(ellipse 58% 34% at 50% 100%, rgb(255 255 255 / 22%) 0%, rgb(255 255 255 / 8%) 34%, rgb(255 255 255 / 0%) 72%)'));
  assert.ok(css.includes('border: 1px solid rgb(255 255 255 / 30%)'));
  assert.ok(css.includes('border-color: rgb(232 236 242 / 38%)'));
  const frost = artwork.filter((svg) => svg.includes('data-frost'));
  assert.equal(frost.length, 2);
  const topRight = frost.find((svg) => svg.includes('data-frost="top-right"'));
  const bottomLeft = frost.find((svg) => svg.includes('data-frost="bottom-left"'));
  assert.ok(topRight.includes('<radialGradient id="tr"'));
  assert.ok(topRight.includes('fill="url(#tr)"'));
  assert.ok(bottomLeft.includes('<radialGradient id="bl"'));
  assert.ok(bottomLeft.includes('fill="url(#bl)"'));
});
test('composer snow ridge follows the irregular drift profile and accumulates', () => {
  const scope = ':root[data-plugin-theme="plugin:local.glass-themes:winter-night"]';
  assert.ok(!css.includes('clip-path: polygon'));
  const snowbank = artwork.find((svg) => svg.includes('viewBox="0 0 600 48"'));
  assert.ok(snowbank, 'snow ridge artwork missing');
  assert.ok(snowbank.includes('preserveAspectRatio="none"'));
  // White crest fading into the reference's pale-blue underside, not a flat gray bank.
  assert.ok(snowbank.includes('stop-color="#fff"'));
  assert.ok(snowbank.includes('stop-color="#cee0f6"'));
  // Multi-frequency ridge: many crest segments, not the old two-hump curve.
  assert.ok((snowbank.match(/ L\d+ /g) || []).length > 120);
  assert.ok(css.includes('background: url("assets/snowbank.svg")'));
  assert.ok(css.includes('drop-shadow(0 2px 2px rgb(8 16 25 / 38%))'));
  // The drift rests on the composer's top border, not 3px inside the frame.
  const start = css.indexOf(`${scope} .composer-shell::before {`);
  assert.notEqual(start, -1);
  const ridge = css.slice(start, css.indexOf('}', start));
  assert.ok(ridge.includes('bottom: 100%;'));
  assert.ok(ridge.includes('var(--pi-context-used-ratio, 0)'));
  assert.ok(!ridge.includes('animation:'));
  // Local flakes fall from the transcript into the ridge (reference paint order:
  // flakes behind the drift, both pointer-transparent).
  const afterStart = css.indexOf(`${scope} .composer-shell::after {`);
  assert.ok(afterStart !== -1, 'local flake overlay missing');
  const afterRule = css.slice(afterStart, css.indexOf('}', afterStart));
  assert.ok(afterRule.includes('z-index: 3;'));
  assert.ok(afterRule.includes('bottom: 100%;'));
  assert.ok(afterRule.includes('mask-image: linear-gradient(to bottom, transparent, #000 44%, #000);'));
  assert.ok(afterRule.includes('animation: winter-glass-drift-fall 6s linear infinite;'));
  assert.ok(css.includes('@keyframes winter-glass-drift-fall { to { background-position: 0 184px; } }'));
});
const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
test('context changes resize only the snow crest and unknown usage restores the thin ridge', {
  skip: !existsSync(browser) && 'Set ASTERDESK_TEST_BROWSER to a Chromium browser',
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'winter-usage-'));
  try {
    const sheet = sanitizeThemeCss(css, undefined, resolveAsset);
    assert.equal(sheet.ok, true);
    const page = join(temp, 'fixture.html');
    await writeFile(page, `<!doctype html><html data-plugin-theme="plugin:local.glass-themes:winter-night">
      <meta charset="utf-8"><style>.composer-shell { position: relative; height: 110px; }
      ${sheet.css}</style><div class="app-shell"><div class="composer-dock"><div class="composer-shell"></div></div></div>
      <pre></pre><script>
        const shell = document.querySelector('.composer-shell');
        const values = [null, 0, .46, 1, 2, .09, -1, null].map(ratio => {
          shell.parentElement.style.setProperty('--pi-context-used-ratio', ratio === null ? '' : String(ratio));
          const snow = getComputedStyle(shell, '::before');
          return [parseFloat(snow.height), snow.bottom, shell.offsetHeight, snow.animationName, snow.pointerEvents];
        });
        document.querySelector('pre').textContent = JSON.stringify(values);
      </script></html>`);
    const dom = execFileSync(browser, ['--headless=new', '--no-first-run', '--disable-gpu', '--disable-background-networking',
      '--user-data-dir=' + join(temp, 'profile'), '--dump-dom', pathToFileURL(page).href],
      { encoding: 'utf8', timeout: 45000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const rows = JSON.parse(dom.match(/<pre>([^<]+)<\/pre>/)?.[1] ?? '[]');
    const expected = [9, 9, 13.14, 18, 18, 9.81, 9, 9];
    assert.equal(rows.length, expected.length);
    for (const [i, [height, bottom, box, animation, pointer]] of rows.entries()) {
      assert.ok(Math.abs(height - expected[i]) < 0.02, JSON.stringify(rows));
      assert.equal(bottom, rows[0][1]);
      assert.equal(box, rows[0][2]);
      assert.equal(animation, 'none');
      assert.equal(pointer, 'none');
    }
    assert.ok(['100%', '110px'].includes(rows[0][1]), JSON.stringify(rows));
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('winter decor dresses the real host chrome without breaking fixed menus', () => {
  const scope = ':root[data-plugin-theme="plugin:local.glass-themes:winter-night"]';
  // Sidebar tinted pane only: no backdrop-filter (host mounts fixed menus inside
  // it) and no snow cap / bulbs overlaying the brand row.
  const sidebar = css.slice(css.indexOf(`${scope} .sidebar {`), css.indexOf('/* Title bar:'));
  assert.ok(sidebar.includes('linear-gradient(180deg, rgb(22 22 24 / 66%)'));
  assert.ok(!sidebar.includes('backdrop-filter'));
  assert.ok(!css.includes('.sidebar::before'));
  // Santa hat mark before the AsterDesk wordmark, lifted from the reference
  // site's .winter-mark:after artwork (viewBox 0 0 70 49, tilted back 9deg).
  const hatStart = css.indexOf(`${scope} .sidebar-header > .brand::before {`);
  const hat = css.slice(hatStart, css.indexOf('/* String lights', hatStart));
  assert.ok(hat.includes('width: 30px;'));
  assert.ok(hat.includes('height: 21px;'));
  assert.ok(hat.includes('transform: rotate(-9deg);'));
  assert.ok(hat.includes('center / contain no-repeat'));
  assert.ok(!hat.includes('border-radius: 50%;'));
  const hatArt = artwork.find((svg) => /viewBox=['"]0 0 70 49['"]/.test(svg));
  assert.ok(hatArt, 'santa hat artwork missing');
  assert.ok(hatArt.includes('#b52132') && hatArt.includes('#ea4b40') && hatArt.includes('#fffaf1'));
  assert.ok(hatArt.includes("cx='12'") || hatArt.includes('cx="12"'), 'white pom-pom missing');
  // String lights hang from the header's lower edge, one repeating tile lifted
  // from the reference site's .winter-shell .sidebar-header:after.
  const headerStart = css.indexOf(`${scope} .sidebar-header {`);
  assert.notEqual(headerStart, -1, 'header rule missing');
  const headerRule = css.slice(headerStart, css.indexOf('}', headerStart));
  assert.ok(headerRule.includes('position: relative;'));
  assert.ok(headerRule.includes('margin-bottom: 28px;'));
  const garlandStart = css.indexOf(`${scope} .sidebar-header::after {`);
  assert.notEqual(garlandStart, -1, 'garland rule missing');
  const garlandRule = css.slice(garlandStart, css.indexOf('}', garlandStart));
  assert.ok(garlandRule.includes('top: 100%;'));
  assert.ok(garlandRule.includes('pointer-events: none;'));
  assert.ok(garlandRule.includes('height: 37px;'));
  assert.ok(garlandRule.includes('center top / 256px auto repeat-x'));
  const garland = artwork.find((svg) => /viewBox=['"]0 0 256 40['"]/.test(svg));
  assert.ok(garland, 'garland artwork missing');
  assert.ok(garland.includes("id='glow'") && garland.includes("id='light'"));
  assert.ok(garland.includes('#ffde77') && garland.includes('#ffdb83'));
  assert.ok((garland.match(/href='#light'/g) || []).length >= 5, 'bulb instances missing');
  assert.ok(!css.includes('.sidebar-header::before'), 'old halo layer rule should be gone');
  assert.ok(!css.includes('winter-glass-garland-glow'), 'old halo pulse keyframes should be gone');
  // Village scene above the footer row, full sidebar width so its right edge
  // meets the sidebar hairline and it scales when the sidebar is resized.
  // Artwork lifted from the reference site's WinterScene village.
  const villageStart = css.indexOf(`${scope} .sidebar-footer::before {`);
  assert.notEqual(villageStart, -1, 'village rule missing');
  const villageRule = css.slice(villageStart, css.indexOf('}', villageStart));
  assert.ok(villageRule.includes('left: -8px;'));
  assert.ok(villageRule.includes('right: -8px;'));
  assert.ok(villageRule.includes('bottom: calc(100% + 10px);'));
  assert.ok(villageRule.includes('aspect-ratio: 3 / 2;'));
  assert.ok(!villageRule.includes('width: min('), 'no fixed cap: the scene must scale with the sidebar');
  assert.ok(villageRule.includes('pointer-events: none;'));
  assert.ok(villageRule.includes('filter: brightness(.9);'));
  assert.ok(villageRule.includes('linear-gradient(90deg, transparent 0, #000 8% 97%, transparent 100%)'));
  assert.ok(villageRule.includes('linear-gradient(0deg, transparent 0, #000 15%)'), 'bottom fade missing');
  assert.ok(villageRule.includes('mask-composite: intersect'));
  // The scrolling list reserves the scene footprint so rows end above it,
  // and footer hover states keep a dark backing over the artwork.
  const bodyStart = css.indexOf(`${scope} .sidebar-body {`);
  assert.notEqual(bodyStart, -1, 'sidebar list reservation missing');
  const bodyRule = css.slice(bodyStart, css.indexOf('}', bodyStart));
  assert.ok(bodyRule.includes('margin-bottom: calc(66.667% + 10px);'));
  assert.ok(css.includes(`${scope} .sidebar-footer .footer-settings:hover,`));
  assert.ok(css.includes('background: rgb(16 16 18 / 62%);'));
  const village = artwork.find((svg) => /viewBox=['"]0 0 900 600['"]/.test(svg));
  assert.ok(village, 'village artwork missing');
  assert.ok(village.includes('id="fir"') && village.includes('id="gift"') && village.includes('id="window"'));
  assert.ok(village.includes('url(#pine)') && village.includes('#c53031'));
  // Title bar and moon; no trees in the conversation background.
  assert.ok(css.includes(`${scope} .conversation-topbar,\n${scope} .main-titlebar {`));
  assert.ok(css.includes('radial-gradient(circle 46px at 88% 14%'));
  assert.ok(!css.includes('data:image/svg+xml;base64,') && !css.includes('data:image/svg+xml,'));
  // Selected session and visible scrollbar.
  assert.ok(css.includes(`${scope} .thread-item.active,`));
  assert.ok(css.includes('inset 2px 0 0 #bcdcf5'));
  assert.ok(css.includes(`${scope} :hover::-webkit-scrollbar-thumb,`));
  // Assistant card covers assistant-conversation bubbles and normal replies,
  // but only once the turn has settled and collapsed to its conclusion.
  assert.ok(css.includes(`${scope} .message-row.assistant[data-turn-settled="true"] .assistant-chat-replies > .assistant-chat-bubble,`));
  assert.ok(css.includes('.message-row.assistant[data-turn-settled="true"] > .message-col > .message-line > .message-bubble.assistant-turn-fragment {'));
  assert.ok(css.includes(`${scope} .message-row.assistant:not([data-turn-settled="true"]) .assistant-chat-replies > .assistant-chat-bubble,`));
  assert.ok(css.includes('  width: auto;\n  max-width: 100%;\n  margin: 0;\n  padding: 0;'));
  assert.ok(!css.includes('.assistant-chat-bubble::before'));
  // Compact reply card: text sits closer to the top edge and the card hugs the
  // process divider above it instead of adding another 8px of empty air.
  assert.ok(css.includes('  margin-top: 0;\n  padding: 12px 18px 14px;'));
  // Code block ice sheet and head.
  assert.ok(css.includes(`${scope} .prose-chat .code-block {`));
  assert.ok(css.includes(`${scope} .prose-chat .code-block .code-block-head {`));
  // The warm bulb string above the composer is gone; nothing amber remains.
  assert.ok(!css.includes('winter-glass-lamp-breathe'));
  assert.ok(!css.includes('--winter-gold'));
  assert.ok(!css.includes('238 185 90'));
  // Reduced motion stops the local falling flakes and the far snow.
  assert.ok(css.includes(`${scope} .composer-shell::after {\n    animation: none;`));
  // Window-control band uses the titlebar glass instead of the opaque plate,
  // and the collapsed topbar lead keeps a 0px anchor fallback.
  assert.ok(css.includes(`${scope} .app-shell > .window-controls,`));
  assert.ok(css.includes(`${scope} .conversation-topbar.ct-collapsed .ct-left {`));
  assert.ok(css.includes('left: anchor(--main-pane-end left, 0px);'));
});
test('user bubble reuses the composer glass with no outline', () => {
  const scope = ':root[data-plugin-theme="plugin:local.glass-themes:winter-night"]';
  const selector = `${scope} .app-shell .message-row.user .message-bubble:not(:has(.message-edit))`;
  const start = css.indexOf(selector);
  assert.ok(start !== -1, 'user bubble rule missing');
  const rule = css.slice(start, css.indexOf('}', start));
  assert.ok(rule.includes('border: 0;'));
  assert.ok(!rule.includes('border: 1px'));
  assert.ok(rule.includes('rgb(20 20 22 / 38%)'));
  assert.ok(rule.includes('backdrop-filter: blur(20px) saturate(125%)'));
  assert.ok(rule.includes('-webkit-backdrop-filter: blur(20px) saturate(125%)'));
  assert.ok(rule.includes('inset 0 1px rgb(255 255 255 / 6.7%)'));
  assert.ok(rule.includes('inset 0 -1px rgb(190 223 255 / 2%)'));
  assert.ok(rule.includes('color: #eef4f8;'));
});

test('merged manifest declares both themes and the aurora sheet stays scoped and sanitized', async () => {
  const { fileURLToPath } = await import('node:url');
  const result = await check(fileURLToPath(dir));
  assert.deepEqual(result.manifest.contributes.themes.map((theme) => theme.id), ['aurora', 'winter-night']);
  assert.deepEqual(result.manifest.contributes.themes.map((theme) => theme.path), ['themes/aurora.css', 'themes/winter-night.css']);
  const aurora = await readFile(new URL('themes/aurora.css', dir), 'utf8');
  const sheet = sanitizeThemeCss(aurora);
  assert.equal(sheet.ok, true, sheet.error);
  const scope = ':root[data-plugin-theme="plugin:local.glass-themes:aurora"]';
  for (const line of aurora.split('\n')) {
    if (line.trimStart().startsWith(':root')) assert.ok(line.trimStart().startsWith(scope));
  }
  assert.ok(!aurora.includes('local.aurora-scenic'));
});
