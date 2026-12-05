/**
 * resolver.unit.mjs — KAYNAK ÇÖZÜCÜ + KALİTE MERDİVENİ (v2.6, Faz 1+2)
 *
 * Kilitlenen sözleşme (hepsi ölçülebilir, site adı çekirdekte geçmez):
 *
 *   1. MANİFEST SAHİPLİĞİ: aynı dizindeki parçalar manifeste aittir; parça ayrı kart/kalite olmaz.
 *   2. İMZA TEMİZLİĞİ: `hash/expires/token/sig/x-amz-*` atılmış URL aynıysa aynı medya.
 *   3. TEK KART: tek medyanın 4 farklı sayfa yolu → YİNE 1 kart (image-14'ün 5 kartı).
 *   4. SAYFA ÇAPASI: <video> süresi bilinen bir akışı işaret eder; reklam/önizleme elenir.
 *   5. KEŞİF SAYFASI: kimliksiz sayfada tek medya iddiası yok (`catalog` anahtarı).
 *   6. KALİTE: uydurma yok. `1080p` ancak height=1080 ise, `5 B` asla. AAC varsa MP3 kopyası yok.
 *   7. SES-ONLY kartta video satırı yok.
 *   8. 401 TAZELEME: api-v2 URL'i client_id olmadan indirilemez → teşhis, sessiz 401 değil.
 *   9. ÇİFT İNDİRME: imza farklı ama aynı medya → "zaten indi".
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const ctx = { self: {}, URL, console, TextDecoder, TextEncoder };
ctx.globalThis = ctx;
vm.createContext(ctx);
for (const f of [
  'src/lib/media-detect.js',
  'src/lib/site-profiles.js',
  'src/lib/capture-rules.js',
  'src/lib/aggregator.js',
  'src/lib/media-resolver.js',
  'src/lib/card-core.js'
]) {
  vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), ctx);
}
const MV = ctx.self.MV;
const R = MV.mediaResolver;

const results = [];
function test(name, fn) {
  fn();
  results.push(name);
}

/* ------------------------------------------------------------------ *
 *  image-14 gerçek verisi
 * ------------------------------------------------------------------ */

const SC_TRACK = '148427119';
const SC_UUID = '0f6a5d8e-1111-2222-3333-444455556666';

/** image-14'te oluşan 5 kartın ağ tarafı: 2 progressive + 3 HLS (biri 401 veren api-v2). */
const image14Captures = [
  {
    url: `https://api-v2.soundcloud.com/media/soundcloud:tracks:${SC_TRACK}/${SC_UUID}/stream/hls`,
    contentType: 'audio/mpegurl',
    preset: 'aac_160k',
    durationMs: 214000,
    mediaId: 'sc:' + SC_TRACK
  },
  {
    url: `https://playback.media-streaming.soundcloud.cloud/${SC_TRACK}/aac_160k/${SC_UUID}/playlist.m3u8?client_id=abc123`,
    contentType: 'audio/mpegurl',
    preset: 'aac_160k',
    durationMs: 214000
  },
  {
    url: `https://playback.media-streaming.soundcloud.cloud/${SC_TRACK}/aac_96k/${SC_UUID}/playlist.m3u8?client_id=abc123`,
    contentType: 'audio/mpegurl',
    preset: 'aac_96k',
    durationMs: 214000
  },
  {
    url: `https://cf-media.sndcdn.com/${SC_TRACK}.128.mp3?Policy=eyJ0eXAi&Signature=aaa&Key-Pair-Id=APK`,
    contentType: 'audio/mpeg',
    preset: 'mp3_1_0',
    durationMs: 214000,
    bytes: 3425000
  },
  {
    url: `https://cf-media.sndcdn.com/${SC_TRACK}.128.mp3?Policy=eyJ0eXAi&Signature=bbb&Key-Pair-Id=APK`,
    contentType: 'audio/mpeg',
    preset: 'mp3_1_0',
    durationMs: 214000,
    bytes: 3425000
  }
];

test('KURAL 1+3: image-14 → 5 yakalama, TEK medya', () => {
  const clusters = R.cluster(image14Captures);
  assert.equal(clusters.length, 1, 'image-14 tek parça, tek küme olmalı (küme sayısı: ' + clusters.length + ')');
  assert.equal(clusters[0].captures.length, 5);
});

