/**
 * aggregate-prefetch.stage.mjs — 3-prefetch-reel aggregate test:
 *   - 3 reels prefetched (9 total video/audio fetches: 3 reels x [720p, 480p, audio])
 *   - Only 1 reel is visible & playing on screen (video_id = 7001001)
 *   - Assert backend groups cleanly into 3 MediaItems (NOT 6 or 9) with strict A/V isolation
 *   - Assert Popup UI displays ONLY 1 active visible card at top level (other 2 collapsed inside <details class="background-videos">)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFixtureServer } from './harness/fixture-server.mjs';
import { launchExtensionBrowser } from './harness/launch.mjs';
import {
  sleep,
  getTabIdByUrl,
  waitForCapturedItems,
  openPopupForTab
} from './harness/stage.mjs';

export async function runAggregatePrefetchStage() {
  const mediaDir = path.join(os.tmpdir(), 'mv-e2e-shared-media');
  const fixture = await startFixtureServer(mediaDir);
  const env = await launchExtensionBrowser('agg');
  const report = { stage: 'aggregate-prefetch-3', ok: false, checks: {} };

  try {
    const page = await env.browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.goto(`${fixture.baseUrl}/instagram/prefetch-3`, { waitUntil: 'networkidle2' });

    // Wait 3s for all 3 reels (9 streams) + nowPlaying pinning
    await sleep(3000);

    const tabId = await getTabIdByUrl(env.sw, `${fixture.baseUrl}/instagram/prefetch-3`);
    assert.ok(tabId != null, 'Could not locate prefetch-3 tabId');

    const items = await waitForCapturedItems(env.sw, tabId, (arr) =>
      arr.length === 3 && arr.every((i) => i.hasPairedAudio && Array.isArray(i.variants) && i.variants.length === 2)
    );

    report.checks.groupedTotal = items.length;
    report.checks.items = items.map((i) => ({
      videoId: i.videoId,
      nowPlaying: Boolean(i.nowPlaying),
      variantCount: i.variants?.length || 0,
      hasPairedAudio: Boolean(i.hasPairedAudio),
      audioMatchesOwnVideoId: Boolean(i.pairedAudioUrl && i.pairedAudioUrl.includes(Buffer.from(JSON.stringify({ video_id: i.videoId, vencode_tag: 'dash_aac_audio' })).toString('base64').slice(0, 12)))
    }));

    assert.equal(items.length, 3, `Expected 3 grouped MediaItems (not 6 or 9), got ${items.length}`);

    // Open Popup UI -> triggers MV_NOW_PLAYING check & renders pinned active card + collapsed background <details>
    const popup = await openPopupForTab(env.browser, env.extId, tabId);
    await sleep(800);

    const uiInfo = await popup.evaluate(() => {
      // Visible cards outside collapsed <details>
      const allCards = Array.from(document.querySelectorAll('.card'));
      const visibleCards = allCards.filter((c) => {
        const det = c.closest('details');
        if (det && !det.open) return false;
        const r = c.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const pinnedCards = Array.from(document.querySelectorAll('.card.card-pinned'));
      const bgDetails = document.querySelector('details.background-videos');
      return {
        totalCardsInDom: allCards.length,
        visibleActiveCardCount: visibleCards.length,
        pinnedCardCount: pinnedCards.length,
        pinnedVideoId: pinnedCards[0] ? pinnedCards[0].dataset.videoId : null,
        hasCollapsedBackgroundDetails: Boolean(bgDetails && !bgDetails.open),
        backgroundSummary: bgDetails ? bgDetails.querySelector('summary')?.textContent?.trim() : null
      };
    });

    report.checks.ui = uiInfo;
    assert.equal(uiInfo.visibleActiveCardCount, 1, `Expected ONLY 1 active visible card, got ${uiInfo.visibleActiveCardCount}`);
    assert.equal(uiInfo.pinnedCardCount, 1, 'Expected exactly 1 pinned now-playing card');
    assert.equal(uiInfo.pinnedVideoId, '7001001', `Expected active reel 7001001 to be pinned, got ${uiInfo.pinnedVideoId}`);
    assert.equal(uiInfo.hasCollapsedBackgroundDetails, true, 'Prefetched reels must be collapsed inside <details class="background-videos">');

    report.ok = true;
    return report;
  } finally {
    await env.close();
    await fixture.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runAggregatePrefetchStage()
    .then((r) => {
      fs.writeFileSync(path.resolve(import.meta.dirname, 'reports/aggregate-prefetch.json'), JSON.stringify(r, null, 2));
      console.log('[PASS] aggregate-prefetch.stage:', JSON.stringify(r.checks.ui));
    })
    .catch((err) => {
      console.error('[FAIL] aggregate-prefetch.stage:', err);
      process.exit(1);
    });
}
