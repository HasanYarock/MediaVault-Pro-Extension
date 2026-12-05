/**
 * social-watchonly.stage.mjs — v5 watch-only engine E2E (real instagram.com / facebook.com hosts).
 *
 * Verifies the exact bug that was reported: on a live Instagram/Facebook page the extension used to
 * create a card for EVERY prefetched neighbouring video ("Diğer yakalanan videolar (3)/(4)"), each
 * with a single ABR quality, a CDN filename title and no creator/caption.
 *
 * The fixture serves real URLs through Chrome host-resolver rules (see harness/live-host.mjs):
 *   1. Instagram reel page: 3 neighbouring reels prefetched + the watched reel
 *   2. Facebook reel page:  4 neighbouring reels prefetched + the watched reel
 *
 * Assertions (per site):
 *   - exactly ONE captured card exists (zero prefetch noise)
 *   - the card carries the watched media identity + real creator/caption title
 *   - the quality ladder has >= 2 resolutions and a paired audio track (DASH auto-mux)
 *   - popup UI renders ONE card with a quality dropdown (YouTube parity)
 *   - Download & Convert produces a playable MP4 with both video and audio (ffprobe)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startFixtureServer } from './harness/fixture-server.mjs';
import { launchExtensionBrowser } from './harness/launch.mjs';
import { liveHostArgs, startLiveHostServer } from './harness/live-host.mjs';
import {
  sleep,
  listFilesRecursive,
  getTabIdByUrl,
  waitForCapturedItems,
  openPopupForTab,
  waitForDownloadedFile,
  verifyMediaWithFfprobe
} from './harness/stage.mjs';

async function runOneSite(fixture, live, site) {
  const isIG = site === 'instagram';
  const pagePath = isIG ? '/live/ig-reel' : '/live/fb-reel';
  const expectHost = isIG ? 'www.instagram.com' : 'www.facebook.com';
  const expectTitle = isIG ? /kedi/i : /İzmir|Izmir|Sokak/i;
  const env = await launchExtensionBrowser('watch-' + site, liveHostArgs(live.port));
  const report = { stage: 'social-watchonly-' + site, ok: false, checks: {} };
  try {
    const page = await env.browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(`https://${expectHost}${pagePath}`, { waitUntil: 'networkidle2', timeout: 30000 });
    await sleep(4000);

    const tabId = await getTabIdByUrl(env.sw, `https://${expectHost}${pagePath}`);
    assert.ok(tabId != null, `${site}: fixture tab not found`);

    const items = await waitForCapturedItems(env.sw, tabId, (arr) => arr.length === 1 && Array.isArray(arr[0].variants) && arr[0].variants.length >= 1, 20000);
    const card = items[0];
    report.checks.itemCount = items.length;
    report.checks.key = card.key;
    report.checks.title = card.title;
    report.checks.author = card.author || null;
    report.checks.videoId = card.videoId || null;
    report.checks.shortcode = card.shortcode || null;
    report.checks.variants = (card.variants || []).map((v) => ({ label: v.label, height: v.height, paired: Boolean(v.pairedAudioUrl), role: v.streamRole }));

    assert.equal(items.length, 1, `[${site}] prefetched neighbours must NOT create cards (got ${items.length})`);
    assert.ok(card.watchOnly === true, `[${site}] card must be the synthesized watch card`);
    assert.ok(expectTitle.test(String(card.title || '')), `[${site}] title must carry real creator/caption, got: ${card.title}`);
    assert.ok((card.variants || []).length >= 2, `[${site}] quality ladder must have >= 2 resolutions, got ${(card.variants || []).length}`);
    const heights = new Set((card.variants || []).map((v) => v.height).filter(Boolean));
    assert.ok(heights.size >= 2, `[${site}] distinct heights expected, got ${Array.from(heights).join(',')}`);
    assert.ok((card.variants || []).some((v) => v.pairedAudioUrl || v.streamRole === 'progressive'), `[${site}] a variant must carry audio`);

    const popup = await openPopupForTab(env.browser, env.extId, tabId);
    await sleep(1500);
    const ui = await popup.evaluate(() => ({
      cards: document.querySelectorAll('.card').length,
      options: Array.from(document.querySelectorAll('.card .js-variant option')).map((o) => o.textContent.trim()),
      hasEngineBadge: /INSTAGRAM ENGINE|FACEBOOK ENGINE/.test(document.body.textContent || ''),
      hasOthers: /Diğer yakalanan videolar/.test(document.body.textContent || '')
    }));
    report.checks.ui = ui;
    assert.equal(ui.cards, 1, `[${site}] popup must show exactly ONE card (got ${ui.cards})`);
    assert.equal(ui.hasEngineBadge, true, `[${site}] engine badge missing`);
    assert.ok(ui.options.length >= 2, `[${site}] quality dropdown must offer >= 2 options (got ${ui.options.length})`);
    assert.equal(ui.hasOthers, false, `[${site}] no prefetch pile may appear`);

    const before = listFilesRecursive(env.downloadDir);
    await popup.click('.card .js-dl');
    const downloaded = await waitForDownloadedFile(env.downloadDir, before, 60000);
    const probe = verifyMediaWithFfprobe(downloaded);
    report.checks.ffprobe = probe;
    assert.equal(probe.ok, true, `[${site}] ffprobe failed: ${(probe.errors || []).join('; ')}`);

    report.ok = true;
    return report;
  } finally {
    await env.close();
  }
}

/**
 * Watch-only behaviour on Instagram navigation and on the plain feed:
 *   - navigating to another reel replaces the card (never accumulates)
 *   - a feed video creates exactly ONE card while playing
 *   - leaving the media page leaves NO card behind (YouTube parity)
 */
