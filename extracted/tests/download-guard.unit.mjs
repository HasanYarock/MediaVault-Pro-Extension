/**
 * download-guard.unit.mjs — v2.6.1 (image-15 raporu)
 *
 * Kullanıcının bildirdiği üç belirti ve her birinin kök nedeni:
 *
 *   1. "download failed: HTTP 401"
 *      → kart `api-v2…/media/…:stream/hls` URL'ini taşıyordu; bu URL `client_id` olmadan 401 döner.
 *        (client_id taşıma + indirme öncesi tazeleme; bulunamazsa dürüst teşhis)
 *   2. "eklenti paneli açar açılmaz indirme başlatmaya çalışıyor"
 *      → `resumePending()` 3 dakikadan eski her "running" işi yeniden kuyruğa alıyordu; kalıcı
 *        hatalar her SW uyanışında yeniden denendi.
 *   3. kalite listesi BOŞ ("kalite bilgisi yok")
 *      → kaynak etiketi `'M4A · AAC' + (quality ? … : '')` idi; Alan adı `label`, kullanıcıya boş
 *        satır olarak düşüyordu.
 *
 * Bu test hepsini kilitler + aynı medyanın iki kez indirilmesini engeller.
 */
import { readBackgroundSource } from './harness/bg-source.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';

const root = path.resolve(import.meta.dirname, '..');
const results = [];
function test(name, fn) {
  fn();
  results.push(name);
}
async function testAsync(name, fn) {
  await fn();
  results.push(name);
}

function makeCtx() {
  const ctx = { self: {}, URL, console, TextDecoder, TextEncoder };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const f of [
    'src/lib/media-detect.js',
    'src/lib/site-profiles.js',
    'src/lib/capture-rules.js',
    'src/lib/aggregator.js',
    'src/lib/media-resolver.js',
    'src/lib/hls-parse.js',
    'src/lib/card-core.js',
    'src/lib/job-queue.js'
  ]) vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), ctx);
  return ctx;
}
const ctx = makeCtx();
const MV = ctx.self.MV;

/* ------------------------------------------------------------------ *
 *  1. KALİTE ETİKETİ BOŞ KALMAZ
 * ------------------------------------------------------------------ */

test('etiket: her SoundCloud preset için boş olmayan, doğru ad', () => {
  const cases = [
    ['aac_160k', 'AAC 160'],
    ['aac_96k', 'AAC 96'],
    ['aac_256k', 'AAC 256'],
    ['mp3_1_0', 'MP3 128'],
    ['mp3_0_0', 'MP3 64'],
    ['opus_0_0', 'Opus'],
    ['abr_sq', 'AAC (değişken)']
  ];
  for (const [preset, want] of cases) {
    const got = MV.cardCore.streamLabel(preset, 'hls', true);
    assert.equal(got, want, preset + ' → ' + got);
  }
});

test('etiket: bilinmeyen preset sayı UYDURMAZ, boş de kalmaz', () => {
  /* Eski hata: `mp3_1_0`.match(/(\d+)k?/) → "MP3 1" gibi saçma etiket. */
  const got = MV.cardCore.streamLabel('garip_preset', '', false);
  assert.equal(got, 'Ses');
  assert.ok(!/\d/.test(got), 'bilinmeyen presetten sayı üretilmemeli: ' + got);
  for (const p of ['', null, undefined, 'x']) {
    const l = MV.cardCore.streamLabel(p, '', true);
    assert.ok(l && l.length > 1, 'etiket boş olmamalı: ' + p);
  }
});

test('etiket: hydration kartındaki satırların hepsi dolu (image-15 "boş select")', () => {
  const html = `<html><script>window.__sc_hydration = [{"hydratable":"sound","data":{` +
    `"id":2175185070,"title":"Bass Kick","user":{"username":"joel cervantes"},"duration":214000,` +
    `"media":{"transcodings":[` +
    `{"url":"https://api-v2.soundcloud.com/media/soundcloud:tracks:2175185070/a/stream/hls","preset":"aac_160k","quality":"sq","format":{"protocol":"hls","mime_type":"audio/mp4"}},` +
    `{"url":"https://api-v2.soundcloud.com/media/soundcloud:tracks:2175185070/b/stream/hls","preset":"mp3_1_0","quality":"sq","format":{"protocol":"hls","mime_type":"audio/mpeg"}}` +
    `]}}}]</script></html>`;
  const card = MV.cardCore.cardFromPageSource({
    site: 'soundcloud',
    pageUrl: 'https://soundcloud.com/joel-cervantes-7/bass-kick',
    html
  });
  assert.ok(card && card.variants.length, 'kart üretilmeli');
  for (const v of card.variants) {
    assert.ok(v.label && String(v.label).trim().length > 1, 'boş kalite etiketi: ' + JSON.stringify(v));
    assert.ok(!/\bsq\b/i.test(v.label), 'anlamsız "sq" etikete sızdı: ' + v.label);
  }
  assert.ok(card.variants.some((v) => /AAC 160/.test(v.label)), 'AAC 160 satırı olmalı');
});

