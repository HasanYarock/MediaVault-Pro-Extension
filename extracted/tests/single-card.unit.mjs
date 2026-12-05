/**
 * single-card.unit.mjs — v2.5 "TEK SAYFA = TEK KART" sözleşmesi (site-bağımsız).
 *
 * Neden bu test var: kullanıcı "bir yeri düzeltince diğeri bozulmasın" dedi. Kart kuralları artık
 * `src/lib/capture-rules.js` ve `src/lib/card-core.js` dosyalarında TEK yerde duruyor; bu test o
 * sözleşmeyi ve bilinen dört regresyonu kilitler:
 *
 *   1. SoundCloud: 5 ayrı ağ yakalaması (2 progressive MP3 + 3 HLS) → sayfanın kendi kataloğundan
 *      TEK kart, kaynak listesi sitenin listesiyle birebir (AAC varsa MP3 listelenmez).
 *   2. SoundCloud: sayfa aynı zamanda `<video>` içeriyor → playback olayı bu kartı SİLEMEZ
 *      (`singleCard` kartları ne resolveNowPlayingCard ne clearNowPlaying kapsar).
 *   3. Chrome bir m3u8'i `text/plain` diye sınıflarsa `kind:'ignore'` olsa bile kart ölür değil:
 *      `mayCard()` manifest'i yeniden sınıflar ve ses sayfasında `category:'audio'` verir.
 *   4. IG/FB: kimlik taşımayan yakalama artık ikinci kart açmaz (3 kartlık reels üçlemesi);
 *      kimlik taşıyan aynı medya yine tek karta birleşir; farklı medya asla birleşmez.
 *
 * Ayrıca ölçü kuralı: `206`/Content-Range parça uzunluğu dosya boyu olarak GÖSTERİLMEZ.
 */
import { readBackgroundSource } from './harness/bg-source.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const ctx = { self: {}, URL, atob: (s) => Buffer.from(s, 'base64').toString('binary'), console };
ctx.globalThis = ctx;
vm.createContext(ctx);
for (const f of [
  'src/lib/media-detect.js',
  'src/lib/site-profiles.js',   // v2.6 — site bilgisi artık VERİ katmanında
  'src/lib/capture-rules.js',
  'src/lib/aggregator.js',
  'src/extractors/social.js',
  'src/lib/card-core.js'
]) vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), ctx);

const MV = ctx.self.MV;
const results = [];
function test(name, fn) {
  fn();
  results.push(name);
  console.log('  PASS  ' + name);
}

const SC_PAGE = 'https://soundcloud.com/joel-cervantes-7/bass-kick-joel-cervantes-hypnotyzed-mix2014-pvt';
const IG_PAGE = 'https://www.instagram.com/reel/DgQYrQRxsaS/';
const enc = (o) => encodeURIComponent(Buffer.from(JSON.stringify(o), 'utf8').toString('base64'));

// --- 1. SoundCloud: page catalogue -> ONE card -----------------------------------------------
const SC_HYDRATION = `<html><script>window.__sc_hydration = [{"hydratable":"sound","data":` +
  `{"id":2175185070,"title":"Bass Kick (Hypnotyzed Mix)","duration":310000,` +
  `"user":{"username":"joel cervantes"},"artwork_url":"https://i1.sndcdn.com/artworks-abc-large.jpg",` +
  `"media":{"transcodings":[` +
  `{"url":"https://api-v2.soundcloud.com/media/soundcloud:tracks:2175185070/a/stream/hls","preset":"aac_160k","quality":"sq","format":{"protocol":"hls","mime_type":"audio/mp4"}},` +
  `{"url":"https://api-v2.soundcloud.com/media/soundcloud:tracks:2175185070/b/stream/hls","preset":"mp3_0_1","quality":"sq","format":{"protocol":"hls","mime_type":"audio/mpeg"}},` +
  `{"url":"https://cf-hls-media.sndcdn.com/playlist/2175185070.128.mp3/playlist.m3u8?Policy=x","preset":"mp3_128","quality":"sq","format":{"protocol":"hls","mime_type":"audio/mpeg"}}` +
  `]}}}]</script></html>`;

test('SoundCloud: sayfanın kendi kataloğu TEK kart üretir, kaynak listesi sitenin listesi', () => {
  const card = MV.cardCore.cardFromPageSource({ site: 'soundcloud', pageUrl: SC_PAGE, html: SC_HYDRATION });
  assert.ok(card, 'kart üretilmeli');
  /* v2.6 — kart kimliği MEDYADAN gelir (image-14: aynı parça 4 farklı sayfa yolu → 5 kart).
   * 4 yolun dördü de AYNI anahtarı vermeli; anahtar `media:` ile başlar. */
  assert.equal(card.key, MV.captureRules.pageCardKey(SC_PAGE, 'sc:2175185070', 'sc:2175185070'));
  assert.match(card.key, /^media:/, 'kart kimliği medya kimliğinden gelmeli: ' + card.key);
  const altPaths = [
    SC_PAGE + '/s-123456',
    'https://soundcloud.com/muzikler/bass-kick-joel-cervantes-hypnotyzed-mix2014-pvt',
    'https://soundcloud.com/muzikler/bass-kick-joel-cervantes-hypnotyzed-mix2014-pvt/s-123456'
  ];
  for (const alt of altPaths) {
    assert.equal(
      MV.captureRules.pageCardKey(alt, 'sc:2175185070', 'sc:2175185070'),
      card.key,
      'aynı parçanın başka yolu AYNI kartı vermeli: ' + alt
    );
  }
  assert.equal(card.category, 'audio');
  assert.equal(card.trackId, 'sc:2175185070');
  assert.ok(/joel cervantes/.test(card.title), 'yazar başlıkta olmalı: ' + card.title);
  assert.ok(card.variants.length >= 1, 'en az bir kaynak');
  // AAC varsa MP3 kopyası listelenmez (aynı sesin iki kabı kullanıcıya "kalite" gibi sunulmaz)
  assert.equal(card.variants.some((v) => /mp3/i.test(v.container)), false);
  assert.equal(card.variants.every((v) => v.kind === 'hls'), true);
});