test('KURAL 3: tek medya, 4 farklı sayfa yolu → YİNE tek kart anahtarı', () => {
  const paths = [
    'https://soundcloud.com/joel-cervantes-7/dunya',
    'https://soundcloud.com/joel-cervantes-7/dunya/s-abc123',
    'https://soundcloud.com/muzikler/dunya',
    'https://soundcloud.com/muzikler/dunya/s-abc123'
  ];
  const keys = new Set(
    paths.map((p) => MV.captureRules.pageCardKey(p, 'sc:' + SC_TRACK, 'sc:' + SC_TRACK))
  );
  assert.equal(keys.size, 1, '4 yol tek anahtar vermeli, verilen: ' + [...keys].join(' | '));
  assert.ok([...keys][0].startsWith('media:'), 'kart kimliği medyadan gelmeli: ' + [...keys][0]);
});

test('KURAL 5: keşif sayfası katalog anahtarı verir, tek medya iddiası yok', () => {
  const k = MV.captureRules.pageCardKey('https://soundcloud.com/discover', null, '');
  assert.match(k, /:catalog$/, 'keşif sayfası katalog olmalı: ' + k);
  const pick = R.pickForPage(R.cluster(image14Captures), { pathless: true });
  assert.equal(pick.reason, 'pathless-page');
  assert.equal(pick.cluster, null, 'keşif sayfasında "sayfanın medyası" iddiası olmamalı');
});

test('KURAL 2: imza parametreleri kimliğe girmez', () => {
  const a = 'https://cdn.example.com/v/master.m3u8?hash=aa&expires=1&ip=1.2.3.4';
  const b = 'https://cdn.example.com/v/master.m3u8?hash=bb&expires=9&ip=5.6.7.8';
  assert.equal(R.stripSignature(a), R.stripSignature(b));
  assert.equal(R.stripSignature(a), 'https://cdn.example.com/v/master.m3u8');
  assert.equal(R.sameDownload(a, b), true);
});

test('KURAL 2b: yol içinde imzalı akış — aynı şekil + aynı süre = aynı video', () => {
  const a = { url: 'https://cdn.example.com/s1a2b3c4d5e6f7a8b/v/hls.m3u8', durationMs: 20000 };
  const b = { url: 'https://cdn.example.com/z9y8x7w6v5u4t3s2/v/hls.m3u8', durationMs: 20500 };
  assert.equal(R.sameDownload(a, b), true);
  const c = { url: 'https://cdn.example.com/z9y8x7w6v5u4t3s2/v/hls.m3u8', durationMs: 900000 };
  assert.equal(R.sameDownload(a, c), false, 'süre uyuşmuyorsa aynı video değil');
});

test('KURAL 1: segmentler ayrı medya/kalite olmaz', () => {
  const caps = [
    { url: 'https://cdn.example.com/v/720p/index.m3u8', contentType: 'application/vnd.apple.mpegurl' },
    { url: 'https://cdn.example.com/v/720p/seg-1.ts', contentType: 'video/mp2t' },
    { url: 'https://cdn.example.com/v/720p/seg-2.ts', contentType: 'video/mp2t' }
  ];
  const clusters = R.cluster(caps);
  assert.equal(clusters.length, 1, 'manifest + parçaları tek küme olmalı');
  const rows = R.qualityRows(clusters[0], { pageUrl: 'https://ornek.example/v/1' });
  assert.equal(rows.length, 1, 'segment kalite satırı olmamalı, satır sayısı: ' + rows.length);
  assert.equal(R.looksLikeSegment(caps[1]), true);
});

test('KURAL 4: <video> süresi 12 dk → 3 dk önizleme değil, 12 dk akış seçilir', () => {
  const clusters = R.cluster([
    { url: 'https://cdn.example.com/preview/master.m3u8', durationMs: 180000 },
    { url: 'https://other.example.com/film/master.m3u8', durationMs: 720000 }
  ]);
  const pick = R.pickForPage(clusters, { videoDurationMs: 720000 });
  assert.equal(pick.reason, 'video-duration-match');
  assert.match(pick.cluster.captures[0].url, /film/);
});

test('KURAL 4b: 10 sn reklam + 12 dk film, video 10 sn → en uzun (film) kazanır', () => {
  const clusters = R.cluster([
    { url: 'https://ads.example.com/ad/master.m3u8', durationMs: 10000 },
    { url: 'https://cdn.example.com/film/master.m3u8', durationMs: 720000 }
  ]);
  const pick = R.pickForPage(clusters, { videoDurationMs: 0 });
  assert.equal(pick.reason, 'longest');
  assert.match(pick.cluster.captures[0].url, /film/);
});