/* ---- image-16: uzantısız akış etiketi + ses kartı konteyneri ---- */

test('etiket: uzantısız `…/stream/hls` URL boş etiket ÜRETMEZ', () => {
  const caps = [{
    url: 'https://api-v2.soundcloud.com/media/soundcloud:tracks:148427119/u/stream/hls',
    kind: 'audio',
    contentType: '',
    preset: ''
  }];
  const rows = MV.mediaResolver.qualityRows({ captures: caps }, { audioFirst: true, category: 'audio' });
  assert.equal(rows.length, 1);
  assert.ok(rows[0].label && rows[0].label.trim().length > 1, 'boş etiket: ' + JSON.stringify(rows[0].label));
  assert.ok(!/kalite bilgisi yok/.test(rows[0].label), 'tür bilinirken "bilgi yok" denmemeli: ' + rows[0].label);
  assert.match(rows[0].label, /Ses akışı/);
});

test('etiket: preset varsa uzantısız URL de doğru adı verir', () => {
  const rows = MV.mediaResolver.qualityRows({
    captures: [{
      url: 'https://api-v2.soundcloud.com/media/soundcloud:tracks:148427119/u/stream/hls',
      kind: 'audio', contentType: 'audio/mpegurl', preset: 'aac_160k'
    }]
  }, { audioFirst: true, category: 'audio' });
  assert.equal(rows[0].label, 'AAC 160');
});

test('etiket: manifest kaptan değil, insan dilinden yazılır', () => {
  const R = MV.mediaResolver;
  assert.equal(R.variantLabel({ container: 'm3u8' }), 'HLS akışı');
  assert.equal(R.variantLabel({ container: 'mpd' }), 'DASH akışı');
});

test('image-16: SES kartı video konteynerine (out.mp4) zorlanmaz', () => {
  /* Bu senaryo ffmpeg'de "çıktı üretemedi (out.mp4)" ile 0%'da ölüyordu. */
  const ui = fs.readFileSync(path.join(root, 'src/ui.js'), 'utf8');
  assert.match(ui, /srcIsAudio/, 'ses kartı ayrımı ui.js içinde olmalı');
  const block = ui.slice(ui.indexOf('if (dispatchItem.singleCard || dispatchItem.trackId)'));
  assert.match(block.slice(0, 1400), /vidContainers/, 'ses kartında video kapları elenmeli');
});

test('image-16: dönüştürme patlarsa indirilen dosya korunur (fallback)', () => {
  const w = fs.readFileSync(path.join(root, 'src/workers/mux-worker.js'), 'utf8');
  assert.match(w, /async function convertMediaToOpfs\(opts\)/, 'sarmalayıcı olmalı');
  assert.match(w, /convertMediaToOpfsInner/, 'asıl dönüştürücü ayrı olmalı');
  assert.match(w, /convertFallbacks\.push/, 'fallback kaydı tutulmalı');
  const block = w.slice(w.indexOf('async function convertMediaToOpfs(opts)'));
  assert.match(block.slice(0, 900), /PASSTHROUGH/, 'güvenli uzantı listesi olmalı');
});

/* ---- image-17: Temizle kalıcı + ses çözme teşhisi ---- */

