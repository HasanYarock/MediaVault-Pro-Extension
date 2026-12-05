/**
 * run-all.mjs — Execute full MediaVault Pro automated test suite and write JSON report.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runFacebookStage } from './facebook.stage.mjs';
import { runInstagramStage } from './instagram.stage.mjs';
import { runAggregatePrefetchStage } from './aggregate-prefetch.stage.mjs';
import { runThumbnailStage } from './thumbnail.stage.mjs';
import { runSocialWatchOnlyStage } from './social-watchonly.stage.mjs';
import { runBadgeUiStage } from './badge-ui.stage.mjs';
import { runTubeStage } from './tube.stage.mjs';
import { runGenericWatchStage } from './generic-watch.stage.mjs';
import { runFocusStage } from './focus.stage.mjs';
import { runCatalogStage } from './catalog.stage.mjs';
import { runTubeEngineUnit } from './tube-engine.unit.mjs';

const reportsDir = path.resolve(import.meta.dirname, 'reports');
fs.mkdirSync(reportsDir, { recursive: true });

const summary = {
  timestamp: new Date().toISOString(),
  ok: true,
  stages: {}
};

async function runStage(name, fn) {
  const t0 = Date.now();
  try {
    const res = await fn();
    res.durationMs = Date.now() - t0;
    summary.stages[name] = res;
    fs.writeFileSync(path.join(reportsDir, `${name}.json`), JSON.stringify(res, null, 2));
    console.log(`✅ [${name}] PASSED in ${res.durationMs}ms`);
  } catch (err) {
    summary.ok = false;
    const fail = { stage: name, ok: false, error: err?.stack || String(err), durationMs: Date.now() - t0 };
    summary.stages[name] = fail;
    fs.writeFileSync(path.join(reportsDir, `${name}.json`), JSON.stringify(fail, null, 2));
    console.error(`❌ [${name}] FAILED in ${fail.durationMs}ms:\n`, err);
  }
}

// 0. v2.5 — "bir yeri düzeltince diğeri bozulmasın" sözleşmesi (tek kart + ölçü + manifest kuralları)
await runStage('single-card-unit', async () => {
  const out = execFileSync(process.execPath, [path.resolve(import.meta.dirname, 'single-card.unit.mjs')], { encoding: 'utf8' });
  console.log(out.trim());
  return { stage: 'single-card-unit', ok: true, output: out.trim() };
});

// 1. Unit tests
// v2.6 — mimari çit: çekirdek dosyalarda site adı YASAK + profil verisi sözleşmesi
await runStage('security-unit', async () => {
  const out = execFileSync(process.execPath, [path.resolve(import.meta.dirname, 'security.unit.mjs')], { encoding: 'utf8' });
  return { stage: 'security-unit', ok: true, output: out.trim() };
});

await runStage('site-fence-unit', async () => {
  const out = execFileSync(process.execPath, [path.resolve(import.meta.dirname, 'site-fence.unit.mjs')], { encoding: 'utf8' });
  return { stage: 'site-fence-unit', ok: true, output: out.trim() };
});

await runStage('focus-unit', async () => {
  const out = execFileSync(process.execPath, [path.resolve(import.meta.dirname, 'focus.unit.mjs')], { encoding: 'utf8' });
  return { stage: 'focus-unit', ok: true, output: out.trim() };
});

// v3.0 — Karar Merkezi: tek karar yeri + kanıt sırası
await runStage('decide-unit', async () => {
  const out = execFileSync(process.execPath, [path.resolve(import.meta.dirname, 'decide.unit.mjs')], { encoding: 'utf8' });
  return { stage: 'decide-unit', ok: true, output: out.trim() };
});

await runStage('architecture-unit', async () => {
  const out = execFileSync(process.execPath, [path.resolve(import.meta.dirname, 'architecture.unit.mjs')], { encoding: 'utf8' });
  return { stage: 'architecture-unit', ok: true, output: out.trim() };
});

// v2.6.1 — image-15: boş kalite etiketi, oto-indirme yasağı, 401 tazeleme, çift indirme
await runStage('download-guard-unit', async () => {
  const out = execFileSync(process.execPath, [path.resolve(import.meta.dirname, 'download-guard.unit.mjs')], { encoding: 'utf8' });
  return { stage: 'download-guard-unit', ok: true, output: out.trim() };
});

// v2.6 — kaynak çözücü + kalite merdiveni (image-14 senaryosu)
await runStage('resolver-unit', async () => {
  const out = execFileSync(process.execPath, [path.resolve(import.meta.dirname, 'resolver.unit.mjs')], { encoding: 'utf8' });
  return { stage: 'resolver-unit', ok: true, output: out.trim() };
});

await runStage('aggregator-unit', async () => {
  const out = execFileSync(process.execPath, [path.resolve(import.meta.dirname, 'aggregator.unit.mjs')], { encoding: 'utf8' });
  console.log(out.trim());
  return { stage: 'aggregator-unit', ok: true, output: out.trim() };
});

// v3.1 — hızlandırılmış indirme (paralel Range) + ortak 429 bekleme
await runStage('speed-boost-unit', async () => {
  const out = execFileSync(process.execPath, [path.resolve(import.meta.dirname, 'speed-boost.unit.mjs')], { encoding: 'utf8' });
  return { stage: 'speed-boost-unit', ok: true, output: out.trim() };
});

// 2. Facebook Reel E2E + Auto-Mux + ffprobe
await runStage('facebook', runFacebookStage);

// 3. Instagram Reel E2E + Auto-Mux + ffprobe
await runStage('instagram', runInstagramStage);

// 4. 3-Prefetch Reels Aggregate Test
await runStage('aggregate-prefetch', runAggregatePrefetchStage);

// 5. Thumbnail Fallback + Placeholder Test
await runStage('thumbnail', runThumbnailStage);

// 6. v2.4.0 tube engine unit locks (real captured payloads: cipher, headers, ladder, identity)
await runStage('tube-engine-unit', async () => {
  const checks = await runTubeEngineUnit();
  return { stage: 'tube-engine-unit', ok: true, checks };
});

// 7. Tube stage (real Chromium E2E)
await runStage('tube', runTubeStage);

// 7b. v2.7 — same noisy page on a domain that is in NO list: must behave like the tube card.
await runStage('generic-watch', runGenericWatchStage);
await runStage('focus', runFocusStage);
await runStage('catalog', runCatalogStage);
await runStage('social-unit', async () => {
  const out = execFileSync(process.execPath, [path.resolve(import.meta.dirname, 'social.unit.mjs')], { encoding: 'utf8' });
  console.log(out.trim());
  return { stage: 'social-unit', ok: true, output: out.trim() };
});

// 7. v5 Watch-only E2E on real instagram.com / facebook.com hosts (zero prefetch noise)
await runStage('social-watchonly', runSocialWatchOnlyStage);

// 8. v5.6 UI contract: images never inflate the toolbar badge, audio-diagnostic block removed
await runStage('badge-ui', runBadgeUiStage);

fs.writeFileSync(path.join(reportsDir, 'summary.json'), JSON.stringify(summary, null, 2));
console.log('\n=== SUMMARY ===', summary.ok ? 'ALL PASSED' : 'SOME FAILED');
if (!summary.ok) process.exit(1);
