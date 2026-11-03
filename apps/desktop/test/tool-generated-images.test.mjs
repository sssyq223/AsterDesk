import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../src/features/chat/transcript/ToolRow.tsx', import.meta.url), 'utf8');
const start = source.indexOf('function generatedToolImages(');
const end = source.indexOf('/**', start);
assert.ok(start >= 0 && end > start);
const code = ts.transpileModule(source.slice(start, end) + '\nexport { generatedToolImages, GeneratedToolImage };', {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
function fixture() {
  let preview = false;
  const ImageLightbox = () => {};
  const context = { exports: {}, ImageLightbox,
    document: new Proxy({}, { get() { throw Error('Tool image clicks must not scan the DOM'); } }),
    useState: () => [preview, value => { preview = value; }],
    require: name => {
      assert.equal(name, 'react/jsx-runtime');
      const jsx = (type, props) => ({ type, props });
      return { Fragment: 'fragment', jsx, jsxs: jsx };
    },
  };
  vm.runInNewContext(code, context);
  return { ...context.exports, ImageLightbox };
}
const rawImage = data => ({ type: 'image', data, mimeType: 'image/png' });

test('tool image gallery preserves order and excludes malformed/non-image content', () => {
  const f = fixture();
  const message = { toolResult: { content: [rawImage('first'), { type: 'text', text: 'caption' }, rawImage('second'), { type: 'image', data: 4 }] } };
  const images = f.generatedToolImages(message);
  assert.equal(images.length, 2);
  assert.equal(images[0].dataUrl, 'data:image/png;base64,first');
  assert.equal(images[1].dataUrl, 'data:image/png;base64,second');
  assert.equal(message.toolResult.content[0].data, 'first');
  assert.equal(f.generatedToolImages({ toolResult: { content: [] } }).length, 0);
});

test('large image click opens the supplied gallery without DOM reads or duplicated attributes', () => {
  const f = fixture();
  const images = f.generatedToolImages({ toolResult: { content: [rawImage('A'.repeat(8 * 1024 * 1024)), rawImage('second')] } });
  const render = () => f.GeneratedToolImage({ image: images[1], images, index: 1 });
  const initial = render();
  const button = initial.props.children[0];
  assert.equal(button.props.children.props.src, images[1].dataUrl);
  assert.equal(button.props['data-image-preview-src'], undefined);
  assert.equal(initial.props.children[1], null);
  button.props.onClick();
  const lightbox = render().props.children[1];
  assert.equal(lightbox.type, f.ImageLightbox);
  assert.equal(lightbox.props.images, images, 'reuse exact in-memory gallery');
  assert.equal(lightbox.props.initialIndex, 1);
  lightbox.props.onClose();
  assert.equal(render().props.children[1], null);
  render().props.children[0].props.onClick();
  assert.equal(render().props.children[1].props.images, images);
});

test('generated galleries are memoized by tool result identity', () => {
  assert.match(source, /useMemo\(\(\) => generatedToolImages\(detailMessage\), \[detailMessage\.toolResult\]\)/);
});
