import { loadStyles } from "./helpers/styles.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("IME confirmation precedes Ctrl/Cmd+Enter and autocomplete", async () => {
  const input = await source("../src/features/chat/composer/ComposerInput.tsx");
  const handler = input.slice(input.indexOf("onKeyDown="));
  const guard = handler.indexOf("event.nativeEvent.isComposing");
  assert.ok(guard >= 0);
  assert.ok(guard < handler.indexOf('event.key === "Enter"'));
  assert.ok(guard < handler.indexOf("composerAc.hasItems"));
  assert.match(handler, /keyCode === 229\) return;/);
});

test("upstream queue edit/sort is the single composer action path", async () => {
  const composer = await source("../src/components/Composer.tsx");
  const status = await source("../src/features/chat/composer/ComposerStatus.tsx");
  assert.match(composer, /editQueuedPrompt=\{handleEditQueuedPrompt\}/);
  assert.match(composer, /readLiveDraft\(\)\.trim\(\) \|\| activeFileReferences\.length/);
  assert.doesNotMatch(composer, /const editQueuedPrompt = \(item:/);
  assert.match(status, /onDrop=/);
  assert.match(status, /moveQueuedPrompt\(source.id, direction\)/);
  assert.match(status, /const planned = dragPreviewRef.current/);
  assert.doesNotMatch(status, /composer-queued-prompt-move-(up|down)/);
  assert.equal((status.match(/editQueuedPrompt\(item.id\)/g) ?? []).length, 1);
  assert.match(status, /disabled=\{mutationLocked\}[\s\S]*?editQueuedPrompt\(item.id\)/);
});

test("unsafe permission auto-grant and failed-record requeue are not migrated", async () => {
  const ipc = await source("../electron/main/ipc/session-ipc.ts");
  assert.doesNotMatch(ipc, /decision: "allow-session"/);
  assert.match(ipc, /if \(!result.session\) return result;/);
  const host = await source("../../../packages/agent-host/src/agent-host.ts");
  const queue = await source("../../../packages/agent-host/src/turn-queue.ts");
  assert.doesNotMatch(host + queue, /requeueFront/);
  assert.match(host, /active\?\.sessionMessageId === messageId && isActive\(active.status\)/);
});

test("development profile has exactly the upstream Electron path owner", async () => {
  const main = await source("../electron/main/index.ts");
  assert.match(main, /applyDevelopmentUserData\(app, isDevelopmentBuild\)/);
  assert.doesNotMatch(main, /app.setPath\("userData", join\(process.env.ASTERDESK_DATA_DIR/);
  const launcher = await source("../../../start-dev.bat");
  assert.match(launcher, /set "ASTERDESK_DEV=1"/);
  assert.match(launcher, /set "ASTERDESK_DATA_DIR=[^"]+"/);
});

test("small image lightbox retains download/close and composer previews", async () => {
  const shared = await source("../src/features/chat/transcript/shared.tsx");
  const status = await source("../src/features/chat/composer/ComposerStatus.tsx");
  const composer = await source("../src/components/Composer.tsx");
  const styles = await loadStyles();
  const preview = await source("../src/components/ImagePreviewDialog.tsx");
  assert.match(shared, /<ImageLightbox/);
  assert.match(preview, /downloadImageDataUrl\(src, reference\.name\)/);
  assert.match(preview, /onClick=\{onClose\}/);
  assert.doesNotMatch(status, /<ComposerImagePreview/);
  assert.equal((composer.match(/<ComposerImageAttachments\b/g) ?? []).length, 1);
  assert.match(styles, /\.message-attachment-image\.is-loading\s*\{[^}]*width: 148px;[^}]*height: 108px;/);
  assert.match(styles, /\.hosted-search-sources/);
  assert.match(styles, /\.turn-process-body/);
});

test("header notification uses a dot and the automatic update banner stays hidden", async () => {
  const sidebar = await source("../src/components/Sidebar.tsx");
  const notifications = await source("../src/components/NotificationCenter.tsx");
  const banner = await source("../src/components/UpdateBanner.tsx");
  const headerActions = sidebar.slice(sidebar.indexOf('sidebar-header-actions no-drag'));
  assert.match(headerActions, /<NotificationCenter/);
  assert.match(notifications, /<span className="notification-badge" aria-hidden \/>/);
  assert.match(banner, /export function UpdateBanner\(\) \{\s*return null;/);
  assert.doesNotMatch(sidebar, /data-nav="plugins"/);
});
