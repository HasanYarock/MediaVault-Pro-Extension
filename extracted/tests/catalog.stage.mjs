/**
 * catalog.stage.mjs — v2.9 SAYFA KATALOĞU kanıtı. İki DAVRANIŞ (site adı yok):
 *   (a) Arama ızgarası JSON'la gelir (akış adreslerinde kimlik YOK), sonra sayfa içi gezinmeyle detay
 *       penceresi açılır ve oynatıcı blob'tan, ikinci öğenin düşük bit hızlı adresini oynatır.
 *       Oynatıcının yanında birinci öğeye ait bir öneri bağlantısı vardır, etiketi "Embedded video"dur.
 *       → sabitlenen kart İKİNCİ öğeninkidir; adı "@ikinci_kanal · İkinci klip açıklaması";
 *         kapağı ikinci öğenin kapağı. Birinci öğe kart olursa kendi adını ve KENDİ kapağını taşır
 *         (oynayan videonun karesini/sekme başlığını değil) ve sabitlenmez.
 *   (b) Sayfa doğrudan açılır; öğe bilgisi yalnızca sunucu tarafı başlangıç betiğindedir.
 *       → kart sabitlenir, adı/kapağı betikten gelir.
 *   (c) Gönderi sayfası, oynatıcı doğrudan .mp4 ve etiketi "Embedded video"; yazar iç içe kutularda.
 *       → ad "@dort_yazar · Bunu ben yaptım…" (kısa bağlantı yok), oynatıcı etiketi asla.
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { startFixtureServer } from './harness/fixture-server.mjs';
import { startLiveHostServer, liveHostArgs } from './harness/live-host.mjs';
import { launchExtensionBrowser } from './harness/launch.mjs';
import { sleep, getTabIdByUrl, openPopupForTab } from './harness/stage.mjs';

const HOST = 'www.ornek-ag.com';

export async function runCatalogStage() {
  const mediaDir = path.join(os.tmpdir(), 'mv-e2e-shared-media');
  const fixture = await startFixtureServer(mediaDir);
  const live = await startLiveHostServer(fixture.port);
  const env = await launchExtensionBrowser('catalog', liveHostArgs(live.port, [HOST, 'ornek-ag.com']));
  const report = { stage: 'catalog', ok: false, checks: {} };
  const listMedia = (tid) => env.sw.evaluate(async (t) => {
    const r = await resolveTabMedia(t);
    return r.items.filter((c) => c.category === 'video').map((c) => ({
      url: c.url, title: c.title, nowPlaying: Boolean(c.nowPlaying), orphan: Boolean(c.orphan),
      thumbnail: c.thumbnail || null, titleFrom: c.titleFrom || null, ownerIds: c.ownerIds || []
    }));
  }, tid);
  try {
    await env.sw.evaluate(() => true);
    await sleep(800);
    // ---------------------------------------------------------------- (a)
    const pa = await env.browser.newPage();
    await pa.setViewport({ width: 1100, height: 800 });
    const urlA = `https://${HOST}/generic/cat/search`;
    await pa.goto(urlA, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const tabA = await getTabIdByUrl(env.sw, `https://${HOST}/generic/cat/`);
    let listed = [];
    for (let i = 0; i < 40; i += 1) {
      await sleep(500);
      listed = await listMedia(tabA);
      const pin = listed.find((c) => c.nowPlaying);
      if (pin && /oIkinciLOW/.test(pin.url) && pin.titleFrom === 'catalog' && pin.thumbnail) break;
    }
    report.checks.a = listed;
    const pinned = listed.filter((c) => c.nowPlaying);
    assert.equal(pinned.length, 1, `(a) tek kart sabitlenmeli (got ${JSON.stringify(listed)})`);
    const p2 = pinned[0];
    assert.ok(/oIkinciLOW/.test(p2.url), `(a) sabitlenen kart izlenen (ikinci) öğeninki olmalı (got ${p2.url})`);
    assert.equal(p2.title, '@ikinci_kanal · İkinci klip açıklaması', `(a) ad sayfa verisinden gelmeli (got ${p2.title})`);
    assert.ok(/poster-ig\.jpg\?c=2/.test(p2.thumbnail || ''), `(a) kapak ikinci öğenin kapağı olmalı (got ${p2.thumbnail})`);
    // Büyük oynatıcılı sayfada yalnız izlenen video karttır (izleme kapısı); diğer akış kart OLURSA
    // kendi adını ve KENDİ kapağını taşımalı (oynayan karenin/sekme başlığının sızması yok).
    const c1 = listed.find((c) => /oBirinciPLAY/.test(c.url));
    report.checks.firstCard = c1 || 'kapıda (kart değil)';
    if (c1) {
      assert.ok(!c1.nowPlaying, `(a) birinci kart sabitlenmemeli (got ${JSON.stringify(c1)})`);
      assert.equal(c1.title, '@birinci_kanal · Birinci klip açıklaması', `(a) birinci kartın adı kendi adı olmalı (got ${c1.title})`);
      assert.ok(!c1.thumbnail || /poster-fb\.jpg\?c=1/.test(c1.thumbnail), `(a) birinci kartın kapağı KENDİ kapağı olmalı (got ${String(c1.thumbnail).slice(0, 60)})`);
    }
    assert.ok(!listed.some((c) => /Embedded video|Arama sonuçları/.test(c.title || '')), `(a) oynatıcı etiketi / sekme başlığı ad olmamalı (got ${listed.map((c) => c.title)})`);
    const pop = await openPopupForTab(env.browser, env.extId, tabA);
    await sleep(1200);
    const ui = await pop.evaluate(() => {
      const content = document.querySelector('.content');
      const top = Array.from(content ? content.children : []).filter((el) => el.classList.contains('card'));
      return { topCount: top.length, topPinned: top[0] ? top[0].classList.contains('card-pinned') : false, topText: top[0] ? top[0].textContent : '' };
    });
    report.checks.aUi = ui;
    assert.ok(ui.topPinned && /ikinci_kanal/.test(ui.topText), `(a) panelin ilk kartı izlenen öğe olmalı (got ${JSON.stringify(ui).slice(0, 300)})`);
    await pop.close();
    await pa.close();

    // ---------------------------------------------------------------- (b)
    const pb = await env.browser.newPage();
    await pb.setViewport({ width: 1100, height: 800 });
    const urlB = `https://${HOST}/generic/cat/@uc_kanal/video/7500000000000000003`;
    await pb.goto(urlB, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const tabB = await getTabIdByUrl(env.sw, urlB);
    let listedB = [];
    for (let i = 0; i < 40; i += 1) {
      await sleep(500);
      listedB = await listMedia(tabB);
      if (listedB.some((c) => c.nowPlaying && c.titleFrom === 'catalog')) break;
    }
    report.checks.b = listedB;
    const pb3 = listedB.find((c) => c.nowPlaying);
    assert.ok(pb3 && /oUcuncuLOW/.test(pb3.url), `(b) sunucu betiğindeki öğe sabitlenmeli (got ${JSON.stringify(listedB)})`);
    assert.equal(pb3.title, '@uc_kanal · Üçüncü klip sunucudan', `(b) ad sunucu betiğinden gelmeli (got ${pb3.title})`);
    assert.ok(/og-thumb\.jpg\?c=3/.test(pb3.thumbnail || ''), `(b) kapak sunucu betiğinden gelmeli (got ${pb3.thumbnail})`);
    await pb.close();

    // ---------------------------------------------------------------- (c)
    const pc = await env.browser.newPage();
    await pc.setViewport({ width: 1100, height: 800 });
    const urlC = `https://${HOST}/generic/cat/post/7600000000000000004`;
    await pc.goto(urlC, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const tabC = await getTabIdByUrl(env.sw, urlC);
    let listedC = [];
    for (let i = 0; i < 40; i += 1) {
      await sleep(500);
      listedC = await listMedia(tabC);
      if (listedC.some((c) => c.nowPlaying && c.titleFrom === 'catalog' && c.thumbnail)) break;
    }
    report.checks.c = listedC;
    const pcard = listedC.find((c) => c.nowPlaying);
    assert.ok(pcard && /Dortluk\.mp4/.test(pcard.url), `(c) oynayan gönderi videosu sabitlenmeli (got ${JSON.stringify(listedC)})`);
    assert.ok(/^@dort_yazar · Bunu ben yaptım, dördüncü gönderi/.test(pcard.title || ''), `(c) ad "@yazar · metin" olmalı, oynatıcı etiketi değil (got ${pcard.title})`);
    assert.ok(!/https?:\/\//.test(pcard.title), `(c) addaki kısa bağlantı temizlenmeli (got ${pcard.title})`);
    await pc.close();

    report.ok = true;
    return report;
  } catch (err) {
    try { report.checks.catalog = await env.sw.evaluate(() => Array.from(pageCatalogByTab.keys()).map((k) => catalogSummary(k))); } catch {}
    try { report.checks.raw = await env.sw.evaluate(() => ({ tabs: Array.from(capturedByTab.entries()).map(([k, m]) => [k, Array.from(m.values()).map((c) => [c.category, c.kind, c.url, c.title, Boolean(c.nowPlaying)])]), np: Array.from(nowPlayingByTab.entries()), last: Array.from(lastPlayInfoByTab.entries()).map(([k, v]) => [k, v.np && { area: v.np.area, it: v.np.idTokens, pt: v.np.pageTokens, src: v.np.src }]) })); } catch (e) { report.checks.rawErr = String(e); }
    console.error(JSON.stringify(report, null, 1).slice(0, 6000));
    throw err;
  } finally {
    await env.close().catch(() => {});
    await live.close().catch(() => {});
    await fixture.close().catch(() => {});
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runCatalogStage().then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(0); })
    .catch((e) => { console.error(e && e.stack || e); process.exit(1); });
}
