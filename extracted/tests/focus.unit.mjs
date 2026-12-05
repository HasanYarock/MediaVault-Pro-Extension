/**
 * focus.unit.mjs — v2.8 odak çekirdeğinin (src/bg/focus.js) saf karar kuralları. Site adı yok.
 *   1. Kimlik belirteçleri: uzun sayılar alınır, imza zaman damgaları alınmaz.
 *   2. Oynayan öğe ↔ kart: öğe belirteci sayfa belirtecinden güçlü; beraberlikte TAHMİN YOK.
 *   3. Küçük-resim VTT (#xywh= / resim satırları) altyazı değildir; gerçek altyazı öyledir.
 *   4. Sahipsiz kart: yalnızca DOM bilinirken, DOM'da olmayan, ağdan gelmiş doğrudan dosya.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const ctx = { self: {}, URL, console, Date, capturedByTab: new Map() };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(root, 'src/lib/media-detect.js'), 'utf8'), ctx, { filename: 'media-detect.js' });
vm.runInContext('var MV = self.MV;', ctx);
vm.runInContext(fs.readFileSync(path.join(root, 'src/bg/decide.js'), 'utf8'), ctx, { filename: 'decide.js' });
vm.runInContext(fs.readFileSync(path.join(root, 'src/bg/focus.js'), 'utf8'), ctx, { filename: 'focus.js' });
const run = (code) => vm.runInContext(code, ctx);

// 1
const toks = run(`MV.idTokensOf(['https://cdn.example/v/123456789/clip.mp4?secure=' + Math.floor(Date.now()/1000) + '-x', '/thumb.jpg?media=8100000000000000001'])`);
assert.deepEqual(Array.from(toks).sort(), ['123456789', '8100000000000000001'], `zaman damgası belirteç sayılmamalı (got ${toks})`);

// 2
const cards = [
  { key: 'a', category: 'video', kind: 'video', url: 'https://cdn.example/feed/7400000000000000001/v.mp4' },
  { key: 'b', category: 'video', kind: 'video', url: 'https://cdn.example/feed/7400000000000000002/v.mp4' },
  { key: 'c', category: 'video', kind: 'hls', url: 'https://cdn.example/x.m3u8', ownerIds: ['7400000000000000003'] }
];
ctx.__cards = cards;
assert.equal(run(`matchCardByTokens({ idTokens: ['7400000000000000002'] }, __cards)`).key, 'b', 'öğe belirteci doğru kartı seçmeli');
assert.equal(run(`matchCardByTokens({ idTokens: ['7400000000000000003'] }, __cards)`).key, 'c', 'sayfa-JSON sahip kimliği eşleşmeli');
assert.equal(run(`matchCardByTokens({ idTokens: [], pageTokens: ['999999999999'] }, __cards)`), null, 'eşleşme yoksa kart yok');
ctx.__tie = [{ key: 'x', category: 'video', kind: 'video', url: 'https://e/11111111/a.mp4' }, { key: 'y', category: 'video', kind: 'video', url: 'https://e/11111111/b.mp4' }];
assert.equal(run(`matchCardByTokens({ idTokens: ['11111111'] }, __tie)`), null, 'beraberlikte tahmin edilmemeli');

// 3
assert.equal(run(`isThumbnailTrackText('WEBVTT\\n\\n00:00:00.000 --> 00:00:05.000\\n/s/sprite.jpg#xywh=0,0,160,90\\n')`), true);
assert.equal(run(`isThumbnailTrackText('WEBVTT\\n\\n1\\n00:00:00.000 --> 00:00:05.000\\nthumb_001.jpg\\n\\n00:00:05.000 --> 00:00:10.000\\nthumb_002.jpg\\n')`), true);
assert.equal(run(`isThumbnailTrackText('WEBVTT\\n\\n00:00:00.000 --> 00:00:03.000\\nMerhaba dünya\\n')`), false);

// 4
const orphanCard = { category: 'video', kind: 'video', url: 'https://e/static/deco.mp4' };
ctx.__o = orphanCard;
assert.equal(run(`isOrphanCard(1, __o)`), false, 'DOM bilinmiyorsa hiçbir kart sahipsiz sayılmaz');
run(`rememberDomSrcs(1, ['https://e/main/clip.mp4'])`);
assert.equal(run(`isOrphanCard(1, __o)`), true, 'DOM bilinirken bağsız doğrudan dosya sahipsizdir');
ctx.__d = { category: 'video', kind: 'video', url: 'https://e/main/clip.mp4' };
assert.equal(run(`isOrphanCard(1, __d)`), false, 'DOM öğesine bağlı dosya sahiplidir');
ctx.__m = { category: 'video', kind: 'hls', url: 'https://e/a.m3u8' };
assert.equal(run(`isOrphanCard(1, __m)`), false, 'akış listeleri asla sahipsiz değildir');
ctx.__p = Object.assign({}, orphanCard, { nowPlaying: true });
assert.equal(run(`isOrphanCard(1, __p)`), false, 'oynayan kart asla sahipsiz değildir');

console.log('[focus-unit] OK — belirteç, eşleşme, küçük-resim VTT ve sahipsiz kart kuralları');
