/**
 * facebook.stage.mjs — Headless Chromium + Puppeteer E2E test for Facebook Reel fixture:
 *   1. Open /facebook/reel (separate 720p+480p video_only + audio sharing efg.video_id)
 *   2. Wait 3s for sniffer + aggregator + CDM_GET_META enrichment
 *   3. Open MediaVault Popup UI -> verify 1 grouped card, "Video (Sesli)" label, non-empty thumbnail
 *   4. Click Download -> auto-mux in untouched offscreen engine -> save MP4
 *   5. Run ffprobe -> verify video+audio, h264/vp9 + aac/opus, |v.dur - a.dur| < 0.5s, size > 100 KB
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFixtureServer } from './harness/fixture-server.mjs';
import { launchExtensionBrowser } from './harness/launch.mjs';
import {
  sleep,
  listFilesRecursive,
  getTabIdByUrl,
  waitForCapturedItems,
  openPopupForTab,
  waitForDownloadedFile,
  verifyMediaWithFfprobe
} from './harness/stage.mjs';

export async function runFacebookStage() {
  const mediaDir = path.join(os.tmpdir(), 'mv-e2e-shared-media');
  const fixture = await startFixtureServer(mediaDir);
  const env = await launchExtensionBrowser('fb');
  const report = { stage: 'facebook', ok: false, checks: {} };

  try {
    const page = await env.browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.goto(`${fixture.baseUrl}/facebook/reel`, { waitUntil: 'networkidle2' });

    // Wait 3s per spec
    await sleep(3000);

    const tabId = await getTabIdByUrl(env.sw, `${fixture.baseUrl}/facebook/reel`);
    assert.ok(tabId != null, 'Could not locate FB fixture tabId');

    const items = await waitForCapturedItems(env.sw, tabId, (arr) =>
      arr.length === 1 && arr[0].hasPairedAudio && Array.isArray(arr[0].variants) && arr[0].variants.length >= 2
    );

    const card = items[0];
    report.checks.groupedCardCount = items.length;
    report.checks.videoId = card.videoId;
    report.checks.variantCount = card.variants.length;
    report.checks.variantLabels = card.variants.map((v) => v.label);
    report.checks.hasPairedAudio = card.hasPairedAudio;
    report.checks.thumbnailCandidates = card.thumbnailCandidates || [];

    assert.equal(items.length, 1, 'FB reel must aggregate into 1 MediaItem');
    assert.equal(card.videoId, '9001001001');
    assert.equal(card.hasPairedAudio, true, 'FB video_only must auto-pair with audio');
    assert.ok(card.variants.some((v) => /Video \(Sesli\)/.test(v.label)), 'Variant label must contain "Video (Sesli)"');

    // Open real Popup UI & verify UI rendering + thumbnail
    const popup = await openPopupForTab(env.browser, env.extId, tabId);
    await sleep(800);

    const uiInfo = await popup.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('.card'));
      const firstCard = cards[0];
      const img = firstCard ? firstCard.querySelector('img.js-card-thumb') : null;
      const thumbWrap = firstCard ? firstCard.querySelector('.card-thumb-wrap') : null;
      const opts = firstCard ? Array.from(firstCard.querySelectorAll('.js-variant option')).map((o) => o.textContent.trim()) : [];
      return {
        cardCount: cards.length,
        hasVideoSesliBadgeOrOption: firstCard ? /VIDEO \(SESLİ\)|Video \(Sesli\)/i.test(firstCard.textContent || '') : false,
        variantOptions: opts,
        thumbState: thumbWrap ? thumbWrap.dataset.thumbState : null,
        imgNaturalWidth: img ? img.naturalWidth : 0,
        imgNaturalHeight: img ? img.naturalHeight : 0,
        imgSrc: img ? img.src : null
      };
    });
    report.checks.ui = uiInfo;
    assert.equal(uiInfo.cardCount, 1, 'Popup UI must show 1 card for FB reel');
    assert.equal(uiInfo.hasVideoSesliBadgeOrOption, true, 'Popup UI must show Video (Sesli)');
    assert.ok(uiInfo.imgNaturalWidth > 0 && uiInfo.imgNaturalHeight > 0, `FB thumbnail must render non-empty (got ${uiInfo.imgNaturalWidth}x${uiInfo.imgNaturalHeight})`);

    // Click Download button in Popup UI & wait for auto-muxed MP4
    const beforeFiles = listFilesRecursive(env.downloadDir);
    await popup.click('.card .js-dl');
    const downloadedPath = await waitForDownloadedFile(env.downloadDir, beforeFiles, 45000);
    const probe = verifyMediaWithFfprobe(downloadedPath);
    report.checks.ffprobe = probe;

    assert.equal(probe.ok, true, `ffprobe verification failed: ${probe.errors.join('; ')}`);
    report.ok = true;
    return report;
  } finally {
    await env.close();
    await fixture.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runFacebookStage()
    .then((r) => {
      fs.writeFileSync(path.resolve(import.meta.dirname, 'reports/facebook.json'), JSON.stringify(r, null, 2));
      console.log('[PASS] facebook.stage:', JSON.stringify(r.checks.ffprobe));
    })
    .catch((err) => {
      console.error('[FAIL] facebook.stage:', err);
      process.exit(1);
    });
}
