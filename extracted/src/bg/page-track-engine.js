/* bg/page-track-engine.js — Sayfanın kendi kataloğu (extract modu) + susturma + client_id.
 * background.js tarafından importScripts ile sırayla yüklenir; hepsi aynı global kapsamı paylaşır. */
// ---- Tab lifecycle & Proactive YouTube / Bilibili Detection ----
async function synthesizeSiteMedia(tabId, url, title) {
  /* v2.6.3 — kullanıcı bu sayfada "Temizle" dediyse yeniden üretim YOK. */
  if (isSuppressed(tabId, url)) return;
  if (!url) return;
  if (MV.youtube.isYouTubeUrl(url)) {
    const vid = MV.youtube.extractVideoId(url);
    if (vid) {
      // Remove any stale standalone MSE card on YouTube so YOUTUBE ENGINE stays the single clean card
      const ytMap = capturedByTab.get(tabId);
      if (ytMap) {
        for (const [k, v] of ytMap.entries()) {
          if (v && v.kind === 'mse') ytMap.delete(k);
        }
      }
      const ytThumbs = [
        `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
        `https://i.ytimg.com/vi/${vid}/mqdefault.jpg`
      ];
      addCaptured(tabId, {
        key: 'yt:' + vid,
        url,
        videoId: vid,
        kind: 'youtube',
        container: 'mp4',
        category: 'video',
        site: 'youtube',
        pageUrl: url,
        thumbnail: ytThumbs[0],
        thumbnailCandidates: ytThumbs,
        title: (title || '').replace(/\s*-\s*YouTube$/i, '').trim() || ('YouTube ' + vid)
      });
    }
  } else if (/bilibili\.com\/video\//i.test(url)) {
    try {
      const items = await MV.registry.extractBilibili(url);
      for (const it of items) addCaptured(tabId, Object.assign({ pageUrl: url }, it));
    } catch {}
  } else if (MV.social && MV.social.isSocialSiteUrl(url)) {
    // v5: On a dedicated Instagram/Facebook media URL (reel/post/story/video/watch) synthesize ONE
    // clean "watch-only" card immediately — exactly what `synthesizeSiteMedia` does for YouTube.
    const active = MV.social.extractActivePageMediaId(url);
    if (active) ensureSocialWatchCard(tabId, active, url, title);
  } else if (pageModeOf(url) === 'extract') {
    // v2.5 — one page = one card for EVERY site whose own player holds the source list (SoundCloud…).
    // Previously this only existed for YouTube (above) and IG/FB (above): SoundCloud kept 5 cards from
    // network captures. It now resolves the page's own player JSON through the same single-card path.
    try { await ensurePageTrackCard(tabId, url, title); } catch {}
  }
}

/* =========================================================================================
 * v2.5 — SAYFA BAŞINA TEK KART (site-bağımsız). Tek ortak mekanizma: kararlar `MV.captureRules`
 * (kimlik / görünürlük / ölçü) ve `MV.cardCore` (sayfanın kendi kaynağı) dosyalarında.
 * ========================================================================================= */

function pageModeOf(url) {
  return MV.captureRules ? MV.captureRules.pageMode(url) : 'watch';
}

/** The page's own player JSON, fetched with the page's cookies from the extension context. */
async function fetchPagePlayerJson(pageUrl) {
  try {
    const res = await fetch(pageUrl, { credentials: 'include', headers: { Accept: 'text/html,application/json' } });
    if (res && res.ok) {
      const text = await res.text();
      if (/__sc_hydration|transcodings|sndcdn\.com/.test(text)) return { html: text };
    }
  } catch {}
  return null;
}

/**
 * v2.6.1 — 401'İN KÖKÜ: `api-v2…/media/…:stream/hls` URL'i `client_id` olmadan 401 döner.
 *
 * `client_id` iki yerden gelir, ikisi de sayfaya aittir:
 *   1. Sayfanın KENDİ ağ istekleri (`clientIdByTab`): tarayıcı bir `…?client_id=…` isteği attıysa
 *      elimizde gerçek, yaşayan kimlik vardır — tahmin yok.
 *   2. Sayfa metni (`clientIdFromText`): hydration/script içindeki `client_id`.
 * Hiçbiri yoksa kart kurulur ama `needsClientId` işaretlenir → indirme sessiz 401 vermez, teşhis verir.
 */
/**
 * v2.6.3 — "TEMİZLE" KALICI OLMALIYDI (image-17).
 *
 * Eski `CLEAR_CAPTURED` yalnız o anki kartları siliyordu; sayfa yenilenince (ya da SPA yeniden
 * kurunca) `synthesizeSiteMedia` kartı yeniden üretiyordu. Kullanıcı "Temizle → aynı kart geri
 * geldi" görüyordu. Artık temizleme SAYFAYI işaretler: kullanıcı o sayfada yeniden oynatıp
 * "Tara" demeden hiçbir yol kart üretmez.
 *
 * Kayıt bellek içidir (SW uyur, sayfa yenilenir) — ama `session` depolamaya da yazılır, çünkü
 * temizleme + sayfa yenileme arasında SW ölmüş olabilir.
 */
