/**
 * thumbnail.stage.mjs — Thumbnail Candidates (a -> b -> c -> d -> placeholder) verification:
 *   Case 1 (/thumbnail/fallback):
 *     - Candidate a (<video poster>) returns 404
 *     - Candidate b (og:image) returns 200 valid JPEG
 *     - Assert CDM_GET_META enriches candidates and UI falls back from a -> b with naturalWidth > 0
 *   Case 2 (/thumbnail/all-broken):
 *     - Both candidate a & candidate b return 404
 *     - Assert UI falls back to visible non-empty SVG placeholder (.card-thumb-placeholder)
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

export async function runThumbnailStage() {
  const mediaDir = path.join(os.tmpdir(), 'mv-e2e-shared-media');
  const fixture = await startFixtureServer(mediaDir);
  const env = await launchExtensionBrowser('thumb');
  const report = { stage: 'thumbnail', ok: false, checks: {} };

  try {
    // ---- Case 1: broken poster (a=404) -> og:image (b=200) ----
    const page1 = await env.browser.newPage();
    await page1.goto(`${fixture.baseUrl}/thumbnail/fallback`, { waitUntil: 'networkidle2' });
    await sleep(2500);

    const tab1 = await getTabIdByUrl(env.sw, `${fixture.baseUrl}/thumbnail/fallback`);
    const items1 = await waitForCapturedItems(env.sw, tab1, (arr) =>
      arr.length >= 1 && Array.isArray(arr[0].thumbnailCandidates) && arr[0].thumbnailCandidates.length >= 2
    );

    const popup1 = await openPopupForTab(env.browser, env.extId, tab1);
    await sleep(1000);

    const c1 = await popup1.evaluate(() => {
      const wrap = document.querySelector('.card .card-thumb-wrap');
      const img = wrap ? wrap.querySelector('img.js-card-thumb') : null;
      const rect = wrap ? wrap.getBoundingClientRect() : { width: 0, height: 0 };
      return {
        thumbState: wrap ? wrap.dataset.thumbState : null,
        wrapWidth: Math.round(rect.width),
        wrapHeight: Math.round(rect.height),
        finalImgSrc: img ? img.src : null,
        finalIdx: img ? Number(img.dataset.idx) : -1,
        naturalWidth: img ? img.naturalWidth : 0,
        naturalHeight: img ? img.naturalHeight : 0
      };
    });
    report.checks.fallbackAtoB = {
      candidates: items1[0].thumbnailCandidates,
      ui: c1
    };
    assert.equal(c1.thumbState, 'loaded', 'Expected fallback to candidate b to succeed');
    assert.ok(c1.finalImgSrc && c1.finalImgSrc.includes('og-thumb.jpg'), `Expected fallback src og-thumb.jpg, got ${c1.finalImgSrc}`);
    assert.ok(c1.naturalWidth > 0 && c1.naturalHeight > 0, 'Fallback thumbnail must have naturalWidth > 0');
    assert.ok(c1.wrapWidth > 0 && c1.wrapHeight > 0, 'Thumbnail container must be non-empty');
    await popup1.close();

    // ---- Case 2: all candidates 404 -> visible SVG placeholder ----
    const page2 = await env.browser.newPage();
    await page2.goto(`${fixture.baseUrl}/thumbnail/all-broken`, { waitUntil: 'networkidle2' });
    await sleep(2500);

    const tab2 = await getTabIdByUrl(env.sw, `${fixture.baseUrl}/thumbnail/all-broken`);
    await waitForCapturedItems(env.sw, tab2, (arr) => arr.length >= 1);

    const popup2 = await openPopupForTab(env.browser, env.extId, tab2);
    await sleep(1000);

    const c2 = await popup2.evaluate(() => {
      const wrap = document.querySelector('.card .card-thumb-wrap');
      const placeholder = wrap ? wrap.querySelector('.card-thumb-placeholder svg') : null;
      const brokenImg = wrap ? wrap.querySelector('img') : null;
      const rect = wrap ? wrap.getBoundingClientRect() : { width: 0, height: 0 };
      return {
        thumbState: wrap ? wrap.dataset.thumbState : null,
        wrapWidth: Math.round(rect.width),
        wrapHeight: Math.round(rect.height),
        hasPlaceholderSvg: Boolean(placeholder),
        hasBrokenImgLeft: Boolean(brokenImg)
      };
    });
    report.checks.allBrokenPlaceholder = c2;
    assert.equal(c2.thumbState, 'placeholder', 'All-broken thumbnails must fall back to placeholder');
    assert.equal(c2.hasPlaceholderSvg, true, 'SVG placeholder must be rendered');
    assert.equal(c2.hasBrokenImgLeft, false, 'Broken <img> must be replaced by placeholder');
    assert.ok(c2.wrapWidth > 0 && c2.wrapHeight > 0, 'Placeholder box must be non-empty');
    await popup2.close();

    report.ok = true;
    return report;
  } finally {
    await env.close();
    await fixture.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runThumbnailStage()
    .then((r) => {
      fs.writeFileSync(path.resolve(import.meta.dirname, 'reports/thumbnail.json'), JSON.stringify(r, null, 2));
      console.log('[PASS] thumbnail.stage:', JSON.stringify(r.checks));
    })
    .catch((err) => {
      console.error('[FAIL] thumbnail.stage:', err);
      process.exit(1);
    });
}
