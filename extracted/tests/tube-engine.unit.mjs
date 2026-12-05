/**
 * tube-engine.unit.mjs — v2.4.0 engine locks, built from REAL captured payloads
 * (tests/fixtures/xhamster-real.json, tests/fixtures/pornhub-real.json).
 *
 * These assertions encode the root causes found on the live sites:
 *   1. xhamster publishes hex-CIPHERTEXT urls; without deciphering every download is a 404.
 *      (all seven byte-generator algorithms are exercised with real payloads)
 *   2. pornhub's CDN needs the VIDEO page as Referer + `Sec-Fetch-Site: cross-site`;
 *      the root referer is refused (410) — the header set must therefore be page-exact.
 *   3. one row per quality, exact height beats normalised, `single` renditions never become rows.
 *   4. a card from another clip is refused, never silently downloaded.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const dir = import.meta.dirname;
const engineSrc = fs.readFileSync(path.resolve(dir, '../src/extractors/tube.js'), 'utf8');
const xh = JSON.parse(fs.readFileSync(path.join(dir, 'fixtures/xhamster-real.json'), 'utf8'));
// A complete live payload (2026-12-04): every quality 144p→1080p, each with `url` + hotlink-only
// `fallback`, plus the adaptive AV1 "auto" entry.
const xhLive = JSON.parse(fs.readFileSync(path.join(dir, 'fixtures/xhamster-live-2026-12.json'), 'utf8'));
// Cipher vectors generated from the REFERENCE byte generator (yt-dlp), all 7 algorithms.
const xhVectors = JSON.parse(fs.readFileSync(path.join(dir, 'fixtures/xhamster-cipher-vectors.json'), 'utf8')).vectors;
// A real xvideos master (2026-12). The page's inline table only carries HLS + High/Low (both point at
// the same `mp4_sd.mp4`), so this file is the ONLY place the real ladder exists.
const xvMaster = fs.readFileSync(path.join(dir, 'fixtures/xvideos-master-2026-12.m3u8'), 'utf8');
const ph = JSON.parse(fs.readFileSync(path.join(dir, 'fixtures/pornhub-real.json'), 'utf8'));

/** A page-ish sandbox: the engine only needs location/document + a bare MV. */
function sandbox(host, scripts) {
  const ctx = {
    console,
    URL,
    location: { href: `https://${host}/some/video`, hostname: host },
    document: { title: 'fixture', querySelectorAll: () => scripts.map((textContent) => ({ textContent })) },
    MV: {}
  };
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(engineSrc, ctx);
  return ctx;
}