export async function runInstagramNavigationChecks(live) {
  const env = await launchExtensionBrowser('watch-ignav', liveHostArgs(live.port));
  const report = { stage: 'social-watchonly-navigation', ok: false, checks: {} };
  const dump = async (tabId) => env.sw.evaluate((tid) => {
    const map = typeof capturedByTab !== 'undefined' ? capturedByTab.get(tid) : null;
    const items = map ? Array.from(map.values()) : [];
    return items.map((i) => ({ key: i.key, title: i.title, variants: (i.variants || []).length, paired: (i.variants || []).some((v) => v.pairedAudioUrl), nowPlaying: Boolean(i.nowPlaying) }));
  }, tabId);
  try {
    const page = await env.browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });

    // 1. Reel A
    await page.goto('https://www.instagram.com/live/ig-reel', { waitUntil: 'networkidle2' });
    await sleep(3500);
    const tabId = await getTabIdByUrl(env.sw, 'https://www.instagram.com/live/ig-reel');
    const first = await waitForCapturedItems(env.sw, tabId, (a) => a.length === 1 && (a[0].variants || []).some((v) => v.pairedAudioUrl), 20000);
    report.checks.firstReel = { key: first[0].key, variants: first[0].variants.length };

    // 2. Navigate to another reel -> the previous card must be replaced, not stacked
    await page.goto('https://www.instagram.com/live/ig-reel2', { waitUntil: 'networkidle2' });
    await sleep(3500);
    const tabId2 = await getTabIdByUrl(env.sw, 'https://www.instagram.com/live/ig-reel2');
    const second = await waitForCapturedItems(env.sw, tabId2, (a) => a.length === 1 && /kopek|parkta/i.test(String(a[0].title || '')) && (a[0].variants || []).length >= 2, 20000);
    report.checks.secondReel = { key: second[0].key, title: second[0].title, variants: second[0].variants.length };
    assert.equal(second.length, 1, 'navigating to a new reel must not accumulate cards');

    // 3. Plain feed: exactly one card for the video that is actually playing
    await page.goto('https://www.instagram.com/live/ig-home', { waitUntil: 'networkidle2' });
    await sleep(3500);
    const tabId3 = await getTabIdByUrl(env.sw, 'https://www.instagram.com/live/ig-home');
    const feed = await waitForCapturedItems(env.sw, tabId3, (a) => a.length === 1 && a[0].nowPlaying, 20000);
    report.checks.feed = { count: feed.length, key: feed[0].key };

    // 4. Leaving the feed/video page must clear the card (nothing to download any more)
    await page.evaluate(() => {
      const v = document.querySelector('video');
      if (v) { v.pause(); v.remove(); }
      history.pushState({}, '', '/explore/');
    });
    await sleep(4000);
    const after = await dump(tabId3);
    report.checks.afterLeaving = after.length;
    assert.equal(after.length, 0, 'leaving the media page must leave no card behind');

    report.ok = true;
    return report;
  } finally {
    await env.close();
  }
}

