import { readAppSource, readComposerSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [
  english,
  chinese,
  brandLogo,
  icons,
  sidebar,
  app,
  chatSurface,
  composer,
  styles,
  mascotLogo,
] = await Promise.all([
    read("../../../packages/i18n/src/locales/en/index.ts"),
    read("../../../packages/i18n/src/locales/zh-CN/index.ts"),
    read("../src/components/BrandLogo.tsx"),
    read("../src/components/icons.tsx"),
    read("../src/components/Sidebar.tsx"),
    readAppSource(),
    read("../src/components/ChatSurface.tsx"),
    readComposerSource(),
    loadStyles(),
    read("../src/components/HomeMascotLogo.tsx"),
  ]);

test("renderer surfaces the AsterDesk brand instead of the Codex shell brand", () => {
  assert.match(english, /shellName:\s*"AsterDesk"/);
  assert.match(chinese, /shellName:\s*"AsterDesk"/);
  assert.match(english, /placeholder:\s*"Ask AsterDesk to help with anything"/);
  assert.match(chinese, /placeholder:\s*"让 AsterDesk 帮你做任何事"/);
  assert.doesNotMatch(english, /shellName:\s*"Codex"/);
  assert.doesNotMatch(chinese, /shellName:\s*"Codex"/);
  // Codex remains a supported external import source, not the app identity.
  assert.match(english, /importSourceCodex:\s*"Codex"/);
  assert.match(chinese, /importSourceCodex:\s*"Codex"/);
});

test("app chrome uses the shared brand asset without branding the composer input", async () => {
  // Renderer-sized brand marks, not the 1024px electron-builder installer icons.
  assert.match(brandLogo, /import brandLogoUrlLight from\s*"\.\.\/assets\/brand\/logo-light\.png"/);
  assert.match(brandLogo, /import brandLogoUrlDark from\s*"\.\.\/assets\/brand\/logo-dark\.png"/);
  assert.doesNotMatch(brandLogo, /\.\.\/\.\.\/build\//);
  assert.match(brandLogo, /export function BrandLogo/);
  assert.match(brandLogo, /src=\{.*brandLogoUrl/);
  assert.match(icons, /export const IconNewSession/);
  assert.doesNotMatch(icons, /IconCodexHome|IconCompose|IconPiMark|IconPiHome/);
  assert.match(chatSurface, /<HomeMascotLogo \/>/);
  assert.match(mascotLogo, /import \{ BrandLogo \} from\s*"\.\/BrandLogo"/);
  assert.match(mascotLogo, /className="home-mascot-logo"/);
  assert.match(mascotLogo, /aria-hidden="true"/);
  assert.match(mascotLogo, /<BrandLogo\s+size=\{72\}\s*\/>/);
  assert.doesNotMatch(chatSurface, /<BrandLogo/);
  assert.match(styles, /\.empty-hero-icon\s*\{[\s\S]*?height:\s*100px;[\s\S]*?width:\s*100px;/);
  assert.match(
    styles,
    /\.home-mascot-logo\s*\{[\s\S]*?display:\s*block;[\s\S]*?width:\s*100px;[\s\S]*?height:\s*100px;/,
  );
  assert.match(styles, /\.home-mascot-logo img\s*\{[\s\S]*?width:\s*72px;[\s\S]*?height:\s*72px;/);
  const mascotStyles = [
    styles.match(/\.home-mascot-logo\s*\{[^}]*\}/)?.[0] ?? "",
    styles.match(/\.home-mascot-logo img\s*\{[^}]*\}/)?.[0] ?? "",
  ].join("\n");
  assert.doesNotMatch(mascotStyles, /background-size:\s*5000px 100px|image-rendering:\s*pixelated/);
  assert.doesNotMatch(composer, /<BrandLogo/);
  assert.doesNotMatch(composer, /composer-thread-mark/);
  assert.doesNotMatch(styles, /\.composer-thread-mark/);
  assert.doesNotMatch(styles, /\.composer-input-wrap\s*\{[^}]*\bgap:/s);
  assert.doesNotMatch(composer, /infinity-mark|∞/);
  assert.doesNotMatch(sidebar, /<BrandLogo/, "the compact sidebar header does not duplicate the home mascot");
  assert.doesNotMatch(app, /className="window-brand"/, "the conversation title bar does not duplicate the home mascot");
  assert.match(await read("../src/components/ComposerAutocomplete.tsx"), /<IconNewSession\s+size=\{14\}/);
  assert.doesNotMatch(sidebar, /IconCompose|IconPiMark|IconPiHome/);
});