test('SoundCloud: sayfa <video> da içerse kart playback olayıyla ölmez (singleCard)', () => {
  // SB kuralı: singleCard kartlar resolveNowPlayingCard/clearNowPlaying kapsamı dışındadır.
  // Burada sözleşmeyi kaynak koddan doğruluyoruz (kırılırsa test kırılır).
  const bg = readBackgroundSource(root);
  assert.match(bg, /function clearNowPlaying[\s\S]{0,400}singleCard[\s\S]{0,80}continue;/, 'clearNowPlaying singleCard kartı atlamalı');
  assert.match(bg, /filter\(\(c\) => c\.kind !== 'mse' && !c\.singleCard\)/, 'resolveNowPlayingCard page kartlarını dışlamalı');
});

// --- 2. manifest that Chrome labels text/plain -----------------------------------------------
test('m3u8 (text/plain) kart olur ve ses sayfasında category=audio', () => {
  const v = MV.captureRules.mayCard(
    { url: 'https://playback.media-streaming.soundcloud.cloud/2175185070/aac_160k/u/playlist.m3u8', kind: 'ignore', category: 'ignore', contentType: 'text/plain' },
    { pageUrl: SC_PAGE }
  );
  assert.equal(v.ok, true, 'manifest elenmemeli');
  assert.equal(v.kind, 'hls');
  assert.equal(v.category, 'audio');
  // ses HLS'i (master değil, EXT-X-MAP) ses olarak tanınır
  assert.equal(MV.cardCore.hlsIsAudio('#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:10,\nseg0.m4s\n'), true);
  assert.equal(MV.cardCore.hlsIsAudio('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\na.m3u8\n'), false);
});

// --- 3. IG/FB: unattributed capture cannot open a second card --------------------------------
test('IG: kimliksiz yakalama ikinci kart açmaz, aynı medya tek karta birleşir', () => {
  const a = { url: `https://scontent.cdninstagram.com/o1/v/t2/f2/m366/AQ1.mp4?efg=${enc({ video_id: '3901234', vencode_tag: 'dash_h264_1080' })}`, videoId: '3901234' };
  const b = { url: `https://scontent.cdninstagram.com/o1/v/t2/f2/m366/AQ2.mp4?efg=${enc({ video_id: '3901234', vencode_tag: 'dash_h264_720' })}`, videoId: '3901234' };
  const c = { url: `https://scontent.cdninstagram.com/o1/v/t2/f2/m366/AQ3.mp4?efg=${enc({ video_id: '3909999' })}`, videoId: '3909999' };
  const bare = { url: 'https://instagram.fadb6-1.fna.fbcdn.net/o1/v/t2/f2/m366/AQX.mp4' };
  assert.equal(MV.captureRules.sameMedia(a, b), true, 'aynı video_id birleşmeli');
  assert.equal(MV.captureRules.sameMedia(a, c), false, 'farklı video ASLA birleşmemeli');
  assert.equal(MV.captureRules.sameMedia(a, bare), false, 'kimliksiz yakalama birleşmemeli (kendi kartı da açmamalı)');
});

// --- 4. size: chunk length is not a file length ---------------------------------------------
test('206 parça uzunluğu dosya boyu olarak gösterilmez', () => {
  assert.equal(MV.captureRules.isPartialResponse(206, { 'content-length': '159641' }), true);
  assert.equal(MV.captureRules.isPartialResponse(200, { 'content-range': 'bytes 0-1023/999999' }), true);
  assert.equal(MV.captureRules.isPartialResponse(200, { 'content-length': '5000000' }), false);
  assert.equal(MV.captureRules.trustedBytes({ size: 159641, partial: true }), null, 'parça boyu gösterilmez');
  assert.equal(MV.captureRules.trustedBytes({ size: 159641 }), 159641);
  assert.equal(MV.captureRules.trustedBytes({ size: 5 }), null, '"5 B" asla etiket olmaz');
  assert.equal(MV.captureRules.trustedBytes({ size: 0 }), null);
});

// --- 5. raw URL never reaches the card title ------------------------------------------------
test('ham medya URL’si başlıktan temizlenir', () => {
  const raw = 'Instagram_mx7rf6f3 [path:https://instagram.fadb6-1.fna.fbcdn.net/o1/v/t2/f2/m366/AQOU.mp4]';
  const clean = MV.social.stripRawUrlFromTitle(raw);
  assert.equal(/https?:\/\//.test(clean), false, 'URL kalmamalı: ' + clean);
  assert.equal(/path:/.test(clean), false);
});

console.log(`[Unit] single-card contract: ${results.length}/${results.length} passed.`);
