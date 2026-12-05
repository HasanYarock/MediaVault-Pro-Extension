/**
 * focus.stage.mjs — v2.8 "OYNAYAN MEDYA" kanıtı. Üç teşhis edilen DAVRANIŞ (site adı yok):
 *   (a) Ana oynatıcının dosya adı önizleme gibi ("vid_240p.mp4"), sayfa ayrıca başıboş bir dosya çekiyor,
 *       oynatıcı API'si kalite listesi taşıyor, bir küçük-resim VTT ve bir gerçek altyazı VTT var.
 *       → TEK kart, oynayan kaynaktan; merdiven 720/480/240; başıboş dosya kart olmaz; küçük-resim VTT
 *         atılır; gerçek altyazı AYRI KART DEĞİL, kartın altyazı seçeneği olur.
 *   (b) Küçük blob/MSE oynatıcı + önceden indirilmiş akışlar + arayüz süsü.
 *       → oynayan kart gönderi bağlantısındaki kimlikle sabitlenir; diğerleri "Diğer" altında.
 *   (c) Tek sayfa uygulaması: akış listesi gezinmeden ÖNCE indirildi, video gezinmeden SONRA bellekten oynar.
 *       → kart yenileme gerekmeden geri gelir ve sabitlenir; arayüz süsü sahipsiz (orphan) sayılır.
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { startFixtureServer } from './harness/fixture-server.mjs';
import { startLiveHostServer, liveHostArgs } from './harness/live-host.mjs';
import { launchExtensionBrowser } from './harness/launch.mjs';
import { sleep, getTabIdByUrl, openPopupForTab } from './harness/stage.mjs';

const HOST = 'www.ornek-oynatici.com';

export async function runFocusStage() {
  const mediaDir = path.join(os.tmpdir(), 'mv-e2e-shared-media');
  const fixture = await startFixtureServer(mediaDir);
  const live = await startLiveHostServer(fixture.port);
  const env = await launchExtensionBrowser('focus', liveHostArgs(live.port, [HOST, 'ornek-oynatici.com']));
  const report = { stage: 'focus', ok: false, checks: {} };
  const cardsOf = (tid) => env.sw.evaluate((t) => {
    const map = capturedByTab.get(t);
    return (map ? Array.from(map.values()) : []).filter((c) => c.category !== 'image').map((c) => ({
      key: c.key, kind: c.kind, category: c.category, url: c.url, pageUrl: c.pageUrl,
      nowPlaying: Boolean(c.nowPlaying), isTubeWatch: Boolean(c.isTubeWatch), orphan: Boolean(c.orphan),
      heights: (c.variants || []).map((v) => v.height || 0),
      variantUrls: (c.variants || []).map((v) => v.url),
      subs: (c.hlsSubtitles || []).map((s) => ({ lang: s.lang, uri: s.uri }))
    }));
  }, tid);
  const listMedia = (tid) => env.sw.evaluate(async (t) => {
    const r = await resolveTabMedia(t);
    return r.items.filter((c) => c.category !== 'image').map((c) => ({ url: c.url, kind: c.kind, nowPlaying: Boolean(c.nowPlaying), orphan: Boolean(c.orphan) }));
  }, tid);
  try {
    // Taze başlatılmış tarayıcıda servis çalışanı ilk isteklerle yarışır (webRequest dinleyicisi henüz
    // yok). Kullanıcıda servis çalışanı zaten ayaktadır; test de önce onu uyandırır.
    await env.sw.evaluate(() => true);
    await sleep(800);
    // ---------------------------------------------------------------- (a)
    const pa = await env.browser.newPage();
    await pa.setViewport({ width: 1100, height: 800 });
    const urlA = `https://${HOST}/generic/jw-player`;
    await pa.goto(urlA, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const tabA = await getTabIdByUrl(env.sw, urlA);
    let cardsA = [];
    for (let i = 0; i < 40; i += 1) {
      await sleep(500);
      await listMedia(tabA); // panelin yaptığı gibi (kart yeniden kurulduysa altyazı yeniden uygulanır)
      cardsA = await cardsOf(tabA);
      const w = cardsA.find((c) => c.isTubeWatch);
      if (w && w.heights.filter(Boolean).length >= 3 && w.subs.length) break;
    }
    report.checks.a = cardsA;
    const mediaA = cardsA.filter((c) => c.category === 'video' || c.category === 'subtitle');
    assert.equal(mediaA.length, 1, `(a) ana oynatıcı için TEK kart olmalı (got ${JSON.stringify(mediaA)})`);
    const ca = mediaA[0];
    assert.ok(ca.isTubeWatch && ca.nowPlaying, '(a) kart oynayan kaynaktan kurulmalı ve sabitlenmeli');
    for (const h of [720, 480, 240]) assert.ok(ca.heights.includes(h), `(a) merdiven ${h}p içermeli (got ${ca.heights})`);
    assert.ok(!ca.variantUrls.some((u) => /videofile/.test(u)), '(a) başıboş dosya merdivene girmemeli');
    assert.equal(ca.subs.length, 1, `(a) yalnızca gerçek altyazı eklenmeli (got ${JSON.stringify(ca.subs)})`);
    assert.ok(/subs_tr\.vtt/.test(ca.subs[0].uri) && ca.subs[0].lang === 'tr', `(a) altyazı dili tr olmalı (got ${JSON.stringify(ca.subs)})`);
    const popA = await openPopupForTab(env.browser, env.extId, tabA);
    await sleep(1200);
    const uiA = await popA.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('.card'));
      const c = cards[0];
      return {
        cardCount: cards.length,
        options: c ? Array.from(c.querySelectorAll('.js-variant option')).map((o) => o.textContent.trim()) : [],
        subs: c ? Array.from(c.querySelectorAll('.js-sublang option')).map((o) => o.value) : [],
        subBtns: c ? c.querySelectorAll('.js-dl-sub').length : 0
      };
    });
    report.checks.aUi = uiA;
    assert.equal(uiA.cardCount, 1, `(a) panel TEK kart göstermeli (got ${uiA.cardCount})`);
    assert.ok(uiA.options.length >= 3, `(a) panel kaliteleri listelemeli (got ${uiA.options})`);
    assert.ok(uiA.subs.includes('tr') && uiA.subBtns === 2, `(a) altyazı kartın içinde SRT/VTT olmalı (got ${JSON.stringify(uiA)})`);
    await popA.close();
    await pa.close();

    // ---------------------------------------------------------------- (b)
    const pb = await env.browser.newPage();
    await pb.setViewport({ width: 1100, height: 800 });
    const urlB = `https://${HOST}/generic/feed-player`;
    await pb.goto(urlB, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const tabB = await getTabIdByUrl(env.sw, urlB);
    let cardsB = [];
    for (let i = 0; i < 40; i += 1) {
      await sleep(500);
      cardsB = await cardsOf(tabB);
      if (cardsB.some((c) => c.nowPlaying)) break;
    }
    const listedB = await listMedia(tabB);
    report.checks.b = listedB;
    const pinnedB = listedB.filter((c) => c.nowPlaying);
    assert.equal(pinnedB.length, 1, `(b) tek oynayan kart sabitlenmeli (got ${JSON.stringify(listedB)})`);
    assert.ok(/7400000000000000002\/v\.mp4/.test(pinnedB[0].url), `(b) sabitlenen kart oynayan öğeninki olmalı (got ${pinnedB[0].url})`);
    const decoB = listedB.find((c) => /deco_square/.test(c.url));
    const otherB = listedB.find((c) => /7400000000000000001/.test(c.url));
    assert.ok(decoB && decoB.orphan, `(b) arayüz süsü sahipsiz olmalı (got ${JSON.stringify(decoB)})`);
    assert.ok(otherB && otherB.orphan, `(b) önceden indirilmiş diğer akış sahipsiz olmalı (got ${JSON.stringify(otherB)})`);
    const popB = await openPopupForTab(env.browser, env.extId, tabB);
    await sleep(1200);
    const uiB = await popB.evaluate(() => {
      const content = document.querySelector('.content');
      const top = Array.from(content ? content.children : []).filter((el) => el.classList.contains('card'));
      const det = document.querySelector('details.background-videos');
      return {
        topCards: top.length,
        topPinned: top[0] ? top[0].classList.contains('card-pinned') : false,
        detailsCards: det ? det.querySelectorAll('.card').length : 0,
        summary: det ? det.querySelector('summary').textContent : ''
      };
    });
    report.checks.bUi = uiB;
    assert.ok(uiB.topPinned, `(b) panelin ilk kartı oynayan kart olmalı (got ${JSON.stringify(uiB)})`);
    assert.ok(uiB.detailsCards >= 2, `(b) diğer akışlar "Diğer" altında olmalı (got ${JSON.stringify(uiB)})`);
    await popB.close();
    await pb.close();

    // ---------------------------------------------------------------- (c)
    const pc = await env.browser.newPage();
    await pc.setViewport({ width: 1100, height: 800 });
    const urlC = `https://${HOST}/generic/spa-home`;
    await pc.goto(urlC, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const tabC = await getTabIdByUrl(env.sw, urlC);
    let before = [];
    for (let i = 0; i < 6; i += 1) { await sleep(400); before = await cardsOf(tabC); if (before.some((c) => /8100000000000000001/.test(c.url))) break; }
    report.checks.cBeforeNav = before.map((c) => ({ url: c.url, pageUrl: c.pageUrl }));
    // pushState + video play happen inside the page; sample the gap (cleared or not) and the end state.
    let gap = null;
    let cardsC = [];
    for (let i = 0; i < 50; i += 1) {
      await sleep(400);
      cardsC = await cardsOf(tabC);
      const href = await pc.evaluate(() => location.pathname).catch(() => '');
      if (/spa-status/.test(href) && gap === null) gap = cardsC.some((c) => /8100000000000000001/.test(c.url)) ? 'kept' : 'cleared';
      if (cardsC.some((c) => /8100000000000000001/.test(c.url) && c.nowPlaying)) break;
    }
    report.checks.cAfterNavGap = gap;
    const listedC = await listMedia(tabC);
    report.checks.c = listedC;
    const hlsC = listedC.find((c) => /8100000000000000001\/master\.m3u8/.test(c.url));
    assert.ok(hlsC, `(c) gezinmeden önce indirilen akış, yenileme olmadan kartta olmalı (got ${JSON.stringify(listedC)})`);
    assert.ok(hlsC.nowPlaying, `(c) kart poster kimliğiyle sabitlenmeli (got ${JSON.stringify(hlsC)})`);
    const decoC = listedC.find((c) => /deco_square/.test(c.url));
    assert.ok(!decoC || decoC.orphan, `(c) arayüz süsü sahipsiz olmalı (got ${JSON.stringify(decoC)})`);
    await pc.close();

    report.ok = true;
    return report;
  } catch (err) {
    try { report.checks.subState = await env.sw.evaluate(() => ({ rejected: Array.from(rejectedSubsByTab.entries()).map(([k, v]) => [k, Array.from(v)]), tabSubs: Array.from(tabSubtitlesByTab.entries()) })); } catch {}
    console.error(JSON.stringify(report, null, 1).slice(0, 6000));
    throw err;
  } finally {
    await env.close().catch(() => {});
    await live.close().catch(() => {});
    await fixture.close().catch(() => {});
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runFocusStage().then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(0); })
    .catch((e) => { console.error(e && e.stack || e); process.exit(1); });
}
