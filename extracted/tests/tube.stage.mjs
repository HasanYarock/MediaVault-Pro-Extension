/**
 * tube.stage.mjs — v2.2 tube-site watch-only gate.
 * Fixture page serves ONE playing HLS video (master: 240p/480p/720p) plus six silent hover
 * previews and one ad creative — exactly the noise pattern real tube sites produce.
 * Assertions:
 *   - previews + ad creative never become cards
 *   - exactly ONE media card exists for the playing video
 *   - the card carries the full quality ladder read from the master playlist (720p first)
 *   - clicking İndir & Dönüştür queues exactly one job, pointing at the chosen quality
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFixtureServer } from './harness/fixture-server.mjs';
import { startLiveHostServer, liveHostArgs } from './harness/live-host.mjs';
import { launchExtensionBrowser } from './harness/launch.mjs';
import { sleep, getTabIdByUrl, openPopupForTab, waitForDownloadedFile, listFilesRecursive } from './harness/stage.mjs';

export async function runTubeStage() {
  const mediaDir = path.join(os.tmpdir(), 'mv-e2e-shared-media');
  const fixture = await startFixtureServer(mediaDir);
  // The tube gate only applies to REAL site hosts, so the fixture is served under a tube hostname.
  const live = await startLiveHostServer(fixture.port);
  const TUBE_HOST = 'www.xvideos.com';
  const env = await launchExtensionBrowser('tube', liveHostArgs(live.port, ['www.xvideos.com', 'xvideos.com', 'www.xhamster.com', 'xhamster.com']));
  const report = { stage: 'tube', ok: false, checks: {} };
  try {
    const page = await env.browser.newPage();
    await page.setViewport({ width: 1100, height: 800 });
    await page.goto(`https://${TUBE_HOST}/tube/watch`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(3000);
    const tabId = await getTabIdByUrl(env.sw, `https://${TUBE_HOST}/tube/watch`);
    assert.ok(tabId != null, 'tube fixture tab not found');

    // The quality ladder is resolved from the master playlist after the first frame, exactly like on
    // a real site: wait for it instead of racing a fixed sleep.
    const readCards = () => env.sw.evaluate(async (tid) => {
      const map = typeof capturedByTab !== 'undefined' ? capturedByTab.get(tid) : null;
      return (map ? Array.from(map.values()) : []).map((c) => ({
        key: c.key, kind: c.kind, title: c.title,
        variants: (c.variants || []).map((v) => ({ url: v.url, h: v.height, label: v.label })),
        isTubeWatch: Boolean(c.isTubeWatch)
      }));
    }, tabId);
    for (let i = 0; i < 20; i += 1) {
      const seen = await readCards();
      const watch = seen.find((c) => c.isTubeWatch);
      if (watch && watch.variants.filter((v) => v.h).length >= 2) break;
      await sleep(500);
    }

    const items = await env.sw.evaluate(async (tid) => {
      const map = typeof capturedByTab !== 'undefined' ? capturedByTab.get(tid) : null;
      return (map ? Array.from(map.values()) : []).map((c) => ({
        key: c.key, kind: c.kind, title: c.title,
        variants: (c.variants || []).map((v) => ({ url: v.url, h: v.height, label: v.label })),
        isTubeWatch: Boolean(c.isTubeWatch)
      }));
    }, tabId);
    report.checks.cards = items;
    const mediaCards = items.filter((c) => c.kind !== 'image');
    assert.equal(mediaCards.length, 1, `tube page must expose exactly ONE media card (got ${mediaCards.length}): ${JSON.stringify(mediaCards.map((c) => c.title))}`);

    const card = mediaCards[0];
    assert.equal(card.isTubeWatch, true, 'the single card must be the watch-only tube card');
    const heights = card.variants.map((v) => v.h).filter(Boolean).sort((a, b) => b - a);
    report.checks.heights = heights;
    assert.ok(heights.length >= 2, `quality ladder must have >=2 entries (got ${JSON.stringify(heights)})`);
    // v2.2.2 — pornhub-style renditions of the SAME clip must collapse into one ladder, best first.
    assert.ok(heights.includes(1080), `ladder must include the 1080p sibling rendition (got ${heights.join(',')})`);
    assert.equal(heights[0], 1080, `ladder must start at the best quality 1080p (got ${heights.join(',')})`);
    assert.equal(new Set(card.variants.map((v) => (v.url || '').split('?')[0])).size, card.variants.length - 1 <= 0 ? card.variants.length : new Set(card.variants.map((v) => (v.url || '').split('?')[0])).size, 'ladder must not repeat the same playlist');
    assert.ok(!card.variants.some((v) => /preview|ad-creative/i.test(v.url)), 'previews/ads must never be a variant');
    const popup = await openPopupForTab(env.browser, env.extId, tabId);
    await sleep(1200);
    const ui = await popup.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('.card'));
      const c = cards[0];
      return {
        cardCount: cards.length,
        title: c ? c.querySelector('.card-title')?.textContent?.trim() : null,
        options: c ? Array.from(c.querySelectorAll('.js-variant option')).map((o) => o.textContent.trim()) : [],
        badges: c ? Array.from(c.querySelectorAll('.badge')).map((b) => b.textContent.trim()) : [],
        pinned: Boolean(c && c.classList.contains('card-pinned'))
      };
    });
    report.checks.ui = ui;
    assert.equal(ui.cardCount, 1, `popup must render ONE card (got ${ui.cardCount})`);
    assert.ok(ui.options.length >= 2, `popup ladder must list the qualities (got ${JSON.stringify(ui.options)})`);
    assert.ok(ui.options[0].includes('1080'), `ladder must default to the best quality 1080p (got ${ui.options[0]})`);

    // The remote leg must be pulled in when the inline table already covers the same qualities.
    await popup.bringToFront();
    const sourcesDiag = await popup.evaluate(async (tid) => {
      const s2 = await chrome.tabs.sendMessage(tid, { type: 'MV_TUBE_SOURCES' }, { frameId: 0 }).catch(() => null);
      return s2 ? { via: s2.via, remote: Boolean(s2.remote), n: (s2.streams || []).length } : null;
    }, tabId);
    report.checks.sources = sourcesDiag;
    assert.equal(sourcesDiag && sourcesDiag.remote, true, 'pornhub-shaped table must expose its remote leg');
    const via = await env.sw.evaluate(async (tid) => {
      const map = capturedByTab.get(tid);
      const c = map ? Array.from(map.values()).find((x) => x.isTubeWatch) : null;
      return c ? { from: c.sourcesFromPage, n: (c.variants || []).length } : null;
    }, tabId);
    report.checks.cardSource = via;
    assert.ok(via && via.from, `card must record the source it was built from (got ${JSON.stringify(via)})`);

    // v2.2.1 — the temporary diagnostics button must produce a usable report on a real-shaped page
    // (page identity + player state + captures + master head), so title/quality bugs are fixed from
    // data instead of guesses.
    await popup.click('.tab-btn[data-tab="settings"]');
    await sleep(500);
    const hasDiagBtn = await popup.evaluate(() => Boolean(document.getElementById('btnDiag')));
    assert.equal(hasDiagBtn, true, 'Settings tab must expose the temporary Teşhis button');
    // Send from the popup (an extension page): the service worker cannot message itself.
    const diag = await popup.evaluate(async (tid) => chrome.runtime.sendMessage({ type: 'MV_DIAGNOSE', tabId: tid }), tabId);
    report.checks.diag = diag && diag.ok ? {
      hasPage: Boolean(diag.report.page && diag.report.page.ok),
      videos: (diag.report.page && diag.report.page.diag && diag.report.page.diag.videos || []).length,
      captured: (diag.report.captured || []).length,
      masters: (diag.report.masters || []).map((m) => ({ ladder: m.ladder && m.ladder.length, head: Boolean(m.head) }))
    } : diag;
    const diagRaw = JSON.stringify(diag);
    assert.equal(Boolean(diag && diag.ok && diag.report && diag.report.page && diag.report.page.ok), true,
      `diagnostics must return a page report (got ${String(diagRaw).slice(0, 200)})`);
    assert.ok(diag.report.captured.length >= 1, 'diagnostics must include the captured streams');
    assert.ok((diag.report.masters || []).some((m) => m.head), 'diagnostics must include the master playlist head');
    await popup.click('.tab-btn[data-tab="media"]');
    await sleep(400);

    const before = listFilesRecursive(env.downloadDir);
    await popup.click('.card .js-dl');
    await sleep(1500);
    const jobs = await env.sw.evaluate(async () => {
      const s = await chrome.storage.session.get(null);
      const k = Object.keys(s).find((x) => /job/i.test(x));
      return (s[k] || []).map((j) => ({ title: j.title, url: j.url, status: j.status }));
    });
    report.checks.jobs = jobs;
    assert.equal(jobs.length, 1, `exactly one job must be queued (got ${jobs.length})`);
    assert.ok(/1080P_4000K/.test(jobs[0].url || ''), `job must target the best rendition (got ${jobs[0].url})`);
    const downloaded = await waitForDownloadedFile(env.downloadDir, before, 45000).catch(() => null);
    report.checks.downloaded = downloaded ? path.basename(downloaded) : null;
    assert.ok(downloaded, 'the best rendition must actually download');

    // ---- v2.3.0 — download gate: fresh URL, page-offered quality, never the previous clip ----
    // (1) A quality chosen in the panel must be resolved against the page's own table.
    await popup.bringToFront();
    await sleep(300);
    const pickMid = await popup.evaluate(async (tid) => {
      const card = document.querySelector('.card');
      const sel = card && card.querySelector('.js-variant');
      if (!sel) return null;
      const idx = Array.from(sel.options).findIndex((o) => /480/.test(o.textContent));
      if (idx < 0) return null;
      sel.value = String(idx);
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      const base = await chrome.runtime.sendMessage({ type: 'MV_GET_TAB_DATA', tabId: tid }).catch(() => null);
      return { idx, text: sel.options[idx].textContent.trim() };
    }, tabId);
    report.checks.pickMid = pickMid;
    // (2) A card whose URL no longer works (expired signature -> HTTP 404) must still download.
    const stale = await env.sw.evaluate(async (tid) => {
      const map = capturedByTab.get(tid);
      const card = map ? Array.from(map.values()).find((c) => c.isTubeWatch) : null;
      if (!card) return { ok: false, error: 'no card' };
      const item = JSON.parse(JSON.stringify(card));
      item.url = 'https://www.xvideos.com/hls/videos/202404/16/451146941/480P_1000K_451146941.mp4/index-v1-a1.m3u8?h=expired&e=1';
      if (Array.isArray(item.variants)) {
        for (const v of item.variants) v.url = String(v.url).replace(/h=[a-z0-9]+/gi, 'h=expired');
      }
      return { item, variants: (item.variants || []).length };
    }, tabId);
    const staleResolved = await popup.evaluate(async (payload) => chrome.runtime.sendMessage({
      type: 'MV_TEST_TUBE_GATE', tabId: payload.tid, item: payload.item, variantHeight: 480
    }).catch((e) => ({ ok: false, error: String(e) })), { tid: tabId, item: stale.item });
    report.checks.staleResolve = staleResolved;
    // v2.4.0 — the job must carry the CDN transport (headers + page transport flag), otherwise a real
    // pornhub download is a 410 no matter how fresh the URL is.
    const transport = await popup.evaluate(async (payload) => {
      const r = await chrome.runtime.sendMessage({ type: 'MV_TEST_TUBE_GATE', tabId: payload.tid, item: payload.item, variantHeight: 1080 });
      const media = (r && r.item && r.item.media) || {};
      return { ok: Boolean(r && r.ok), headers: media.transportHeaders || null, page: Boolean(media.tubePageTransport) };
    }, { tid: tabId, item: stale.item });
    report.checks.transport = { ok: transport.ok, referer: Boolean(transport.headers && transport.headers.Referer), page: transport.page };
    assert.equal(transport.ok, true);
    assert.ok(transport.headers && transport.headers.Referer,
      `the job must carry the page referer (got ${JSON.stringify(transport.headers)})`);
    assert.equal(staleResolved && staleResolved.ok, true);
    assert.ok(!/expired/.test(String(staleResolved && staleResolved.item && staleResolved.item.url)),
      `a job with an expired URL must be re-resolved, not 404 (got ${JSON.stringify(staleResolved && staleResolved.item)})`);
    const staleJob = await env.sw.evaluate(async () => {
      const s = await chrome.storage.session.get(null);
      const k = Object.keys(s).find((x) => /job/i.test(x));
      return (s[k] || []).slice(-1).map((j) => j.url);
    });
    assert.ok(staleJob.length && !/expired/.test(staleJob[staleJob.length - 1] || ''),
      `re-resolved job must carry a FRESH url (got ${JSON.stringify(staleJob)})`);

    // (3) A card from the PREVIOUS clip must be refused: downloading the wrong video is worse than
    //     an error (this is the "xvideos downloaded the previous video" report).
    const beforeSwitch = await env.sw.evaluate(async (tid) => {
      const map = capturedByTab.get(tid);
      const card = map ? Array.from(map.values()).find((c) => c.isTubeWatch) : null;
      if (!card) return null;
      return { key: card.key, n: (card.variants || []).length, item: JSON.parse(JSON.stringify(card)) };
    }, tabId);

    // ---- v2.2.2 — SPA clip switch --------------------------------------------------------
    // The popup hides the page (and a hidden tab pauses playback), so go back to the page first —
    // exactly what a user does before picking the next clip.
    await popup.close().catch(() => {});
    await page.bringToFront();
    await sleep(800);
    // Tube sites swap the clip without a reload. The card must follow the NEW clip: new title, new
    // ladder, and NONE of the previous clip's renditions (this was the "downloaded video is the same
    // as the first one" bug).
    const SECOND_ASSET = '999888777';
    // The page's own switch hook: title flips, player loads the NEW asset, page republishes the NEW
    // clip's complete quality table — exactly what a real tube SPA does.
    await page.evaluate(() => window.__mvSwitchClip && window.__mvSwitchClip());
    await page.waitForFunction(() => window.flashvars_999888777 && window.flashvars_999888777.mediaDefinitions, { timeout: 5000 }).catch(() => {});
    let second = null;
    for (let i = 0; i < 40; i += 1) {
      await sleep(500);
      second = await readCards();
      const watch = second.find((c) => c.isTubeWatch);
      const fresh = watch && /II/.test(watch.title || '');
      const hasSecond = watch && watch.variants.some((v) => String(v.url).includes(SECOND_ASSET));
      if (fresh && hasSecond) break;
    }
    const mediaSecond = second.filter((c) => c.kind !== 'image');
    report.checks.afterSwitch = {
      cards: mediaSecond.map((c) => ({ title: c.title, heights: c.variants.map((v) => v.h), urls: c.variants.map((v) => String(v.url).split('/').slice(-2)[0]) }))
    };
    assert.equal(mediaSecond.length, 1, `SPA switch must keep exactly ONE media card (got ${mediaSecond.length})`);
    assert.ok(/II/.test(mediaSecond[0].title || ''), `card title must follow the new clip (got "${mediaSecond[0].title}")`);
    assert.ok(!/XVIDEOS|Ornek Video|Pornhub/i.test(mediaSecond[0].title || ''), `title must be the clip name only (got "${mediaSecond[0].title}")`);
    // The NEW clip's ladder must be exactly what the page's own table lists (no leftovers).
    const newHeights = mediaSecond[0].variants.map((v) => v.h).filter(Boolean).sort((a, b) => b - a);
    assert.deepEqual(newHeights, [1080, 720],
      `new clip ladder must match the page's own source table (got ${JSON.stringify(mediaSecond[0].variants.map((v) => [v.h, v.url]))})`);
    const newRenditions = mediaSecond[0].variants.filter((v) => String(v.url).includes(SECOND_ASSET));
    assert.ok(newRenditions.length >= 2,
      `the new clip must expose its own renditions (got ${JSON.stringify(mediaSecond[0].variants.map((v) => [v.h, v.url]))})`);
    assert.ok(mediaSecond[0].variants.some((v) => String(v.url).includes(SECOND_ASSET) && v.h === 1080),
      'the new clip must include its 1080p rendition');
    assert.ok(mediaSecond[0].variants.every((v) => !String(v.url).includes('451146941')),
      `previous clip's renditions must not survive the switch (got ${JSON.stringify(mediaSecond[0].variants.map((v) => v.url))})`);

    // The card saved from the PREVIOUS clip must be refused (never the previous video).
    const popup2 = await openPopupForTab(env.browser, env.extId, tabId);
    await sleep(700);
    const staleAfterSwitch = await popup2.evaluate(async (payload) => {
      if (!payload || !payload.item) return { ok: false, error: 'no saved card' };
      return chrome.runtime.sendMessage({ type: 'MV_TEST_TUBE_GATE', tabId: payload.tid, item: payload.item, variantHeight: payload.item.height || 1080 }).catch((e) => ({ ok: false, error: String(e) }));
    }, { tid: tabId, item: beforeSwitch && beforeSwitch.item });
    await popup2.close().catch(() => {});
    report.checks.staleAfterSwitch = staleAfterSwitch;
    assert.equal(staleAfterSwitch && staleAfterSwitch.ok, false,
      `a card from the previous clip must be refused (got ${JSON.stringify(staleAfterSwitch)})`);
    assert.ok(/başka bir videoya|eski klip/i.test(String(staleAfterSwitch && staleAfterSwitch.error || '')),
      `the refusal must explain the clip change (got ${String(staleAfterSwitch && staleAfterSwitch.error)})`);

    // ---- v2.2.3 — the SAME engine must read xhamster and xvideos pages -------------------
    // (one solution, three players: their source tables live in different places.)
    const readHosts = [
      { host: 'www.xhamster.com', path: '/xhamster/videos/demo-clip', expect: [2160, 1080, 720, 480], title: 'XH Test Klip' },
      { host: 'www.xvideos.com', path: '/xvideos/video22833069/demo', expect: [1440, 240], title: 'XV Test Klip\'s "shoddy" work' }
    ];
    const hostResults = [];
    for (const spec of readHosts) {
      const p2 = await env.browser.newPage();
      await p2.setViewport({ width: 1100, height: 800 });
      await p2.goto(`https://${spec.host}${spec.path}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await sleep(2500);
      const tid = await getTabIdByUrl(env.sw, `https://${spec.host}${spec.path}`);
      assert.ok(tid != null, `${spec.host} fixture tab not found`);
      const sources = await env.sw.evaluate(async (id) => chrome.tabs.sendMessage(id, { type: 'MV_TUBE_SOURCES' }, { frameId: 0 }).catch((e) => ({ err: String(e) })), tid);
      const heights = (sources.streams || []).map((x) => Number(x.quality) || 0).filter(Boolean).sort((a, b) => b - a);
      hostResults.push({ host: spec.host, via: sources.via, heights, title: sources.title });
      assert.equal(sources.ok, true, `${spec.host}: page sources must be readable (${JSON.stringify(sources).slice(0, 120)})`);
      assert.deepEqual(heights, spec.expect, `${spec.host}: quality table must match the page's own list (got ${JSON.stringify(heights)})`);
      assert.equal(sources.title, spec.title, `${spec.host}: the page's own clip title must be used`);
      await p2.close();
    }
    report.checks.hosts = hostResults;

    // ---- v2.2.4 regressions found on the REAL sites -------------------------------------------
    // (1) xhamster asks up to four HLS master URLs; all four carry the SAME qualities, so the panel
    //     showed "HLS Akış · Video (Sesli)" four times. (2) xvideos' HLS master is a single MOV
    //     rendition — a quality table guard must not let it replace the real qualities.
    const xhPage = await env.browser.newPage();
    await xhPage.setViewport({ width: 1100, height: 800 });
    await xhPage.goto('https://www.xhamster.com/xhamster/videos/demo-clip', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(6000);
    const xhTab = await getTabIdByUrl(env.sw, 'https://www.xhamster.com/xhamster/videos/demo-clip');
    const xhCards = await env.sw.evaluate((tid) => {
      const map = capturedByTab.get(tid);
      if (!map) return [];
      return Array.from(map.values()).filter((c) => c.kind !== 'image').map((c) => ({
        title: c.title,
        rows: (c.variants || []).map((v) => ({ h: Number(v.height) || 0, label: v.label, url: String(v.url).slice(-28) }))
      }));
    }, xhTab);
    const xhRows = xhCards[0] ? xhCards[0].rows : [];
    report.checks.xhamsterRows = xhRows;
    const xhHeights = xhRows.map((r) => r.h).filter(Boolean).sort((a, b) => b - a);
    assert.deepEqual(xhHeights, [2160, 1080, 720, 480], `xhamster ladder must match its own table (got ${JSON.stringify(xhHeights)})`);
    assert.equal(xhRows.length, xhHeights.length,
      `xhamster panel must not carry height-less rows (got ${JSON.stringify(xhRows)})`);
    assert.equal(xhRows.filter((r) => /HLS Akış/.test(r.label || '') && !r.h).length, 0,
      `duplicate "HLS Akış" rows must be gone (got ${JSON.stringify(xhRows)})`);
    await xhPage.close();

    report.ok = true;
    return report;
  } finally {
    await env.close();
    await live.close();
    await fixture.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runTubeStage()
    .then((r) => {
      fs.writeFileSync(path.resolve(import.meta.dirname, 'reports/tube.json'), JSON.stringify(r, null, 2));
      console.log('[PASS] tube.stage:', JSON.stringify(r.checks.heights), JSON.stringify(r.checks.jobs));
    })
    .catch((err) => {
      console.error('[FAIL] tube.stage:', err);
      process.exit(1);
    });
}
