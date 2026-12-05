/**
 * generic-watch.stage.mjs — v2.7 "HER SİTE" kanıtı.
 * tube.stage ile AYNI gürültülü sayfa (6 önizleme + reklam + HLS master + kardeş kaliteler) bu kez
 * HİÇBİR LİSTEDE OLMAYAN bir alan adında açılır. Beklenen davranış YouTube kartıyla aynı:
 *   - önizlemeler ve reklam asla kart olmaz
 *   - oynayan video için TEK kart oluşur ve kalite merdiveni taşır (en iyi kalite önce)
 *   - panel tek kart gösterir, kalite listesi ve format menüsü vardır
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFixtureServer } from './harness/fixture-server.mjs';
import { startLiveHostServer, liveHostArgs } from './harness/live-host.mjs';
import { launchExtensionBrowser } from './harness/launch.mjs';
import { execFileSync } from 'node:child_process';
import { sleep, getTabIdByUrl, openPopupForTab, waitForDownloadedFile, listFilesRecursive } from './harness/stage.mjs';

export const UNKNOWN_HOST = 'www.ornek-oynatici.com';

export async function runGenericWatchStage() {
  const mediaDir = path.join(os.tmpdir(), 'mv-e2e-shared-media');
  const fixture = await startFixtureServer(mediaDir);
  const live = await startLiveHostServer(fixture.port);
  const env = await launchExtensionBrowser('generic-watch', liveHostArgs(live.port, [UNKNOWN_HOST, 'ornek-oynatici.com']));
  const report = { stage: 'generic-watch', ok: false, checks: {} };
  try {
    const page = await env.browser.newPage();
    await page.setViewport({ width: 1100, height: 800 });
    const url = `https://${UNKNOWN_HOST}/tube/watch`;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(3000);
    const tabId = await getTabIdByUrl(env.sw, url);
    assert.ok(tabId != null, 'fixture tab not found');

    const readCards = () => env.sw.evaluate(async (tid) => {
      const map = typeof capturedByTab !== 'undefined' ? capturedByTab.get(tid) : null;
      return (map ? Array.from(map.values()) : []).map((c) => ({
        key: c.key, kind: c.kind, title: c.title, url: c.url,
        variants: (c.variants || []).map((v) => ({ url: v.url, h: v.height, label: v.label })),
        isTubeWatch: Boolean(c.isTubeWatch)
      }));
    }, tabId);
    let items = [];
    for (let i = 0; i < 24; i += 1) {
      items = await readCards();
      const watch = items.find((c) => c.isTubeWatch);
      if (watch && watch.variants.filter((v) => v.h).length >= 2) break;
      await sleep(500);
    }
    report.checks.learned = await env.sw.evaluate((tid) => (typeof watchEngineTabs !== 'undefined' ? watchEngineTabs.get(tid) : null) || null, tabId);
    report.checks.cards = items.map((c) => ({ kind: c.kind, title: c.title, isTubeWatch: c.isTubeWatch, n: c.variants.length }));
    const mediaCards = items.filter((c) => c.kind !== 'image');
    assert.equal(mediaCards.length, 1, `unknown site must expose exactly ONE media card (got ${mediaCards.length}): ${JSON.stringify(report.checks.cards)}`);
    const card = mediaCards[0];
    assert.equal(report.checks.learned, UNKNOWN_HOST, 'the player page must be learned from playback');
    assert.equal(card.isTubeWatch, true, 'the card must be the playing-video card');
    const heights = card.variants.map((v) => v.h).filter(Boolean).sort((a, b) => b - a);
    report.checks.heights = heights;
    assert.ok(heights.length >= 2, `quality ladder must have >=2 entries (got ${JSON.stringify(heights)})`);
    assert.ok(!card.variants.some((v) => /preview|ad-creative/i.test(v.url)), 'previews/ads must never be a variant');
    assert.ok(!/preview|ad-creative/i.test(card.url || ''), 'card must not point at a preview/ad');

    const popup = await openPopupForTab(env.browser, env.extId, tabId);
    await sleep(1200);
    const ui = await popup.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('.card'));
      const c = cards[0];
      return {
        cardCount: cards.length,
        options: c ? Array.from(c.querySelectorAll('.js-variant option')).map((o) => o.textContent.trim()) : [],
        formats: c ? Array.from(c.querySelectorAll('.js-fmt option')).map((o) => o.value) : [],
        hasDownload: Boolean(c && c.querySelector('.js-dl'))
      };
    });
    report.checks.ui = ui;
    assert.equal(ui.cardCount, 1, `popup must render ONE card (got ${ui.cardCount})`);
    assert.ok(ui.options.length >= 2, `popup must list the qualities (got ${JSON.stringify(ui.options)})`);
    for (const f of ['mp4', 'mkv', 'webm']) assert.ok(ui.formats.some((x) => x.startsWith(f)), `format menu must offer ${f} (got ${ui.formats})`);
    assert.ok(ui.formats.some((x) => /^mp3/.test(x)), `format menu must offer MP3 (got ${ui.formats})`);
    assert.ok(ui.hasDownload, 'card must have İndir & Dönüştür');

    // ---- v2.7 (b) MSE-only complex player on an unknown site: the MSE recorder card must survive
    // and be pinned as "now playing" (the watch gate must never swallow the last-resort path).
    const mse = await env.browser.newPage();
    await mse.setViewport({ width: 1100, height: 800 });
    const mseUrl = `https://${UNKNOWN_HOST}/generic/mse-player`;
    await mse.goto(mseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const mseTab = await getTabIdByUrl(env.sw, mseUrl);
    let mseCards = [];
    for (let i = 0; i < 30; i += 1) {
      await sleep(500);
      mseCards = await env.sw.evaluate((tid) => {
        const map = capturedByTab.get(tid);
        const np = nowPlayingByTab.get(tid) || null;
        return (map ? Array.from(map.values()) : []).filter((c) => c.kind !== 'image')
          .map((c) => ({ kind: c.kind, size: c.size || 0, nowPlaying: Boolean(c.nowPlaying), learned: (typeof watchEngineTabs !== 'undefined' ? watchEngineTabs.get(tid) : null) || null, np: Boolean(np) }));
      }, mseTab);
      if (mseCards.some((c) => c.kind === 'mse')) break;
    }
    report.checks.mse = mseCards;
    assert.ok(mseCards.some((c) => c.kind === 'mse'), `MSE-only player must still get its recorder card (got ${JSON.stringify(mseCards)})`);
    await mse.close();

    // ---- v2.7 (c) YouTube-parity on ANY site: separate audio renditions + subtitles in the master.
    const ml = await env.browser.newPage();
    await ml.setViewport({ width: 1100, height: 800 });
    const mlUrl = `https://${UNKNOWN_HOST}/generic/ml-player`;
    await ml.goto(mlUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const mlTab = await getTabIdByUrl(env.sw, mlUrl);
    let mlCard = null;
    for (let i = 0; i < 30; i += 1) {
      await sleep(500);
      mlCard = await env.sw.evaluate((tid) => {
        const map = capturedByTab.get(tid);
        const c = map ? Array.from(map.values()).find((x) => x.isTubeWatch) : null;
        return c ? { url: c.url, heights: (c.variants || []).map((v) => v.height), audio: (c.hlsAudioTracks || []).map((a) => a.lang),
          subs: (c.hlsSubtitles || []).map((t) => t.lang) } : null;
      }, mlTab);
      if (mlCard && mlCard.heights.length >= 2 && mlCard.audio.length >= 2) break;
    }
    report.checks.multiLang = mlCard;
    assert.ok(mlCard && mlCard.heights.includes(720) && mlCard.heights.includes(360), `ladder from master (got ${JSON.stringify(mlCard)})`);
    assert.deepEqual(mlCard.audio.slice().sort(), ['en', 'tr'], 'card must list the audio renditions');
    assert.deepEqual(mlCard.subs, ['tr'], 'card must list the subtitle renditions');
    const mlPopup = await openPopupForTab(env.browser, env.extId, mlTab);
    await sleep(1200);
    const mlUi = await mlPopup.evaluate(() => {
      const c = document.querySelector('.card');
      return {
        audio: c ? Array.from(c.querySelectorAll('.js-audiolang option')).map((o) => o.value) : [],
        subs: c ? Array.from(c.querySelectorAll('.js-sublang option')).map((o) => o.value) : [],
        subBtns: c ? c.querySelectorAll('.js-dl-sub').length : 0
      };
    });
    report.checks.multiLangUi = mlUi;
    assert.ok(mlUi.audio.includes('en') && mlUi.audio.includes('tr'), `popup must offer the audio tracks (got ${mlUi.audio})`);
    assert.ok(mlUi.subs.includes('tr') && mlUi.subBtns === 2, `popup must offer SRT/VTT subtitles (got ${JSON.stringify(mlUi)})`);
    // Pick English + 360p and download: the file must carry BOTH video and the chosen audio.
    const before = listFilesRecursive(env.downloadDir);
    await mlPopup.evaluate(() => {
      const c = document.querySelector('.card');
      const a = c.querySelector('.js-audiolang'); a.value = 'en'; a.dispatchEvent(new Event('change', { bubbles: true }));
      const v = c.querySelector('.js-variant');
      const idx = Array.from(v.options).findIndex((o) => /360/.test(o.textContent));
      v.value = String(idx); v.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await mlPopup.click('.card .js-dl');
    const file = await waitForDownloadedFile(env.downloadDir, before, 60000).catch(() => null);
    report.checks.multiLangFile = file ? path.basename(file) : null;
    assert.ok(file, 'the multi-language download must finish');
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file], { encoding: 'utf8' }));
    const streams = probe.streams.map((st) => ({ type: st.codec_type, h: st.height || 0 }));
    report.checks.multiLangStreams = streams;
    assert.ok(streams.some((st) => st.type === 'video' && st.h === 360), `file must hold the chosen 360p video (got ${JSON.stringify(streams)})`);
    assert.ok(streams.some((st) => st.type === 'audio'), `file must hold the separate audio rendition (got ${JSON.stringify(streams)})`);
    // The English track is the 880 Hz tone (Turkish is 440 Hz).
    const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-t', '1', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { maxBuffer: 1 << 24 });
    let zc = 0; for (let i = 2; i < pcm.length; i += 2) { if ((pcm.readInt16LE(i - 2) < 0) !== (pcm.readInt16LE(i) < 0)) zc += 1; }
    const freq = zc / 2;
    report.checks.multiLangFreq = freq;
    assert.ok(freq > 700, `the chosen English audio (880 Hz) must be muxed, not the default (got ~${freq} Hz)`);
    // SRT from the master's WebVTT rendition (playlist of pieces → one converted file).
    await mlPopup.bringToFront();
    await mlPopup.evaluate(() => { document.querySelector('.tab-btn[data-tab="media"]')?.click(); });
    await sleep(600);
    const beforeSub = listFilesRecursive(env.downloadDir);
    await mlPopup.click('.card .js-dl-sub[data-fmt="srt"]');
    const subFile = await waitForDownloadedFile(env.downloadDir, beforeSub, 30000).catch(() => null);
    assert.ok(subFile, 'the SRT subtitle must download');
    report.checks.subJob = await env.sw.evaluate(async () => {
      const st = await chrome.storage.session.get(null);
      const k = Object.keys(st).find((x) => /job/i.test(x));
      return (st[k] || []).map((j) => ({ kind: j.kind, url: j.url, container: j.container, target: j.target, status: j.status, error: j.error }));
    });
    const srt = fs.readFileSync(subFile, 'utf8');
    report.checks.srt = srt.slice(0, 120);
    assert.ok(/Merhaba dünya/.test(srt) && /00:00:00,000 --> 00:00:03,000/.test(srt), `SRT must hold the converted cues (got ${JSON.stringify(srt.slice(0, 80))}; jobs ${JSON.stringify(report.checks.subJob)})`);
    await mlPopup.close();
    await ml.close();

    report.ok = true;
    return report;
  } finally {
    await env.close().catch(() => {});
    await live.close().catch(() => {});
    await fixture.close().catch(() => {});
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runGenericWatchStage().then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(0); })
    .catch((e) => { console.error(e && e.stack || e); process.exit(1); });
}
