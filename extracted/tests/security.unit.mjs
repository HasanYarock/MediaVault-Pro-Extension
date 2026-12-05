/**
 * security.unit.mjs — v2.7 "WEB SAYFASI EKLENTİYİ YÖNETEMEZ" sözleşmesi.
 * 1) content.js'te sayfa→arka plan aktarıcısı (__mvTestDl) olmamalı.
 * 2) Arka plan, içerik betiğinden gelen mesajlarda tabId'yi gönderenin sekmesine zorlar ve
 *    yalnızca beyaz listedeki türlere izin verir; ayrıcalıklı türler yalnız eklenti sayfalarından.
 * 3) Sayfa üzerinden yapılan fetch yalnız http(s) adreslerine gider.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { readBackgroundSource } from './harness/bg-source.mjs';

const root = path.resolve(import.meta.dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let passed = 0; const fails = [];
function check(name, cond) { if (cond) passed++; else fails.push(name); }

const content = read('src/content.js');
check('no page relay in content.js', !/__mvTestDl/.test(content));
check('content PAGE_FETCH http(s) guard', /PAGE_FETCH[\s\S]{0,200}\^https\?/.test(content));
const main = read('src/inject-main.js');
check('inject-main fetch http(s) guard', /_fetch\/\.test[\s\S]{0,200}https\?/.test(main));
const manifest = JSON.parse(read('manifest.json'));
check('no externally_connectable', !manifest.externally_connectable);

// Behavioural check of the policy, executed against the real source.
const bg = readBackgroundSource(root);
const start = bg.indexOf('const CONTENT_SCRIPT_MESSAGES');
const end = bg.indexOf('async function onRuntimeMessage');
check('policy present', start > 0 && end > start);
const MSG = JSON.parse(JSON.stringify(Object.fromEntries(
  ['GET_SETTINGS', 'PAGE_MEDIA', 'CAPTURE', 'CAPTURE_BATCH', 'YT_CTX', 'DRM_DETECTED', 'MSE_STATUS', 'SOCIAL_ACTIVE',
    'NOW_PLAYING', 'LIST_MEDIA', 'OPEN_SIDEPANEL', 'DOWNLOAD_MEDIA', 'INJECT_READY'].map((k) => [k, 'MV_' + k]))));
const ctx = { MV: { MSG }, chrome: { runtime: { id: 'extid', getURL: (p) => 'chrome-extension://extid/' + p } } };
vm.createContext(ctx);
vm.runInContext(bg.slice(start, end) + '\nthis.applySenderPolicy = applySenderPolicy;', ctx);
const pol = ctx.applySenderPolicy;
const csSender = { id: 'extid', url: 'https://evil.example/', tab: { id: 7 } };
const popup = { id: 'extid', url: 'chrome-extension://extid/src/popup.html' };

const r1 = pol({ type: 'MV_LIST_MEDIA', tabId: 99 }, csSender);
check('content script: tabId forced to sender tab', r1 && r1.tabId === 7);
check('content script: privileged type refused', pol({ type: 'MV_ENSURE_DNR' }, csSender) === null);
check('content script: settings write refused', pol({ type: 'MV_SAVE_SETTINGS' }, csSender) === null);
check('content script: test hook refused', pol({ type: 'MV_TEST_TUBE_GATE', tabId: 1 }, csSender) === null);
check('foreign extension refused', pol({ type: 'MV_LIST_MEDIA' }, { id: 'other', tab: { id: 3 } }) === null);
check('no sender refused', pol({ type: 'MV_LIST_MEDIA' }, null) === null);
const r2 = pol({ type: 'MV_ENSURE_DNR', tabId: 42 }, popup);
check('extension page keeps full access + its tabId', r2 && r2.tabId === 42);
check('page pretending to be extension url refused',
  pol({ type: 'MV_ENSURE_DNR' }, { id: 'extid', url: 'https://chrome-extension.evil/', tab: { id: 2 } }) === null);

if (fails.length) { console.error('[Unit] security FAIL:', fails.join(' | ')); process.exit(1); }
console.log(`[Unit] security contract: ${passed}/${passed} passed.`);