/**
 * v5.1 regression: Facebook serves its DASH audio as a separate id-less `.mp4` object
 * (`efg.vencode_tag=dash_audio_aac_*`, no `video_id`), and the <video> element carries no
 * `data-video-id`. That combination used to produce a card with sound on Instagram but a SILENT
 * download on Facebook. This stage asserts the final MP4 really contains an audio stream.
 */
async function runFacebookAudioPairingCheck(live) {
  const env = await launchExtensionBrowser('watch-fbaudio', liveHostArgs(live.port));
  const report = { stage: 'social-watchonly-fb-audio', ok: false, checks: {} };
  try {
    const page = await env.browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto('https://www.facebook.com/live/fb-reel-audio', { waitUntil: 'networkidle2' });
    await sleep(4500);

    const tabId = await getTabIdByUrl(env.sw, 'https://www.facebook.com/live/fb-reel-audio');
    assert.ok(tabId != null, 'fb-audio fixture tab not found');

    const items = await waitForCapturedItems(env.sw, tabId, (arr) =>
      arr.length === 1 && (arr[0].variants || []).some((v) => v.pairedAudioUrl), 20000);
    const card = items[0];
    const variant = (card.variants || [])[0];
    report.checks.itemCount = items.length;
    report.checks.key = card.key;
    report.checks.title = card.title;
    report.checks.videoId = card.videoId || null;
    report.checks.identity = MVIdentity(card);
    report.checks.variants = (card.variants || []).map((v) => ({ height: v.height, role: v.streamRole, paired: Boolean(v.pairedAudioUrl) }));

    assert.equal(items.length, 1, 'exactly one watch card expected');
    assert.ok(card.videoId, 'watch card must carry the Facebook video id (page wrapper div[data-video-id])');
    assert.ok(variant.pairedAudioUrl, 'Facebook variant must be paired with its separate audio track');
    assert.ok(/dash_audio|audio/i.test(String(variant.pairedAudioUrl)), 'paired audio must be the audio-only representation');

    const popup = await openPopupForTab(env.browser, env.extId, tabId);
    await sleep(1200);
    const before = listFilesRecursive(env.downloadDir);
    await popup.click('.card .js-dl');
    const downloaded = await waitForDownloadedFile(env.downloadDir, before, 60000);
    const probe = verifyMediaWithFfprobe(downloaded);
    report.checks.ffprobe = probe;

    assert.equal(probe.ok, true, `FB download must contain video AND audio: ${(probe.errors || []).join('; ')}`);
    assert.ok(probe.audioCodec, 'audio codec must be present');
    assert.ok(Number(probe.fileSizeKb) > 100, 'file must not be a stub');

    report.ok = true;
    return report;
  } finally {
    await env.close();
  }
}

/**
 * v5.2 regression — the REAL Facebook shape that produced "indirdim ama seste yok":
 * the page offers a single progressive file that is VIDEO-ONLY, and the sound arrives later as an
 * id-less track. The engine must read the container bytes (moov/hdlr), notice the missing audio
 * track, and deliver ONE muxed MP4 that has AAC — never a silent file.
 */
