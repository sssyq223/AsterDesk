import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { APPEARANCE_PRESETS, resolveAppearanceColor, resolveAppearanceForeground, resolveSendButtonColor, applyAppearanceColors } = await import('../src/lib/appearance-colors.ts');
const luminance = hex => {
  const rgb = [1,3,5].map(i => parseInt(hex.slice(i,i+2),16)/255).map(c=>c<=0.04045?c/12.92:((c+0.055)/1.055)**2.4);
  return rgb[0]*0.2126+rgb[1]*0.7152+rgb[2]*0.0722;
};

test('pastel presets use readable tonal ink and leave black unchanged', () => {
  assert.deepEqual(APPEARANCE_PRESETS, {
    blue:'#E7F2FF', green:'#DDF3E5', yellow:'#FCF5DC', pink:'#FCECF5',
    orange:'#FCE8DC', purple:'#EDE5FC', black:'#000000',
  });
  for (const [key,color] of Object.entries(APPEARANCE_PRESETS)) {
    const bg=luminance(color), fg=luminance(resolveAppearanceForeground(key));
    assert.ok((Math.max(bg,fg)+0.05)/(Math.min(bg,fg)+0.05)>=4.5,key);
    if(key!=='black') {
      assert.ok(bg>0.8,`${key} has a light background`);
      assert.equal(resolveSendButtonColor(key),color,`${key} uses the pastel bubble color for actions`);
    }
  }
  assert.equal(resolveAppearanceForeground('black'),'#FFFFFF');
  assert.equal(resolveSendButtonColor('black'),'#000000');
  assert.equal(resolveAppearanceColor('#3a83f7'),'#3A83F7');
  assert.equal(resolveSendButtonColor('#3a83f7'),'#3A83F7');
});

test('resolved dark themes clear every override without discarding saved choices', () => {
  const vars=new Map(), attrs=new Set();
  const root={dataset:{theme:'light'},style:{setProperty:(k,v)=>vars.set(k,v),removeProperty:k=>vars.delete(k)},toggleAttribute:(k,on)=>on?attrs.add(k):attrs.delete(k)};
  const settings=Object.freeze({userMessageColor:'blue',shellColor:'purple'});
  applyAppearanceColors(root,settings);
  const light=new Map(vars);
  assert.equal(vars.get('--appearance-user-bg'),'#E7F2FF');
  assert.equal(vars.get('--appearance-user-fg'),'#274766');
  assert.equal(vars.get('--ds-shell-seed'),'#EDE5FC');
  root.dataset.theme='dark';
  applyAppearanceColors(root,settings);
  // A dark theme drops the saved overrides but not the agent
  // accent: the browser AI tab and the hand-over frame are status surfaces, and
  // a missing accent there would read as "no agent" rather than "no override".
  assert.deepEqual([...vars.keys()],['--ds-text-link']);
  assert.equal(vars.get('--ds-text-link'),'#5186d8');
  assert.equal(attrs.size,0);
  applyAppearanceColors(root,{...settings,userMessageColor:'#123456'});
  assert.equal(vars.get('--appearance-user-bg'),undefined,'custom HEX also defers to the dark theme');
  root.dataset.theme='light';
  applyAppearanceColors(root,settings);
  assert.deepEqual(vars,light);
  // Only the message palette carries an attribute; the shell seed is a scale,
  // not a surface pair.
  assert.equal(attrs.size,1);
});

test('system and plugin base theme changes reapply the latest stored choices', () => {
  const runtime=readFileSync(new URL('../src/features/app/useAppShellRuntime.tsx',import.meta.url),'utf8');
  const apply=runtime.slice(runtime.indexOf('const apply = () => {',runtime.indexOf('const preference = settings?.theme')));
  assert.match(apply,/document.documentElement.dataset.theme = resolvedTheme;[\s\S]*?applyAppearanceColors\(document.documentElement, useAppStore.getState\(\).settings\)/);
  assert.match(apply,/const onChange = \(\) => apply\(\)/);
  assert.match(apply,/mq.addEventListener\("change", onChange\)/);
});
