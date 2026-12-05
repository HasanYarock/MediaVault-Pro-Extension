/* background.js — MV3 Service Worker Orchestrator (MediaVault Pro v2.0).
 * Coordinates network sniffing, SABR poToken extraction, YouTube/Bilibili synthesis,
 * Offscreen Document lifecycle, DNR session headers, chrome.downloads delivery,
 * and Service Worker sleep/wake state recovery. */
importScripts(
  'lib/media-detect.js',
  'lib/site-profiles.js',
  'lib/capture-rules.js',
  'lib/media-resolver.js',
  'lib/aggregator.js',
  'lib/filename.js',
  'lib/messaging.js',
  'lib/dnr-manager.js',
  'lib/opfs-store.js',
  'lib/retry.js',
  'lib/job-queue.js',
  'lib/mp4-probe.js',
  'lib/hls-parse.js',
  'extractors/generic.js',
  'extractors/tube.js',
  'extractors/social.js',
  'lib/card-core.js',
  'extractors/youtube.js',
  'extractors/registry.js'
);
// Test-only regression suite (lazy: it is only executed when an explicitly whitelisted local test
// page asks for it, which keeps the normal browsing path untouched).
importScripts('selftest/selftest.js');

/* v3.0 — KOD DÜZENİ. Sıra önemlidir: her dosya bir öncekinin tanımlarını kullanabilir; açılış (boot)
 * en sonda, bg/main.js'te.
 *   state      → sekme durumu (veri)
 *   decide     → KARAR MERKEZİ: ad, kapak, oynayan kart, meta güveni, panelin son listesi (tek yer)
 *   focus      → kanıt: DOM kaynakları, ağ listesi, altyazılar, sahipsiz kartlar
 *   page-catalog → kanıt: sayfa JSON'u (akış → sahip öğe)
 *   tube-engine … tabs-downloads, bridge → kanıt toplayan motorlar ve yakalayıcılar (karar vermezler)
 *   router     → mesajlar; main → açılış */
importScripts(
  'bg/state.js',
  'bg/decide.js',
  'bg/focus.js',
  'bg/page-catalog.js',
  'bg/tube-engine.js',
  'bg/now-playing.js',
  'bg/capture.js',
  'bg/network.js',
  'bg/page-track-engine.js',
  'bg/social-engine.js',
  'bg/tabs-downloads.js',
  'bg/youtube-bridge.js',
  'bg/router.js',
  'bg/main.js'
);