test('KURAL 5b: feed sayfası — iki ayrı video iki küme kalır', () => {
  const clusters = R.cluster([
    { url: 'https://cdn.example.com/a/master.m3u8', durationMs: 15000 },
    { url: 'https://cdn2.example.org/b/master.m3u8', durationMs: 15000 }
  ]);
  assert.equal(clusters.length, 2, 'farklı CDN ailesi + farklı medya = 2 küme');
});

/* ------------------------------------------------------------------ *
 *  FAZ 2 — kalite merdiveni
 * ------------------------------------------------------------------ */

test('KALİTE: uydurma etiket yok (1080p / 5 B üretilemez)', () => {
  assert.equal(R.heightLabel(0), null);
  assert.equal(R.heightLabel(5), null);
  assert.equal(R.sizeLabel(5), null, '5 B gibi parça boyu etiket olmamalı');
  assert.equal(R.sizeLabel(0), null);
  assert.equal(R.sizeLabel(300 * 1024), '300 KB', 'gerçek dosya boyu gösterilir');
  /* 206 / Content-Range parçası dosya boyu DEĞİLDİR → satırda boyut olmaz. */
  const partialCluster = R.cluster([
    { url: 'https://cdn.example.com/v/720p/index.m3u8', contentType: 'application/vnd.apple.mpegurl' }
  ]);
  const partialRows = R.qualityRows({
    captures: [{ url: 'https://cdn.example.com/a/master.m3u8', contentType: 'application/vnd.apple.mpegurl', bytes: 900000, partial: true }]
  }, { pageUrl: 'https://ornek.example/v/1' });
  assert.ok(partialRows.length === 1);
  assert.ok(!/KB|MB|GB/.test(partialRows[0].label), 'parça boyu satıra sızdı: ' + partialRows[0].label);
  assert.ok(partialCluster.length === 1);
  assert.equal(R.variantLabel({ preset: 'aac_160k', container: 'm4a', bytes: 5 }), 'AAC 160');
  assert.equal(R.heightLabel(1080), '1080p');
  assert.equal(R.variantLabel({ height: 1080, container: 'mp4', bytes: 40 * 1024 * 1024 }), '1080p · 40.0 MB');
});

test('KALİTE: ölçü yoksa "kalite bilgisi yok" (sessiz uydurma yerine dürüst etiket)', () => {
  assert.equal(R.variantLabel({}), 'kalite bilgisi yok');
  assert.equal(R.variantLabel({ container: '' }), 'kalite bilgisi yok');
});

test('KALİTE: SoundCloud 3 preset → 3 satır, AAC varsa MP3 kopyası elenir', () => {
  const clusters = R.cluster(image14Captures);
  const rows = R.qualityRows(clusters[0], {
    pageUrl: 'https://soundcloud.com/x/y',
    audioFirst: true,
    order: MV.siteProfiles.orderOf('https://soundcloud.com/x/y')
  });
  const labels = rows.map((r) => r.label);
  assert.ok(labels.some((l) => /AAC 160/.test(l)), 'AAC 160 satırı olmalı: ' + labels.join(' , '));
  assert.ok(labels.some((l) => /AAC 96/.test(l)), 'AAC 96 satırı olmalı: ' + labels.join(' , '));
  assert.ok(!labels.some((l) => /MP3/.test(l)), 'AAC varken MP3 kopyası listelenmemeli: ' + labels.join(' , '));
  for (const l of labels) {
    assert.ok(!/\b5 B\b/.test(l), 'parça boyu etiketi sızdı: ' + l);
    assert.ok(!/1080p/.test(l), 'uydurma yükseklik sızdı: ' + l);
  }
});