const suppressedTabs = new Map(); // tabId -> pageUrl
const SUPPRESS_KEY = 'mv_suppressed_tabs_v1';

function suppressTab(tabId, pageUrl) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  suppressedTabs.set(tabId, String(pageUrl || ''));
  try { chrome.storage.session.set({ [SUPPRESS_KEY]: Array.from(suppressedTabs.entries()) }).catch?.(() => {}); } catch {}
}

function isSuppressed(tabId, pageUrl) {
  if (typeof tabId !== 'number' || tabId < 0) return false;
  if (!suppressedTabs.has(tabId)) return false;
  const marked = suppressedTabs.get(tabId);
  /* Aynı sayfada temizlendiyse sustur; kullanıcı BAŞKA bir medyaya geçtiyse susturma biter. */
  return !marked || !pageUrl || normalisePage(marked) === normalisePage(pageUrl);
}

function normalisePage(u) {
  try { const x = new URL(String(u || '')); return x.origin + x.pathname; } catch { return String(u || ''); }
}

/** Kullanıcı "Tara" derse susturma kalkar (yeniden yakalama bilinçli istek). */
function unsuppressTab(tabId) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  suppressedTabs.delete(tabId);
  try { chrome.storage.session.set({ [SUPPRESS_KEY]: Array.from(suppressedTabs.entries()) }).catch?.(() => {}); } catch {}
}

async function restoreSuppressed() {
  try {
    const r = await chrome.storage.session.get(SUPPRESS_KEY);
    const arr = r && r[SUPPRESS_KEY];
    if (Array.isArray(arr)) for (const [k, v] of arr) suppressedTabs.set(k, v);
  } catch {}
}

const clientIdByTab = new Map();

function rememberClientId(tabId, url) {
  try {
    const m = String(url || '').match(/[?&]client_id=([A-Za-z0-9]{20,})/);
    if (!m) return;
    if (typeof tabId === 'number' && tabId >= 0) clientIdByTab.set(tabId, m[1]);
    globalClientId = m[1];
  } catch {}
}
let globalClientId = '';

function clientIdFor(tabId, pageText) {
  if (typeof tabId === 'number' && clientIdByTab.has(tabId)) return clientIdByTab.get(tabId);
  if (pageText && MV.cardCore) {
    const fromText = MV.cardCore.clientIdFromText(pageText);
    if (fromText) {
      if (typeof tabId === 'number' && tabId >= 0) clientIdByTab.set(tabId, fromText);
      globalClientId = fromText;
      return fromText;
    }
  }
  return globalClientId || '';
}

/**
 * Build/replace the ONE card of a page whose catalogue is the page itself (SoundCloud).
 * Everything that is not this page's track stays in the silent pool → no duplicate cards.
 */
