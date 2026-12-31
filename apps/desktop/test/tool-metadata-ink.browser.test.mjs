import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const styles = join(repo, 'apps/desktop/src/styles');
const browser = process.env.ASTERDESK_TEST_BROWSER ?? [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].find(existsSync);
function sheet(path) {
  return readFileSync(path, 'utf8').replace(/@import\s+["']([^"']+)["'];/g, (_, name) => {
    if (name === 'tailwindcss') return '';
    return sheet(name.startsWith('@asterdesk/chat-ui/')
      ? join(repo, 'packages/chat-ui/src', name.slice('@asterdesk/chat-ui/'.length))
      : resolve(dirname(path), name));
  });
}

test('tool metadata is subordinate to prose in both themes without recoloring panels', { skip: !browser }, () => {
  const directory = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'asterdesk-tool-ink-'));
  try {
    const css = ['tokens.css', 'theme-overrides.css', 'messages.css', 'chat-readability.css', 'settings.css', 'memory-manager.css']
      .map(name => sheet(join(styles, name))).join('\n')
      + sheet(join(repo, 'apps/desktop/src/components/assistant-persona.css'))
      + sheet(join(repo, 'apps/desktop/src/components/PersonalProfileDocument.css'));
    const remoteCss = sheet(join(repo, 'packages/remote-web/browser/transcript.css'));
    const html = `<!doctype html><style>${css}</style>
      <div class="app-shell"><div class="thread-content" id="chat">
        <div class="tool-row"><div class="tool-row-head"><span class="tool-row-header" id="tool"><svg id="tool-icon" stroke="currentColor"></svg>Read file</span></div></div>
        <div class="tool-activity-header" id="activity">Ran 4 commands</div>
        <p class="prose-chat" id="prose">Assistant response</p>
      </div></div>
      <div class="app-shell settings-mode"><span id="settings" style="color:var(--ds-text-secondary)">Settings detail</span></div>
      <div class="dialog assistant-persona-dialog"><span id="persona" style="color:var(--ds-text-secondary)">Persona detail</span></div>
      <div class="overlay central-dialog-overlay"><div class="dialog memory-manager-dialog"><span class="memory-manager-meta" id="memory">Memory detail</span><span class="memory-profile-version-date" id="profile">Updated today</span></div></div>
      <pre id="result">PENDING</pre>
      <script>
        const errors=[];
        const color=id=>getComputedStyle(document.getElementById(id)).color;
        const themes=[['light','rgb(118, 118, 118)','rgb(93, 93, 93)'],['dark','rgb(154, 154, 154)','rgb(175, 175, 175)'],['light','rgb(118, 118, 118)','rgb(93, 93, 93)']];
        for(const [theme,expected,panel] of themes) {
          document.documentElement.dataset.theme=theme;
          for(const id of ['tool','tool-icon','activity']) if(color(id)!==expected) errors.push(theme+' '+id+': '+color(id));
          if(color('prose')===expected) errors.push(theme+' prose lost hierarchy');
          for(const id of ['settings','persona','memory','profile']) if(color(id)!==panel) errors.push(theme+' '+id+': '+color(id));
        }
        const remote=document.createElement('style');remote.textContent=${JSON.stringify(remoteCss)};document.head.append(remote);
        for(const [theme,expected] of themes) {
          document.documentElement.dataset.theme=theme;
          if(color('tool')!==expected) errors.push('remote '+theme+': '+color('tool'));
        }
        document.getElementById('result').textContent=errors.length?errors.join(' | '):'PASS';
      </script>`;
    const file = join(directory, 'fixture.html');
    writeFileSync(file, html);
    const result = spawnSync(browser, [
      '--headless=new', '--no-first-run',
      '--no-default-browser-check', '--disable-extensions',
      `--user-data-dir=${join(directory, 'profile')}`, '--dump-dom', pathToFileURL(file).href,
    ], { encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.ok(result.stdout.includes('<pre id="result">PASS</pre>'),
      result.stdout.match(/<pre id="result">[^<]+<\/pre>/)?.[0] ?? result.stderr);
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});
