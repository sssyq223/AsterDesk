import {
  readSettingsSource,
  readPluginsSource,
  readMainSource,
  readSharedTypesSource,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const settingsPageSource = await readSettingsSource();
const settingsSearchSource = await readFile(
  new URL("../src/lib/settings-search.ts", import.meta.url),
  "utf8",
);
const providersSource = await readFile(
  new URL("../src/components/settings/ModelConfigPage.tsx", import.meta.url),
  "utf8",
);
const scheduledSource = await readFile(
  new URL("../src/pages/ScheduledPage.tsx", import.meta.url),
  "utf8",
);
const pluginsPageSource = await readPluginsSource();
const marketplaceSettingsSource = await readFile(
  new URL(
    "../src/components/plugins/MarketplaceSourceSettings.tsx",
    import.meta.url,
  ),
  "utf8",
);
const vendorAccountsSource = await readFile(
  new URL("../src/components/settings/VendorAccountsSection.tsx", import.meta.url),
  "utf8",
);
const vendorAccountDialogSource = await readFile(
  new URL("../src/components/settings/VendorAccountDialog.tsx", import.meta.url),
  "utf8",
);
const vendorPickerSource = await readFile(
  new URL("../src/components/settings/VendorPickerDialog.tsx", import.meta.url),
  "utf8",
);
const oauthSource = await readFile(
  new URL("../electron/main/oauth.ts", import.meta.url),
  "utf8",
);
const protocolSource = await readFile(
  new URL("../../../packages/shared/src/protocol.ts", import.meta.url),
  "utf8",
);
const languageSource = await readFile(
  new URL("../src/lib/app-language.ts", import.meta.url),
  "utf8",
);
const enLocaleSource = await readFile(
  new URL("../../../packages/i18n/src/locales/en/index.ts", import.meta.url),
  "utf8",
);
const zhLocaleSource = await readFile(
  new URL("../../../packages/i18n/src/locales/zh-CN/index.ts", import.meta.url),
  "utf8",
);
const trLocaleSource = await readFile(
  new URL("../../../packages/i18n/src/locales/tr/index.ts", import.meta.url),
  "utf8",
);
const zhTWLocaleSource = await readFile(
  new URL("../../../packages/i18n/src/locales/zh-TW/index.ts", import.meta.url),
  "utf8",
);
const koLocaleSource = await readFile(
  new URL("../../../packages/i18n/src/locales/ko/index.ts", import.meta.url),
  "utf8",
);
const mainSource = await readFile(
  new URL("../src/main.tsx", import.meta.url),
  "utf8",
);
const electronMainSource = await readMainSource();
const preloadSource = await readFile(
  new URL("../electron/preload/index.ts", import.meta.url),
  "utf8",
);
const sharedTypesSource = await readSharedTypesSource();
const stylesSource = await loadStyles();

test("Basics and AI tabs expose their respective app and AI controls", async () => {
  const page = await readFile(new URL("../src/features/settings/SettingsPage.tsx", import.meta.url), "utf8");
  const generalStart = page.indexOf('{tab === "general" && settings && (');
  const aiStart = page.indexOf('{tab === "ai" && settings && (');
  const aiEnd = page.indexOf('{tab === "shortcuts"', aiStart);
  const generalSource = page.slice(generalStart, aiStart);
  const aiSource = page.slice(aiStart, aiEnd);

  assert.match(generalSource, /<ThemeRow /);
  assert.match(generalSource, /<LanguageRow /);
  assert.match(generalSource, /<FontFamilyRow /);
  assert.match(generalSource, /<FontSizeRow /);
  assert.match(generalSource, /<NetworkProxySection /);
  assert.doesNotMatch(generalSource, /\(\["auto", "zh-CN", "en"\] as const\)/);
  assert.doesNotMatch(generalSource, /defaultMode: value/);
  assert.doesNotMatch(generalSource, /enterToSend: !settings\.enterToSend/);
  assert.doesNotMatch(generalSource, /settings\.defaultsTitle/);
  assert.match(aiSource, /defaultMode: value/);
  assert.match(aiSource, /settings\.defaultsTitle/);
  assert.match(aiSource, /CommandShellRow/);
  assert.match(aiSource, /enterToSend: !settings\.enterToSend/);
  assert.match(aiSource, /LargePasteThresholdRow/);
  assert.match(aiSource, /ContextUsageDisplayRow/);
  assert.match(aiSource, /PromptEnhancementCard/);
  assert.doesNotMatch(aiSource, /EnhancementModelCard/);
  assert.match(
    settingsPageSource,
    /saveSettings\(\{ contextUsageDisplay: value \}\)/,
  );
  for (const key of [
    "settings.contextUsageDisplay",
    "settings.contextUsageDisplayRemaining",
    "settings.contextUsageDisplayUsed",
  ]) {
    assert.match(settingsSearchSource, new RegExp(key.replaceAll(".", "\\.")));
    assert.match(enLocaleSource, new RegExp(`${key.split(".").at(-1)}:`));
    assert.match(zhLocaleSource, new RegExp(`${key.split(".").at(-1)}:`));
    assert.match(trLocaleSource, new RegExp(`${key.split(".").at(-1)}:`));
  }
  assert.match(sharedTypesSource, /contextUsageDisplay\?: ContextUsageDisplay/);
  assert.match(sharedTypesSource, /ContextUsageDisplay = "remaining" \| "used"/);
  assert.match(sharedTypesSource, /chatContentMaxWidth\?: number/);
  assert.match(settingsPageSource, /largePasteThreshold/);
  assert.match(settingsPageSource, /saveSettings\(\{ largePasteThreshold: next \}\)/);
  assert.doesNotMatch(settingsPageSource, /commandShellConfigured/);
  assert.match(
    aiSource,
    /defaultPermissionMode: mode as GlobalPermissionMode/,
  );
  assert.match(aiSource, /<SettingsMenuSelect\b/);
  assert.match(aiSource, /"accept-edits"/);
  // The AI tab keeps the Settings picker control: a native <select> popup is
  // platform-drawn and cannot carry the shared menu surface or its check mark.
  assert.doesNotMatch(aiSource, /<select/);
  // Assistant voice configuration is not a global settings destination.
  assert.doesNotMatch(aiSource, /SpeechReplyCard/);
  assert.doesNotMatch(page, /tab === "audio"|SpeechReplyCard/);
  assert.doesNotMatch(settingsSearchSource, /id: "audio"/);
  assert.match(aiSource, /<LiveVoiceSettings\b/);
  assert.doesNotMatch(settingsSearchSource, /settings\.audio|settings\.speechReply/);
  assert.doesNotMatch(stylesSource, /\.settings-speech/);
  assert.doesNotMatch(enLocaleSource, /speechTitle:|speechVoicePlaceholder:/);
  assert.match(protocolSource, /speechTranscribe: "asterdesk\/speech\/transcribe"/);
});

test("AI settings use one execution workflow without a behavior selector", async () => {
  assert.doesNotMatch(settingsPageSource, /behaviorMode|AgentBehaviorMode/);
  assert.doesNotMatch(settingsSearchSource, /settings\.behaviorMode/);
  for (const file of ["components/settings/SubagentEditorSheet.tsx", "features/chat/transcript/shared.tsx"]) {
    const source = await readFile(new URL("../src/" + file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /behaviorMode|SubagentBehaviorSelection/);
  }
  assert.doesNotMatch(enLocaleSource, /behaviorModeFast:/);
  assert.doesNotMatch(zhLocaleSource, /behaviorModeFast:/);
});

test("language persists as part of shared app settings", () => {
  assert.match(
    sharedTypesSource,
    /language\?: "auto" \| "en" \| "zh-CN" \| "zh-TW" \| "tr" \| "de" \| "es" \| "fr" \| "ko"/,
  );
  assert.match(sharedTypesSource, /largePasteThreshold\?: number/);
  assert.match(sharedTypesSource, /fontScale\?: number/);
  assert.match(sharedTypesSource, /networkProxy\?: NetworkProxySettings/);
});

test("General Network card persists a custom HTTP or SOCKS5 proxy", () => {
  assert.match(settingsPageSource, /<NetworkProxySection /);
  assert.match(settingsSearchSource, /settings\.proxy/);
  assert.match(settingsSearchSource, /settings\.proxyCustom/);
  assert.match(electronMainSource, /applyNetworkProxyFromAppSettings/);
  assert.match(electronMainSource, /IPC\.invoke\.networkProxyTest/);
  assert.match(protocolSource, /networkProxyTest: "asterdesk\/network\/testProxy"/);
  for (const source of [
    enLocaleSource,
    zhLocaleSource,
    zhTWLocaleSource,
    trLocaleSource,
    koLocaleSource,
  ]) {
    assert.match(source, /proxyCustom:/);
    assert.match(source, /proxyUrlPlaceholder:/);
  }
});

test("basics gates developer tools behind a persisted developer mode", () => {
  assert.match(sharedTypesSource, /developerMode\?: boolean/);
  assert.match(settingsPageSource, /function DeveloperSection/);
  assert.match(settingsPageSource, /role="switch"/);
  assert.match(settingsPageSource, /saveSettings\(\{ developerMode: !enabled \}\)/);
  assert.match(settingsPageSource, /api\.toggleDevTools\(true\)/);
  assert.match(settingsPageSource, /disabled=\{!enabled\}/);
  for (const key of [
    "settings.developer",
    "settings.developerMode",
    "settings.devTools",
  ]) {
    assert.match(settingsSearchSource, new RegExp(key.replace(".", "\\.")));
  }
});

test("stored language drives i18n and native labels at startup and on settings change", () => {
  assert.match(languageSource, /export function initLanguageSync/);
  assert.match(languageSource, /changeLanguage/);
  assert.match(languageSource, /resolveLocale/);
  assert.match(mainSource, /initLanguageSync\(\)/);
  assert.match(electronMainSource, /catalogs\[resolveLocale\(locale\)\]/);
});

test("date copy follows the active application locale", () => {
  assert.match(
    scheduledSource,
    /toLocaleString\(\s*i18n\.resolvedLanguage \?\? i18n\.language/s,
  );
  assert.match(
    providersSource,
    /toLocaleString\(\s*i18n\.resolvedLanguage \?\? i18n\.language/s,
  );
});

test("sandboxed preload receives the OS locale without importing main-only APIs", () => {
  assert.match(electronMainSource, /additionalArguments:\s*\[`--asterdesk-locale=\$\{app\.getLocale\(\)\}`\]/);
  assert.match(preloadSource, /const LOCALE_ARGUMENT_PREFIX = "--asterdesk-locale="/);
  assert.match(preloadSource, /process\.argv[\s\S]*startsWith\(LOCALE_ARGUMENT_PREFIX\)/);
  assert.doesNotMatch(preloadSource, /import\s*\{[^}]*\bapp\b[^}]*\}\s*from "electron"/);
  assert.doesNotMatch(preloadSource, /locale:\s*app\.getLocale\(\)/);
});

test("model configuration keeps model defaults; AI owns app behavior defaults", () => {
  assert.match(providersSource, /settings\.defaultModel/);
  assert.doesNotMatch(providersSource, /enterToSend/);
  assert.doesNotMatch(providersSource, /settings\.modeAgent/);
  assert.doesNotMatch(providersSource, /EnhancementModelCard/);
});

test("default model selector shows every configured model under its provider", () => {
  const defaultModelPicker =
    providersSource.match(
      /visibleDefaultModelOptions\.map\(\(\{ provider, modelId \}, index\) => \{[\s\S]*?<\/li>/,
    )?.[0] ?? "";
  assert.notEqual(defaultModelPicker, "");
  assert.match(defaultModelPicker, /model-default-provider-group/);
  assert.match(defaultModelPicker, /model-default-option-model font-mono">[\s\S]*?\{modelId\}/);
  assert.match(defaultModelPicker, /setDefaultModel\(provider, modelId\)/);
  assert.match(providersSource, /settings-text-action model-default-trigger/);
  assert.doesNotMatch(providersSource, /defaultModelDescription/);
  assert.match(
    providersSource,
    /aria-label=\{`\$\{composerProviderDisplayName\(provider\)\} · \$\{modelId\}`\}/,
  );
  assert.match(providersSource, /placeholder=\{t\("settings\.defaultModelSearch"\)\}/);
  assert.match(providersSource, /model-default-results/);
  assert.match(stylesSource, /\.model-default-results\s*\{[\s\S]*?overflow-y: auto;/);
  assert.match(stylesSource, /scrollbar-gutter: stable/);
});

test("model configuration separates AI services from independently removable vendor accounts", () => {
  assert.match(providersSource, /authKind !== OAUTH_AUTH_KIND/);
  assert.match(
    providersSource,
    /provider\.hasSecret \|\| provider\.hasOauth \|\| provider\.authKind === "none"/,
  );
  assert.doesNotMatch(providersSource, /provider-config-hero/);
  assert.doesNotMatch(providersSource, /settings-section-subtitle/);
  assert.match(vendorAccountsSource, /api\.deleteOauthAccount\(account\.providerId\)/);
  assert.match(vendorAccountsSource, /api\.updateProvider\(/);
  assert.match(vendorAccountsSource, /oauthAccountLabel: form\.name\.trim\(\)/);
  assert.match(vendorAccountsSource, /defaultModelId: form\.modelId\.trim\(\)/);
  assert.match(vendorAccountsSource, /models: form\.models/);
  assert.match(vendorAccountsSource, /api\.testProvider\(provider\.id\)/);
  assert.match(vendorAccountsSource, /VendorAccountDialog/);
  assert.match(
    vendorAccountsSource,
    /<Button\s+variant="primary"[\s\S]*vendorAddAccount/,
  );
  assert.doesNotMatch(vendorAccountsSource, /settings-section-subtitle/);
  assert.match(vendorAccountsSource, /settings-panel provider-list-panel/);
  assert.match(vendorAccountsSource, /provider-row-list/);
  assert.match(vendorAccountsSource, /"provider-row",\s*"vendor-account-row"/);
  assert.doesNotMatch(vendorAccountsSource, /vendor-card/);
  assert.match(stylesSource, /\.provider-row\.vendor-account-row\.is-disconnected/);
  assert.doesNotMatch(stylesSource, /\.vendor-card-list/);
  // Both credential kinds now pick from the same live, service-provided list.
  assert.match(vendorAccountDialogSource, /useProviderModels/);
  assert.match(vendorAccountDialogSource, /<ModelSelectionPanes/);
  assert.match(vendorAccountDialogSource, /modelId: persisted\[0\]\.id/);
  assert.match(vendorAccountsSource, /providerIsReady/);
  assert.match(vendorAccountsSource, /defaultProviderId: next\?\.id \?\? ""/);
  assert.match(vendorAccountsSource, /useAppStore\.setState\(\{ settings: nextSettings \}\)/);
  assert.match(vendorPickerSource, /existing accounts do not disable a vendor/);
  assert.match(vendorPickerSource, /vendors\.map/);
});

test("vendor account rows keep the summary line to one account name", () => {
  const accountMeta =
    vendorAccountsSource.match(
      /<div className="provider-row-meta">[\s\S]*?<\/div>/,
    )?.[0] ?? "";
  assert.match(accountMeta, /vendor-account-label/);
  assert.match(accountMeta, /\{accountName\}/);
  assert.match(accountMeta, /\{duplicateLabel\}/);
  assert.doesNotMatch(accountMeta, /defaultModelId|provider-meta-dot|font-mono/);
});

test("OAuth account identity is provider-scoped across IPC and pi-ai", () => {
  assert.match(protocolSource, /providersOauthDelete/);
  assert.doesNotMatch(protocolSource, /providersOauthLogout/);
  assert.match(oauthSource, /accountModels = new Map<string, AccountModels>/);
  assert.match(oauthSource, /fresh provider row/);
  assert.match(oauthSource, /secretRefForProviderOauth\(providerId\)/);
  assert.match(oauthSource, /deleteAccount\(providerId: string\)/);
});


test("settings nav icons map each destination to a semantic lucide glyph", () => {
  assert.match(settingsPageSource, /general: <IconSliders/);
  assert.match(settingsPageSource, /ai: <IconSparkles/);
  assert.doesNotMatch(settingsPageSource, /audio: <IconVoiceChat/);
  assert.doesNotMatch(settingsPageSource, /usage: <IconActivity/);
  assert.match(settingsPageSource, /shortcuts: <IconKeyboard/);
  assert.match(settingsPageSource, /instructions: <IconFileText/);
  assert.match(settingsPageSource, /agent: <IconModel/);
  assert.match(settingsPageSource, /subagents: <IconSubagents/);
  assert.match(settingsPageSource, /import: <IconDownload/);
  assert.match(settingsPageSource, /projects: <IconArchive/);
  assert.match(settingsPageSource, /about: <IconInfo/);
  assert.doesNotMatch(settingsPageSource, /general: <IconSettings/);
  assert.doesNotMatch(settingsPageSource, /agent: <IconConfig/);
  assert.doesNotMatch(settingsPageSource, /import: <IconSnapshot/);

  // Every destination gets its own glyph: models are a reasoning core and a
  // subagent family is a set of agents, so neither may reuse the agent bot.
  const glyphs = [...settingsPageSource.matchAll(/^\s+\w+: <(Icon\w+)/gm)].map(
    (match) => match[1],
  );
  assert.equal(new Set(glyphs).size, glyphs.length);
});

test("settings nav keeps the LAN layout with a flat searchable index", () => {
  assert.match(settingsPageSource, /filteredGroups\.map/);
  assert.match(settingsPageSource, /className="settings-nav-group"/);
  assert.match(settingsPageSource, /SETTINGS_NAV_GROUP_LABELS/);
  assert.match(settingsPageSource, /className="settings-nav-group-label"/);
  assert.doesNotMatch(settingsPageSource, /className="settings-nav-group-items"/);
  assert.match(settingsSearchSource, /group: "preferences"/);
  assert.match(settingsSearchSource, /group: "agent"/);
  assert.match(settingsSearchSource, /group: "workspace"/);
  assert.match(settingsSearchSource, /group: "system"/);
  for (const key of [
    "settings.groupPreferences",
    "settings.groupAgent",
    "settings.groupWorkspace",
    "settings.groupSystem",
  ]) {
    assert.match(settingsSearchSource, new RegExp(key.replace(".", "\\.")));
    assert.match(enLocaleSource, new RegExp(`${key.split(".")[1]}:`));
    assert.match(zhLocaleSource, new RegExp(`${key.split(".")[1]}:`));
    assert.match(zhTWLocaleSource, new RegExp(`${key.split(".")[1]}:`));
    assert.match(trLocaleSource, new RegExp(`${key.split(".")[1]}:`));
  }
  assert.doesNotMatch(settingsSearchSource, /id: "extensions"/);
  const navOrder = [
    "general",
    "ai",
    "shortcuts",
    "instructions",
    "agent",
    "import",
    "projects",
    "about",
  ].map((id) => settingsSearchSource.indexOf(`id: "${id}"`));
  assert.ok(navOrder.every((index) => index >= 0));
  assert.deepEqual(navOrder, [...navOrder].sort((a, b) => a - b));
  const generalStart = settingsSearchSource.indexOf('id: "general"');
  const aiStart = settingsSearchSource.indexOf('id: "ai"');
  const shortcutsStart = settingsSearchSource.indexOf('id: "shortcuts"');
  const generalEntry = settingsSearchSource.slice(generalStart, aiStart);
  const aiEntry = settingsSearchSource.slice(aiStart, shortcutsStart);
  assert.equal(settingsSearchSource.indexOf('id: "usage"'), -1);
  assert.doesNotMatch(generalEntry, /settings\.defaultsTitle/);
  assert.match(aiEntry, /settings\.defaultsTitle/);
  assert.match(aiEntry, /settings\.commandShell/);
  assert.match(aiEntry, /settings\.promptEnhancementModelTitle/);
  assert.match(settingsSearchSource, /keywordKeys/);
  assert.match(settingsSearchSource, /settings\.projectArchive/);
  assert.doesNotMatch(stylesSource, /\.token-usage-page/);
  assert.match(stylesSource, /\.settings-nav-item\s*\{/);
  assert.match(stylesSource, /\.settings-nav-group-label\s*\{/);
  assert.match(
    stylesSource,
    /\.settings-nav-group\s*\{[^}]*gap:\s*1px;/s,
  );
  assert.doesNotMatch(stylesSource, /\.settings-nav-group-items\s*\{/);
  assert.match(
    stylesSource,
    /\.settings-nav-group-label\s*\{[^}]*color:\s*var\(--ds-text-primary\);[^}]*font-size:\s*var\(--text-sm\);[^}]*line-height:\s*var\(--leading-row\);/s,
  );
  assert.match(
    stylesSource,
    /\.settings-nav-item\s*\{[^}]*gap:\s*var\(--ds-sidebar-icon-gap\);[^}]*padding:\s*0 10px 0 var\(--ds-sidebar-row-inset\);[^}]*color:\s*var\(--ds-text-primary\);[^}]*font-size:\s*var\(--text-base\);[^}]*line-height:\s*var\(--leading-tight\);/s,
  );
  assert.match(stylesSource, /\.settings-nav-icon\s*\{[^}]*width:\s*var\(--ds-sidebar-icon-size\);[^}]*height:\s*var\(--ds-sidebar-icon-size\);[^}]*color:\s*var\(--ds-sidebar-icon\);/s);
  assert.match(stylesSource, /\.settings-nav-group \+ \.settings-nav-group\s*\{[^}]*margin-top:/s);
  assert.doesNotMatch(stylesSource, /\.settings-nav-group-label[^}]*border/);
  assert.match(
    stylesSource,
    /\.settings-row\.settings-row-plain\s*\{[^}]*border-bottom:\s*0/s,
  );
});

test("settings rail uses short parallel labels and descriptive page titles", () => {
  const navKeys = [
    "settings.nav.general",
    "settings.nav.ai",
    "settings.nav.shortcuts",
    "settings.nav.instructions",
    "settings.nav.models",
    "settings.nav.skills",
    "settings.nav.mcp",
    "settings.nav.subagents",
    "settings.nav.import",
    "settings.nav.projects",
    "settings.nav.info",
  ];
  for (const key of navKeys) {
    assert.match(settingsSearchSource, new RegExp(key.replaceAll(".", "\\.")));
    assert.match(enLocaleSource, new RegExp(`${key.split(".").at(-1)}:`));
    assert.match(zhLocaleSource, new RegExp(`${key.split(".").at(-1)}:`));
    assert.match(zhTWLocaleSource, new RegExp(`${key.split(".").at(-1)}:`));
    assert.match(trLocaleSource, new RegExp(`${key.split(".").at(-1)}:`));
  }
  assert.match(settingsSearchSource, /titleKey: "settings\.configuration"/);
  assert.match(settingsSearchSource, /titleKey: "settings\.projectArchive"/);
  assert.match(settingsPageSource, /activeTitleKey/);
  assert.match(settingsPageSource, /titleKey: entry\.titleKey/);
});

test("marketplace source settings live inside the Plugins marketplace surface", () => {
  assert.match(pluginsPageSource, /<MarketplaceSourceSelect/);
  assert.match(marketplaceSettingsSource, /api\.marketRefresh\(true\)/);
  assert.match(marketplaceSettingsSource, /settings\.marketProvider/);
  assert.match(marketplaceSettingsSource, /<SettingsMenuSelect/);
  assert.doesNotMatch(marketplaceSettingsSource, /<Select/);
  assert.doesNotMatch(settingsPageSource, /ExtensionMarketSection/);
  assert.doesNotMatch(settingsPageSource, /tab === "extensions"/);
});

test("settings compact pickers hug the current label on the shared menu select", () => {
  assert.match(
    stylesSource,
    /\.settings-language-anchor,\s*\.settings-theme-anchor,\s*\.settings-menu-select-anchor,\s*\.settings-font\s*\{[^}]*width:\s*max-content/s,
  );
  assert.match(
    stylesSource,
    /\.settings-language-trigger,\s*\.settings-theme-trigger,\s*\.settings-menu-select-trigger,\s*\.settings-font-trigger\s*\{[^}]*width:\s*max-content/s,
  );
});

test("native select menus keep readable theme colors across the app on Windows", () => {
  assert.match(
    stylesSource,
    /select option,\s*select optgroup\s*\{[^}]*background-color:\s*var\(--ds-bg-elevated-opaque\);[^}]*color:\s*var\(--ds-text-primary\);/s,
  );
  assert.match(stylesSource, /select\s*\{[^}]*color-scheme:\s*inherit;/s);
  assert.match(
    stylesSource,
    /:root,\s*:root\[data-theme="dark"\]\s*\{[^}]*color-scheme:\s*dark;/s,
  );
  assert.match(
    stylesSource,
    /:root\[data-theme="light"\]\s*\{[^}]*color-scheme:\s*light;/s,
  );

/*
 * Device settings switch between tabs of different heights, so one tab needs a
 * scrollbar and the next does not. Without a reserved gutter the whole column
 * steps 6px sideways on every switch and the cards read as two widths.
 */
test("the settings column reserves its scrollbar gutter", () => {
  const content = stylesSource.match(/\n\.settings-content\s*\{[^}]*\}/s)?.[0] ?? "";
  assert.match(content, /scrollbar-gutter:\s*stable/);
});
});