async function ensurePageTrackCard(tabId, pageUrl, pageTitle) {
  if (typeof tabId !== 'number' || tabId < 0 || !pageUrl || !MV.cardCore) return null;
  if (isSuppressed(tabId, pageUrl)) return null;
  const site = MV.siteOf(pageUrl);
  /* v2.6 — KART KİMLİĞİ MEDYADAN GELİR. Sayfa URL'i tek başına kimlik değildir: aynı parça
   * 4 farklı yolla açılabiliyor (image-14: 5 kart). `trackIdOf` sayfanın kendi kimliğini verir. */
  const pageMediaKey = MV.captureRules.trackIdOf({ url: pageUrl }) || '';
  const key = MV.captureRules.pageCardKey(
    pageUrl,
    MV.captureRules.clipIdentity({ url: pageUrl }).key,
    pageMediaKey
  );
  if (!key) return null;
  const map = capturedByTab.get(tabId) || new Map();
  capturedByTab.set(tabId, map);
  const prev = map.get(key) || null;

  // Resolve the page's own source list (cached per tab for 60 s, the URLs are signed but live ~1 h).
  let src = pageSourceCache.get(tabId);
  if (!src || src.key !== key || (Date.now() - src.at) > 60_000) {
    const page = await fetchPagePlayerJson(pageUrl);
    const card = page ? MV.cardCore.cardFromPageSource({ site, pageUrl, html: page.html }) : null;
    src = { key, at: Date.now(), card, html: page ? page.html : '' };
    pageSourceCache.set(tabId, src);
  }
  const built = src.card || pageCardFromPool(tabId, pageUrl, site);
  if (!built) return prev;

  /* v2.6.1 — 401 TAZELEME. Sayfanın kataloğu `api-v2…/stream/hls` verebilir; o URL `client_id`
   * olmadan 401 döner. İndirme anında değil, KART KURULURKEN tazeliyoruz: böylece panelde duran URL
   * de indirilebilir olur. `client_id` bulunamazsa URL olduğu gibi kalır ama `needsClientId`
   * işaretlenir → indirme sessiz 401 vermez, ne yapılacağını söyler. */
  let needsClientId = false;
  if (Array.isArray(built.variants) && built.variants.length) {
    const cid = clientIdFor(tabId, src && src.html);
    const refreshed = [];
    for (const v of built.variants) {
      if (!v || !v.url) continue;
      let out = v;
      try {
        const r = await MV.cardCore.refreshStreamUrl(v.url, { clientId: cid });
        if (r && r.ok && r.url && r.url !== v.url) out = Object.assign({}, v, { url: r.url });
        if (r && !r.ok && r.reason === 'no-client-id') needsClientId = true;
      } catch {}
      refreshed.push(out);
    }
    built.variants = refreshed;
  }

  /* v2.6.5 — MANİFEST ÖN ÇÖZÜMÜ (image-19). Bir HLS adresi m3u8 DEĞİL, JSON kapısı olabilir:
   *   GET api-v2…/media/…:stream/hls?client_id=…  →  {"url":"https://playback…/playlist.m3u8?…"}
   * Kartta API adresi kalırsa indirme "HLS: geçerli bir m3u8 değil" ile ölüyordu. Kart kurulurken
   * ön çözüm yapılır; böylece panelde her zaman GERÇEK playlist adresi durur. */
  if (Array.isArray(built.variants) && built.variants.length && MV.hlsParse) {
    const cid2 = clientIdFor(tabId, src && src.html);
    const resolved = [];
    for (const v of built.variants) {
      if (!v || !v.url) continue;
      let out = v;
      const looksManifest = MV.mediaResolver ? MV.mediaResolver.looksLikeManifestUrl(v.url, v.contentType) : /\.m3u8|mpegurl/i.test(v.url);
      const noExt = !/\.(m3u8|mpd|mp3|m4a|aac|mp4|webm|opus|ogg|flac)(\?|#|$)/i.test(String(v.url).split('?')[0]);
      if (looksManifest || noExt) {
        try {
          let tryUrl = v.url;
          if (cid2 && /(^|\.)api-v2\./i.test((() => { try { return new URL(tryUrl).hostname; } catch { return ''; } })()) && !/[?&]client_id=/.test(tryUrl)) {
            const r = await MV.cardCore.refreshStreamUrl(tryUrl, { clientId: cid2 });
            if (r && r.ok && r.url) tryUrl = r.url;
          }
          const res = await fetch(tryUrl, { credentials: 'include' });
          if (res && res.ok) {
            const body = await res.text();
            const red = MV.hlsParse.redirectUrlFromBody(body, tryUrl);
            if (red && red.url) out = Object.assign({}, v, { url: red.url, resolvedFrom: tryUrl });
            else if (!/^#EXTM3U/i.test(body.trim())) {
              /* Çözülemedi: sebebi karta yaz (sessiz ölüm yok). */
              out = Object.assign({}, v, { resolveError: MV.hlsParse.bodyErrorHint(body) || 'manifest gövdesi tanınmadı' });
            }
          } else if (res) {
            out = Object.assign({}, v, { resolveError: 'HTTP ' + res.status });
          }
        } catch (e) {
          out = Object.assign({}, v, { resolveError: String((e && e.message) || e).slice(0, 120) });
        }
      }
      resolved.push(out);
    }
    built.variants = resolved;
  }

  /* v2.6 — KALİTE MERDİVENİ: kart satırları artık `mediaResolver.qualityRows`'dan geçer.
   * Etiket yalnız ÖLÇÜLENDEN/PRESET'ten gelir; `1080p` ancak height=1080 ise, `5 B` hiç yazılmaz.
   * Ayrıca aynı sesin iki kabı (AAC + MP3) tek satıra iner. */
  if (MV.mediaResolver && Array.isArray(built.variants) && built.variants.length) {
    const ordered = built.variants.slice().sort((a, b) => {
      const ia = MV.siteProfiles ? MV.siteProfiles.orderIndex(pageUrl, a.preset || a.container) : -1;
      const ib = MV.siteProfiles ? MV.siteProfiles.orderIndex(pageUrl, b.preset || b.container) : -1;
      const na = ia < 0 ? 999 : ia;
      const nb = ib < 0 ? 999 : ib;
      return na - nb;
    });
    const resolved = MV.mediaResolver.qualityRows(
      { captures: ordered },
      {
        pageUrl,
        audioFirst: built.category === 'audio',
        category: built.category,
        order: MV.siteProfiles ? MV.siteProfiles.orderOf(pageUrl) : []
      }
    );
    if (resolved.length) {
      /* Çözücü satırı `preset`/`container` taşır; indirme yolu `kind` bekler ('hls' | 'audio' | …). */
      built.variants = resolved.map((r) => ({
        url: r.url,
        kind: r.kind === 'manifest' ? 'hls' : 'audio',
        container: r.container || 'm4a',
        label: r.label,
        preset: r.preset || '',
        height: r.height || 0,
        streamRole: 'progressive',
        site,
        encoded: false
      }));
    }
  }

  const card = Object.assign({}, prev || {}, {
    id: (prev && prev.id) || ('p_' + Math.random().toString(36).slice(2, 10)),
    key,
    url: (built.variants[0] && built.variants[0].url) || (prev && prev.url) || pageUrl,
    pageUrl,
    site,
    kind: built.kind,
    category: built.category,
    container: built.variants[0] ? built.variants[0].container : 'm4a',
    title: (prev && prev.title) || built.title || (pageTitle || '').trim() || pageUrl,
    author: built.author || (prev && prev.author) || null,
    trackId: built.trackId || null,
    duration: built.duration || (prev && prev.duration) || 0,
    thumbnail: (prev && prev.thumbnail) || built.thumbnail || null,
    thumbnailCandidates: (prev && prev.thumbnailCandidates && prev.thumbnailCandidates.length)
      ? prev.thumbnailCandidates
      : (built.thumbnail ? [built.thumbnail] : []),
    variants: built.variants,
    needsClientId,
    singleCard: true,
    nowPlaying: true,
    nowPlayingAt: (prev && prev.nowPlayingAt) || Date.now(),
    seenAt: Date.now()
  });
  // KANIT: sayfanın kendi oynatıcı verisi (motor) ya da sekme başlığı; karar bg/decide.js.
  inheritEvidence(card, prev);
  if (built.title) noteTitle(card, 'engine', built.title);
  noteTitle(card, 'page', (pageTitle || '').trim() || pageUrl);
  noteThumbs(card, 'engine', built.thumbnail);
  decideCard(card);

  // Same one-card rule as IG/FB: every OTHER card on this tab goes away (gallery images stay).
  for (const [k, it] of Array.from(map.entries())) {
    if (k === key) continue;
    if (!it) { map.delete(k); continue; }
    if (it.kind === 'image' || it.category === 'image') continue;
    map.delete(k);
  }
  map.set(key, card);
  updateBadge(tabId);
  persistCapturedSoon();
  MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: card });
  return card;
}

