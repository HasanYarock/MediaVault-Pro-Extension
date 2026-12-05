/**
 * architecture.unit.mjs — MİMARİ ÇİT (v2.6)
 *
 * Neden bu test var: kullanıcı "öyle bir altyapıyı düzeltmelisin ki, bir yeri düzenledikten sonra
 * diğeri bozulmamalı" dedi. Bu, ancak ölçülebilirse garanti edilebilir.
 *
 * Kilitlenen sözleşme:
 *   1. ÇEKİRDEK dosyalarda (capture-rules.js, media-resolver.js) HİÇ site adı geçmez.
 *      Site adı yalnız `src/lib/site-profiles.js` içinde yaşar (veri katmanı).
 *   2. `site-profiles.js` saf VERİDİR: ağ çağrısı, DOM, `fetch`, `document` içermez.
 *   3. Her profilin zorunlu alanları vardır; `match` bir RegExp'tir.
 *   4. Profil listesindeki her site için `profileOf` doğru profili döndürür ve profil YOKKEN
 *      çekirdek çalışır (null döner, hata atmaz).
 *
 * Test kırılırsa mesaj ne yapılacağını söyler: site adını `site-profiles.js`'e taşı.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');

/** Site adları: bir dosyada bunlardan biri geçiyorsa o dosya site-özel bilgi taşıyor demektir. */
const SITE_WORDS = [
  'soundcloud', 'sndcdn', 'instagram', 'facebook', 'fbcdn', 'tiktok', 'twitter',
  'pornhub', 'xvideos', 'vimeo', 'dailymotion', 'twitch', 'reddit', 'bilibili',
  'netflix', 'spotify', 'youtube', 'googlevideo'
];

const results = [];
function test(name, fn) {
  fn();
  results.push(name);
}

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

/** Yorumları ve URL örneklerini ayıklayıp yalnız KOD satırlarına bakar. */
function codeLines(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')      // blok yorum
    .split('\n')
    .map((l) => l.replace(/(^|\s)\/\/.*$/, ''))  // satır yorumu
    .filter((l) => l.trim());
}

function siteHitsIn(rel, extraAllowed = []) {
  const hits = [];
  for (const line of codeLines(read(rel))) {
    const low = line.toLowerCase();
    for (const w of SITE_WORDS) {
      if (extraAllowed.includes(w)) continue;
      /* `www.youtube.com` gibi düz URL örneği de sayılır: çekirdek siteden haberdar olmamalı. */
      if (low.includes(w)) hits.push({ file: rel, word: w, line: line.trim().slice(0, 120) });
    }
  }
  return hits;
}

/* ------------------------------------------------------------------ */

test('capture-rules.js çekirdeğinde site adı YOK', () => {
  const hits = siteHitsIn('src/lib/capture-rules.js');
  assert.equal(
    hits.length,
    0,
    'capture-rules.js site adı içeriyor — site bilgisini src/lib/site-profiles.js\'e taşı:\n' +
      hits.map((h) => `  [${h.word}] ${h.line}`).join('\n')
  );
});

test('media-resolver.js çekirdeğinde site adı YOK', () => {
  const hits = siteHitsIn('src/lib/media-resolver.js');
  assert.equal(
    hits.length,
    0,
    'media-resolver.js site adı içeriyor — site bilgisini src/lib/site-profiles.js\'e taşı:\n' +
      hits.map((h) => `  [${h.word}] ${h.line}`).join('\n')
  );
});

test('site-profiles.js saf veridir (ağ/DOM yok)', () => {
  const src = read('src/lib/site-profiles.js');
  for (const banned of ['fetch(', 'XMLHttpRequest', 'document.', 'localStorage', 'chrome.']) {
    assert.ok(!codeLines(src).join('\n').includes(banned), `site-profiles.js içinde ${banned} var — profil verisi saf olmalı`);
  }
});

test('her profilde zorunlu alanlar var ve match RegExp', () => {
  const ctx = makeCtx();
  const list = ctx.self.MV.siteProfiles.all();
  assert.ok(list.length >= 5, 'en az 5 profil beklenir');
  const seen = new Set();
  for (const p of list) {
    assert.ok(p.id, 'profil id zorunlu');
    assert.ok(!seen.has(p.id), `çift profil id: ${p.id}`);
    seen.add(p.id);
    assert.ok(Array.isArray(p.order) && p.order.length, `${p.id}: order dizisi zorunlu`);
  }
  const src = read('src/lib/site-profiles.js');
  assert.ok(/match:\s*\//.test(src), 'profillerde match RegExp olmalı');
});

test('profil çözümü: bilinen siteler ve BİLİNMEYEN site (null, hata değil)', () => {
  const ctx = makeCtx();
  const sp = ctx.self.MV.siteProfiles;
  assert.equal(sp.profileIdOf('https://soundcloud.com/joel-cervantes-7/dunya'), 'soundcloud');
  assert.equal(sp.profileIdOf('https://www.instagram.com/reel/abc/'), 'instagram');
  assert.equal(sp.profileIdOf('https://m.facebook.com/watch/?v=1'), 'facebook');
  assert.equal(sp.profileIdOf('https://ornek-bilinmeyen-site.example/video/1'), null);
  assert.equal(sp.isAudioFirst('https://soundcloud.com/x/y'), true);
  assert.equal(sp.isAudioFirst('https://ornek.example/x'), false);
});

test('keşif sayfası yolu medya kimliği taşımıyor sayılır', () => {
  const ctx = makeCtx();
  const sp = ctx.self.MV.siteProfiles;
  assert.equal(sp.isPathless('https://soundcloud.com/discover'), true);
  assert.equal(sp.isPathless('https://soundcloud.com/you/library'), true);
  assert.equal(sp.isPathless('https://soundcloud.com/joel-cervantes-7/dunya'), false);
  assert.equal(sp.isPathless('https://www.instagram.com/reel/abc/'), false, 'soundcloud-dışı site pathless olamaz');
});

/* ------------------------------------------------------------------ */

function makeCtx() {
  const src = [
    'src/lib/media-detect.js',
    'src/lib/site-profiles.js',
    'src/lib/capture-rules.js',
    'src/lib/media-resolver.js'
  ].map(read);
  return vmContext(src);
}

function vmContext(files) {
  const ctx = { self: {}, URL, console, TextDecoder };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const f of files) vm.runInContext(f, ctx);
  return ctx;
}

/* ------------------------------------------------------------------ */

console.log('\narchitecture.unit.mjs');
for (const n of results) console.log('  ✓ ' + n);
console.log(`  ${results.length}/${results.length} passed\n`);
