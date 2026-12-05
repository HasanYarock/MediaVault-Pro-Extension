/**
 * decide.unit.mjs — v3.0 KARAR MERKEZİ (src/bg/decide.js). Site adı yok.
 *   1. TEK YER: kartın adı/kapağı/sabit işareti başka hiçbir bg modülünde doğrudan yazılmaz.
 *   2. Ad kanıt sırası: motor > katalog > medya > öğe > sayfa meta > sekme > dosya adı; aynı sırada en yeni.
 *   3. Genel oynatıcı etiketi ("Embedded video") ve karma dosya adı asla ad olmaz.
 *   4. Kapak sırası: motor > katalog > poster > medya > sayfa meta; aday listesi birleşik ve tekil.
 *   5. Kanıt devri: yeni kart nesnesi öncekinin kanıtlarını kopyalar (paylaşmaz); unutma temizler.
 *   6. Sayfa meta güveni: sekmede birden çok video varken sabitlenmemiş karta verilmez.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// 1 — TEK YER (mimari kilit)
const codeOnly = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/(^|\s)\/\/.*$/, '')).join('\n');
const bgFiles = fs.readdirSync(path.join(root, 'src/bg')).filter((f) => f.endsWith('.js') && f !== 'decide.js');
const FORBIDDEN = [
  [/\b(card|c|it|existing|merged|targetCard|other|old)\.title\s*=(?!=)/, 'kart adı'],
  [/\b(card|c|it|existing|merged|targetCard)\.thumbnail\s*=(?!=)/, 'kart kapağı'],
  [/\b(card|c|it|existing|merged|targetCard)\.thumbnailCandidates\s*=(?!=)/, 'kart kapak adayları'],
  [/\b(card|c|it|existing|merged|targetCard)\.mediaSpecificTitle\s*=(?!=)/, 'özgün ad işareti'],
  [/\.nowPlaying\s*=\s*(true|false)/, 'sabit kart işareti']
];
const violations = [];
for (const f of bgFiles) {
  const lines = codeOnly(read('src/bg/' + f)).split('\n');
  lines.forEach((line, i) => {
    for (const [re, what] of FORBIDDEN) if (re.test(line)) violations.push(`src/bg/${f}:${i + 1} (${what}) ${line.trim().slice(0, 100)}`);
  });
}
assert.equal(violations.length, 0, 'Kart kararı yalnız bg/decide.js\'te verilir; motorlar noteTitle/noteThumbs/pinCard çağırır:\n  ' + violations.join('\n  '));

// Karar Merkezi'ni yükle
const ctx = { self: {}, URL, console, Date, capturedByTab: new Map() };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(read('src/lib/media-detect.js'), ctx);
vm.runInContext(read('src/lib/aggregator.js'), ctx);
vm.runInContext('var MV = self.MV; MV.broadcast = () => {}; MV.MSG = MV.MSG || {};', ctx);
vm.runInContext(read('src/bg/decide.js'), ctx);
const run = (code) => vm.runInContext(code, ctx);

// 2 — ad sırası
run(`var c = { title: 'eski' };
noteTitle(c, 'page', 'Arama sonuçları | Örnek');
var t1 = [c.title, c.titleFrom, c.mediaSpecificTitle];
noteTitle(c, 'element', 'yazar · öğe açıklaması');
var t2 = [c.title, c.titleFrom, c.mediaSpecificTitle];
noteTitle(c, 'catalog', '@yazar · katalog metni');
noteTitle(c, 'element', 'daha yeni öğe metni');
var t3 = [c.title, c.titleFrom];
noteTitle(c, 'engine', 'Motorun adı');
var t4 = [c.title, c.titleFrom];`);
assert.deepEqual(Array.from(run('t1')), ['Arama sonuçları | Örnek', 'page', false], 'sekme başlığı özgün ad sayılmaz');
assert.deepEqual(Array.from(run('t2')), ['yazar · öğe açıklaması', 'element', true], 'öğe kanıtı sekmeyi geçer');
assert.deepEqual(Array.from(run('t3')), ['@yazar · katalog metni', 'catalog'], 'katalog öğeyi geçer (sonra gelse bile öğe katalogu geçemez)');
assert.deepEqual(Array.from(run('t4')), ['Motorun adı', 'engine'], 'motor her şeyi geçer');
run(`var s = {}; noteTitle(s, 'engine', 'Birinci klip'); noteTitle(s, 'engine', 'Ikinci klip');`);
assert.equal(run('s.title'), 'Ikinci klip', 'aynı sırada en yeni kanıt kazanır');

// 3 — genel etiket / karma ad
run(`var g = { title: 'Sayfa' }; noteTitle(g, 'element', 'Embedded video'); noteTitle(g, 'media', 'Video Player');`);
assert.equal(run('g.title'), 'Sayfa', 'genel oynatıcı etiketi kanıt sayılmaz');
assert.equal(run('isGenericMediaLabel("Gömülü video")'), true);
assert.equal(run('isGenericMediaLabel("Avi · I built this")'), false);

// 4 — kapak sırası
run(`var k = {};
noteThumbs(k, 'pagemeta', 'https://e.example/og.jpg');
noteThumbs(k, 'poster', 'https://e.example/kare.jpg');
var k1 = k.thumbnail;
noteThumbs(k, 'catalog', 'https://e.example/kapak.jpg');
var k2 = [k.thumbnail, k.thumbFrom, k.thumbnailCandidates.length];
noteThumbs(k, 'media', ['https://e.example/kapak.jpg', 'https://e.example/diger.jpg']);`);
assert.equal(run('k1'), 'https://e.example/kare.jpg', 'poster sayfa metasını geçer');
assert.deepEqual(Array.from(run('k2')), ['https://e.example/kapak.jpg', 'catalog', 3], 'katalog kapağı başa geçer, adaylar birleşir');
assert.equal(run('k.thumbnailCandidates.length'), 4, 'aynı aday iki kez listelenmez');

// 5 — devir / unutma
run(`var p = {}; noteTitle(p, 'catalog', 'Katalog adı'); var n = {}; inheritEvidence(n, p); noteTitle(n, 'page', 'Sekme');
var shared = n.ev === p.ev; var nTitle = n.title; forgetEvidence(n); noteTitle(n, 'page', 'Yeni sekme');`);
assert.equal(run('nTitle'), 'Katalog adı', 'yeni kart öncekinin güçlü kanıtını devralır');
assert.equal(run('shared'), false, 'kanıt deposu paylaşılmaz, kopyalanır');
assert.equal(run('n.title'), 'Yeni sekme', 'unutma eski klibin kanıtını düşürür');

// 6 — sayfa meta güveni
run(`capturedByTab.set(1, new Map([['a', { key: 'a', category: 'video', kind: 'video' }], ['b', { key: 'b', category: 'video', kind: 'video' }]]));
var m = capturedByTab.get(1);`);
assert.equal(run(`pageMetaBelongsTo(1, m.get('a'))`), false, 'birden çok video varken sabitlenmemiş karta meta verilmez');
run(`pinCard(1, m.get('b'), 'playing')`);
assert.equal(run(`pageMetaBelongsTo(1, m.get('b'))`), true, 'sabit kart meta alır');
assert.equal(run(`[Boolean(m.get('a').nowPlaying), Boolean(m.get('b').nowPlaying)].join()`), 'false,true', 'tek sabit kart');

// 7 — hız: tek kimlik gruplama, tam gruplamayla AYNI kartı üretir
run(`var raws = [];
for (var i = 0; i < 60; i++) {
  var id = 'v' + (i % 12);
  raws.push({ url: 'https://cdn.example/' + id + '/' + (i % 5) + '_video.mp4?n=' + i, kind: 'video', category: 'video', streamId: id, videoId: id,
    resolution: [360, 480, 720, 1080, 240][i % 5] + 'p', streamRole: 'video_only', thumbnail: 'https://cdn.example/' + id + '.jpg', seenAt: i });
  if (i % 5 === 0) raws.push({ url: 'https://cdn.example/' + id + '/a_' + i + '.m4a', kind: 'audio', category: 'audio', streamRole: 'audio', streamId: id, videoId: id, bitrate: 1000 + i, seenAt: i });
}
var ids = Array.from(new Set(raws.map(function (r) { return MV.aggregator.identityOf(r); })));
var same = ids.every(function (id) {
  var a = MV.aggregator.groupCaptures(raws).find(function (g) { return g.identity === id; });
  var b = MV.aggregator.groupCapturesFor(raws, id);
  return JSON.stringify(a) === JSON.stringify(b);
});`);
assert.equal(run('ids.length'), 12);
assert.equal(run('same'), true, 'groupCapturesFor === groupCaptures().find(kimlik)');
const big = run(`(function () { var r = []; for (var i = 0; i < 300; i++) { var id = 'k' + (i % 40); r.push({ url: 'https://cdn.example/' + id + '/' + i + '.mp4', kind: 'video', category: 'video', streamId: id, videoId: id, resolution: '720p', seenAt: i }); } return r; })()`);
const target = run('MV.aggregator.identityOf')(big[0]);
const time = (fn) => { const t0 = performance.now(); for (let i = 0; i < 200; i++) fn(); return (performance.now() - t0) / 200; };
const full = time(() => ctx.MV.aggregator.groupCaptures(big).find((g) => g.identity === target));
const one = time(() => ctx.MV.aggregator.groupCapturesFor(big, target));
console.log(`[decide-unit] 300 ham kayıt: tam gruplama ${full.toFixed(3)} ms → tek kimlik ${one.toFixed(3)} ms (yakalama başına)`);

console.log('[decide-unit] OK — tek karar yeri, ad/kapak kanıt sırası, genel etiket, devir, meta güveni');