/** Silent memory of every stream this tab actually played (signed URLs expire → last-resort only). */
function rememberPageStream(tabId, rawItem, cleanedUrl) {
  if (typeof tabId !== 'number' || tabId < 0 || !cleanedUrl) return;
  let list = pageStreamPool.get(tabId);
  if (!list) { list = []; pageStreamPool.set(tabId, list); }
  if (list.some((it) => it.url === cleanedUrl)) return;
  list.push({
    url: cleanedUrl,
    kind: rawItem.kind || 'audio',
    container: rawItem.container || 'mp3',
    trackId: MV.captureRules ? MV.captureRules.trackIdOf(rawItem) : null,
    label: rawItem.label || null,
    at: Date.now()
  });
  if (list.length > 40) list.splice(0, list.length - 40);
}

/** When the page's catalogue is unreadable, the single card is still built from the silent pool. */
function pageCardFromPool(tabId, pageUrl, site) {
  const list = pageStreamPool.get(tabId) || [];
  if (!list.length) return null;
  const pageTrack = MV.captureRules ? MV.captureRules.trackIdOf(pageUrl) : null;
  const own = list.filter((it) => !pageTrack || !it.trackId || it.trackId === pageTrack);
  if (!own.length) return null;
  const seen = new Set();
  const variants = [];
  for (const it of own.slice().reverse()) {
    if (seen.has(it.url)) continue;
    seen.add(it.url);
    variants.push({
      url: it.url,
      kind: it.kind === 'hls' ? 'hls' : 'audio',
      container: it.container,
      height: 0,
      streamRole: 'progressive',
      site,
      label: it.label || (it.kind === 'hls' ? 'HLS · Orijinal' : String(it.container || '').toUpperCase())
    });
    if (variants.length >= 6) break;
  }
  if (!variants.length) return null;
  return {
    key: MV.captureRules.pageCardKey(pageUrl, pageTrack || 'pool', pageTrack || ''),
    site,
    category: 'audio',
    kind: 'audio',
    trackId: pageTrack,
    title: null,
    author: null,
    duration: 0,
    thumbnail: null,
    variants
  };
}