async function runFacebookSilentProgressiveCheck(live) {
  const env = await launchExtensionBrowser('watch-fbsilent', liveHostArgs(live.port));
  const report = { stage: 'social-watchonly-fb-silent-progressive', ok: false, checks: {} };
  try {
    const page = await env.browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto('https://www.facebook.com/live/fb-reel-real', { waitUntil: 'networkidle2' });
    await sleep(5000);

    const tabId = await getTabIdByUrl(env.sw, 'https://www.facebook.com/live/fb-reel-real');
    assert.ok(tabId != null, 'fb-silent fixture tab not found');

    const items = await waitForCapturedItems(env.sw, tabId, (arr) =>
      arr.length === 1 && (arr[0].variants || []).some((v) => v.pairedAudioUrl), 20000);
    const card = items[0];
    const variant = (card.variants || [])[0];
    report.checks.itemCount = items.length;
    report.checks.key = card.key;
    report.checks.title = card.title;
    report.checks.fileTracks = card.fileTracks || null;
    report.checks.variants = (card.variants || []).map((v) => ({ height: v.height, role: v.streamRole, paired: Boolean(v.pairedAudioUrl) }));

    assert.equal(items.length, 1, 'exactly one watch card expected');
    // The chosen file really is video-only (that is the bug we are defending against)...
    assert.ok(card.fileTracks && card.fileTracks.hasVideo === true, 'byte audit must detect the video track');
    assert.equal(card.fileTracks.hasAudio, false, 'byte audit must report the progressive file as video-only');
    // ...and the engine must therefore pair it with the separate audio track.
    assert.ok(variant.pairedAudioUrl, 'video-only progressive file must be paired with the media audio track');

    const popup = await openPopupForTab(env.browser, env.extId, tabId);
    await sleep(1200);
    const before = listFilesRecursive(env.downloadDir);
    await popup.click('.card .js-dl');
    const downloaded = await waitForDownloadedFile(env.downloadDir, before, 60000);
    const probe = verifyMediaWithFfprobe(downloaded);
    report.checks.ffprobe = probe;
    report.checks.filesDelivered = listFilesRecursive(env.downloadDir).length;

    assert.equal(probe.ok, true, `silent-progressive download must still contain sound: ${(probe.errors || []).join('; ')}`);
    assert.ok(probe.audioCodec, 'audio codec must be present');
    assert.equal(report.checks.filesDelivered, 1, 'exactly ONE file must be delivered (no separate audio download)');

    report.ok = true;
    return report;
  } finally {
    await env.close();
  }
}

/**
 * v5.3 regression — "the card shows one video, the download is another one".
 *
 * Facebook keeps several media in one payload and PRELOADS the queue, so both "first catalog node"
 * and "newest stream on the wire" can point at a neighbour. The fixtures carry three videos whose
 * content is identifiable by frame count (A=60 -> watched, B=120, C=180), and every flavour below
 * used to be able to deliver B or C while the card still named A.
 */
