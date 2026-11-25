import { describe, expect, it } from 'vitest';
import { mobileClientHtml } from './mobile-client.js';
const html = mobileClientHtml({ appVersion: 'test', subprotocol: 'racp.v1' });
const script = html.match(/<script>([\s\S]*)<\/script>/)![1];
const start = script.indexOf('function pairingTokenFromInput('), end = script.indexOf('async function pairFromToken(', start);
const parse = new Function('location', `${script.slice(start, end)};return pairingTokenFromInput;`)({ origin: 'http://192.168.1.2:5000' });
describe('mobile pairing input', () => {
 it('accepts a pairing code or a link from the current desktop', () => {
  expect(parse(' ppt1.example ')).toBe('ppt1.example');
  expect(parse('http://192.168.1.2:5000/?pair=ppt1.example')).toBe('ppt1.example');
 });
 it('rejects another desktop origin and links without a pairing code', () => {
  expect(() => parse('http://192.168.1.3:5000/?pair=ppt1.example')).toThrow('当前桌面地址不同');
  expect(() => parse('http://192.168.1.2:5000/')).toThrow('没有配对码');
 });
});
