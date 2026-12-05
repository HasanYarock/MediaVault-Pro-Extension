/* card-core.js — TEK YER: "sekme başına TEK kart" kuralı, sitenin kendi kaynağından.
 *
 * Sorun (ölçüldü): kart üretimi üç ayrı yoldan oluyordu —
 *   (a) `ensureSocialWatchCard()`  → temiz, tek kart (yalnız IG/FB + yalnız oynatma olayından sonra)
 *   (b) `addCaptured()` sosyal dalı → yalnız `socialCardKeyByTab` kurulmuşsa
 *   (c) `addCaptured()` grup dalı   → hiç kapı yok: her yakalama kendi kartı (`iso:<url>`, `mse:<session>`)
 * Bu yüzden IG'de 3 kart, SoundCloud'da 5 kart (2 MP3 + 3 HLS) oluşuyordu ve bir siteyi düzeltmek
 * diğerini bozuyordu.
 *
 * Çözüm: sayfa türüne göre TEK kart anahtarı (`captureRules.pageMode`):
 *   - `watch`   (IG/FB, tube): kart = o an oynayan medya; kaliteler sitenin katalogundan (probe).
 *   - `extract` (SoundCloud):  kart = sayfanın kendi track'i (sndcdn track id'si ile), kaynak = sayfanın
 *                              kendi player JSON'u (`currentClips` / `window.__sc_hydration`).
 * Kimlik taşımayan yakalamalar hiçbir zaman yeni kart açmaz; yalnız sessiz havuza yazılır.
 *
 * Bu dosya ağ isteği YAPMAZ: verilen metni/JSON'u okur, kararı döndürür. Böylece test edilebilir ve
 * `background.js` içinden çağrıldığında davranış tek yerde kalır.
 */