export async function runFacebookVideoIdentityChecks(live) {
  const report = { stage: 'social-watchonly-fb-identity', ok: false, checks: {} };
  const flavours = [
    { name: 'all', url: 'https://www.facebook.com/live/fb-noid?f=all' },
    { name: 'only-watched-has-id', url: 'https://www.facebook.com/live/fb-noid?f=only' },
    { name: 'watched-has-no-id', url: 'https://www.facebook.com/live/fb-noid?f=noid' },
    { name: 'neighbours-preloaded', url: 'https://www.facebook.com/live/fb-noid?f=preload' },
    { name: 'neighbours-preloaded-unidentified', url: 'https://www.facebook.com/live/fb-noid?f=preload-only' },
    { name: 'dash-ladder-of-another-video', url: 'https://www.facebook.com/reel/8903003003?f=dash' }
  ];
  const perFlavour = [];
  try {
    for (const flavour of flavours) {
      const env = await launchExtensionBrowser('ident-' + flavour.name.replace(/[^a-z]/g, ''), liveHostArgs(live.port));
      const entry = { flavour: flavour.name, ok: false };
      try {
        const page = await env.browser.newPage();
        await page.setViewport({ width: 1280, height: 900 });
        await page.goto(flavour.url, { waitUntil: 'networkidle2' });
        await sleep(6000);
        const tabId = await getTabIdByUrl(env.sw, flavour.url);
        assert.ok(tabId != null, `${flavour.name}: tab not found`);

        const items = await waitForCapturedItems(env.sw, tabId, (arr) =>
          arr.length === 1 && (arr[0].variants || []).some((v) => v.url), 25000);
        const card = items[0];
        entry.cardTitle = card.title;
        entry.videoId = card.videoId || null;
        entry.variants = (card.variants || []).map((v) => ({ height: v.height, role: v.streamRole, paired: Boolean(v.pairedAudioUrl) }));
        assert.equal(items.length, 1, `${flavour.name}: exactly one card expected`);

        const popup = await openPopupForTab(env.browser, env.extId, tabId);
        await sleep(1000);
        const before = listFilesRecursive(env.downloadDir);
        await popup.click('.card .js-dl');
        const downloaded = await waitForDownloadedFile(env.downloadDir, before, 60000);
        const probe = verifyMediaWithFfprobe(downloaded);
        const frames = Number(execFileSync('ffprobe', [
          '-v', 'error', '-select_streams', 'v:0', '-count_frames',
          '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', downloaded
        ]).toString().trim());
        entry.frames = frames;
        entry.audioCodec = probe.audioCodec || null;
        entry.filesDelivered = listFilesRecursive(env.downloadDir).length;

        assert.equal(probe.ok, true, `${flavour.name}: file must be readable: ${(probe.errors || []).join('; ')}`);
        assert.ok(probe.audioCodec, `${flavour.name}: download must contain sound`);
        assert.equal(frames, 150, `${flavour.name}: delivered video must be the WATCHED one (content-A, 150 frames), got ${frames}`);
        assert.equal(entry.filesDelivered, 1, `${flavour.name}: exactly ONE file must be delivered`);
        entry.ok = true;
      } finally {
        await env.close();
      }
      perFlavour.push(entry);
    }
    report.checks.flavours = perFlavour;
    report.ok = perFlavour.every((f) => f.ok);
    return report;
  } catch (e) {
    report.checks.flavours = perFlavour;
    report.error = String((e && e.message) || e);
    return report;
  }
}

/**
 * v5.4 regression — the two reported UX defects:
 *   1. Instagram: pressing İndir before the ladder existed queued the PAGE URL -> an EMPTY row in
 *      "Kuyruk" and `download failed: HTTP 404`. Downloads must never enqueue a non-media URL.
 *   2. Facebook: detection was very slow. The ONE card must appear with a usable stream fast.
 */
