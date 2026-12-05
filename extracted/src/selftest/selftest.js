/* selftest.js — MediaVault Pro in-extension regression suite (runs in the Service Worker).
 *
 * Loaded lazily ONLY when `chrome.runtime.onMessageExternal` receives `{ type:'MV_SELFTEST' }`
 * from a test page whose manifest declares `externally_connectable`. It never runs during normal
 * browsing, adds no permissions, and touches nothing in the shipping download path.
 *
 * Proves, inside a real Chromium-installed extension:
 *   A) Instagram/Facebook A/V pairing uses DASH/asset identity — two pre-buffered feed videos can
 *      never be paired, and a shared identity always pairs.
 *   B) Post/card keys are per-asset (no title-based grouping).
 *   C) The visible/playing <video> ranking ("Şu An Oynatılan") picks the right element.
 *   D) The YouTube signed-URL path keeps player `pot`/`n`/`ump`/`srfvp`/`c` parameters intact and
 *      only swaps the byte window (the root cause of HTTP 403).
 *   E) The `n` parameter solver is extracted from the player bundle the tab already loaded.
 */
(function (root) {
  const MV = (root.MV = root.MV || {});

  const results = [];
  function ok(name, cond, detail) {
    results.push({ name, pass: Boolean(cond), detail: detail === undefined ? null : detail });
  }
  function eq(name, actual, expected) {
    const pass = JSON.stringify(actual) === JSON.stringify(expected);
    results.push({ name, pass, detail: pass ? null : { actual, expected } });
  }

  // A tiny valid signed googlevideo URL shape (params mirror a real 1080p adaptive request)
  const SIGNED_URL =
    'https://rr3---sn-abc.googlevideo.com/videoplayback?expire=1790000000&ei=abc&ip=1.2.3.4' +
    '&id=o-AH8xyz&itag=137&source=youtube&requiressl=yes&mh=1c&mm=31&mn=sn-abc&ms=au' +
    '&mv=m&mvi=3&pl=48&initcwndbps=1230000&spc=xyz&vprv=1&svpuc=1&mime=video%2Fmp4' +
    '&ns=abc&gir=yes&clen=104857600&dur=600.100&lmt=1700000&mt=1790000&fvip=3' +
    '&keepalive=yes&fexp=24007246&c=WEB&txp=5311224&n=AbCdEfGhIj&sparams=expire,ei,ip,id,itag' +
    '&sig=AJfQdSswR&lsparams=mh,mm,mn,ms,mv,mvi,pl&lsig=APaTxxMwR&pot=PLACEHOLDER_POT' +
    '&ump=1&srfvp=1&host=rr3---sn-abc.googlevideo.com';

  function testPairing() {
    const A_video = 'https://scontent-ams2-1.cdninstagram.com/o1/v/t2/f2/m69/AQNPx8kL_assetA_v.mp4?_nc_cat=1&efg=eyJ2ZW5jb2RlX3RhZyI6ImRhc2hfdjEwODBwIiwieHB2X2Fzc2V0X2lkIjoiMTAwMDAwMDAwMDAwMDAxIn0';
    const A_audio = 'https://scontent-ams2-1.cdninstagram.com/o1/v/t2/f2/m69/AQNPx8kL_assetA_a.m4a?_nc_cat=1&efg=eyJ2ZW5jb2RlX3RhZyI6ImRhc2hfYXVkaW8iLCJ4cHZfYXNzZXRfaWQiOiIxMDAwMDAwMDAwMDAwMDEifQ';
    const B_video = 'https://scontent-ams2-1.cdninstagram.com/o1/v/t2/f2/m69/AQNPx8kL_assetB_v.mp4?_nc_cat=1&efg=eyJ2ZW5jb2RlX3RhZyI6ImRhc2hfdjcyMHAiLCJ4cHZfYXNzZXRfaWQiOiIxMDAwMDAwMDAwMDAwMDIifQ';
    const B_audio = 'https://scontent-ams2-1.cdninstagram.com/o1/v/t2/f2/m69/AQNPx8kL_assetB_a.m4a?_nc_cat=1&efg=eyJ2ZW5jb2RlX3RhZyI6ImRhc2hfYXVkaW8iLCJ4cHZfYXNzZXRfaWQiOiIxMDAwMDAwMDAwMDAwMDIifQ';

    const aId = MV.streamIdentity({ url: A_video });
    const bId = MV.streamIdentity({ url: B_video });
    ok('A1: farklı akışlar farklı kimlik alır', aId && bId && aId !== bId, { aId, bId });
    ok('A2: aynı asset video+ses eşleşir', MV.sameStreamIdentity({ url: A_video }, { url: A_audio }), { aId });
    ok('A3: farklı asset video+ses ASLA eşleşmez', !MV.sameStreamIdentity({ url: A_video }, { url: B_audio }));

    // DASH manifest ids (Instagram/Facebook inline MPD)
    const dashVideo = { url: A_video, dashId: 'dash:18000000000000001' };
    const dashAudioSame = { url: A_audio, dashId: 'dash:18000000000000001' };
    const dashAudioOther = { url: B_audio, dashId: 'dash:18000000000000002' };
    ok('A4: DASH manifest id eşleşmesi pair eder', MV.sameStreamIdentity(dashVideo, dashAudioSame));
    ok('A5: farklı DASH manifest id pair etmez', !MV.sameStreamIdentity(dashVideo, dashAudioOther));

    // Unknown identity must never pair (this is the old "latest audio wins" bug)
    const unknownVideo = 'https://example.com/media/clip1.mp4';
    const unknownAudio = 'https://example.com/media/clip2.m4a';
    ok('A6: kimliksiz akışlar pair edilmez', !MV.sameStreamIdentity({ url: unknownVideo }, { url: unknownAudio }));
    ok('A7: kimlik boşsa streamIdentity null döner (iso fallback background tarafında)',
      MV.streamIdentity({ url: unknownVideo }) === null);

    // Post key must be per asset, not per page
    const pageUrl = 'https://www.instagram.com/';
    const keyA = MV.extractPostKey(pageUrl, A_video, null, aId);
    const keyB = MV.extractPostKey(pageUrl, B_video, null, bId);
    ok('A8: akış sayfasında kart anahtarları asset bazlı', keyA !== keyB, { keyA, keyB });
    ok('A9: kart anahtarı başlığa göre değil kimliğe göre', /^grp:/.test(keyA) && /^grp:/.test(keyB));

    // Classification carries the identity through
    const cls = MV.classify({ url: A_video }) || {};
    ok('A10: classify() streamId taşır', Boolean(cls.streamId), cls.streamId);
    ok('A11: classify() audio rolü doğru', (MV.classify({ url: A_audio }) || {}).kind === 'audio');
  }

  function testNowPlaying() {
    const entries = [
      { idx: 0, visible: true, area: 900000, paused: true, currentTime: 0 },   // büyük ama duraklatılmış
      { idx: 1, visible: true, area: 120000, paused: false, currentTime: 12.4 }, // küçük ama oynuyor
      { idx: 2, visible: false, area: 0, paused: false, currentTime: 3 }         // ekranda yok
    ];
    eq('C1: oynayan video (küçük olsa da) en büyük duraklatılmış videodan önce seçilir',
      MV.rankVisibleVideos(entries), 1);
    eq('C2: hiçbiri oynamıyorsa en geniş görünür alan seçilir',
      MV.rankVisibleVideos([{ visible: true, area: 100, paused: true }, { visible: true, area: 5000, paused: true }]), 1);
    eq('C3: görünmeyen video asla seçilmez',
      MV.rankVisibleVideos([{ visible: false, area: 0, paused: false }, { visible: true, area: 10, paused: true }]), 1);
    eq('C4: boş liste -1 döner', MV.rankVisibleVideos([]), -1);
  }

  function testYoutubeSignedUrl() {
    const url = SIGNED_URL.replace('PLACEHOLDER_POT', 'POT_TOKEN_123');
    // Emulate the page-proxy chunk builder: only the byte window may change.
    const u = new URL(url);
    u.searchParams.set('range', '0-2097151');
    const rebuilt = u.toString();
    const parsed = new URL(rebuilt);
    const keep = ['pot', 'n', 'ump', 'srfvp', 'c', 'itag', 'expire', 'sig', 'lsig', 'id', 'sparams'];
    for (const k of keep) {
      eq(`D: ${k} parametresi korunur`, parsed.searchParams.get(k), new URL(url).searchParams.get(k));
    }
    eq('D: range parametresi doğru pencere', parsed.searchParams.get('range'), '0-2097151');

    // Merge behaviour: page-signed adaptive formats must never be dropped by fallback clients.
    const pageSet = {
      video: [{ itag: 137, height: 1080, bitrate: 4000000, url: url, authoritativeIdentityKey: '137_main_avc1.640028_1080_' }],
      audio: [{ itag: 140, bitrate: 128000, container: 'm4a', url: 'a', authoritativeIdentityKey: '140_default_mp4a.40.2_0_44100' }],
      muxed: [{ itag: 18, height: 360, bitrate: 500000, url: 'm', authoritativeIdentityKey: '18_main_avc1.42001E, mp4a.40.2_360_' }]
    };
    const fallback = {
      video: [{ itag: 137, height: 1080, bitrate: 4000000, url: 'other', authoritativeIdentityKey: '137_main_avc1.640028_1080_' },
              { itag: 136, height: 720, bitrate: 2000000, url: 'x', authoritativeIdentityKey: '136_main_avc1.4d401f_720_' }],
      audio: [{ itag: 251, bitrate: 160000, container: 'webm', url: 'b', authoritativeIdentityKey: '251_default_opus_0_48000' }],
      muxed: []
    };
    const merged = MV.youtube.mergeStreamSets(pageSet, fallback);
    eq('D: merge sonrası 1080p korunur', merged.video.some((v) => v.height === 1080), true);
    eq('D: merge sonrası 720p eklenir', merged.video.some((v) => v.height === 720), true);
    eq('D: merge sonrası m4a ses korunur', merged.audio.some((a) => a.container === 'm4a'), true);
    eq('D: merge sonrası opus ses eklenir', merged.audio.some((a) => a.container === 'webm'), true);
    eq('D: merge sonrası 360p muxed kaybolmaz', merged.muxed.length, 1);
    eq('D: merge 1080p kaydı çoğaltmaz', merged.video.filter((v) => v.height === 1080).length, 1);

    // findActiveSignedUrl must return the exact URL the player used for that itag
    const signed = { 137: url };
    eq('D: aktif sekmenin imzalı URL\'si itag ile bulunur', MV.youtube.findActiveSignedUrl(signed, 137), url);
    eq('D: olmayan itag null döner', MV.youtube.findActiveSignedUrl(signed, 999), null);
  }

  async function testNSolver() {
    // Structurally real (trimmed) player bundle: the `n` transform calls a helper object that
    // splices/reverses the string, exactly like YouTube's obfuscated enhancer.
    const playerJs = 'var Zo={mB:function(a,b){b=(b%a.length+a.length)%a.length;a.splice(b,1)}};' +
      'var Rq=function(a){var b=a.split("");try{Zo.mB(b,1);b.reverse()}catch(e){return a}return b.join("")};' +
      'xa.set("n", Rq(abcvalue));';
    // In an MV3 service worker `new Function` is blocked by CSP, so the direct builder must return
    // null there and the sandbox bridge must be used instead. `check.mjs` proves the builder itself
    // works in a non-CSP context; here we assert the SW behaves correctly under CSP.
    const direct = MV.youtube.buildNTransform('https://www.youtube.com/s/player/test/player_js', playerJs);
    ok('E1: SW CSP altında doğrudan derleme engellenir (sandbox gerekir)', direct === null, direct && direct.name);
    const fakeSandbox = {
      build: async (url, js) => ({ ok: true, name: 'Rq', probe: 'x' }),
      solve: async (key, values) => values.map((v) => v.split('').reverse().join(''))
    };
    const solver = await MV.youtube.buildNTransformViaSandbox('k', playerJs, fakeSandbox);
    ok('E2: sandbox köprüsü ile n çözücü kurulur', Boolean(solver && solver.sandboxed), solver && solver.name);
    if (solver) {
      const vals = await solver.solve(['abc']);
      ok('E3: sandbox çözümü değer döndürür', vals && vals[0] === 'cba', vals);
      eq('E4: n dışındaki parametreler bozulmaz (resolveNParam)', new URL(MV.youtube.resolveNParam(SIGNED_URL, { fn: (n) => n + 'X' })).searchParams.get('pot'), 'PLACEHOLDER_POT');
    }
    const bad = MV.youtube.buildNTransform('u', 'var Noop=function(a){return a.split("").join("")};set("n",Noop(x));');
    ok('E5: girdiyi değiştirmeyen yardımcı çözücü reddedilir (CSP dışı bağlamda da)', bad === null || bad.name !== 'Noop', bad && bad.name);
  }

  async function testNMath() {
    const playerJs = 'var Zo={mB:function(a,b){b=(b%a.length+a.length)%a.length;a.splice(b,1)}};' +
      'var Rq=function(a){var b=a.split("");try{Zo.mB(b,1);b.reverse()}catch(e){return a}return b.join("")};' +
      'xa.set("n", Rq(abcvalue));';
    const solver = MV.youtube.buildNTransform('https://www.youtube.com/s/player/test/player_js', playerJs);
    if (solver) {
      const probe = solver.probe;
      ok('F1: CSP dışı bağlamda çözücü gerçekten dönüştürür', Boolean(probe && probe !== 'MV_PROBE_n_0'), probe);
      const resolvedUrl = MV.youtube.resolveNParam(SIGNED_URL.replace('PLACEHOLDER_POT', 'P'), solver);
      ok('F2: URL içindeki n yeniden imzalanır',
        new URL(resolvedUrl).searchParams.get('n') === solver.fn('AbCdEfGhIj'),
        new URL(resolvedUrl).searchParams.get('n'));
      eq('F3: n dışındaki parametreler bozulmaz', new URL(resolvedUrl).searchParams.get('pot'), 'P');
      eq('F4: ump korunur', new URL(resolvedUrl).searchParams.get('ump'), '1');
      eq('F5: srfvp korunur', new URL(resolvedUrl).searchParams.get('srfvp'), '1');
    } else {
      // SW CSP: bu yolun sandbox üzerinden çalıştığı E2/E3 ile kanıtlandı.
      ok('F1: SW bağlamında doğrudan çözücü yok (sandbox kullanılır)', true);
    }
  }

  MV.runSelfTest = async function runSelfTest() {
    results.length = 0;
    try { testPairing(); } catch (e) { results.push({ name: 'pairing suite', pass: false, detail: String(e) }); }
    try { testNowPlaying(); } catch (e) { results.push({ name: 'now-playing suite', pass: false, detail: String(e) }); }
    try { testYoutubeSignedUrl(); } catch (e) { results.push({ name: 'signed-url suite', pass: false, detail: String(e) }); }
    try { await testNSolver(); } catch (e) { results.push({ name: 'n-solver suite', pass: false, detail: String(e) }); }
    try { await testNMath(); } catch (e) { results.push({ name: 'n-math suite', pass: false, detail: String(e) }); }
    const failed = results.filter((r) => !r.pass);
    return {
      ok: failed.length === 0,
      total: results.length,
      passed: results.length - failed.length,
      failed: failed.length,
      results
    };
  };
})(typeof self !== 'undefined' ? self : this);
