import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { createServer } from 'vite';
import { loadStylesSync } from './helpers/styles.mjs';

const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
test('real user rows render square images above their own text bubble and wrap in narrow panes', { skip: !existsSync(browser), timeout: 30000 }, async () => {
  const server = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false }, esbuild: { jsx: 'automatic' }, appType: 'custom', optimizeDeps: { noDiscovery: true, include: [] } });
  try {
    const { MessageRow } = await server.ssrLoadModule('/src/features/chat/transcript/MessageRow.tsx');
    const { loadReferencedImage } = await server.ssrLoadModule('/src/lib/referenced-image-cache.ts');
    const { api } = await server.ssrLoadModule('/src/lib/api.ts');
    const i18n = createInstance();
    await i18n.init({ lng: 'en', resources: { en: { translation: {} } } });
    const attachments = [];
    for (const [name, width, height, color] of [['portrait', 80, 800, '#6999ca'], ['landscape', 800, 80, '#c782ad'], ['square', 240, 240, '#66a99a']]) {
      const dataUrl = 'data:image/svg+xml;base64,' + Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${color}"/><path d="M0 0L${width} ${height}M${width} 0L0 ${height}" stroke="white" stroke-width="8"/></svg>`).toString('base64');
      api.fsReadImageDataUrl = async () => ({ kind: 'image', dataUrl });
      await loadReferencedImage(null, name + '.png', 'image/png');
      attachments.push({ kind: 'image', ref: name + '.png', name: name + '.png', mimeType: 'image/png' });
    }
    const render = (id, content, images) => renderToStaticMarkup(h(I18nextProvider, { i18n }, h(MessageRow, {
      message: { id, role: 'user', status: 'complete', content, attachments: images, createdAt: '2026-11-12T00:00:00Z' }, isRunning: false,
    })));
    const wide = render('wide', 'Images sit above this text bubble. The three source images have different aspect ratios.', attachments);
    const narrow = render('narrow', 'Narrow pane', attachments);
    const only = render('only', '', attachments.slice(0, 1));
    const loading = render('loading', '', [{ kind: 'image', ref: 'not-loaded.png', name: 'loading.png', mimeType: 'image/png' }]);
    assert.doesNotMatch(only, /class="message-bubble"/);
    assert.equal((wide.match(/data-image-gallery=/g) ?? []).length, 3);
    const directory = mkdtempSync(join(tmpdir(), 'asterdesk-user-images-'));
    // The standalone fixture has no Tailwind transform; expose its token block.
    const styles = loadStylesSync().replace(/@theme\s*\{/g, ':root {');
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>${styles}
      body{padding:24px;background:white;color:#182535}.fixture{margin:0 0 24px;width:800px}.narrow{width:320px}.message-row{content-visibility:visible}
    </style></head><body><div class="fixture">${wide}</div><div class="fixture narrow">${narrow}</div><div class="fixture">${only}${loading}</div><pre id="result"></pre>
    <script>window.onload=()=>{try{
      const check=(ok,msg)=>{if(!ok)throw Error(msg)};
      for(const theme of ['light','dark']){
        document.documentElement.dataset.theme=theme;
        for(const id of ['wide','narrow']){
          const row=document.querySelector('[data-message-id="'+id+'"]'), gallery=row.querySelector('.message-user-images'), bubble=row.querySelector('.message-bubble');
          check(!bubble.querySelector('img'),'image escaped text plate');
          check(gallery.getBoundingClientRect().bottom < bubble.getBoundingClientRect().top,'images precede text');
          check(Math.abs(gallery.getBoundingClientRect().right-bubble.getBoundingClientRect().right)<1,'right alignment');
          const tiles=[...gallery.querySelectorAll('.message-attachment-square')];
          for(const tile of tiles){const r=tile.getBoundingClientRect(),image=tile.querySelector('img');check(Math.abs(r.width-96)<1&&Math.abs(r.height-96)<1,'square thumbnail');check(image.naturalWidth>0,'image decoded');check(getComputedStyle(image).objectFit==='cover','crop without distortion');check(r.left>=row.getBoundingClientRect().left&&r.right<=row.getBoundingClientRect().right,'no horizontal overflow');check(getComputedStyle(tile).boxShadow!=='none','resting hairline on a sent image');}
          if(id==='narrow')check(tiles[2].getBoundingClientRect().top>tiles[0].getBoundingClientRect().top,'narrow pane wraps');
          else check(tiles.every(t=>t.getBoundingClientRect().top===tiles[0].getBoundingClientRect().top),'wide row stays inline');
        }
        const loading=document.querySelector('[data-message-id="loading"] .message-attachment-square').getBoundingClientRect();
        check(loading.width===96&&loading.height===96,'loading reserves same square');
      }
      document.documentElement.dataset.theme='light';document.getElementById('result').textContent='passed';
    }catch(e){document.getElementById('result').textContent=e.message}};</script></body></html>`;
    const file = join(directory, 'preview.html'); writeFileSync(file, html);
    const dom = execFileSync(browser, ['--headless=new','--disable-gpu','--no-first-run',`--user-data-dir=${join(directory,'profile')}`,'--window-size=1000,1200','--virtual-time-budget=1200','--dump-dom',`--screenshot=${join(directory,'preview.png')}`,pathToFileURL(file).href], { encoding:'utf8', timeout:25000, maxBuffer:4*1024*1024, stdio:['ignore','pipe','pipe'] });
    assert.match(dom, /<pre id="result">passed<\/pre>/);
    console.log('Image layout preview:', join(directory,'preview.png'));
  } finally { await server.close(); }
});