test('image-17: Temizle sayfayı SUSTURUR — yenilemede kart geri gelmez', () => {
  const bg = readBackgroundSource(root);
  assert.match(bg, /const suppressedTabs = new Map\(\)/, 'susturma kaydı olmalı');
  assert.match(bg, /function suppressTab\(/, 'suppressTab olmalı');
  assert.match(bg, /function isSuppressed\(/, 'isSuppressed olmalı');
  /* dört üretim kapısı da sormalı */
  for (const fn of ['async function synthesizeSiteMedia', 'async function ensurePageTrackCard', 'function addCaptured', 'function ensureSocialWatchCard']) {
    const idx = bg.indexOf(fn);
    assert.ok(idx > 0, fn + ' bulunamadı');
    const block = bg.slice(idx, idx + 700);
    assert.match(block, /isSuppressed\(/, fn + ' susturmayı sormalı (yoksa Temizle kalıcı olmaz)');
  }
  /* Temizle ayrıca sessiz havuzları da boşaltmalı */
  const clearBlock = bg.slice(bg.indexOf("case M.CLEAR_CAPTURED:"));
  assert.match(clearBlock.slice(0, 1200), /pageStreamPool\.delete/, 'akış havuzu boşaltılmalı');
  assert.match(clearBlock.slice(0, 1200), /pageSourceCache\.delete/, 'kaynak önbelleği boşaltılmalı');
});

test('image-17: "Tara" susturmayı kaldırır ve yeniden yakalar', () => {
  const msg = fs.readFileSync(path.join(root, 'src/lib/messaging.js'), 'utf8');
  assert.match(msg, /RESCAN_TAB/, 'RESCAN_TAB tanımlı olmalı');
  const bg = readBackgroundSource(root);
  assert.match(bg, /case M\.RESCAN_TAB:/, 'arka planda işlenmeli');
  assert.match(bg, /unsuppressTab\(/, 'susturma kaldırılmalı');
  const ui = fs.readFileSync(path.join(root, 'src/ui.js'), 'utf8');
  assert.match(ui, /MV\.MSG\.RESCAN_TAB/, 'Tara düğmesi RESCAN göndermeli');
});

test('image-17: ham ADTS AAC ffmpeg\'e demuxer belirtilerek verilir', () => {
  const w = fs.readFileSync(path.join(root, 'src/workers/mux-worker.js'), 'utf8');
  assert.match(w, /const isAdts = effectiveExt === 'aac'/, 'ADTS ayrımı olmalı');
  assert.match(w, /'-f', 'aac'/, 'ADTS demuxer açıkça verilmeli');
  assert.match(w, /remuxToM4a/, 'ADTS olmazsa M4A sarmalayıcı denenmeli');
  assert.match(w, /canLibavDecode = !isAdts &&/, 'ham ADTS körlemesine libmp3lame\'e verilmemeli');
});

test('image-17: "Unable to decode audio data" artık biçim+boyut söyler', () => {
  const w = fs.readFileSync(path.join(root, 'src/workers/mux-worker.js'), 'utf8');
  assert.match(w, /Ses çözülemedi \(/, 'teşhis metni olmalı');
  const block = w.slice(w.indexOf('Ses çözülemedi ('));
  assert.match(block.slice(0, 500), /KB/, 'boyut bildirilmeli');
  assert.match(block.slice(0, 500), /M4A veya WAV/, 'ne yapılacağı söylenmeli');
});

test('image-17: ses kartında video formatı seçeneği yok', () => {
  const ui = fs.readFileSync(path.join(root, 'src/ui.js'), 'utf8');
  const sc = ui.slice(ui.indexOf("if (item.site === 'soundcloud' && item.kind === 'hls')"));
  const block = sc.slice(0, 500);
  assert.ok(!/option value="mp4"/.test(block), 'ses kartında mp4 seçeneği olmamalı: ' + block.slice(0, 200));
  assert.match(ui, /cardIsAudio/, 'ses kartı varsayılanı ayrı olmalı');
});

/* ---- image-18: uzantısız manifest + bozuk 1 KB'lık "m4a" ---- */

test('image-18: `…/stream/hls` MANİFEST sayılır (dosya değil)', () => {
  const R = MV.mediaResolver;
  assert.equal(R.kindOf({ url: 'https://api-v2.soundcloud.com/media/soundcloud:tracks:1/u/stream/hls' }), 'manifest');
  assert.equal(R.kindOf({ url: 'https://api-v2.soundcloud.com/media/soundcloud:tracks:1/u/stream/dash' }), 'manifest');
  assert.equal(R.kindOf({ url: 'https://x.example/manifest' }), 'manifest');
  assert.equal(R.kindOf({ url: 'https://cf-media.sndcdn.com/148427119.128.mp3?Policy=a' }), 'file');
  assert.equal(R.looksLikeManifestUrl('https://api-v2.soundcloud.com/media/x:y:1/u/stream/hls'), true);
  assert.equal(R.looksLikeManifestUrl('https://cdn.example/x.mp4'), false);
});

test('image-18: guessContainer uzantısız manifesti hls/dash bilir', () => {
  assert.equal(MV.guessContainer('https://api-v2.soundcloud.com/media/x:y:1/u/stream/hls'), 'hls');
  assert.equal(MV.guessContainer('https://api-v2.soundcloud.com/media/x:y:1/u/stream/dash'), 'dash');
  assert.equal(MV.guessContainer('https://cdn.example/a.mp3'), 'mp3');
});

test('image-18: manifest URL işi HLS motoruna gönderilir + ses hedefi m4a olur', () => {
  const bg = readBackgroundSource(root);
  const idx = bg.indexOf('MANİFEST KAPISI');
  assert.ok(idx > 0, 'kapı olmalı');
  const block = bg.slice(idx, idx + 1500);
  assert.match(block, /looksLikeManifestUrl/, 'manifest sorusu sorulmalı');
  assert.match(block, /kind: isDash \? 'dash' : 'hls'/, 'iş türü düzeltilmeli');
  assert.match(block, /container: 'm4a'/, 'ses kartında video hedefi m4a olmalı');
});

test('image-18: doğrudan indirilebilir adres listede ÖNCE gelir', () => {
  const rows = MV.mediaResolver.qualityRows({
    captures: [
      { url: 'https://api-v2.soundcloud.com/media/soundcloud:tracks:1/u/stream/hls', kind: 'audio', preset: 'aac_160k' },
      { url: 'https://playback.media-streaming.example/1/aac_160k/u/playlist.m3u8?client_id=abc', kind: 'audio', preset: 'aac_160k', contentType: 'audio/mpegurl' }
    ]
  }, { audioFirst: true, category: 'audio', order: ['aac_160k'] });
  assert.ok(rows.length >= 2, 'iki adres de listede kalmalı (biri çalışmazsa öteki seçilir)');
  assert.match(rows[0].url, /playlist\.m3u8/, 'önce doğrudan adres: ' + rows[0].url);
  assert.match(rows[1].url, /stream\/hls/, 'sonra API adresi');
});

/* v2.7 — kilit bilinçli olarak yenilendi. offscreen.js'e yalnızca 3 EKLEME yapıldı, hepsi
 * generic-watch.stage (gerçek Chromium + ffprobe) tarafından uçtan uca doğrulanır:
 *   1) master satırı `#mv-h=<h>` → seçilen kalite + seçilen ses dili birlikte birleşir
 *   2) runHls: hedef SRT/VTT ise altyazı yoluna gider (altyazı rendition'ı da .m3u8'dir)
 *   3) runSubtitle: HLS WebVTT parça listesini tek dosyada birleştirir
 * Bundan sonraki her değişiklik yine bu kilidi kırar ve gerekçe ister. */
/* v3.1 — kilit bilinçli olarak yenilendi (hız işi). offscreen.js'e yalnızca şunlar eklendi:
 *   1) postProgress: sayaç-yalnız ilerleme mesajları ~250 ms'de bire seyreltilir (durum değişimi anında gider)
 *   2) runProgressiveOrAudio: eşli video+ses Promise.all ile AYNI ANDA iner, ilerleme tek çubukta
 *   3) runJob: MV.setSpeedConfig({connections: job.concurrency}) — paralel Range bağlantı sayısı
 * Paralel Range motoru lib/retry.js'te; speed-boost.unit.mjs gerçek HTTP sunucusuyla doğrular. */
test('kırmızı çizgi: offscreen.js DEĞİŞMEDİ', () => {
  const buf = fs.readFileSync(path.join(root, 'src/offscreen.js'));
  const sha = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
  assert.equal(sha, '81b495b97018', 'offscreen.js kırmızı çizgi ihlal edildi: ' + sha);
});

/* ---- image-19: JSON kapısı arkasındaki manifest + tekrar eden işler ---- */

test('image-19: JSON gövdesinden gerçek playlist adresi çıkarılır', () => {
  const H = MV.hlsParse;
  const body = JSON.stringify({
    url: 'https://playback.media-streaming.example/148427119/aac_160k/u/playlist.m3u8?client_id=x',
    preset: 'aac_160k'
  });
  const r = H.redirectUrlFromBody(body, 'https://api-v2.example/media/x:y:1/u/stream/hls');
  assert.ok(r && r.url, 'yönlendirme bulunmalı');
  assert.match(r.url, /playlist\.m3u8/);
});

test('image-19: m3u8 gövdesi yönlendirme sayılmaz (regresyon)', () => {
  assert.equal(MV.hlsParse.redirectUrlFromBody('#EXTM3U\n#EXTINF:10,\na.aac'), null);
  assert.equal(MV.hlsParse.redirectUrlFromBody(''), null);
  assert.equal(MV.hlsParse.redirectUrlFromBody('{"foo":1}'), null);
});

test('image-19: hata gövdesi teşhis edilir (sessiz "geçerli m3u8 değil" yok)', () => {
  assert.match(MV.hlsParse.bodyErrorHint(JSON.stringify({ error: '401 Unauthorized' })), /401/);
  assert.match(MV.hlsParse.bodyErrorHint('<html>x</html>'), /HTML/);
});

test('image-19: kart kurulurken manifest ön çözümü yapılır + çözülemeyen işaretlenir', () => {
  const bg = readBackgroundSource(root);
  const idx = bg.indexOf('MANİFEST ÖN ÇÖZÜMÜ');
  assert.ok(idx > 0, 'ön çözüm bloğu olmalı');
  const block = bg.slice(idx, idx + 1800);
  assert.match(block, /redirectUrlFromBody/, 'JSON kapısı çözülmeli');
  assert.match(block, /resolveError/, 'çözülemeyen adres işaretlenmeli');
});

test('image-19: aynı parça 3 kez kuyruğa girmez (trackId ile tekilleştirme)', async () => {
  const store = ctx.self.MV.jobStore;
  store.jobs.clear(); store._running.clear();
  ctx.self.chrome = fakeChrome({});
  await store.enqueue({ url: 'https://cdn.example/a/playlist.m3u8?client_id=1', trackId: 'sc:148427119', container: 'm4a' });
  const d2 = await store.enqueue({ url: 'https://cdn.example/a/playlist.m3u8?client_id=2', trackId: 'sc:148427119', container: 'm4a' });
  const d3 = await store.enqueue({ url: 'https://cdn.example/b/OTHER.m3u8?client_id=9', trackId: 'sc:148427119', container: 'm4a' });
  assert.equal(d2.duplicate, true);
  assert.equal(d3.duplicate, true, 'farklı imzalı URL ama aynı parça → yeni iş yok');
  assert.equal(store.jobs.size, 1, 'tek iş olmalı: ' + store.jobs.size);
});

/* ------------------------------------------------------------------ *
 *  2. client_id / 401
 * ------------------------------------------------------------------ */

await testAsync('401: client_id ile tazelenir, yoksa teşhis', async () => {
  const bad = 'https://api-v2.soundcloud.com/media/soundcloud:tracks:148427119/u/stream/hls';
  const withId = await MV.cardCore.refreshStreamUrl(bad, { clientId: 'AbCdEfGhIjKlMnOpQrStUvWx' });
  assert.equal(withId.ok, true);
  assert.match(withId.url, /client_id=AbCdEfGhIjKlMnOpQrStUvWx/);

  const withoutId = await MV.cardCore.refreshStreamUrl(bad, {});
  assert.equal(withoutId.ok, false);
  assert.equal(withoutId.reason, 'no-client-id');
});

test('401: cdn adresinden client_id yakalanır (sayfanın kendi isteği)', () => {
  const bg = readBackgroundSource(root);
  assert.match(bg, /function rememberClientId\(/, 'client_id hatırlanmalı');
  assert.match(bg, /rememberClientId\(details\.tabId, details\.url\)/, 'onHeadersReceived client_id öğrenmeli');
  assert.match(bg, /clientIdFor\(tabId, src && src\.html\)/, 'kart kurulurken client_id kullanılmalı');
  assert.match(bg, /needsClientId/, 'client_id yoksa kart işaretlenmeli (sessiz 401 yerine teşhis)');
});

/* ------------------------------------------------------------------ *
 *  3. PANEL AÇILINCA OTOMATİK İNDİRME YOK
 * ------------------------------------------------------------------ */

test('oto-indirme: kalıcı hatası olan iş otomatik yeniden denenmez', () => {
  const js = fs.readFileSync(path.join(root, 'src/lib/job-queue.js'), 'utf8');
  /* resumePending artık 'error' işi 'queued' yapmamalı; 'paused' üretmeli. */
  const body = js.slice(js.indexOf('async resumePending'));
  assert.ok(!/j\.status === 'error'[\s\S]{0,200}j\.status = 'queued'/.test(body),
    'error → queued otomatik geçişi kaldırılmalı (oto indirme)');
  assert.match(body, /j\.status = 'paused'/, 'eski iş duraklatılmalı');
});

test('oto-indirme: sürdürme yalnız kullanıcı düğmesiyle (RESUME_JOB)', () => {
  const msg = fs.readFileSync(path.join(root, 'src/lib/messaging.js'), 'utf8');
  assert.match(msg, /RESUME_JOB/, 'RESUME_JOB mesajı tanımlı olmalı');
  const bg = readBackgroundSource(root);
  assert.match(bg, /case M\.RESUME_JOB:/, 'arka planda işlenmeli');
  const ui = fs.readFileSync(path.join(root, 'src/ui.js'), 'utf8');
  assert.match(ui, /js-resume/, 'Kuyruk satırında "Sürdür" düğmesi olmalı');
});

test('oto-indirme: eski oturumun hataları bir kez boşaltılır', () => {
  const bg = readBackgroundSource(root);
  assert.match(bg, /healOnce\('v2\.6\.\d'\)/, 'sürüm başına bir kez temizlik');
  const js = fs.readFileSync(path.join(root, 'src/lib/job-queue.js'), 'utf8');
  assert.match(js, /async healOnce\(marker\)/, 'healOnce tanımlı olmalı');
});

/* ------------------------------------------------------------------ *
 *  4. AYNI MEDYA İKİ KEZ İNDİRİLMEZ
 * ------------------------------------------------------------------ */

function fakeChrome(store) {
  const s = store || {};
  return {
    storage: {
      session: {
        get: async (k) => ({ [k]: s[k] }),
        set: async (o) => { Object.assign(s, o); }
      },
      local: { get: async () => ({}), set: async () => {} }
    }
  };
}

await testAsync('çift indirme: imza farklı, medya aynı → ikinci iş açılmaz', async () => {
  /* Her senaryo temiz bir kuyrukla: `jobStore` tekil (singleton), `reset()` ile sıfırlanır. */
  const store = ctx.self.MV.jobStore;
  store.jobs.clear();
  store._running.clear();
  ctx.self.chrome = fakeChrome({});
  await store.enqueue({
    url: 'https://cf-media.sndcdn.com/148427119.128.mp3?Policy=a&Signature=aaa&Key-Pair-Id=k',
    container: 'mp3',
    title: 'Bass Kick'
  });
  const dup = await store.enqueue({
    url: 'https://cf-media.sndcdn.com/148427119.128.mp3?Policy=b&Signature=bbb&Key-Pair-Id=k',
    container: 'mp3',
    title: 'Bass Kick'
  });
  assert.equal(dup.duplicate, true, 'aynı medya ikinci kez kuyruğa girmemeli');
  assert.equal(store.jobs.size, 1, 'tek iş olmalı, olan: ' + store.jobs.size);
});

await testAsync('çift indirme: farklı format meşru (mp4 + mp3 birlikte)', async () => {
  /* Her senaryo temiz bir kuyrukla: `jobStore` tekil (singleton), `reset()` ile sıfırlanır. */
  const store = ctx.self.MV.jobStore;
  store.jobs.clear();
  store._running.clear();
  ctx.self.chrome = fakeChrome({});
  await store.enqueue({ url: 'https://cdn.example.com/v/master.m3u8', container: 'mp4', title: 'x' });
  await store.enqueue({ url: 'https://cdn.example.com/v/master.m3u8', container: 'mp3', title: 'x' });
  assert.equal(store.jobs.size, 2, 'farklı hedef format ayrı iştir');
});

await testAsync('çift indirme: bitti/iptal edilmiş iş engel değil', async () => {
  /* Her senaryo temiz bir kuyrukla: `jobStore` tekil (singleton), `reset()` ile sıfırlanır. */
  const store = ctx.self.MV.jobStore;
  store.jobs.clear();
  store._running.clear();
  ctx.self.chrome = fakeChrome({});
  const a = await store.enqueue({ url: 'https://cdn.example.com/x.mp4', container: 'mp4', title: 'x' });
  store.jobs.get(a.id).status = 'done';
  await store.enqueue({ url: 'https://cdn.example.com/x.mp4', container: 'mp4', title: 'x' });
  assert.equal(store.jobs.size, 2, 'tamamlanmış indirme tekrar indirilebilmeli');
});

/* ------------------------------------------------------------------ */

console.log('\ndownload-guard.unit.mjs');
for (const n of results) console.log('  ✓ ' + n);
console.log(`  ${results.length}/${results.length} passed\n`);