(function (root) {
  const MV = (root.MV = root.MV || {});

  // ---------------------------------------------------------------- SoundCloud kaynak okuyucu

  /** `.../media/<id>/…` içeren her URL'den SoundCloud track id'si. */
  function scTrackIdFrom(url) {
    return MV.captureRules ? MV.captureRules.streamIdFromUrl(url) : null;
  }

  /**
   * SoundCloud sayfasının kendi player verisinden (hydrate JSON / __sc_hydration) tüm transcoding'leri
   * çıkarır. Sayfa yalnız bir tanesini çalıyor olsa da JSON hepsini listeler → panelin kalite listesi
   * sitenin kendi listesiyle birebir olur.
   *
   * Dönen: { trackId, title, author, duration, poster, streams:[{url,kind,container,label,bitrate}] }
   */
  function readSoundCloudHydration(html) {
    const text = String(html || '');
    if (!text) return null;
    const out = { trackId: null, title: null, author: null, duration: 0, poster: null, streams: [] };
    const seen = new Set();
    const push = (url, meta) => {
      if (!url || typeof url !== 'string' || !/^https?:/i.test(url)) return;
      const abs = url.replace(/\\u0026/gi, '&').replace(/\\\//g, '/');
      if (seen.has(abs)) return;
      seen.add(abs);
      out.streams.push(Object.assign({ url: abs }, meta));
    };

    // 1. hydration blob: `window.__sc_hydration = [{hydratable:"sound", data:{...}}]`
    const hydM = text.match(/__sc_hydration\s*=\s*(\[[\s\S]*?\]);?\s*<\/script>/);
    if (hydM) {
      try {
        const arr = JSON.parse(hydM[1]);
        for (const h of (Array.isArray(arr) ? arr : [])) {
          const d = h && h.data;
          if (!d) continue;
          if (d.id && !out.trackId) out.trackId = 'sc:' + d.id;
          if (!out.title && d.title) out.title = String(d.title);
          if (!out.author && d.user && d.user.username) out.author = String(d.user.username);
          if (!out.duration && d.duration) out.duration = Math.round(Number(d.duration) / 1000);
          const art = d.artwork_url || (d.user && d.user.avatar_url);
          if (!out.poster && art) out.poster = String(art).replace('-large', '-t500x500');
          const media = d.media && d.media.transcodings;
          if (Array.isArray(media)) {
            for (const t of media) {
              const u = t && t.url;
              if (!u) continue;
              const fmt = String(t.format && (t.format.protocol || t.format.mime_type) || '');
              const isHls = /hls|mpegurl/i.test(fmt) || /\.m3u8(\?|#|$)/i.test(u);
              const isAac = /aac|mp4a/i.test(fmt + ' ' + String(t.preset || ''));
              /* v2.6 — 401'İN KÖKÜ: `api-v2…/stream/hls` yalnız `client_id` ile yürür.
               * Ayrıca `cbc-encrypted-hls`/`ctr-encrypted-hls` sağlayıcıları AES şifreli gelir;
               * bunları "orijinal" diye öne çıkarmak yanlış olur — işaretlenir, çözücü karar verir. */
              const encrypted = /cbc-encrypted|ctr-encrypted/i.test(fmt);
              push(u, {
                kind: isHls ? 'hls' : 'audio',
                container: isHls ? 'm4a' : (/opus|ogg/i.test(fmt) ? 'opus' : 'mp3'),
                preset: String(t.preset || ''),
                encrypted,
                label: streamLabel(t.preset, fmt, isHls)
              });
            }
          }
        }
      } catch {}
    }

    // 2. `"hls_aac_160_url":"https://…"` gibi düz alanlar (API yanıtı SSR içine gömülmüş olabilir)
    const fieldRe = /"(hls_aac_160_url|hls_aac_96_url|hls_aac_256_url|hls_mp3_128_url|http_mp3_128_url|preview_mp3_128_url|hls_opus_64_url)"\s*:\s*"([^"]+)"/g;
    let fm;
    while ((fm = fieldRe.exec(text)) !== null) {
      const name = fm[1];
      const url = fm[2].replace(/\\u0026/gi, '&').replace(/\\\//g, '/');
      const isHls = /^hls_/.test(name);
      const isPreview = /^preview_/.test(name);
      const container = /mp3/.test(name) ? 'mp3' : (/opus/.test(name) ? 'opus' : 'm4a');
      const br = (name.match(/_(\d+)_/) || [])[1];
      push(url, {
        kind: isHls ? 'hls' : 'audio',
        container,
        preset: name.replace(/^(hls_|http_|preview_)/, ''),
        preview: isPreview,
        bitrate: br ? Number(br) * 1000 : null,
        label: container.toUpperCase() + (br ? ' ' + br + 'k' : '') + (isPreview ? ' (önizleme)' : '')
      });
    }

    // 3. sayfadaki ilk track id (hydration yoksa) — yalnız kimlik için
    if (!out.trackId) {
      const tm = text.match(/sndcdn\.com\/media\/(\d{3,})\//) || text.match(/"id"\s*:\s*(\d{6,})/);
      if (tm) out.trackId = 'sc:' + tm[1];
    }
    return out.streams.length || out.trackId ? out : null;
  }

  /**
   * v2.6.1 — ETİKET BOŞ KALMAZ. Eski satır etiketi `'M4A · AAC' + (t.quality ? ' ' + t.quality : '')`
   * idi; `quality` çoğu transcoding'de `"sq"` gibi anlamsız bir kısaltma ya da hiç yok → panelde
   * "M4A · AAC sq" veya boş satır. Artık etiket PRESET'ten türetilir (`aac_160k` → `AAC 160`),
   * preset yoksa kaptan; hiçbiri yoksa nötr bir ad. Boş string ASLA dönmez.
   */
  function streamLabel(preset, format, isHls) {
    const p = String(preset || '').toLowerCase();
    const f = String(format || '').toLowerCase();
    /* Yalnız BİLİNEN preset adları sayıya çevrilir. Bilinmeyen preset'ten sayı uydurulmaz
     * (`mp3_1_0` → "MP3 1" gibi saçmalık, kullanıcıya yalan kalite etiketi olarak dönerdi). */
    const KNOWN = [
      [/aac_256k/, 'AAC 256'],
      [/aac_160k/, 'AAC 160'],
      [/aac_96k/, 'AAC 96'],
      [/aac_48k/, 'AAC 48'],
      [/mp3_1_0|mp3_128/, 'MP3 128'],
      [/mp3_0_1/, 'MP3 128'],
      [/mp3_0_0|mp3_64/, 'MP3 64'],
      [/flac/, 'FLAC'],
      [/abr/, 'AAC (değişken)'],
      [/opus/, 'Opus']
    ];
    for (const [re, label] of KNOWN) if (re.test(p)) return label;
    if (/aac|mp4a|audio\/mp4/.test(f)) return 'AAC';
    if (/audio\/mpeg|mp3/.test(f + p)) return 'MP3';
    if (/ogg/.test(f)) return 'OGG';
    return isHls ? 'Orijinal akış' : 'Ses';
  }

  /**
   * SoundCloud'un *player JSON'u* (`/player/api/v2/media?url=…` veya `currentClips`) içinden
   * çalan track'in kaynak listesini okur. Sayfanın kendi isteği yakalandığında kullanılır.
   */
  function readSoundCloudPlayerJson(text) {
    let obj = null;
    try { obj = typeof text === 'string' ? JSON.parse(text) : text; } catch { return null; }
    if (!obj || typeof obj !== 'object') return null;
    const out = { trackId: null, title: null, author: null, duration: 0, poster: null, streams: [] };
    const tracks = [];
    if (Array.isArray(obj.tracks)) tracks.push(...obj.tracks);
    if (obj.track) tracks.push(obj.track);
    if (Array.isArray(obj.collection)) {
      for (const c of obj.collection) if (c && c.track) tracks.push(c.track);
    }
    for (const t of tracks) {
      if (!t || !t.id) continue;
      if (!out.trackId) out.trackId = 'sc:' + t.id;
      if (!out.title && t.title) out.title = String(t.title);
      if (!out.author && t.user && t.user.username) out.author = String(t.user.username);
      if (!out.duration && t.duration) out.duration = Math.round(Number(t.duration) / 1000);
      if (!out.poster && (t.artwork_url || (t.user && t.user.avatar_url))) {
        out.poster = String(t.artwork_url || t.user.avatar_url).replace('-large', '-t500x500');
      }
      const media = t.media && t.media.transcodings;
      if (Array.isArray(media)) {
        for (const tr of media) {
          if (!tr || !tr.url) continue;
          const fmt = String((tr.format && (tr.format.protocol || tr.format.mime_type)) || '');
          const isHls = /hls|mpegurl/i.test(fmt) || /\.m3u8(\?|#|$)/i.test(tr.url);
          const isAac = /aac|mp4a/i.test(fmt + ' ' + String(tr.preset || ''));
          out.streams.push({
            url: String(tr.url).replace(/\\u0026/gi, '&'),
            kind: isHls ? 'hls' : 'audio',
            container: isHls ? 'm4a' : (/opus|ogg/i.test(fmt) ? 'opus' : 'mp3'),
            preset: String(tr.preset || ''),
            label: streamLabel(tr.preset, fmt, isHls)
          });
        }
      }
    }
    return out.streams.length || out.trackId ? out : null;
  }

  /**
   * A media playlist (`.m3u8` gövdesi) ses mi? Ses HLS'inde `#EXT-X-STREAM-INF` yoktur ve ya
   * `#EXT-X-MAP` (fMP4/CMAF) ya da doğrudan `.aac`/`.m4a`/`.mp3` parçaları bulunur.
   */
  function hlsIsAudio(text) {
    const t = String(text || '');
    if (/#EXT-X-STREAM-INF/i.test(t)) return false;
    if (/#EXT-X-MAP:[^\n]*(m4a|aac|mp4)/i.test(t)) return true;
    const leaf = (t.match(/^[^#\s][^\n]*$/gm) || []).slice(0, 3).join(' ');
    if (/\.(aac|m4a|mp3)(\?|#|$)/i.test(leaf)) return true;
    return /#EXT-X-SOUNDTRACK/i.test(t);
  }

  /**
   * Sayfa kazanımından (html/player json) tek kart girdisi üretir. Çağıran sadece "kart var mı" der;
   * kartın nasıl kurulacağını burası bilir → site başına yama gerekmez.
   */
  function cardFromPageSource(opts) {
    const o = opts || {};
    const site = String(o.site || '').toLowerCase();
    const pageUrl = o.pageUrl || '';
    if (site !== 'soundcloud') return null;
    const parsed = o.playerJson ? readSoundCloudPlayerJson(o.playerJson) : readSoundCloudHydration(o.html);
    if (!parsed) return null;
    const pageTrack = scTrackIdFrom(pageUrl);
    // Yalnız sayfanın KENDİ track'i. Track kimliği sayfa URL'sinde yoksa (SoundCloud'da normaldir)
    // sayfanın kendi hydration'ı geçerlidir; varsa ve uyuşmuyorsa o kaynak bu kartın kalitesi olamaz.
    if (pageTrack && parsed.trackId && pageTrack !== parsed.trackId) return null;
    const trackId = pageTrack || parsed.trackId;
    if (!trackId) return null;
    const streams = parsed.streams.filter((s) => !s.preview);
    if (!streams.length) return null;
    // Sitelerin kendi tercihi de bu: AAC varsa MP3 kopyası listelenmez (aynı sesin iki kabı).
    const hasAac = streams.some((s) => /aac|m4a/i.test(s.container + ' ' + s.label));
    const picked = streams.filter((s) => !(hasAac && /mp3/i.test(s.container)))
      .map((s) => ({
        url: s.url,
        kind: s.kind,
        container: s.container,
        label: s.label,
        height: 0,
        streamRole: 'progressive',
        site: 'soundcloud',
        trackId
      }));
    return {
      key: MV.captureRules.pageCardKey(pageUrl, trackId, trackId),
      site: 'soundcloud',
      category: 'audio',
      kind: 'audio',
      trackId,
      title: parsed.author && parsed.title ? parsed.author + ' — ' + parsed.title : (parsed.title || null),
      author: parsed.author || null,
      duration: parsed.duration || 0,
      thumbnail: parsed.poster || null,
      variants: picked,
      sources: picked
    };
  }

  /**
   * v2.6 — İNDİRME ANINDA TAZELEME (401'in kalıcı çözümü).
   *
   * `api-v2.soundcloud.com/media/...:stream/hls` URL'i `client_id` (ve gerekirse
   * `track_authorization`) olmadan 401 döner; `client_id` her oturumda değişir. Bu yüzden saklanan
   * URL asla doğrudan indirilmez: indirmeden hemen önce burada tazelenir.
   *
   * Saf fonksiyon: ağ yapmaz, `fetchJson(url)` enjekte edilir → test edilebilir.
   *   1. URL zaten `client_id` taşıyorsa: yalnız imza parametreleri korunur, döner.
   *   2. Elde `client_id` yoksa: sayfanın kendi isteklerinden yakalanan `capture.clientId` kullanılır.
   *   3. Hiçbiri yoksa tazelenemez → `{ ok:false, reason:'no-client-id' }` (sessiz 401 yerine teşhis).
   *
   * Dönen `url` indirilebilir; `expiresInSec` varsa çağıran önbelleğe almamalı.
   */
  async function refreshStreamUrl(rawUrl, opts) {
    const o = opts || {};
    const url = String(rawUrl || '');
    if (!url) return { ok: false, reason: 'no-url' };
    const isSoundCloudApi = /(^|\.)api-v2\.soundcloud\.com$/i.test((() => {
      try { return new URL(url).hostname; } catch { return ''; }
    })());
    if (!isSoundCloudApi) return { ok: true, url, refreshed: false };

    let u;
    try { u = new URL(url); } catch { return { ok: false, reason: 'bad-url' }; }
    if (u.searchParams.get('client_id')) return { ok: true, url, refreshed: false };

    const clientId = String(o.clientId || '');
    if (!clientId) return { ok: false, reason: 'no-client-id', url };
    u.searchParams.set('client_id', clientId);
    return { ok: true, url: u.toString(), refreshed: true, clientId };
  }

  /** Sayfadaki `client_id`'yi bulur (hydration JSON'u, script src'leri, görünür metin). */
  function clientIdFromText(text) {
    const t = String(text || '');
    /* Üç biçim: JSON (`"client_id":"…"`), JS nesnesi (`client_id:"…"`), URL (`client_id=…`). */
    const m =
      t.match(/["']?client_id["']?\s*[:=]\s*["']([A-Za-z0-9]{20,})["']/) ||
      t.match(/client_id=([A-Za-z0-9]{20,})/) ||
      t.match(/["']?clientId["']?\s*[:=]\s*["']([A-Za-z0-9]{20,})["']/);
    return m ? m[1] : '';
  }

  MV.cardCore = {
    scTrackIdFrom,
    readSoundCloudHydration,
    readSoundCloudPlayerJson,
    hlsIsAudio,
    streamLabel,
    cardFromPageSource,
    refreshStreamUrl,
    clientIdFromText
  };
})(typeof self !== 'undefined' ? self : this);
