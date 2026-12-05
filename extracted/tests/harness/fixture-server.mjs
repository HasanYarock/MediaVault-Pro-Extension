import { execFileSync } from 'node:child_process';
/**
 * fixture-server.mjs — Local Meta/Reel fixture server for MediaVault Pro E2E tests.
 * Ported & adapted from chromium-download-manager/tests/harness/fixture-server.mjs.
 *
 * Routes:
 *   /facebook/reel            -> FB reel with separate video_only (720p + 480p) + audio sharing efg.video_id
 *   /instagram/reel           -> IG reel with separate video_only (720p + 480p) + audio sharing efg.video_id
 *   /instagram/prefetch-3     -> 1 active playing reel + 2 offscreen prefetched reels (different video_ids)
 *   /thumbnail/fallback       -> Broken poster (404) + valid og:image fallback test
 *   /thumbnail/all-broken     -> All thumbnail candidates 404 -> placeholder SVG test
 *   /media/:name              -> Range-capable MP4/M4A binary streaming
 *   /thumb/:name              -> JPEG thumbnails (and intentional 404 for broken-*.jpg)
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { ensureTestMedia } from './make-media.mjs';

export function encodeEfg(obj) {
  return encodeURIComponent(Buffer.from(JSON.stringify(obj), 'utf8').toString('base64'));
}

function serveMediaFile(req, res, filePath, contentType) {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const range = req.headers.range;
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', contentType);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');

  if (range) {
    const m = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (m) {
      const start = parseInt(m[1], 10);
      const end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': end - start + 1
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
  }
  res.writeHead(200, { 'Content-Length': total });
  fs.createReadStream(filePath).pipe(res);
}

export async function startFixtureServer(mediaDir) {
  const media = ensureTestMedia(mediaDir);

  const mediaMap = {
    'fb-video-720p.mp4': { file: media.fbVideo720, type: 'video/mp4' },
    'fb-video-480p.mp4': { file: media.fbVideo480, type: 'video/mp4' },
    'fb-audio.m4a': { file: media.fbAudio, type: 'audio/mp4' },
    'ig-video-720p.mp4': { file: media.igVideo720, type: 'video/mp4' },
    'ig-video-480p.mp4': { file: media.igVideo480, type: 'video/mp4' },
    'ig-audio.m4a': { file: media.igAudio, type: 'audio/mp4' },
    'content-A.mp4': { file: media.contentA, type: 'video/mp4' },
    'content-B.mp4': { file: media.contentB, type: 'video/mp4' },
    'content-C.mp4': { file: media.contentC, type: 'video/mp4' }
  };

  const thumbMap = {
    'poster-fb.jpg': media.posterFb,
    'poster-ig.jpg': media.posterIg,
    'og-thumb.jpg': media.ogThumb
  };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const p = u.pathname;
    const base = `http://${req.headers.host}`;

    if (p.startsWith('/media/')) {
      const name = path.basename(p);
      const entry = mediaMap[name];
      if (!entry) { res.writeHead(404); res.end('Not found'); return; }
      serveMediaFile(req, res, entry.file, entry.type);
      return;
    }

    if (p.startsWith('/thumb/')) {
      const name = path.basename(p);
      const file = thumbMap[name];
      if (!file) { res.writeHead(404); res.end('Broken thumbnail'); return; }
      const buf = fs.readFileSync(file);
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': buf.length,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      });
      res.end(buf);
      return;
    }

    // ---- v2.7 generic MSE-only player: NO media URL and NO manifest, only MSE segments --------
    // (the "complex site" shape: the page fetches .m4s pieces and feeds them to MediaSource).
    if (p === '/generic/stream/seg-all.m4s') {
      const file = path.join(mediaDir, 'generic-frag.mp4');
      if (!fs.existsSync(file)) {
        execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25',
          '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '40', '-c:v', 'libx264', '-preset', 'ultrafast',
          '-b:v', '600k', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k',
          '-movflags', 'frag_keyframe+empty_moov+default_base_moof', file]);
      }
      const buf = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': 'video/iso.segment', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
      res.end(buf);
      return;
    }
    // ---- v2.7 multi-language HLS: master with SEPARATE audio renditions (tr/en) + subtitles ----
    if (p.startsWith('/generic/ml/') || /^\/generic\/spa\/\d+\/[\w.-]+$/.test(p)) {
      const dir = path.join(mediaDir, 'ml-hls');
      if (!fs.existsSync(path.join(dir, 'master.m3u8'))) {
        fs.mkdirSync(dir, { recursive: true });
        const ff = (args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { cwd: dir });
        for (const [h, w, br] of [[720, 1280, '900k'], [360, 640, '300k']]) {
          ff(['-f', 'lavfi', '-i', `testsrc2=size=${w}x${h}:rate=25`, '-t', '8', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', br,
            '-pix_fmt', 'yuv420p', '-an', '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod', '-hls_segment_filename', `v${h}_%03d.ts`, `v${h}.m3u8`]);
        }
        for (const [lang, fq] of [['tr', 440], ['en', 880]]) {
          ff(['-f', 'lavfi', '-i', `sine=frequency=${fq}:sample_rate=44100`, '-t', '8', '-c:a', 'aac', '-b:a', '96k', '-vn',
            '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod', '-hls_segment_filename', `a_${lang}_%03d.ts`, `a_${lang}.m3u8`]);
        }
        fs.writeFileSync(path.join(dir, 's_tr.vtt'), 'WEBVTT\n\n00:00:00.000 --> 00:00:03.000\nMerhaba dünya\n\n00:00:03.000 --> 00:00:07.000\nİkinci satır\n');
        fs.writeFileSync(path.join(dir, 's_tr.m3u8'), '#EXTM3U\n#EXT-X-TARGETDURATION:8\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:8.0,\ns_tr.vtt\n#EXT-X-ENDLIST\n');
        fs.writeFileSync(path.join(dir, 'master.m3u8'), [
          '#EXTM3U',
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Türkçe",LANGUAGE="tr",DEFAULT=YES,AUTOSELECT=YES,URI="a_tr.m3u8"',
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=NO,AUTOSELECT=YES,URI="a_en.m3u8"',
          '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="Türkçe",LANGUAGE="tr",DEFAULT=NO,AUTOSELECT=YES,URI="s_tr.m3u8"',
          '#EXT-X-STREAM-INF:BANDWIDTH=1100000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aud",SUBTITLES="sub"',
          'v720.m3u8',
          '#EXT-X-STREAM-INF:BANDWIDTH=450000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2",AUDIO="aud",SUBTITLES="sub"',
          'v360.m3u8', ''
        ].join('\n'));
      }
      const name = path.basename(p);
      const file = path.join(dir, name);
      if (!/^[\w.-]+$/.test(name) || !fs.existsSync(file)) { res.writeHead(404); res.end('nf'); return; }
      const type = name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : name.endsWith('.vtt') ? 'text/vtt' : 'video/mp2t';
      const buf = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      res.end(buf);
      return;
    }
    if (p === '/generic/ml-player') {
      // An hls.js-shaped player: the master is fetched, the element plays a blob (MediaSource).
      const html = `<!doctype html><html lang="tr"><head><meta charset="utf-8">
<title>Çok Dilli Klip</title><meta property="og:title" content="Çok Dilli Klip"></head>
<body style="margin:0;background:#111"><video id="player" muted autoplay playsinline style="width:800px;height:450px;display:block"></video>
<script>
(async () => {
  await (await fetch('/generic/ml/master.m3u8')).text();
  const v = document.getElementById('player');
  const ms = new MediaSource();
  v.src = URL.createObjectURL(ms);
  await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
  const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.64001f, mp4a.40.2"');
  sb.appendBuffer(await (await fetch('/generic/stream/seg-all.m4s')).arrayBuffer());
  await new Promise((r) => sb.addEventListener('updateend', r, { once: true }));
  v.play().catch(() => {});
})();
</script></body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (p === '/generic/mse-player') {
      const html = `<!doctype html><html lang="tr"><head><meta charset="utf-8">
<title>Karmaşık Oynatıcı Klip</title><meta property="og:title" content="Karmaşık Oynatıcı Klip">
<meta property="og:image" content="${base}/thumb/og-thumb.jpg"></head>
<body style="margin:0;background:#111"><video id="player" muted autoplay playsinline style="width:800px;height:450px;display:block"></video>
<script>
(async () => {
  const v = document.getElementById('player');
  const ms = new MediaSource();
  v.src = URL.createObjectURL(ms);
  await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
  const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.64001f, mp4a.40.2"');
  const buf = await (await fetch('/generic/stream/seg-all.m4s')).arrayBuffer();
  sb.appendBuffer(buf);
  await new Promise((r) => sb.addEventListener('updateend', r, { once: true }));
  v.play().catch(() => {});
})();
</script></body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // ---- v2.8 DAVRANIŞ FİKSTÜRLERİ (site adı yok; teşhis edilen davranışların kendisi) -----------
    // (a) Ana oynatıcının dosya adı "vid_240p.mp4" (önizleme sanılıyordu) + oynatıcı API'sinde kalite
    //     listesi + sayfanın ayrıca çektiği başıboş bir dosya + küçük-resim VTT + gerçek altyazı VTT.
    if (p.startsWith('/generic/jw/')) {
      const name = path.basename(p);
      if (name === 'thumbs.vtt' || name === 'subs_tr.vtt') {
        const body = name === 'thumbs.vtt'
          ? 'WEBVTT\n\n00:00:00.000 --> 00:00:05.000\n/generic/jw/sprite.jpg#xywh=0,0,160,90\n\n00:00:05.000 --> 00:00:10.000\n/generic/jw/sprite.jpg#xywh=160,0,160,90\n'
          : 'WEBVTT\n\n00:00:00.000 --> 00:00:03.000\nMerhaba altyazı\n\n00:00:03.000 --> 00:00:06.000\nİkinci satır\n';
        res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
        res.end(body);
        return;
      }
      const file = p.includes('/videofile/') ? media.contentC : (name.includes('720') ? media.contentA : media.contentB);
      serveMediaFile(req, res, file, 'video/mp4');
      return;
    }
    if (p === '/generic/jw-player') {
      const html = `<!doctype html><html lang="tr"><head><meta charset="utf-8">
<title>Oynatıcı API Klibi</title><meta property="og:title" content="Oynatıcı API Klibi"></head>
<body style="margin:0;background:#111">
<video id="player" class="jw-video" muted autoplay playsinline loop style="width:800px;height:450px;display:block"
  src="/generic/jw/vid_240p.mp4?secure=1796408876-aaa"></video>
<script>
window.jwplayer = function () { return { getPlaylistItem: function () { return { sources: [
  { file: '/generic/jw/vid_240p.mp4?secure=1796408876-aaa', label: '240p' },
  { file: '/generic/jw/vid_480p.mp4?secure=1796408876-bbb', label: '480p' },
  { file: '/generic/jw/vid_720p.mp4?secure=1796408876-ccc', label: '720p' }
] }; } }; };
fetch('/generic/jw/videofile/225799594_456239232.mp4').then((r) => r.arrayBuffer()).catch(() => {});
fetch('/generic/jw/thumbs.vtt').then((r) => r.text()).catch(() => {});
fetch('/generic/jw/subs_tr.vtt').then((r) => r.text()).catch(() => {});
document.getElementById('player').play().catch(() => {});
</script></body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    // ---- v2.9 SAYFA KATALOĞU fixtures (site adı yok) -------------------------------------------
    // Akış adresleri kimlik TAŞIMAZ (rastgele yol + mime_type=video); kimlik/açıklama/yazar/kapak yalnızca
    // sayfanın JSON'undadır. Oynatıcı blob'tan oynar ve erişilebilirlik etiketi geneldir ("Embedded video").
    if (p.startsWith('/generic/cat/v/')) {
      serveMediaFile(req, res, p.includes('Birinci') ? media.contentA : (p.includes('Ikinci') ? media.contentB : media.contentC), 'video/mp4');
      return;
    }
    const catItem = (n, id, author, desc, cover, play, alt) => ({
      id, desc, author: { id: '6900000000000000999', uniqueId: author, nickname: author.toUpperCase() },
      video: { id, cover: `${base}/thumb/${cover}?c=${n}`, playAddr: `${base}/generic/cat/v/${play}/?mime_type=video_mp4&bt=9`,
        bitrateInfo: [{ GearName: 'lower', PlayAddr: { UrlList: [`${base}/generic/cat/v/${alt}/?mime_type=video_mp4&bt=4`] } }] }
    });
    const catItems = () => [
      catItem(1, '7500000000000000001', 'birinci_kanal', 'Birinci klip açıklaması', 'poster-fb.jpg', 'oBirinciPLAYaaaaaaaaaaaa', 'oBirinciLOWaaaaaaaaaaaaa'),
      catItem(2, '7500000000000000002', 'ikinci_kanal', 'İkinci klip açıklaması', 'poster-ig.jpg', 'oIkinciPLAYbbbbbbbbbbbbb', 'oIkinciLOWbbbbbbbbbbbbbb')
    ];
    // (c) Gönderi sayfası: oynatıcı doğrudan .mp4 oynar, etiketi geneldir; ad/yazar/kapak gönderi
    //     JSON'unun iç içe kutularındadır (yazar `core.user_results.result.legacy.screen_name`).
    if (p === '/generic/cat/api/post') {
      const vid = `${base}/generic/cat/v/ext_tw_Dortluk9q8w7e6r/pu/vid/720x1280/Dortluk.mp4?tag=12`;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ data: { postResult: { result: { rest_id: '7600000000000000004',
        core: { user_results: { result: { legacy: { screen_name: 'dort_yazar', name: 'Dört Yazar' } } } },
        legacy: { full_text: 'Bunu ben yaptım, dördüncü gönderi https://t.co/xyz', extended_entities: { media: [{ id_str: '7600000000000000444',
          media_url_https: `${base}/thumb/poster-fb.jpg?c=4`, type: 'video',
          video_info: { variants: [{ content_type: 'video/mp4', bitrate: 950000, url: vid }] } }] } } } } } }));
      return;
    }
    if (p.startsWith('/generic/cat/post/')) {
      const html = `<!doctype html><html lang="tr"><head><meta charset="utf-8"><title>Örnek Ağ'da Dört Yazar: "Bunu ben yaptım…"</title></head>
<body style="margin:0;background:#111;color:#eee"><div id="app"></div>
<script>
(async () => {
  const r = await (await fetch('/generic/cat/api/post')).json();
  const m = r.data.postResult.result.legacy.extended_entities.media[0];
  const el = document.createElement('video');
  el.muted = true; el.loop = true; el.playsInline = true; el.setAttribute('aria-label', 'Embedded video');
  el.style.cssText = 'width:560px;height:420px;display:block';
  el.src = m.video_info.variants[0].url;
  document.getElementById('app').appendChild(el);
  el.play().catch(() => {});
})();
</script></body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (p === '/generic/cat/api/search') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ status_code: 0, data: catItems().map((item) => ({ type: 1, item })) }));
      return;
    }
    // (a) Arama ızgarası → sayfa içi gezinme ile detay "penceresi". Detay oynatıcısının yanında BAŞKA bir
    //     öğenin bağlantısı (öneri) vardır; doğru öğeyi sayfa adresindeki kimlik belirler.
    if (p === '/generic/cat/search' || p.startsWith('/generic/cat/@')) {
      const ssr = p.startsWith('/generic/cat/@uc_kanal/') ? `<script type="application/json" id="__INITIAL_STATE__">${JSON.stringify({ detail: { itemInfo: { itemStruct:
        catItem(3, '7500000000000000003', 'uc_kanal', 'Üçüncü klip sunucudan', 'og-thumb.jpg', 'oUcuncuPLAYcccccccccccc', 'oUcuncuLOWcccccccccccccc') } } })}</script>` : '';
      const html = `<!doctype html><html lang="tr"><head><meta charset="utf-8"><title>Arama sonuçları | Örnek Ağ</title></head>
<body style="margin:0;background:#111;color:#eee">${ssr}<div id="app"></div>
<script>
const playBlob = async (u, w, h, holder) => {
  const buf = await (await fetch(u)).arrayBuffer();
  const el = document.createElement('video');
  el.muted = true; el.loop = true; el.playsInline = true; el.setAttribute('aria-label', 'Embedded video');
  el.style.cssText = 'width:' + w + 'px;height:' + h + 'px;display:block';
  el.src = URL.createObjectURL(new Blob([buf], { type: 'video/mp4' }));
  holder.appendChild(el);
  el.play().catch(() => {});
  return el;
};
(async () => {
  const app = document.getElementById('app');
  if (location.pathname.startsWith('/generic/cat/@uc_kanal/')) {
    const box = document.createElement('div'); app.appendChild(box);
    await playBlob('/generic/cat/v/oUcuncuLOWcccccccccccccc/?mime_type=video_mp4&bt=4', 480, 600, box);
    return;
  }
  const r = await (await fetch('/generic/cat/api/search?q=klip')).json();
  // ızgara: birinci öğenin oynatma adresi önceden indirilir (önizleme)
  await (await fetch(r.data[0].item.video.playAddr)).arrayBuffer();
  await new Promise((x) => setTimeout(x, 1500));
  history.pushState({}, '', '/generic/cat/@ikinci_kanal/video/7500000000000000002?q=klip');
  const modal = document.createElement('div');
  modal.innerHTML = '<div class="player"></div><aside><a href="/generic/cat/@birinci_kanal/video/7500000000000000001">öneri</a></aside>';
  app.appendChild(modal);
  // oynatıcı ikinci öğenin DÜŞÜK bit hızlı adresini seçer (oynatma adresi değil)
  await playBlob(r.data[1].item.video.bitrateInfo[0].PlayAddr.UrlList[0], 480, 600, modal.querySelector('.player'));
})();
</script></body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    // (b) Akış ızgarası: küçük blob/MSE oynatıcı, birkaç önceden indirilmiş akış ve bir arayüz süsü.
    //     Oynayan öğe yalnızca gönderi bağlantısındaki kimlikle tanınabilir.
    if (p.startsWith('/generic/feed/')) {
      const file = p.includes('/static/') ? media.contentC : (p.includes('0001') ? media.contentA : media.contentB);
      serveMediaFile(req, res, file, 'video/mp4');
      return;
    }
    const mseScript = (sel) => `
  const v = ${sel};
  const ms = new MediaSource();
  v.src = URL.createObjectURL(ms);
  await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
  const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.64001f, mp4a.40.2"');
  sb.appendBuffer(await (await fetch('/generic/stream/seg-all.m4s')).arrayBuffer());
  await new Promise((r) => sb.addEventListener('updateend', r, { once: true }));
  v.play().catch(() => {});`;
    if (p === '/generic/feed-player') {
      const html = `<!doctype html><html lang="tr"><head><meta charset="utf-8"><title>Akış Araması</title></head>
<body style="margin:0;background:#111;color:#eee">
<div style="display:flex;gap:12px">
  <div class="item"><a href="/generic/feed/video/7400000000000000001">Birinci</a></div>
  <div class="item"><a href="/generic/feed/video/7400000000000000002"><video id="p" muted playsinline style="width:280px;height:300px;display:block"></video></a></div>
</div>
<script>
(async () => {
  for (const u of ['/generic/feed/7400000000000000001/v.mp4', '/generic/feed/7400000000000000002/v.mp4', '/generic/feed/static/deco_square_v4.mp4']) {
    await (await fetch(u)).arrayBuffer();
  }
  ${mseScript("document.getElementById('p')")}
})();
</script></body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    // (c) Tek sayfa uygulaması: akış listesi ana sayfada indirilir, sonra sayfa içi gezinme olur ve
    //     video (bellekten) ancak yeni "sayfada" oynar; poster kimliği akışın kimliğidir.
    if (p === '/generic/spa-home' || p.startsWith('/generic/spa-status/')) {
      const html = `<!doctype html><html lang="tr"><head><meta charset="utf-8"><title>SPA Ana Sayfa</title></head>
<body style="margin:0;background:#111;color:#eee"><div id="app">ana sayfa</div>
<script>
(async () => {
  if (location.pathname !== '/generic/spa-home') return;
  await (await fetch('/generic/spa/8100000000000000001/master.m3u8')).text();
  await new Promise((r) => setTimeout(r, 3000));
  history.pushState({}, '', '/generic/spa-status/555');
  document.title = 'Durum Sayfası';
  await new Promise((r) => setTimeout(r, 3000));
  await (await fetch('/generic/feed/static/deco_square_v4.mp4')).arrayBuffer();
  const el = document.createElement('video');
  el.muted = true; el.playsInline = true; el.style.cssText = 'width:300px;height:280px;display:block';
  el.setAttribute('poster', '/thumb/og-thumb.jpg?media=8100000000000000001');
  document.getElementById('app').appendChild(el);
  ${mseScript('el')}
})();
</script></body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // ---- v2.2 tube-site fixture: one playing HLS video + preview/ad noise ------------------
    if (p.startsWith('/tube/preview-')) {
      // silent hover previews that used to become cards (350x620 style names)
      const name = path.basename(p);
      const file = name.includes('720') ? media.contentA : media.contentB;
      serveMediaFile(req, res, file, 'video/mp4');
      return;
    }
    if (p.startsWith('/tube/ad-creative')) {
      serveMediaFile(req, res, media.contentC, 'video/mp4');
      return;
    }
    if (p === '/tube/master.m3u8') {
      const body = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=426x240',
        'v240/index.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=1400000,RESOLUTION=854x480',
        'v480/index.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720',
        'v720/index.m3u8',
        ''
      ].join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }
    if (/^\/tube\/v(240|480|720)\/index\.m3u8$/.test(p)) {
      const body = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXTINF:2.0,', `${base}/media/content-A.mp4`, '#EXT-X-ENDLIST', ''].join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }
    // v2.2.2 — pornhub-shaped streams: ONE playlist per quality, each with its own signed token, the
    // numeric clip id in the path. This is what the extension must merge into a single ladder.
    if (p.startsWith('/hls/videos/')) {
      const q = u.search || '';
      const body = p.includes('master')
        ? [
            '#EXTM3U',
            '#EXT-X-VERSION:3',
            `#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720`,
            `${p.replace(/master\.m3u8$/, 'index-v1-a1.m3u8')}${q}`,
            ''
          ].join('\n')
        : ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXTINF:2.0,', `${base}/media/content-A.mp4`, '#EXT-X-ENDLIST', ''].join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }

    if (p === '/tube/watch') {
      const master = `${base}/tube/master.m3u8`;
      const previews = Array.from({ length: 6 }, (_, i) => `${base}/tube/preview-${i}-350x620.mp4`);
      const html = `<!doctype html>
<html lang="tr"><head><meta charset="utf-8">
<title>Tube Test Klip - Ornek Video</title>
<meta property="og:title" content="Tube Test Klip">
<meta property="og:image" content="${base}/thumb/og-thumb.jpg">
<style>body{margin:0;background:#0b0b0b;color:#fff;font-family:sans-serif;padding:14px}
video{width:560px;height:315px;background:#000;display:block}
.grid{display:flex;gap:6px;margin-top:10px}.grid video{width:96px;height:140px}</style>
</head><body>
<h1>Tube Test Klip</h1>
<video id="player" poster="${base}/thumb/poster-ig.jpg" src="${base}/media/content-A.mp4" autoplay loop muted playsinline controls style="width:640px;height:360px" data-hls="${master}"></video>
<div class="grid">${previews.map((u) => `<video muted loop playsinline preload="auto" src="${u}"></video>`).join('')}</div>
<video id="ad" muted autoplay playsinline src="${base}/tube/ad-creative-1207850_video.mp4" style="width:300px;height:250px"></video>
<script>
  // v2.2.3 — the player's own source table, exactly like pornhub's flashvars.mediaDefinitions:
  // every quality is a separate signed URL and the page (not a master playlist) is the source of truth.
  var flashvars_451146941 = {
    "video_title": "Tube Test Klip",
    "mediaDefinitions": [
      { "format": "mp4", "quality": "240", "videoUrl": "${base}/hls/videos/202404/16/451146941/240P_400K_451146941.mp4/index-v1-a1.m3u8?h=h240&e=1" },
      { "format": "mp4", "quality": "480", "videoUrl": "${base}/hls/videos/202404/16/451146941/480P_1000K_451146941.mp4/index-v1-a1.m3u8?h=h480&e=1" },
      { "format": "mp4", "quality": "720", "videoUrl": "${base}/hls/videos/202404/16/451146941/720P_2000K_451146941.mp4/index-v1-a1.m3u8?h=h720&e=1" },
      { "format": "hls", "quality": "1080", "videoUrl": "${base}/hls/videos/202404/16/451146941/1080P_4000K_451146941.mp4/master.m3u8?h=h1080&e=1" },
      { "format": "mp4", "quality": "", "remote": true, "videoUrl": "${base}/video/get_media_definitions_v2" }
    ]
  };
  // Prefetch previews (this is what makes tube sites capture a dozen cards) + fire the ad creative.
  (async () => {
    for (const u of ${JSON.stringify(previews)}) { fetch(u).then(r => r.arrayBuffer()).catch(() => {}); }
    fetch(${JSON.stringify(`${base}/tube/ad-creative-1207850_video.mp4`)}).then(r => r.arrayBuffer()).catch(() => {});
    // the real player also pulls its HLS master, which is what carries the quality ladder
    fetch(${JSON.stringify(master)}).then(r => r.text()).catch(() => {});
    // pornhub-shaped sibling renditions of the SAME clip id (451146941): different dirs, different tokens
    for (const u of [
      '${base}/hls/videos/202404/16/451146941/720P_4000K_451146941.mp4/index-v1-a1.m3u8?h=aaa&e=1',
      '${base}/hls/videos/202404/16/451146941/1080P_4000K_451146941.mp4/master.m3u8?h=bbb&e=2',
      '${base}/hls/videos/202404/16/451146941/1080P_4000K_451146941.mp4/index-v1-a1.m3u8?h=ccc&e=3'
    ]) { fetch(u).then(r => r.text()).catch(() => {}); }
    const v = document.getElementById('player');
    document.querySelectorAll('.grid video').forEach((p) => p.play().catch(() => {}));
    v.play().catch(() => {});
  })();
  // v2.2.3 — a real tube SPA swaps the clip in place: title flips, the player loads the NEW clip's own
  // asset and the page publishes the NEW clip's complete quality table (same id, new content).
  // Test hook: window.__mvSwitchClip() (used by the stage after the first card is measured).
  window.__mvSwitchClip = function () {
    const B = '999888777';
    document.title = 'Tube Test Klip II - Ornek Video';
    history.pushState({}, '', '/tube/watch?viewkey=' + B);
    window["flashvars_" + B] = {
      "video_id": B,
      "video_title": "Tube Test Klip II",
      "mediaDefinitions": [
        { "format": "mp4", "quality": "720", "videoUrl": "${base}/hls/videos/202404/16/" + B + "/720P_2000K_" + B + ".mp4/index-v1-a1.m3u8?h=n720&e=5" },
        { "format": "mp4", "quality": "1080", "videoUrl": "${base}/hls/videos/202404/16/" + B + "/1080P_4000K_" + B + ".mp4/index-v1-a1.m3u8?h=n1080&e=5" }
      ]
    };
    const p2 = document.getElementById('player');
    if (p2) { p2.src = '/media/content-B.mp4'; p2.play().catch(() => {}); }
  };
</script>
</body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // v2.2.3 — xhamster-shaped page: window.initials.xplayerSettings.sources
    if (p === '/xhamster/videos/demo-clip') {
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>XH Test Klip - xHamster</title></head>
<body><h1>XH Test Klip</h1>
<video id="player" src="${base}/media/content-A.mp4" autoplay loop muted playsinline style="width:640px;height:360px"></video>
<video class="thumb-preview" src="${base}/tube/preview-0-350x620.mp4" muted loop autoplay playsinline style="width:96px"></video>
<script>
// Real xhamster asks several HLS masters while switching qualities; the player re-requests them, so the
// extension used to list "HLS Akış · Video (Sesli)" once per master URL.
for (const u of ['/xhcdn/hls/master.m3u8', '/xhcdn/hls/master.m3u8?h=2', '/xhcdn/hls/master.m3u8?h=3', '/xhcdn/hls/master.m3u8?h=4']) {
  fetch(u).then((r) => r.text()).catch(() => {});
}
window.initials = {
  "videoModel": { "title": "XH Test Klip" },
  "xplayerSettings": { "sources": {
    "hls": { "url": "${base}/xhcdn/hls/master.m3u8", "fallback": "" },
    "standard": {
      "2160": [ { "url": "${base}/xhcdn/2160p.h264.mp4", "label": "2160p" } ],
      "1080": [ { "url": "${base}/xhcdn/1080p.h264.mp4", "label": "1080p" } ],
      "720":  [ { "url": "${base}/xhcdn/720p.h264.mp4", "label": "720p" } ],
      "480":  [ { "url": "${base}/xhcdn/480p.h264.mp4", "label": "480p" } ]
    } } }
};
</script></body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // xvideos' own HLS master: a single MOV rendition (that is what the page really serves)
    if (p === '/xvcdn/hls/hls.m3u8') {
      const body = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-TARGETDURATION:10',
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXTINF:10,',
        'seg-1.m4s',
        '#EXT-X-ENDLIST'
      ].join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }

    // v2.2.3 — xvideos-shaped page: html5player.setVideo* calls
    if (p === '/xvideos/video22833069/demo') {
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>XV Test Klip&#039;s &quot;shoddy&quot; work - XVIDEOS.COM</title></head>
<body><h1>XV Test Klip's "shoddy" work</h1>
<video id="html5video" src="${base}/media/content-A.mp4" autoplay loop muted playsinline style="width:640px;height:360px"></video>
<script>
var html5player = new HTML5Player('html5video', '22833069');
html5player.setVideoTitle('XV Test Klip&#039;s &quot;shoddy&quot; work');
html5player.setVideoUrlLow('${base}/xvcdn/3gp/xv_240p.mp4');
html5player.setVideoUrlHigh('${base}/xvcdn/mp4/xv_1440p.mp4');
html5player.setVideoUrlLow('${base}/xvcdn/3gp/xv_240p.mp4');
html5player.setVideoHLS('${base}/xvcdn/hls/hls.m3u8');
</script></body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // v2.2.3 — pornhub's remote leg: only the high qualities live here, fetched with the page session.
    if (p === '/video/get_media_definitions_v2') {
      const body = JSON.stringify([
        { quality: '1080', format: 'mp4', videoUrl: `${base}/hls/videos/202404/16/451146941/1080P_4000K_451146941.mp4/index-v1-a1.m3u8?h=remote1080` },
        { quality: '720', format: 'mp4', videoUrl: `${base}/hls/videos/202404/16/451146941/720P_2000K_451146941.mp4/index-v1-a1.m3u8?h=remote720` }
      ]);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(body);
      return;
    }

    if (p === '/facebook/reel') {
      const vid = '9001001001';
      const efg720 = encodeEfg({ video_id: vid, vencode_tag: 'dash_h264_720p' });
      const efg480 = encodeEfg({ video_id: vid, vencode_tag: 'dash_h264_480p' });
      const efgAud = encodeEfg({ video_id: vid, vencode_tag: 'dash_aac_audio' });
      const v720 = `${base}/media/fb-video-720p.mp4?efg=${efg720}`;
      const v480 = `${base}/media/fb-video-480p.mp4?efg=${efg480}`;
      const aud = `${base}/media/fb-audio.m4a?efg=${efgAud}`;
      const html = `<!doctype html>
<html lang="tr">
<head>
  <meta charset="utf-8">
  <title>Facebook Reel Test Klip</title>
  <meta property="og:title" content="Facebook Reel Test Klip">
  <meta property="og:image" content="${base}/thumb/og-thumb.jpg">
  <style>body{margin:0;background:#111;color:#fff;font-family:sans-serif;padding:16px;} video{width:480px;height:270px;background:#000;display:block;}</style>
</head>
<body>
  <article>
    <h1>Facebook Reel Test Klip</h1>
    <video id="reelVideo" data-video-id="${vid}" poster="${base}/thumb/poster-fb.jpg" src="${v720}" autoplay muted loop playsinline controls></video>
  </article>
  <script>
    // Simulate Meta DASH player fetching separate video-only variants + audio-only track sharing efg.video_id
    (async () => {
      await fetch(${JSON.stringify(v720)}).then(r => r.arrayBuffer()).catch(() => {});
      await fetch(${JSON.stringify(v480)}).then(r => r.arrayBuffer()).catch(() => {});
      await fetch(${JSON.stringify(aud)}).then(r => r.arrayBuffer()).catch(() => {});
      const v = document.getElementById('reelVideo');
      v.play().catch(() => {});
    })();
  </script>
</body>
</html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (p === '/instagram/reel') {
      const vid = '8002002002';
      const efg720 = encodeEfg({ video_id: vid, vencode_tag: 'dash_h264_720p' });
      const efg480 = encodeEfg({ video_id: vid, vencode_tag: 'dash_h264_480p' });
      const efgAud = encodeEfg({ video_id: vid, vencode_tag: 'dash_aac_audio' });
      const v720 = `${base}/media/ig-video-720p.mp4?efg=${efg720}`;
      const v480 = `${base}/media/ig-video-480p.mp4?efg=${efg480}`;
      const aud = `${base}/media/ig-audio.m4a?efg=${efgAud}`;
      const html = `<!doctype html>
<html lang="tr">
<head>
  <meta charset="utf-8">
  <title>Instagram Reel Test Klip</title>
  <meta property="og:title" content="Instagram Reel Test Klip">
  <meta property="og:image" content="${base}/thumb/og-thumb.jpg">
  <style>body{margin:0;background:#000;color:#fff;font-family:sans-serif;padding:16px;} video{width:320px;height:568px;background:#000;display:block;}</style>
</head>
<body>
  <article data-e2e="reel">
    <h1>Instagram Reel Test Klip</h1>
    <video id="reelVideo" data-video-id="${vid}" poster="${base}/thumb/poster-ig.jpg" src="${v720}" autoplay muted loop playsinline controls></video>
  </article>
  <script>
    (async () => {
      await fetch(${JSON.stringify(v720)}).then(r => r.arrayBuffer()).catch(() => {});
      await fetch(${JSON.stringify(v480)}).then(r => r.arrayBuffer()).catch(() => {});
      await fetch(${JSON.stringify(aud)}).then(r => r.arrayBuffer()).catch(() => {});
      const v = document.getElementById('reelVideo');
      v.play().catch(() => {});
    })();
  </script>
</body>
</html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (p === '/instagram/prefetch-3') {
      const reels = [
        { vid: '7001001', active: true },
        { vid: '7002002', active: false },
        { vid: '7003003', active: false }
      ];
      const urls = reels.map((r) => ({
        vid: r.vid,
        active: r.active,
        v720: `${base}/media/ig-video-720p.mp4?efg=${encodeEfg({ video_id: r.vid, vencode_tag: 'dash_h264_720p' })}`,
        v480: `${base}/media/ig-video-480p.mp4?efg=${encodeEfg({ video_id: r.vid, vencode_tag: 'dash_h264_480p' })}`,
        aud: `${base}/media/ig-audio.m4a?efg=${encodeEfg({ video_id: r.vid, vencode_tag: 'dash_aac_audio' })}`
      }));
      const html = `<!doctype html>
<html lang="tr">
<head>
  <meta charset="utf-8">
  <title>Instagram Reels Feed (3 Prefetch)</title>
  <meta property="og:title" content="Instagram Reels Feed">
  <meta property="og:image" content="${base}/thumb/og-thumb.jpg">
  <style>
    body{margin:0;background:#000;color:#fff;font-family:sans-serif;}
    .active-reel{height:640px;padding:16px;}
    .active-reel video{width:320px;height:560px;display:block;background:#111;}
    .offscreen-reel{position:absolute;top:4000px;left:0;width:320px;height:560px;}
    .offscreen-reel video{width:320px;height:560px;}
  </style>
</head>
<body>
  <article class="active-reel" data-e2e="reel">
    <video id="activeReel" data-video-id="${urls[0].vid}" poster="${base}/thumb/poster-ig.jpg" src="${urls[0].v720}" autoplay muted loop playsinline></video>
  </article>
  <article class="offscreen-reel" data-e2e="reel">
    <video id="prefetchReel2" data-video-id="${urls[1].vid}" src="${urls[1].v720}" muted preload="auto"></video>
  </article>
  <article class="offscreen-reel" data-e2e="reel">
    <video id="prefetchReel3" data-video-id="${urls[2].vid}" src="${urls[2].v720}" muted preload="auto"></video>
  </article>
  <script>
    const reels = ${JSON.stringify(urls)};
    (async () => {
      for (const r of reels) {
        await fetch(r.v720).then(x => x.arrayBuffer()).catch(() => {});
        await fetch(r.v480).then(x => x.arrayBuffer()).catch(() => {});
        await fetch(r.aud).then(x => x.arrayBuffer()).catch(() => {});
      }
      document.getElementById('activeReel').play().catch(() => {});
    })();
  </script>
</body>
</html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (p === '/thumbnail/fallback') {
      const vid = '6001001';
      const v720 = `${base}/media/fb-video-720p.mp4?efg=${encodeEfg({ video_id: vid, vencode_tag: 'dash_h264_720p' })}`;
      const aud = `${base}/media/fb-audio.m4a?efg=${encodeEfg({ video_id: vid, vencode_tag: 'dash_aac_audio' })}`;
      // Candidate a (poster) intentionally returns 404 -> must fall back to Candidate b (og:image = 200 OK!)
      const html = `<!doctype html>
<html lang="tr">
<head>
  <meta charset="utf-8">
  <title>Thumbnail Fallback Test</title>
  <meta property="og:image" content="${base}/thumb/og-thumb.jpg">
  <style>body{margin:0;background:#111;color:#fff;} video{width:480px;height:270px;}</style>
</head>
<body>
  <article>
    <video id="v" data-video-id="${vid}" poster="${base}/thumb/broken-404.jpg" src="${v720}" autoplay muted loop playsinline></video>
  </article>
  <script>
    (async () => {
      await fetch(${JSON.stringify(v720)}).then(r => r.arrayBuffer()).catch(() => {});
      await fetch(${JSON.stringify(aud)}).then(r => r.arrayBuffer()).catch(() => {});
      document.getElementById('v').play().catch(() => {});
    })();
  </script>
</body>
</html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (p === '/thumbnail/all-broken') {
      const vid = '6002002';
      const v720 = `${base}/media/fb-video-720p.mp4?efg=${encodeEfg({ video_id: vid, vencode_tag: 'dash_h264_720p' })}`;
      const aud = `${base}/media/fb-audio.m4a?efg=${encodeEfg({ video_id: vid, vencode_tag: 'dash_aac_audio' })}`;
      const html = `<!doctype html>
<html lang="tr">
<head>
  <meta charset="utf-8">
  <title>Thumbnail Placeholder Test</title>
  <meta property="og:image" content="${base}/thumb/broken-og-404.jpg">
  <style>body{margin:0;background:#111;color:#fff;} video{width:480px;height:270px;}</style>
</head>
<body>
  <article>
    <video id="v" data-video-id="${vid}" poster="${base}/thumb/broken-poster-404.jpg" src="${v720}" autoplay muted loop playsinline></video>
  </article>
  <script>
    (async () => {
      await fetch(${JSON.stringify(v720)}).then(r => r.arrayBuffer()).catch(() => {});
      await fetch(${JSON.stringify(aud)}).then(r => r.arrayBuffer()).catch(() => {});
      document.getElementById('v').play().catch(() => {});
    })();
  </script>
</body>
</html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // ---- v5.3 "card A but download B" fixture ------------------------------------------------
    // A Facebook page that carries THREE media of the same uploader plus prefetched neighbours, and
    // whose WATCHED video is content-A (150 frames) while the noise cards are content-B (120) and
    // content-C (180). The delivered file must have exactly 150 frames -> the card never lies.
    if (p === '/live/fb-mixed' || p === '/live/fb-noid' || p === '/live/fb-dashmix'
      || (p === '/reel/8903003003' && u.searchParams.get('f') !== 'dash')
      || (p === '/watch' && u.searchParams.get('f') !== 'dash')) {
      const watched = '8903003003';
      const otherA = '8903003001';
      const otherB = '8903003002';
      const aUrl = `${base}/media/content-A.mp4`;
      const bUrl = `${base}/media/content-B.mp4`;
      const cUrl = `${base}/media/content-C.mp4`;
      const audFor = (id) => `${base}/media/fb-audio.m4a?efg=${encodeEfg({ video_id: id, vencode_tag: 'dash_audio_aac_128kbps' })}`;
      // Flavour selector: which ids the payload exposes (see the comment block at the top of the
      // stage test). `noid` = the watched media has no id anywhere (Meta wrapper objects), `only` =
      // only the neighbour is catalogued, `all` = every media has its real id.
      const flavour = p === '/live/fb-noid' ? (u.searchParams.get('f') || 'all') : 'all';
      // all  : every media carries its id (easiest case)
      // only : ONLY the watched media carries an id (neighbours are id-less AND precede it, which is
      //        exactly the shape that used to make a neighbour the catalogue winner)
      // noid : the watched media has no id anywhere (Meta wrapper objects)
      const withId = (id) => {
        if (flavour === 'noid' && id === watched) return undefined;
        if (flavour === 'preload') return id;
        if (flavour === 'preload-only') return id === watched ? id : undefined;
        if (flavour === 'only' && id !== watched) return undefined;
        return id;
      };
      const json = {
        data: {
          videos: [
            { video_id: withId(otherA), owner: { name: 'Ayni Hesap' }, savable_description: { text: 'Komsu video bir' },
              preferred_thumbnail: { image: { uri: `${base}/thumb/poster-fb.jpg` } },
              videoDeliveryResponseFragment: { videoDeliveryResponseResult: { progressive_urls: [{ progressive_url: bUrl, metadata: { quality: 'HD' } }] } } },
            { video_id: withId(otherB), owner: { name: 'Ayni Hesap' }, savable_description: { text: 'Komsu video iki' },
              preferred_thumbnail: { image: { uri: `${base}/thumb/poster-fb.jpg` } },
              videoDeliveryResponseFragment: { videoDeliveryResponseResult: { progressive_urls: [{ progressive_url: cUrl, metadata: { quality: 'HD' } }] } } },
            { video_id: withId(watched), owner: { name: 'Ayni Hesap' }, savable_description: { text: 'IZLEDIGIM video' },
              preferred_thumbnail: { image: { uri: `${base}/thumb/poster-fb.jpg` } },
              videoDeliveryResponseFragment: { videoDeliveryResponseResult: { progressive_urls: [{ progressive_url: aUrl, metadata: { quality: 'HD' } }] } } }
          ]
        }
      };
      const html = `<!doctype html>
<html lang="tr"><head><meta charset="utf-8">
<title>Izledigim video | Facebook</title>
<meta property="og:image" content="${base}/thumb/poster-fb.jpg">
<style>body{margin:0;background:#111;color:#fff}video{width:360px;height:240px;display:block;margin:4px 0}</style>
</head><body>
<div data-video-id="${watched}">
  <video id="watched" poster="${base}/thumb/poster-fb.jpg" src="${aUrl}" autoplay muted loop playsinline></video>
</div>
<div data-video-id="${otherA}"><video src="${bUrl}" muted loop playsinline></video></div>
<div data-video-id="${otherB}"><video src="${cUrl}" muted loop playsinline></video></div>
<script type="application/json" id="__mv_fixture_catalog">${JSON.stringify(json)}</script>
<script>
  // Facebook-like behaviour: the player PREFETCHES the neighbours first (B, C) and only then the
  // watched media's own streams (A). Any implementation that "takes the latest stream" or "takes the
  // first catalog node" will therefore deliver B or C instead of A.
  (async () => {
    const grab = (u) => fetch(u).then(r => r.arrayBuffer()).catch(() => {});
    const PRELOAD_FIRST = ${JSON.stringify(flavour !== 'preload' && flavour !== 'preload-only')};
    if (PRELOAD_FIRST) {
      await Promise.all([grab(${JSON.stringify(audFor(otherA))}), grab(${JSON.stringify(audFor(otherB))})]);
      await grab(${JSON.stringify(bUrl)});
      await grab(${JSON.stringify(cUrl)});
      await new Promise((r) => setTimeout(r, 500));
      await Promise.all([grab(${JSON.stringify(audFor(watched))}), grab(${JSON.stringify(aUrl)})]);
    } else {
      // Real Facebook: the watched media starts, then the player PRELOADS the queue -> the newest
      // streams on the wire belong to NEIGHBOURS, not to what the user is watching.
      await Promise.all([grab(${JSON.stringify(audFor(watched))}), grab(${JSON.stringify(aUrl)})]);
      document.getElementById('watched').play().catch(() => {});
      await new Promise((r) => setTimeout(r, 1200));
      await grab(${JSON.stringify(bUrl)});
      await grab(${JSON.stringify(cUrl)});
      await Promise.all([grab(${JSON.stringify(audFor(otherA))}), grab(${JSON.stringify(audFor(otherB))})]);
    }
    document.getElementById('watched').play().catch(() => {});
  })();
</script>
</body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    // ---- v5.3 "DASH ladder belongs to someone else" fixture ------------------------------------
    // The watched media only exposes a progressive file; the DASH ladder in the payload is the
    // uploader's OTHER video. Using that ladder (as a per-quality source) would swap the video while
    // the card kept promising the watched one.
    if (p === '/live/fb-dashmix' || ((p === '/reel/8903003003' || p === '/watch') && u.searchParams.get('f') === 'dash')) {
      const watched = '8903003003';
      const other = '8903003009';
      const aUrl = `${base}/media/content-A.mp4`;
      const bUrl = `${base}/media/content-B.mp4`;
      const cUrl = `${base}/media/content-C.mp4`;
      const audWatched = `${base}/media/fb-audio.m4a?efg=${encodeEfg({ video_id: watched, vencode_tag: 'dash_audio_aac_128kbps' })}`;
      const audOther = `${base}/media/fb-audio.m4a?efg=${encodeEfg({ video_id: other, vencode_tag: 'dash_audio_aac_128kbps' })}`;
      const mpd = `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" id="fbmix"><Period>`
        + `<AdaptationSet mimeType="video/mp4">`
        + `<Representation id="v720" bandwidth="2000000" width="1280" height="720" codecs="avc1.4d401f"><BaseURL>${bUrl}?efg=${encodeEfg({ video_id: other, vencode_tag: 'dash_h264_720p' })}</BaseURL></Representation>`
        + `<Representation id="v480" bandwidth="900000" width="854" height="480" codecs="avc1.4d401e"><BaseURL>${cUrl}?efg=${encodeEfg({ video_id: other, vencode_tag: 'dash_h264_480p' })}</BaseURL></Representation>`
        + `</AdaptationSet><AdaptationSet mimeType="audio/mp4">`
        + `<Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"><BaseURL>${audOther}</BaseURL></Representation>`
        + `</AdaptationSet></Period></MPD>`;
      const json = {
        data: {
          videos: [
            { video_id: watched, owner: { name: 'Ayni Hesap' }, savable_description: { text: 'IZLEDIGIM video' },
              preferred_thumbnail: { image: { uri: `${base}/thumb/poster-fb.jpg` } },
              videoDeliveryResponseFragment: { videoDeliveryResponseResult: { progressive_urls: [{ progressive_url: aUrl, metadata: { quality: 'HD' } }] } } },
            { video_id: other, owner: { name: 'Ayni Hesap' }, savable_description: { text: 'Baska video' },
              dash_manifest_xml_string: mpd, video_id_alt: other }
          ]
        }
      };
      const html = `<!doctype html>
<html lang="tr"><head><meta charset="utf-8">
<title>Izledigim video | Facebook</title>
<meta property="og:image" content="${base}/thumb/poster-fb.jpg">
<style>body{margin:0;background:#111;color:#fff}video{width:360px;height:240px;display:block}</style>
</head><body>
<div data-video-id="${watched}">
  <video id="watched" poster="${base}/thumb/poster-fb.jpg" src="${aUrl}" autoplay muted loop playsinline></video>
</div>
<script type="application/json" id="__mv_fixture_catalog">${JSON.stringify(json)}</script>
<script>
  (async () => {
    const grab = (u) => fetch(u).then(r => r.arrayBuffer()).catch(() => {});
    await Promise.all([grab(${JSON.stringify(audWatched)}), grab(${JSON.stringify(aUrl)})]);
    document.getElementById('watched').play().catch(() => {});
    await new Promise((r) => setTimeout(r, 900));
    // the player preloads the OTHER video's DASH ladder + audio
    await Promise.all([grab(${JSON.stringify(bUrl)}), grab(${JSON.stringify(cUrl)}), grab(${JSON.stringify(audOther)})]);
  })();
</script>
</body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    // ---- v5 LIVE-domain fixtures (served through Puppeteer request interception as
    //      https://www.instagram.com/... and https://www.facebook.com/... so the watch-only
    //      engine runs exactly as on the real sites) ----
    // ---- v5.6 badge fixture: one page with media + captured IMAGES -------------------------------
    // Images must show up ONLY in the panel's "Görsel ZIP (n)" tab; they must never inflate the
    // toolbar badge next to the extension icon.
    if (p === '/live/mixed-images') {
      const vid = '8807007001';
      const v720 = `${base}/media/fb-video-720p.mp4?efg=${encodeEfg({ video_id: vid, vencode_tag: 'dash_h264_720p' })}`;
      const aud = `${base}/media/fb-audio.m4a?efg=${encodeEfg({ video_id: vid, vencode_tag: 'dash_aac_audio' })}`;
      const imgs = ['/thumb/poster-fb.jpg', '/thumb/poster-ig.jpg', '/thumb/og-thumb.jpg'];
      const html = `<!doctype html>
<html lang="tr"><head><meta charset="utf-8">
<title>Karışık sayfa | Facebook</title>
<meta property="og:image" content="${base}/thumb/poster-fb.jpg">
<style>body{margin:0;background:#111;color:#fff}video{width:320px;height:180px;display:block}img{width:160px;height:90px;display:inline-block}</style>
</head><body>
<div data-video-id="${vid}"><video id="mv" poster="${base}/thumb/poster-fb.jpg" src="${v720}" autoplay muted loop playsinline></video></div>
${imgs.map((i, n) => `<img src="${base}${i}?n=big${n}" alt="gorsel ${n}" width="1200" height="800">`).join('\n')}
<script>
  (async () => {
    const grab = (u) => fetch(u).then(r => r.arrayBuffer()).catch(() => {});
    await grab(${JSON.stringify(v720)});
    await grab(${JSON.stringify(aud)});
    document.getElementById('mv').play().catch(() => {});
  })();
</script>
</body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    if (p === '/live/ig-reel') {
      const pk = '3456789012345678901';
      const code = 'CvB2XyZaBcD';
      const vid = '7701001001';
      const igJson = {
        data: {
          xdt_api__v1__media__shortcode__web_info: {
            items: [{
              pk,
              code,
              media_type: 2,
              user: { username: 'kedi_dunyasi', full_name: 'Kedi Dünyası' },
              caption: { text: 'Minik kedi ile sabah kahvesi ☕ #reels' },
              image_versions2: { candidates: [{ url: `${base}/thumb/poster-ig.jpg`, width: 1080, height: 1920 }] },
              video_versions: [
                { url: `${base}/media/ig-video-720p.mp4?efg=${encodeEfg({ video_id: vid, vencode_tag: 'progressive_720p' })}`, width: 720, height: 1280, type: 101 }
              ],
              video_dash_manifest: `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" id="igmpd1"><Period><AdaptationSet mimeType="video/mp4"><Representation id="v1080" bandwidth="3000000" width="1080" height="1920" codecs="avc1.640028"><BaseURL>${base}/media/ig-video-720p.mp4?efg=${encodeEfg({ video_id: vid, vencode_tag: 'dash_h264_720p' })}</BaseURL></Representation><Representation id="v480" bandwidth="900000" width="480" height="854" codecs="avc1.4d401e"><BaseURL>${base}/media/ig-video-480p.mp4?efg=${encodeEfg({ video_id: vid, vencode_tag: 'dash_h264_480p' })}</BaseURL></Representation></AdaptationSet><AdaptationSet mimeType="audio/mp4"><Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"><BaseURL>${base}/media/ig-audio.m4a?efg=${encodeEfg({ video_id: vid, vencode_tag: 'dash_aac_audio' })}</BaseURL></Representation></AdaptationSet></Period></MPD>`
            }]
          }
        }
      };
      const mediaInfo = { items: [igJson.data.xdt_api__v1__media__shortcode__web_info.items[0]] };
      const extraReels = [
        { vid: '7709009001', aud: `${base}/media/ig-audio.m4a?efg=${encodeEfg({ video_id: '7709009001', vencode_tag: 'dash_aac_audio' })}` },
        { vid: '7709009002', aud: `${base}/media/ig-audio.m4a?efg=${encodeEfg({ video_id: '7709009002', vencode_tag: 'dash_aac_audio' })}` },
        { vid: '7709009003', aud: `${base}/media/ig-audio.m4a?efg=${encodeEfg({ video_id: '7709009003', vencode_tag: 'dash_aac_audio' })}` }
      ];
      const html = `<!doctype html>
<html lang="tr"><head><meta charset="utf-8">
<title>Kedi Dünyası on Instagram: "Minik kedi ile sabah kahvesi"</title>
<meta property="og:title" content="Kedi Dünyası on Instagram: Minik kedi ile sabah kahvesi">
<meta property="og:image" content="${base}/thumb/poster-ig.jpg">
<style>body{margin:0;background:#000;color:#fff;font-family:sans-serif}video{width:360px;height:640px;background:#111;display:block}</style>
</head><body>
<article data-e2e="reel">
  <video id="active" data-video-id="${vid}" poster="${base}/thumb/poster-ig.jpg" src="${base}/media/ig-video-720p.mp4?efg=${encodeEfg({ video_id: vid, vencode_tag: 'dash_h264_720p' })}" autoplay muted loop playsinline></video>
  <div><a href="/${code}/">${code}</a><h2><a href="/kedi_dunyasi/">kedi_dunyasi</a></h2><span dir="auto">Minik kedi ile sabah kahvesi</span></div>
</article>
<div style="position:absolute;top:4000px">
  <article data-e2e="reel"><video data-video-id="7709009001" src="${base}/media/ig-video-480p.mp4?efg=${encodeEfg({ video_id: '7709009001', vencode_tag: 'dash_h264_480p' })}" muted preload="auto"></video></article>
  <article data-e2e="reel"><video data-video-id="7709009002" src="${base}/media/ig-video-480p.mp4?efg=${encodeEfg({ video_id: '7709009002', vencode_tag: 'dash_h264_480p' })}" muted preload="auto"></video></article>
  <article data-e2e="reel"><video data-video-id="7709009003" src="${base}/media/ig-video-480p.mp4?efg=${encodeEfg({ video_id: '7709009003', vencode_tag: 'dash_h264_480p' })}" muted preload="auto"></video></article>
</div>
<script type="application/json" id="__mv_fixture_catalog">${JSON.stringify(igJson)}</script>
<script>
  // Meta-style prefetch of neighbouring reels (must NEVER create cards)
  (async () => {
    ${extraReels.map((r) => `
      await fetch(${JSON.stringify(`${base}/media/ig-video-720p.mp4?efg=${encodeEfg({ video_id: r.vid, vencode_tag: 'dash_h264_720p' })}`)}).then(x => x.arrayBuffer()).catch(() => {});
      await fetch(${JSON.stringify(r.aud)}).then(x => x.arrayBuffer()).catch(() => {});`).join('\n')}
    await fetch(${JSON.stringify(`${base}/api/v1/media/${pk}/info/`)}).then(r => r.json()).catch(() => {});
    document.getElementById('active').play().catch(() => {});
  })();
</script>
</body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    // ---- v5.1 REALISTIC Facebook page: the audio track is a separate `.mp4` object whose efg tag
    //      only says `dash_audio_aac_128kbps` (NO video_id) — exactly how facebook.com serves it,
    //      and exactly what used to produce a silent download.
    if (p === '/live/fb-reel-audio') {
      const vid = '8901001001';
      const v720 = `${base}/media/fb-video-720p.mp4?efg=${encodeEfg({ vencode_tag: 'dash_h264_640p', eh: 'AcH1' })}&oh=00_Af&oe=1`;
      const aAud = `${base}/media/fb-audio.m4a?efg=${encodeEfg({ vencode_tag: 'dash_audio_aac_128kbps', eh: 'AcH2' })}&oh=00_Ag&oe=1`;
      const json = {
        data: {
          video: {
            video_id: vid,
            owner: { name: 'Sahil Kenari' },
            savable_description: { text: 'Gün batımı ve dalga sesleri 🌊' },
            preferred_thumbnail: { image: { uri: `${base}/thumb/poster-fb.jpg` } },
            videoDeliveryResponseFragment: {
              videoDeliveryResponseResult: {
                // FB's REAL shape: DASH manifest (video + audio reps) + progressive HD/SD fallbacks
                dash_manifests: [{
                  manifest_xml: `<MPD id="fbmpdAudio1"><Period><AdaptationSet mimeType="video/mp4"><Representation id="v720" bandwidth="2000000" width="720" height="1280" codecs="avc1.640028"><BaseURL>${v720}</BaseURL></Representation></AdaptationSet><AdaptationSet mimeType="audio/mp4"><Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"><BaseURL>${aAud}</BaseURL></Representation></AdaptationSet></Period></MPD>`
                }],
                progressive_urls: [
                  { progressive_url: v720, metadata: { quality: 'HD' } }
                ]
              }
            }
          }
        }
      };
      const html = `<!doctype html>
<html lang="tr"><head><meta charset="utf-8">
<title>Sahil Kenari | Facebook</title>
<meta property="og:image" content="${base}/thumb/poster-fb.jpg">
<style>body{margin:0;background:#111;color:#fff}video{width:360px;height:640px;display:block}</style>
</head><body>
<div data-video-id="${vid}">
  <video id="fbAudioReel" poster="${base}/thumb/poster-fb.jpg" src="${v720}" autoplay muted loop playsinline></video>
</div>
<script type="application/json" id="__mv_fixture_catalog">${JSON.stringify(json)}</script>
<script>
  // Meta's DASH player requests the audio-only representation separately (no id in its efg tag!)
  (async () => {
    await fetch(${JSON.stringify(v720)}).then(r => r.arrayBuffer()).catch(() => {});
    await fetch(${JSON.stringify(aAud)}).then(r => r.arrayBuffer()).catch(() => {});
    document.getElementById('fbAudioReel').play().catch(() => {});
  })();
</script>
</body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    // ---- v5.2 REALISTIC Facebook Reel: the page offers ONLY a video-only progressive file
    //      (`playable_url`, no audio track inside) plus ONE separate id-less audio representation
    //      requested later with no efg at all. This is the live shape that produced
    //      "tek parça yakalıyor ama seste yok".
    if (p === '/live/fb-reel-real') {
      const vid = '8902002002';
      const vOnly = `${base}/media/fb-video-720p.mp4`;
      const aOnly = `${base}/media/fb-audio.m4a`;
      const json = {
        data: {
          video: {
            video_id: vid,
            owner: { name: 'Gece Manzarasi' },
            savable_description: { text: 'Şehir ışıkları, gece sürüşü 🌃' },
            preferred_thumbnail: { image: { uri: `${base}/thumb/poster-fb.jpg` } },
            videoDeliveryResponseFragment: {
              videoDeliveryResponseResult: {
                progressive_urls: [{ progressive_url: vOnly, metadata: { quality: 'HD' } }]
              }
            }
          }
        }
      };
      const html = `<!doctype html>
<html lang="tr"><head><meta charset="utf-8">
<title>Gece Manzarasi | Facebook</title>
<meta property="og:image" content="${base}/thumb/poster-fb.jpg">
<style>body{margin:0;background:#111;color:#fff}video{width:360px;height:640px;display:block}</style>
</head><body>
<div data-video-id="${vid}">
  <video id="fbReal" poster="${base}/thumb/poster-fb.jpg" src="${vOnly}" autoplay muted loop playsinline></video>
</div>
<script type="application/json" id="__mv_fixture_catalog">${JSON.stringify(json)}</script>
<script>
  // Meta player: video-only progressive file, then the audio track as a separate request
  // WITHOUT any efg / media id (exactly how facebook.com serves Reel audio).
  (async () => {
    await fetch(${JSON.stringify(vOnly)}).then(r => r.arrayBuffer()).catch(() => {});
    await new Promise((r) => setTimeout(r, 600));
    await fetch(${JSON.stringify(aOnly)}).then(r => r.arrayBuffer()).catch(() => {});
    document.getElementById('fbReal').play().catch(() => {});
  })();
</script>
</body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    // ---- v5.4 REALISTIC Instagram reel ---------------------------------------------------------
    // Real Instagram: the media JSON is embedded in the document (Relay prefetch), while the .mp4 /
    // audio files are only requested seconds later (or never, if the player uses MSE chunks).
    // /reel/CvB2XyZaBcD ships no <video src>; /reels/CvB2XyZaBcD ships one and never fetches media at
    // all. Both must still produce a complete, downloadable card without waiting for the network.
    if (p.replace(/\/+$/, '') === '/reel/CvB2XyZaBcD' || p.replace(/\/+$/, '') === '/reels/CvB2XyZaBcD') {
      const vid = '3153040343308965635';
      const code = 'CvB2XyZaBcD';
      const v720 = `${base}/media/ig-video-720p.mp4?efg=${encodeEfg({ video_id: vid, vencode_tag: 'dash_h264_720p' })}`;
      const v480 = `${base}/media/ig-video-480p.mp4?efg=${encodeEfg({ video_id: vid, vencode_tag: 'dash_h264_480p' })}`;
      const aud = `${base}/media/ig-audio.m4a?efg=${encodeEfg({ video_id: vid, vencode_tag: 'dash_aac_audio' })}`;
      const media = {
        pk: '3456789012345678901',
        code,
        media_type: 2,
        taken_at: 1767225600,
        user: { username: 'kedi_dunyasi', full_name: 'Kedi Dünyası' },
        caption: { text: 'Minik kedi ile sabah kahvesi ☕ #reels' },
        image_versions2: { candidates: [{ url: `${base}/thumb/poster-ig.jpg`, width: 1080, height: 1920 }] },
        video_duration: 5,
        video_versions: [
          { url: v720, width: 720, height: 1280, type: 101 },
          { url: v480, width: 480, height: 854, type: 102 }
        ],
        video_dash_manifest: `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" id="igreal"><Period>`
          + `<AdaptationSet mimeType="video/mp4">`
          + `<Representation id="v720" bandwidth="2200000" width="720" height="1280" codecs="avc1.640028"><BaseURL>${v720}</BaseURL></Representation>`
          + `<Representation id="v480" bandwidth="900000" width="480" height="854" codecs="avc1.4d401e"><BaseURL>${v480}</BaseURL></Representation>`
          + `</AdaptationSet><AdaptationSet mimeType="audio/mp4">`
          + `<Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"><BaseURL>${aud}</BaseURL></Representation>`
          + `</AdaptationSet></Period></MPD>`
      };
      const neighbours = ['CvB2XyZaNe1', 'CvB2XyZaNe2', 'CvB2XyZaNe3'].map((c, i) => ({
        pk: String(3456789012345678902 + i),
        code: c,
        media_type: 2,
        user: { username: 'baska_hesap' },
        caption: { text: 'Komsu reel ' + (i + 1) },
        image_versions2: { candidates: [{ url: `${base}/thumb/poster-ig.jpg`, width: 1080, height: 1920 }] },
        video_versions: [{ url: `${base}/media/ig-video-480p.mp4?efg=${encodeEfg({ video_id: '77090090' + (10 + i), vencode_tag: 'dash_h264_480p' })}`, width: 480, height: 854, type: 101 }]
      }));
      const relay = (payload) => `<script type="application/json" data-sjs>${JSON.stringify({
        require: [['ScheduledApplyEach'], { __bbox: { require: [['RelayPrefetchedStreamCache', 'next'], ['adp_InstagramWebShortcodeMediaRootQueryRelayPreloader'], { __bbox: { result: payload } }] } }]
      })}</script>`;
      const withVideoSrc = p.replace(/\/+$/, '') === '/reels/CvB2XyZaBcD';
      const html = `<!doctype html>
<html lang="tr"><head><meta charset="utf-8">
<title>Kedi Dünyası on Instagram: "Minik kedi ile sabah kahvesi"</title>
<meta property="og:image" content="${base}/thumb/poster-ig.jpg">
<style>body{margin:0;background:#000;color:#fff}video{width:360px;height:640px;display:block}</style>
</head><body>
<div role="dialog"><article><div>
  <video id="igActive" ${withVideoSrc ? `src="${v480}"` : ''} poster="${base}/thumb/poster-ig.jpg" autoplay muted loop playsinline></video>
</div></article></div>
${relay({ data: { xdt_api__v1__media__shortcode__web_info: { items: [media] } } })}
${relay({ data: { xdt_api__v1__feed__reels_media: { edges: neighbours.map((n) => ({ node: { media: n } })) } } })}
<script>
  (async () => {
    const grab = (u) => fetch(u).then(r => r.arrayBuffer()).catch(() => {});
    document.getElementById('igActive').play().catch(() => {});
    // Real Instagram streams the media files LATE (after the player has started).
    await new Promise((r) => setTimeout(r, 2500));
    if (!${JSON.stringify(withVideoSrc)}) await grab(${JSON.stringify(v720)});
    await new Promise((r) => setTimeout(r, 400));
    await grab(${JSON.stringify(aud)});
  })();
</script>
</body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    // ---- v5.5 REALISTIC Instagram identity split ------------------------------------------------
    // On real Instagram the media `pk` (post id) and the CDN `efg.video_id` / `xpv_asset_id` of the
    // stream are DIFFERENT numbers. Any identity check that compares them directly rejects the
    // media's own stream -> the download is refused while the card looks ready.
    if (p.replace(/\/+$/, '') === '/reel/CvB2XyZaPk2') {
      const pk = '3456789012345678902';
      const code = 'CvB2XyZaPk2';
      const assetVid = '1136156512518748';      // efg video_id (stream asset) - NOT the pk
      const v720 = `${base}/media/ig-video-720p.mp4?efg=${encodeEfg({ xpv_asset_id: assetVid, video_id: assetVid, vencode_tag: 'dash_h264_720p' })}`;
      const v480 = `${base}/media/ig-video-480p.mp4?efg=${encodeEfg({ xpv_asset_id: assetVid, video_id: assetVid, vencode_tag: 'dash_h264_480p' })}`;
      const aud = `${base}/media/ig-audio.m4a?efg=${encodeEfg({ xpv_asset_id: assetVid, video_id: assetVid, vencode_tag: 'dash_audio_aac_128kbps' })}`;
      const media = {
        pk,
        code,
        media_type: 2,
        user: { username: 'gezgin_izmir', full_name: 'Gezgin İzmir' },
        caption: { text: 'Kordon akşamüstü 🌅' },
        image_versions2: { candidates: [{ url: `${base}/thumb/poster-ig.jpg`, width: 1080, height: 1920 }] },
        video_versions: [
          { url: v720, width: 720, height: 1280, type: 101 },
          { url: v480, width: 480, height: 854, type: 102 }
        ],
        video_dash_manifest: `<?xml version="1.0"?><MPD id="igsplit"><Period>`
          + `<AdaptationSet mimeType="video/mp4">`
          + `<Representation id="v720" bandwidth="2200000" width="720" height="1280" codecs="avc1.640028"><BaseURL>${v720}</BaseURL></Representation>`
          + `<Representation id="v480" bandwidth="900000" width="480" height="854" codecs="avc1.4d401e"><BaseURL>${v480}</BaseURL></Representation>`
          + `</AdaptationSet><AdaptationSet mimeType="audio/mp4">`
          + `<Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"><BaseURL>${aud}</BaseURL></Representation>`
          + `</AdaptationSet></Period></MPD>`
      };
      const relay = `<script type="application/json" data-sjs>${JSON.stringify({
        require: [['ScheduledApplyEach'], { __bbox: { require: [['RelayPrefetchedStreamCache', 'next'], ['adp_InstagramWebShortcodeMediaRootQueryRelayPreloader'], { __bbox: { result: { data: { xdt_api__v1__media__shortcode__web_info: { items: [media] } } } } }] } }]
      })}</script>`;
      const html = `<!doctype html>
<html lang="tr"><head><meta charset="utf-8">
<title>Gezgin İzmir on Instagram: "Kordon akşamüstü"</title>
<meta property="og:image" content="${base}/thumb/poster-ig.jpg">
<style>body{margin:0;background:#000;color:#fff}video{width:360px;height:640px;display:block}</style>
</head><body>
<div role="dialog"><article><div><video id="igActive" poster="${base}/thumb/poster-ig.jpg" autoplay muted loop playsinline></video></div></article></div>
${relay}
<script>
  (async () => {
    const grab = (u) => fetch(u).then(r => r.arrayBuffer()).catch(() => {});
    document.getElementById('igActive').play().catch(() => {});
    await new Promise((r) => setTimeout(r, 800));
    await grab(${JSON.stringify(v720)});
    await grab(${JSON.stringify(aud)});
  })();
</script>
</body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    if (p === '/live/ig-reel2') {
      const pk = '3456789012345678999';
      const code = 'DgQYrQRxsaS';
      const vid = '7702002002';
      const v720 = `${base}/media/ig-video-720p.mp4?efg=${encodeEfg({ video_id: vid, vencode_tag: 'dash_h264_720p' })}`;
      const aud = `${base}/media/ig-audio.m4a?efg=${encodeEfg({ video_id: vid, vencode_tag: 'dash_aac_audio' })}`;
      const html = `<!doctype html>
<html lang="tr"><head><meta charset="utf-8">
<title>Kopek Dunyasi on Instagram: "Parkta oyun zamani"</title>
<meta property="og:image" content="${base}/thumb/poster-ig.jpg">
<style>body{margin:0;background:#000;color:#fff}video{width:360px;height:640px;display:block}</style>
</head><body>
<article data-e2e="reel">
  <video id="active2" data-video-id="${vid}" poster="${base}/thumb/poster-ig.jpg" src="${v720}" autoplay muted loop playsinline></video>
  <div><a href="/${code}/">${code}</a><h2><a href="/kopek_dunyasi/">kopek_dunyasi</a></h2></div>
</article>
<script type="application/json" id="__mv_fixture_catalog">${JSON.stringify({
  data: { items: [{
    pk, code, media_type: 2,
    user: { username: 'kopek_dunyasi' },
    caption: { text: 'Parkta oyun zamani 🐕' },
    image_versions2: { candidates: [{ url: `${base}/thumb/poster-ig.jpg`, width: 1080, height: 1920 }] },
    video_versions: [{ url: v720, width: 720, height: 1280 }],
    video_dash_manifest: `<MPD id="igmpd3"><Period><AdaptationSet mimeType="video/mp4"><Representation id="v720" bandwidth="2200000" width="720" height="1280" codecs="avc1.640028"><BaseURL>${v720}</BaseURL></Representation><Representation id="v480" bandwidth="900000" width="480" height="854" codecs="avc1.4d401e"><BaseURL>${base}/media/ig-video-480p.mp4?efg=${encodeEfg({ video_id: vid, vencode_tag: 'dash_h264_480p' })}</BaseURL></Representation></AdaptationSet><AdaptationSet mimeType="audio/mp4"><Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"><BaseURL>${aud}</BaseURL></Representation></AdaptationSet></Period></MPD>`
  }] }
})}</script>
<script>document.getElementById('active2').play().catch(() => {});</script>
</body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    if (p === '/live/ig-home') {
      const html = `<!doctype html>
<html lang="tr"><head><meta charset="utf-8"><title>Instagram</title>
<style>body{margin:0;background:#000;color:#fff}video{width:320px;height:520px;display:block;margin-bottom:8px}</style>
</head><body>
<article data-e2e="reel"><video id="feed1" data-video-id="7711001001" src="${base}/media/ig-video-720p.mp4?efg=${encodeEfg({ video_id: '7711001001' })}" autoplay muted loop playsinline></video></article>
<article data-e2e="reel"><video id="feed2" data-video-id="7711001002" src="${base}/media/ig-video-480p.mp4?efg=${encodeEfg({ video_id: '7711001002' })}" muted preload="auto"></video></article>
<script>document.getElementById('feed1').play().catch(() => {});</script>
</body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    if (p.startsWith('/api/v1/media/') && p.endsWith('/info/')) {
      const pk = p.split('/')[4];
      const vid = '7701001001';
      if (pk !== '3456789012345678901') { res.writeHead(404); res.end('{}'); return; }
      const body = JSON.stringify({
        items: [{
          pk,
          code: 'CvB2XyZaBcD',
          media_type: 2,
          user: { username: 'kedi_dunyasi' },
          caption: { text: 'Minik kedi ile sabah kahvesi ☕ #reels' },
          image_versions2: { candidates: [{ url: `${base}/thumb/poster-ig.jpg`, width: 1080, height: 1920 }] },
          video_versions: [{ url: `${base}/media/ig-video-720p.mp4?efg=${encodeEfg({ video_id: vid })}`, width: 720, height: 1280 }],
          video_dash_manifest: `<MPD id="igmpd2"><Period><AdaptationSet mimeType="video/mp4"><Representation id="v720" bandwidth="2200000" width="720" height="1280" codecs="avc1.640028"><BaseURL>${base}/media/ig-video-720p.mp4?efg=${encodeEfg({ video_id: vid })}</BaseURL></Representation></AdaptationSet><AdaptationSet mimeType="audio/mp4"><Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"><BaseURL>${base}/media/ig-audio.m4a?efg=${encodeEfg({ video_id: vid })}</BaseURL></Representation></AdaptationSet></Period></MPD>`
        }]
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }

    if (p === '/live/fb-reel') {
      const vid = '8801001001';
      const vdr = {
        dash_manifests: [{
          manifest_xml: `<MPD id="fbmpd1"><Period><AdaptationSet mimeType="video/mp4"><Representation id="v720" bandwidth="2000000" width="720" height="1280" codecs="avc1.640028"><BaseURL>${base}/media/fb-video-720p.mp4?efg=${encodeEfg({ video_id: vid })}</BaseURL></Representation><Representation id="v480" bandwidth="800000" width="480" height="854" codecs="avc1.4d401e"><BaseURL>${base}/media/fb-video-480p.mp4?efg=${encodeEfg({ video_id: vid })}</BaseURL></Representation></AdaptationSet><AdaptationSet mimeType="audio/mp4"><Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"><BaseURL>${base}/media/fb-audio.m4a?efg=${encodeEfg({ video_id: vid })}</BaseURL></Representation></AdaptationSet></Period></MPD>`,
          manifest_url: `${base}/media/fb-video-720p.mp4?efg=${encodeEfg({ video_id: vid })}`
        }],
        progressive_urls: [
          { progressive_url: `${base}/media/fb-video-720p.mp4?efg=${encodeEfg({ video_id: vid })}`, metadata: { quality: 'HD' } },
          { progressive_url: `${base}/media/fb-video-480p.mp4?efg=${encodeEfg({ video_id: vid })}`, metadata: { quality: 'SD' } }
        ]
      };
      const fbJson = {
        require: [['ScheduledApplyEach'], {
          __bbox: {
            require: [['RelayPrefetchedStreamCache', 'next'], ['adp_StreamableVideoNode_CometFeedStory'], {
              __bbox: {
                result: {
                  data: {
                    video: {
                      video_id: vid,
                      owner: { name: 'Sokak Lezzetleri' },
                      savable_description: { text: 'İzmir sokak lezzetleri turu 🌯' },
                      preferred_thumbnail: { image: { uri: `${base}/thumb/poster-fb.jpg` } },
                      videoDeliveryResponseFragment: { videoDeliveryResponseResult: vdr }
                    }
                  }
                }
              }
            }]
          }
        }]
      };
      const extraVids = ['8809009001', '8809009002', '8809009003', '8809009004'];
      const html = `<!doctype html>
<html lang="tr"><head><meta charset="utf-8">
<title>Sokak Lezzetleri | Facebook</title>
<meta property="og:title" content="Sokak Lezzetleri">
<meta property="og:image" content="${base}/thumb/poster-fb.jpg">
<style>body{margin:0;background:#111;color:#fff;font-family:sans-serif}video{width:360px;height:640px;display:block;background:#000}</style>
</head><body>
<div data-video-id="${vid}">
  <video id="fbActive" poster="${base}/thumb/poster-fb.jpg" src="${base}/media/fb-video-720p.mp4?efg=${encodeEfg({ video_id: vid, vencode_tag: 'dash_h264_720p' })}" autoplay muted loop playsinline></video>
</div>
<div style="position:absolute;top:4000px">
  ${extraVids.map((v) => `<video data-video-id="${v}" src="${base}/media/fb-video-480p.mp4?efg=${encodeEfg({ video_id: v, vencode_tag: 'dash_h264_480p' })}" muted preload="auto"></video>`).join('')}
</div>
<script type="application/json" id="__mv_fixture_catalog">${JSON.stringify(fbJson)}</script>
<script>
  (async () => {
    ${extraVids.map((v) => `await fetch(${JSON.stringify(`${base}/media/fb-video-480p.mp4?efg=${encodeEfg({ video_id: v, vencode_tag: 'dash_h264_480p' })}`)}).then(x => x.arrayBuffer()).catch(() => {});
    await fetch(${JSON.stringify(`${base}/media/fb-audio.m4a?efg=${encodeEfg({ video_id: v, vencode_tag: 'dash_aac_audio' })}`)}).then(x => x.arrayBuffer()).catch(() => {});`).join('\n')}
    document.getElementById('fbActive').play().catch(() => {});
  })();
</script>
</body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}