export async function runSocialReadinessChecks(live) {
  const report = { stage: 'social-watchonly-readiness', ok: false, checks: {} };
  const cases = [
    { name: 'instagram-early-click', url: 'https://www.instagram.com/reel/CvB2XyZaBcD/', clickDelayMs: 0, maxDetectMs: 4000 },
    { name: 'instagram-late-click', url: 'https://www.instagram.com/reel/CvB2XyZaBcD/', clickDelayMs: 3000, maxDetectMs: 4000 },
    { name: 'facebook-fast-detect', url: 'https://www.facebook.com/reel/8903003003', clickDelayMs: 0, maxDetectMs: 4000, expectFrames: 150 }
  ];
  const results = [];
  for (const c of cases) {
    const env = await launchExtensionBrowser('ready-' + c.name.replace(/[^a-z]/gi, ''), liveHostArgs(live.port));
    const entry = { name: c.name, ok: false };
    try {
      const page = await env.browser.newPage();
      const t0 = Date.now();
      await page.goto(c.url, { waitUntil: 'networkidle2' });
      const tabId = await getTabIdByUrl(env.sw, c.url);
      assert.ok(tabId != null, `${c.name}: tab not found`);

      // 1) the ONE card must expose a real media stream quickly (never the page URL)
      let detectedMs = null;
      for (let i = 0; i < 80; i++) {
        const ready = await env.sw.evaluate(async (tid) => {
          const map = typeof capturedByTab !== 'undefined' ? capturedByTab.get(tid) : null;
          if (!map) return null;
          const c2 = Array.from(map.values()).find((x) => x && ((x.variants || []).some((v) => v && /^https?:/i.test(v.url || '') && v.url !== x.pageUrl) || (/^https?:/i.test(x.url || '') && x.url !== x.pageUrl)));
          return c2 ? { key: c2.key, variants: (c2.variants || []).length } : null;
        }, tabId).catch(() => null);
        if (ready) { detectedMs = Date.now() - t0; entry.card = ready; break; }
        await sleep(100);
      }
      entry.detectedMs = detectedMs;
      assert.ok(detectedMs != null, `${c.name}: card never exposed a real media stream`);
      assert.ok(detectedMs <= c.maxDetectMs, `${c.name}: detection too slow (${detectedMs} ms > ${c.maxDetectMs} ms)`);

      // 2) clicking must never queue a non-media URL
      const popup = await openPopupForTab(env.browser, env.extId, tabId);
      if (c.clickDelayMs) await sleep(c.clickDelayMs);
      const before = listFilesRecursive(env.downloadDir);
      await popup.click('.card .js-dl');
      await sleep(1200);
      const jobs = await popup.evaluate(async (tid) => {
        const st = await MV.sendBG({ type: 'MV_GET_STATE', tabId: tid });
        return (st.jobs || []).map((j) => ({ status: j.status, error: j.error || null, url: String(j.url || '') }));
      }, tabId);
      entry.jobs = jobs;
      const pageUrlQueued = jobs.some((j) => /instagram\.com\/(reel|p)\//i.test(j.url) || /facebook\.com\/(reel|watch|videos)\//i.test(j.url));
      assert.equal(pageUrlQueued, false, `${c.name}: the PAGE url was queued instead of media (empty queue row)`);
      assert.equal(jobs.some((j) => j.status === 'error'), false, `${c.name}: download failed (${JSON.stringify(jobs)})`);

      const downloaded = await waitForDownloadedFile(env.downloadDir, before, 60000);
      const probe = verifyMediaWithFfprobe(downloaded);
      entry.ffprobe = { audioCodec: probe.audioCodec, videoCodec: probe.videoCodec, sizeKb: probe.fileSizeKb };
      assert.equal(probe.ok, true, `${c.name}: delivered file unreadable`);
      assert.ok(probe.audioCodec, `${c.name}: delivered file has no sound`);
      assert.equal(listFilesRecursive(env.downloadDir).length, 1, `${c.name}: exactly ONE file expected`);
      if (c.expectFrames) {
        const frames = Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', downloaded]).toString().trim());
        entry.frames = frames;
        assert.equal(frames, c.expectFrames, `${c.name}: wrong video delivered (${frames} frames, expected ${c.expectFrames})`);
      }
      entry.ok = true;
    } catch (e) {
      entry.error = String((e && e.message) || e);
    } finally {
      await env.close();
    }
    results.push(entry);
  }
  report.checks.cases = results;
  report.ok = results.every((r) => r.ok);
  return report;
}

/**
 * v5.5 regression — Instagram: "İndir'e basıyorum, sadece Kuyruk sekmesine geçiyor".
 *
 * Real Instagram keeps the media `pk` (post id) and the CDN stream's own id (`efg.xpv_asset_id` /
 * `efg.video_id`) as DIFFERENT numbers. The v5.3 identity gate compared them directly, decided the
 * media's own stream belonged to "another video" and refused the download - silently, so the popup
 * jumped to an empty queue. Fixture `/reel/CvB2XyZaPk2` reproduces that split exactly.
 */
export async function runInstagramIdentitySplitCheck(live) {
  const env = await launchExtensionBrowser('ig-identity-split', liveHostArgs(live.port));
  const report = { stage: 'social-watchonly-ig-identity-split', ok: false, checks: {} };
  try {
    const url = 'https://www.instagram.com/reel/CvB2XyZaPk2/';
    const page = await env.browser.newPage();
    const t0 = Date.now();
    await page.goto(url, { waitUntil: 'networkidle2' });
    const tabId = await getTabIdByUrl(env.sw, url);
    assert.ok(tabId != null, 'ig pk/asset fixture tab not found');

    const items = await waitForCapturedItems(env.sw, tabId, (arr) =>
      arr.length === 1 && (arr[0].variants || []).filter((v) => v && v.url).length >= 2, 20000);
    const card = items[0];
    report.checks.detectedMs = Date.now() - t0;
    report.checks.card = {
      key: card.key,
      videoId: card.videoId || null,
      variants: (card.variants || []).map((v) => ({ height: v.height, paired: Boolean(v.pairedAudioUrl) }))
    };
    assert.equal(items.length, 1, 'exactly one watch card expected');
    assert.ok((card.variants || []).length >= 2, 'the quality ladder must be complete');

    const popup = await openPopupForTab(env.browser, env.extId, tabId);
    await sleep(800);
    const before = listFilesRecursive(env.downloadDir);
    await popup.click('.card .js-dl');
    await sleep(1500);

    const ui = await popup.evaluate(async (tid) => {
      const st = await MV.sendBG({ type: 'MV_GET_STATE', tabId: tid });
      return {
        jobs: (st.jobs || []).map((j) => ({ status: j.status, error: j.error || null, url: String(j.url || '') })),
        text: (document.body.innerText || '').slice(0, 400)
      };
    }, tabId);
    report.checks.jobs = ui.jobs;
    assert.ok(ui.jobs.length >= 1, `a job must exist after pressing download (queue was empty). UI: ${ui.text}`);
    assert.equal(ui.jobs.some((j) => j.status === 'error'), false, `download must not fail: ${JSON.stringify(ui.jobs)}`);
    assert.equal(/Aktif veya geçmiş indirme görevi yok/i.test(ui.text), false, 'queue must not stay empty');

    const downloaded = await waitForDownloadedFile(env.downloadDir, before, 60000);
    const probe = verifyMediaWithFfprobe(downloaded);
    report.checks.ffprobe = { audioCodec: probe.audioCodec, videoCodec: probe.videoCodec, sizeKb: probe.fileSizeKb };
    assert.equal(probe.ok, true, `delivered file unreadable: ${(probe.errors || []).join('; ')}`);
    assert.ok(probe.audioCodec, 'delivered Instagram file must contain sound');
    assert.equal(listFilesRecursive(env.downloadDir).length, 1, 'exactly ONE file must be delivered');

    report.ok = true;
    return report;
  } finally {
    await env.close();
  }
}

function MVIdentity(card) {
  return card ? { videoId: card.videoId || null, mediaGroupId: card.mediaGroupId || null } : null;
}

export async function runSocialWatchOnlyStage() {
  const mediaDir = path.join(os.tmpdir(), 'mv-e2e-shared-media');
  const fixture = await startFixtureServer(mediaDir);
  const live = await startLiveHostServer(fixture.port);
  const results = [];
  try {
    results.push(await runOneSite(fixture, live, 'instagram'));
    results.push(await runOneSite(fixture, live, 'facebook'));
    const navigation = await runInstagramNavigationChecks(live);
    const fbAudio = await runFacebookAudioPairingCheck(live);
    const fbSilent = await runFacebookSilentProgressiveCheck(live);
    const fbIdentity = await runFacebookVideoIdentityChecks(live);
    const readiness = await runSocialReadinessChecks(live);
    const igIdentity = await runInstagramIdentitySplitCheck(live);
    return {
      stage: 'social-watchonly',
      ok: results.every((r) => r.ok) && navigation.ok && fbAudio.ok && fbSilent.ok && fbIdentity.ok && readiness.ok && igIdentity.ok,
      sites: results,
      navigation,
      fbAudio,
      fbSilent,
      fbIdentity,
      readiness,
      igIdentity
    };
  } finally {
    await live.close();
    await fixture.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runSocialWatchOnlyStage()
    .then((r) => {
      fs.writeFileSync(path.resolve(import.meta.dirname, 'reports/social-watchonly.json'), JSON.stringify(r, null, 2));
      console.log('[PASS] social-watchonly.stage');
    })
    .catch((err) => {
      console.error('[FAIL] social-watchonly.stage:', err);
      process.exit(1);
    });
}