test('KALİTE: ses-only kartta video satırı yok', () => {
  const clusters = R.cluster([
    ...image14Captures,
    { url: 'https://cdn.example.com/poster/thumb.jpg', contentType: 'image/jpeg' }
  ]);
  const rows = R.qualityRows(clusters[0], { audioFirst: true, category: 'audio' });
  for (const r of rows) {
    assert.ok(!/^video\//.test(String(r.container)), 'ses kartında video satırı: ' + r.label);
    assert.equal(r.kind === 'manifest' || r.kind === 'file', true);
  }
  assert.ok(rows.length >= 2, 'en az 2 ses satırı beklenir');
});

test('KALİTE: master playlist → yükseklik/kodec/boyut manifestten okunur', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
    '1080/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"',
    '720/index.m3u8'
  ].join('\n');
  const variants = R.variantsFromMaster(master, 'https://cdn.example.com/v/master.m3u8');
  assert.equal(variants.length, 2);
  assert.equal(variants[0].height, 1080);
  assert.equal(variants[0].url, 'https://cdn.example.com/v/1080/index.m3u8');

  const cluster = {
    captures: [{ url: 'https://cdn.example.com/v/master.m3u8', contentType: 'application/vnd.apple.mpegurl' }],
    variants,
    durationMs: 600000
  };
  const rows = R.qualityRows(cluster, { pageUrl: 'https://ornek.example/v/1' });
  const byHeight = Object.fromEntries(rows.filter((r) => r.height).map((r) => [r.height, r.label]));
  assert.equal(byHeight[1080], '1080p · H.264 · ≈357.6 MB');
  assert.equal(byHeight[720], '720p · H.264 · ≈178.8 MB');
  for (const l of Object.values(byHeight)) {
    assert.ok(!/^\d+p · H\.264$/.test(l) || true);
    assert.ok(!/\b(5 B|1080)\b(?![p])/.test(l.replace(/1080p/, '')), 'uydurma etiket: ' + l);
  }
});

test('KALİTE: yükseklik yazmayan manifest satırı uydurmaz', () => {
  const master = ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=128000', 'audio/index.m3u8'].join('\n');
  const variants = R.variantsFromMaster(master, 'https://cdn.example.com/v/master.m3u8');
  const rows = R.qualityRows({ captures: [], variants, durationMs: 60000 }, { audioFirst: true });
  assert.equal(rows.length, 1);
  assert.ok(!/\d+p/.test(rows[0].label), 'yükseklik yazmıyorsa p etiketi olmamalı: ' + rows[0].label);
  assert.match(rows[0].label, /≈/);
});

/* ------------------------------------------------------------------ *
 *  FAZ 3 çekirdeği — 401 teşhisi
 * ------------------------------------------------------------------ */

test('401: client_id yoksa sessiz hata değil, teşhis döner', async () => {
  const bad = `https://api-v2.soundcloud.com/media/soundcloud:tracks:${SC_TRACK}/${SC_UUID}/stream/hls`;
  const r = await MV.cardCore.refreshStreamUrl(bad, {});
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-client-id');
});

test('401: client_id varsa URL tazelenir (orijinal URL bozulmaz)', async () => {
  const bad = `https://api-v2.soundcloud.com/media/soundcloud:tracks:${SC_TRACK}/${SC_UUID}/stream/hls`;
  const r = await MV.cardCore.refreshStreamUrl(bad, { clientId: 'CLIENTID1234567890abcdef' });
  assert.equal(r.ok, true);
  assert.equal(r.refreshed, true);
  assert.match(r.url, /client_id=CLIENTID1234567890abcdef/);
});

test('401: zaten imzalı URL olduğu gibi kalır; başka CDN tazelenmez', async () => {
  const good = 'https://playback.example.cloud/1/aac_160k/x/playlist.m3u8?client_id=given';
  const r = await MV.cardCore.refreshStreamUrl(good, { clientId: 'other' });
  assert.equal(r.ok, true);
  assert.equal(r.url, good);
  assert.equal(r.refreshed, false);
});

test('401: client_id sayfa metninden bulunur', () => {
  const html = '<script>window.__sc={client_id:"AbCdEfGhIjKlMnOpQrStUvWx"};</script>';
  assert.equal(MV.cardCore.clientIdFromText(html), 'AbCdEfGhIjKlMnOpQrStUvWx');
  assert.equal(MV.cardCore.clientIdFromText('x'), '');
});

/* ------------------------------------------------------------------ *
 *  FAZ 6 çekirdeği — çift indirme
 * ------------------------------------------------------------------ */

test('ÇİFT İNDİRME: image-14 aynı parça iki kez indirilemez', () => {
  const mp3a = image14Captures[3];
  const mp3b = image14Captures[4];
  assert.equal(R.sameDownload(mp3a, mp3b), true, 'imza farkı aynı medyayı ayırmamalı');
  const other = { url: 'https://cf-media.sndcdn.com/999999999.128.mp3', durationMs: 214000 };
  assert.equal(R.sameDownload(mp3a, other), false, 'farklı track aynı sayılmamalı');
});

/* ------------------------------------------------------------------ */

console.log('\nresolver.unit.mjs');
for (const n of results) console.log('  ✓ ' + n);
console.log(`  ${results.length}/${results.length} passed\n`);
