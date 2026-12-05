/**
 * badge-ui.stage.mjs — v5.6 UI contract.
 *
 * 1. Captured page IMAGES must be counted ONLY inside the panel's own "Görsel ZIP (n)" tab. They must
 *    never add to the toolbar badge shown on the browser's extension icon.
 * 2. The temporary "Ses Teşhisi (Instagram / Facebook)" block must be gone from the Settings tab.
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { startFixtureServer } from './harness/fixture-server.mjs';
import { startLiveHostServer, liveHostArgs } from './harness/live-host.mjs';
import { launchExtensionBrowser } from './harness/launch.mjs';
import { sleep, getTabIdByUrl, openPopupForTab } from './harness/stage.mjs';

export async function runBadgeUiStage() {
  const mediaDir = path.join(os.tmpdir(), 'mv-e2e-shared-media');
  const fixture = await startFixtureServer(mediaDir);
  const live = await startLiveHostServer(fixture.port);
  const env = await launchExtensionBrowser('badgeui', liveHostArgs(live.port));
  const report = { stage: 'badge-ui', ok: false, checks: {} };
  try {
    const url = 'https://www.facebook.com/live/mixed-images';
    const page = await env.browser.newPage();
    await page.goto(url, { waitUntil: 'networkidle2' });
    await sleep(6000);
    const tabId = await getTabIdByUrl(env.sw, url);
    assert.ok(tabId != null, 'mixed-media fixture tab not found');

    const state = await env.sw.evaluate(async (tid) => {
      const map = typeof capturedByTab !== 'undefined' ? capturedByTab.get(tid) : null;
      const items = map ? Array.from(map.values()) : [];
      return {
        total: items.length,
        images: items.filter((i) => i.category === 'image').length,
        media: items.filter((i) => i.category !== 'image' && i.kind !== 'image').length
      };
    }, tabId);
    report.checks.captured = state;
    assert.ok(state.images >= 1, 'fixture must capture at least one image');
    assert.ok(state.media >= 1, 'fixture must capture at least one media item');

    // 1) toolbar badge counts MEDIA only
    const badge = await env.sw.evaluate(async (tid) => chrome.action.getBadgeText({ tabId: tid }), tabId);
    report.checks.badge = badge;
    assert.equal(String(badge || ''), String(state.media), `toolbar badge must count media only (got "${badge}", media=${state.media})`);

    // image tab keeps its own count
    const popup = await openPopupForTab(env.browser, env.extId, tabId);
    await sleep(1200);
    const tabs = await popup.$$eval('.tab-btn', (els) => els.map((e) => e.innerText.trim()));
    report.checks.tabs = tabs;
    const imageTab = tabs.find((t) => /^Görsel ZIP/.test(t));
    assert.ok(imageTab, 'Görsel ZIP tab must exist');
    assert.equal(imageTab, `Görsel ZIP (${state.images})`, `Görsel ZIP tab must show its own image count (${imageTab} vs ${state.images})`);

    // 2) the audio diagnostic block is gone
    await popup.click('.tab-btn[data-tab="settings"]');
    await sleep(600);
    const settingsText = await popup.evaluate(() => document.body.innerText || '');
    const diagButton = await popup.$('#btnAudioDiag');
    report.checks.settingsHasAudioDiagnostic = /Ses Teşhisi/.test(settingsText);
    report.checks.hasDiagButton = Boolean(diagButton);
    assert.equal(report.checks.settingsHasAudioDiagnostic, false, 'Settings must not show "Ses Teşhisi (Instagram / Facebook)" any more');
    assert.equal(report.checks.hasDiagButton, false, 'the Teşhis button must be removed');

    report.ok = true;
    return report;
  } finally {
    await env.close();
    await live.close();
    await fixture.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const res = await runBadgeUiStage();
  console.log(JSON.stringify(res, null, 2));
}