export async function runTubeEngineUnit() {
  const checks = {};

  // ---- 1. xhamster cipher (real payload, every algorithm) -------------------------------
  const xhCtx = sandbox('xhamster.com', [
    'window.initials = ' + JSON.stringify({ videoModel: { title: 'Real XH' }, xplayerSettings: { sources: xh } }) + ';'
  ]);
  const sources = xhCtx.MV.tube.readPageSources();
  checks.xhamsterVia = sources.via;
  assert.equal(sources.via, 'initials', `xhamster table must be read from window.initials (got ${sources.via})`);
  // One entry per quality, not per ciphertext: each row offers `url` + `fallback` and the same
  // quality is also served by the AV1 list. Measured on the live site: only the primary ciphertext
  // (video-nss-*) is readable; `fallback` (video-h.xhcdn.com) answers 403 to a browser fetch.
  assert.ok(sources.streams.length >= 2, `xhamster must expose its qualities (got ${sources.streams.length})`);
  // The fixture predates `fallback`; when a payload does carry it (see 2e) only the primary copy may
  // become a stream — the fallback is a 403 hotlink copy.
  for (const st of sources.streams) {
    assert.ok(/^https?:\/\//.test(st.url), `a stream must carry a url (got ${String(st.url).slice(0, 50)})`);
  }

  // no ciphertext may survive: every url must be a real absolute URL
  for (const s of sources.streams) {
    assert.ok(/^https?:\/\//.test(s.url), `deciphered url expected, got "${String(s.url).slice(0, 40)}"`);
  }
  // the master (single rendition) is kept, but never as a quality row
  const xhRows = xhCtx.MV.tube.rowsFromStreams(sources.streams);
  checks.xhamsterRows = xhRows.map((r) => r.height);
  assert.ok(xhRows.length >= 2, `xhamster rows (got ${JSON.stringify(checks.xhamsterRows)})`);
  assert.ok(xhRows.every((r) => r.height >= 144), 'no height-less row may survive');
  assert.ok(!sources.streams.some((s) => s.single && !/mpegurl|\.m3u8/i.test(s.url)), 'a single master must stay an m3u8');

  // every algorithm id must decode something plausible (algo byte comes from the site)
  const algoIds = new Set(xh.standard.h264.concat(xh.standard.av1 || []).map((it) => parseInt(String(it.url).slice(0, 2), 16)));
  checks.xhamsterAlgos = Array.from(algoIds).sort();
  for (const algo of algoIds) {
    const sample = xh.standard.h264.concat(xh.standard.av1 || []).find((it) => parseInt(String(it.url).slice(0, 2), 16) === algo);
    const out = xhCtx.MV.tube.decipherHex(sample.url);
    assert.ok(typeof out === 'string' && out.length > 20, `algorithm ${algo} must produce plaintext`);
  }
  // a truncated/dummy ciphertext must be refused, not turned into a broken url
  assert.equal(xhCtx.MV.tube.decipherHex('06abcdef'), '', 'short ciphertext must not decode');
  assert.equal(xhCtx.MV.tube.decipherFormatUrl('06abcdef', 'hex-bytegen'), '', 'dummy ciphertext must not become a url');

  // ---- 2. pornhub headers (measured: page referer + cross-site; root referer = 410) -----
  const phCtx = sandbox('www.pornhub.com', [
    'var flashvars_296184861 = ' + JSON.stringify({ video_title: ph.title, video_id: '296184861', mediaDefinitions: ph.mediaDefinitions }) + ';'
  ]);
  const phSources = phCtx.MV.tube.readPageSources();
  checks.pornhubRows = phCtx.MV.tube.rowsFromStreams(phSources.streams).map((r) => r.height);
  assert.equal(checks.pornhubRows.join(','), '1080,720,480,240',
    `pornhub ladder must match its mediaDefinitions (got ${JSON.stringify(checks.pornhubRows)})`);
  assert.equal(phCtx.MV.tube.profileFor('www.pornhub.com').key, 'pornhub');

  const videoPage = 'https://www.pornhub.com/view_video.php?viewkey=ph5e79d0527ffae';
  const headers = phCtx.MV.tube.requestHeaders(videoPage, phSources.streams[0].url);
  checks.pornhubHeaders = headers;
  assert.equal(headers.Referer, videoPage, 'the referer must be the VIDEO page, not the site root');
  assert.equal(headers['Sec-Fetch-Site'], 'cross-site', 'pornhub CDN demands a cross-site fetch context');
  assert.equal(headers.Origin, 'https://www.pornhub.com');
  // The header set is what matters; whether the page must fetch is a per-site transport decision.
  // (pornhub is served by DNR headers, so the page bridge is not required — only available.)
  assert.equal(phCtx.MV.tube.requiresPageReferer(videoPage), false);

  // xvideos/xhamster do not need the page transport (their CDNs answer 200 without a referer)
  assert.equal(phCtx.MV.tube.requiresPageReferer('https://www.xvideos.com/video1/x'), false);
  assert.equal(phCtx.MV.tube.requiresPageReferer('https://xhamster.com/videos/x'), false);

  // ---- 2b. header sets never leak across sites (measured: xhamster 403 with pornhub's set) ----
  const xhPage = 'https://xhamster.com/videos/demo-clip';
  assert.equal(phCtx.MV.tube.sameSite(videoPage, 'https://ev-h.phncdn.com/x.m3u8'), true, 'pornhub page → phncdn is the same site');
  assert.equal(phCtx.MV.tube.sameSite(xhPage, 'https://ev-h.phncdn.com/x.m3u8'), false, 'pornhub CDN is foreign to xhamster');
  assert.equal(phCtx.MV.tube.sameSite('https://www.xvideos.es/video.x/1/a', 'https://hls-cdn77.xvideos-cdn.com/x.m3u8'), true,
    'an xvideos market domain owns the xvideos CDN');
  assert.equal(Object.keys(phCtx.MV.tube.requestHeaders(xhPage, 'https://ev-h.phncdn.com/x.m3u8')).length, 0,
    'a foreign CDN must be requested with NO headers (a foreign referer turns 200 into 403)');
  assert.equal(phCtx.MV.tube.requestHeaders(xhPage, 'https://video-nss-h.xhcdn.com/x.m3u8').Referer, xhPage,
    'xhamster own CDN keeps its page referer');

  // ---- 2c. clip identity: a CDN url without an id must not be "another clip" ----------------
  assert.equal(phCtx.MV.tube.assetIdOf('https://hls-cdn77.xvideos-cdn.com/44N/0a7e/6/hls.m3u8'), null);
  assert.equal(phCtx.MV.tube.clipKeyOf('https://hls-cdn77.xvideos-cdn.com/44N/0a7e/6/hls.m3u8'),
    'host:hls-cdn77.xvideos-cdn.com', 'a signature-only url is identified by its host, not refused');
  assert.equal(phCtx.MV.tube.assetIdOf('https://www.xvideos.es/video.olpfeap3d5f/60088984/0/x'), 'olpfeap3d5f',
    'xvideos alphanumeric asset ids are readable');

  // ---- 2d. xhamster cipher: all 7 algorithms must match the reference generator --------------
  // (a wrong byte generator does not throw — it silently drops qualities, which is exactly how
  //  "xvideos/xhamster only shows 1080 and 144" happened.)
  let cipherOk = 0;
  for (const v of xhVectors) {
    const got = xhCtx.MV.tube.decipherHex(v.hex);
    assert.equal(got, v.plain, `algorithm ${v.algo} must reproduce the reference plaintext`);
    cipherOk += 1;
  }
  checks.cipherVectors = cipherOk;

  // ---- 2e. a live page: every declared quality is a row, hotlink copies never are --------------
  const liveCtx = sandbox('xhamster.com', [
    'window.initials = ' + JSON.stringify({ videoModel: { title: xhLive.videoTitle, id: '30627130' }, xplayerSettings: xhLive.xplayerSettings }) + ';'
  ]);
  const liveRows = liveCtx.MV.tube.rowsFromStreams(liveCtx.MV.tube.readPageSources().streams);
  checks.liveRows = liveRows.map((r) => r.height);
  assert.equal(liveRows.map((r) => r.height).join(','), '1080,720,480,240,144',
    `every published quality must be a row (got ${JSON.stringify(checks.liveRows)})`);
  assert.ok(liveRows.every((r) => /^https:\/\/video-nss-h\.xhcdn\.com\//i.test(r.url)),
    `rows must use the readable CDN copy (got ${JSON.stringify(liveRows.map((r) => r.url.slice(0, 40)))})`);
  // the adaptive "auto" entry is not a quality
  assert.ok(!liveRows.some((r) => !r.height), 'an adaptive placeholder must never become a row');

  // ---- 2f. xvideos: the master is the ladder; the page table alone is not ---------------------
  const hls = (() => {
    const ctx = { console, URL };
    ctx.self = ctx;
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.resolve(dir, '../src/lib/hls-parse.js'), 'utf8'), ctx);
    return ctx.MV.hlsParse;
  })();
  const xvParsed = hls.parse(xvMaster, 'https://hls-cdn77.xvideos-cdn.com/44N/0a7e/6/hls.m3u8');
  assert.equal(xvParsed.type, 'master', 'the xvideos master must parse as a master playlist');
  // an xvideos page itself: the HLS master (a single rendition) + two "progressive" URLs that are the
  // SAME `mp4_sd.mp4` file, so the page table cannot describe a ladder — only the master can.
  const xvLadder = phCtx.MV.tube.ladder({
    table: { streams: [{ url: 'https://hls-cdn77.xvideos-cdn.com/44N/0a7e/6/hls.m3u8', single: true }, { url: 'https://mp4-cdn77.xvideos-cdn.com/0a7e/6/mp4_sd.mp4?secure=1,2', single: true }], title: 'XV' },
    master: xvParsed.variants
  });
  checks.xvideosRows = xvLadder.heights;
  assert.equal(Array.from(xvLadder.heights).join(','), '1080,480,360',
    `the master must supply the real ladder, not the page's single-rendition table (got ${JSON.stringify(xvLadder.heights)})`);
  assert.ok(xvLadder.rows.every((r) => /hls-\d+p-/.test(r.url)), 'master rows keep their per-quality playlists');

  // ---- 3. ladder rules -----------------------------------------------------------------
  const ladder = phCtx.MV.tube.ladder({
    table: { streams: phSources.streams, title: ph.title, id: '296184861' },
    master: [
      { url: 'https://h/480.m3u8', height: 554, name: '480p' },   // 738x554 → declared 480
      { url: 'https://h/2160.m3u8', height: 2160 },                 // page never listed 2160
      { url: 'https://h/dupe480.m3u8', name: '480p' }
    ]
  });
  checks.masterRows = ladder.heights;
  assert.equal(Array.from(ladder.heights).join(','), '2160,1080,720,480,240',
    `the master may ADD qualities the page omits, never duplicate them (got ${JSON.stringify(ladder.heights)})`);
  // a page row wins at the same height (its url is the one the player uses)
  const row480 = ladder.rows.find((r) => r.height === 480);
  assert.ok(/phncdn|480P/i.test(row480.url), `page row must win at 480 (got ${row480.url})`);

  // ---- 4. download resolution: clip identity, quality clamp, headers -------------------
  const cardUrl = 'https://hv-h.phncdn.com/hls/videos/202003/24/296184861/1080P_8000K_296184861.mp4/master.m3u8?h=OLD&e=1';
  const ok = phCtx.MV.tube.resolveDownload({
    pageUrl: videoPage,
    table: { streams: phSources.streams, title: ph.title, id: '296184861' },
    cardUrl,
    wantedHeight: 900
  });
  checks.resolve = { ok: ok.ok, height: ok.height, hasReferer: Boolean(ok.headers && ok.headers.Referer) };
  assert.equal(ok.ok, true, 'a download must resolve against the page table');
  assert.equal(ok.height, 1080, `900 must clamp to the nearest OFFERED quality (got ${ok.height})`);
  assert.ok(!/[?&]h=OLD/.test(ok.url), 'the resolved url must be the FRESH one, never the stale card url');

  const stale = phCtx.MV.tube.resolveDownload({
    pageUrl: videoPage,
    table: { streams: phSources.streams, title: ph.title, id: '296184861' },
    cardUrl: 'https://hv-h.phncdn.com/hls/videos/202404/16/999888777/1080P_4000K_999888777.mp4/master.m3u8?h=x',
    wantedHeight: 1080
  });
  checks.stale = stale.reason || stale.ok;
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'stale-clip', 'a card from another clip must be refused');

  // asset identity ignores the rotating signature
  assert.equal(phCtx.MV.tube.assetIdOf(cardUrl), '296184861');
  assert.equal(phCtx.MV.tube.assetIdOf(cardUrl.replace('h=OLD', 'h=NEW')), '296184861');

  return checks;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runTubeEngineUnit().then((r) => console.log('[PASS] tube-engine.unit', JSON.stringify(r)))
    .catch((e) => { console.error('[FAIL] tube-engine.unit', e.message); process.exit(1); });
}
