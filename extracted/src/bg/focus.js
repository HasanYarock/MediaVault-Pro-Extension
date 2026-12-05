/* bg/focus.js — v2.8 ODAK ÇEKİRDEĞİ: "sayfada GERÇEKTEN oynayan medya hangisi?"
 * background.js tarafından importScripts ile sırayla yüklenir; hepsi aynı global kapsamı paylaşır.
 *
 * Siteye özgü kural YOKTUR. Üç genel kanıt kullanılır:
 *   1. DOM kaynakları   — sayfadaki <video>/<audio>/<source> öğelerine bağlı http(s) adresleri.
 *   2. Kimlik belirteci — oynayan öğenin poster/gönderi bağlantısındaki uzun sayısal kimlik, yakalanan
 *                         akışın URL'sinde veya onu taşıyan sayfa-JSON nesnesinde (ownerIds) geçer.
 *   3. Ağ kanıtı        — tarayıcının KENDİSİNİN indirdiği akış listesi (m3u8/mpd) bir oynatıcıya aittir.
 *
 * Bu kanıtların hiçbiri olmayan doğrudan video dosyaları (arayüz süsleri, akış önbellekleri) "sahipsiz"
 * (orphan) sayılır: silinmez, panelde "Diğer yakalanan videolar" altında toplanır.
 * Altyazı yakalamaları ayrı kart olmaz; oynayan kartın altyazı seçeneğine eklenir. Önizleme
 * küçük-resim haritası olan VTT'ler (#xywh=) altyazı değildir ve atılır. */

const domSrcsByTab = new Map();          // tabId -> { at, keys:Set<normalizedKey> }
const rejectedSubsByTab = new Map();     // tabId -> Set<url> (küçük-resim VTT'leri; tekrar indirilmez)
const tabSubtitlesByTab = new Map();     // tabId -> [url] doğrulanmış altyazılar (kart yeniden kurulsa da kalır)
const NET_CAPTURE_SOURCES = new Set(['', 'fetch', 'xhr', 'fetch-media', 'resource-timing']);

function rememberDomSrcs(tabId, list) {
  if (typeof tabId !== 'number' || !Array.isArray(list)) return;
  const keys = new Set();
  for (const u of list.slice(0, 40)) {
    if (typeof u === 'string' && /^https?:/i.test(u)) keys.add(MV.normalizeMediaKey(u));
  }
  domSrcsByTab.set(tabId, { at: Date.now(), keys });
}

function forgetFocusState(tabId) {
  domSrcsByTab.delete(tabId);
  rejectedSubsByTab.delete(tabId);
  tabSubtitlesByTab.delete(tabId);
}

function rememberTabSubtitle(tabId, url) {
  const list = tabSubtitlesByTab.get(tabId) || [];
  if (!list.includes(url)) { list.push(url); tabSubtitlesByTab.set(tabId, list.slice(-12)); }
}

/** Sekmenin doğrulanmış altyazılarını o anki hedef karta uygula (kart yeniden kurulmuş olabilir). */
function applyTabSubtitles(tabId, card) {
  const list = tabSubtitlesByTab.get(tabId);
  const target = card || focusTargetCard(tabId);
  if (!list || !list.length || !target || target.kind === 'mse') return;
  for (const url of list) attachSubtitleToCard(tabId, target, url);
}

/** Bir yakalamanın karta kattığı kanıt: ağdan gelen akış listesi + sayfa-JSON sahip kimlikleri. */
function noteCaptureEvidence(card, rawItem, cleanedUrl) {
  if (!card || !rawItem) return;
  const src = String(rawItem.source || '');
  const isManifest = /mpegurl|dash\+xml/i.test(String(rawItem.contentType || '')) || /\.(m3u8|mpd)(\?|#|$)/i.test(cleanedUrl || rawItem.url || '');
  if (isManifest && NET_CAPTURE_SOURCES.has(src)) card.netManifest = true;
  if (Array.isArray(rawItem.ownerIds) && rawItem.ownerIds.length) {
    card.ownerIds = Array.from(new Set([].concat(card.ownerIds || [], rawItem.ownerIds))).slice(0, 24);
  }
}

/** Sahipsiz kart: hiçbir oynatıcıya bağlanamayan doğrudan video dosyası. DOM bilinmiyorsa asla. */
function isOrphanCard(tabId, c) {
  // Yalnızca DOĞRUDAN video dosyaları; akış listeleri, canlı tampon ve motor kartları asla.
  if (!c || c.category !== 'video' || c.kind !== 'video' || c.drm) return false;
  if (c.nowPlaying || c.isTubeWatch || c.singleCard || c.watchOnly || c.trackId) return false;
  if (c.netManifest) return false;
  const dom = domSrcsByTab.get(tabId);
  if (!dom) return false;
  const urls = [c.url].concat((c.variants || []).map((v) => v && v.url)).filter((u) => typeof u === 'string');
  if (urls.some((u) => dom.keys.has(MV.normalizeMediaKey(u)))) return false;
  return true;
}

function markOrphanCards(tabId, items) {
  for (const c of items || []) {
    if (!c || c.category !== 'video') continue;
    c.orphan = isOrphanCard(tabId, c);
  }
  return items;
}

/** Altyazının ekleneceği kart: oynayan kart > izleme kartı > tek sahipli video kartı. */
function focusTargetCard(tabId) {
  const map = capturedByTab.get(tabId);
  if (!map) return null;
  const videos = Array.from(map.values()).filter((c) => c && c.category === 'video' && c.kind !== 'mse');
  return videos.find((c) => c.nowPlaying) ||
    videos.find((c) => c.isTubeWatch) ||
    (() => { const owned = videos.filter((c) => !isOrphanCard(tabId, c)); return owned.length === 1 ? owned[0] : null; })();
}

function subtitleLangOf(url, n) {
  try {
    const u = new URL(url);
    const q = u.searchParams.get('lang') || u.searchParams.get('language') || u.searchParams.get('lc') || u.searchParams.get('hl');
    if (q && /^[a-z]{2,3}([-_][A-Za-z]{2})?$/i.test(q)) return q.toLowerCase();
    const m = u.pathname.match(/(?:^|[\/_.-])([a-z]{2})(?:[-_][A-Z]{2})?\.(?:vtt|srt)$/);
    if (m) return m[1];
  } catch {}
  return `alt${n}`;
}

function attachSubtitleToCard(tabId, card, url) {
  if (!card || !url) return false;
  rememberTabSubtitle(tabId, url);
  const subs = Array.isArray(card.hlsSubtitles) ? card.hlsSubtitles.slice() : [];
  if (subs.some((t) => t && String(t.uri).split('#')[0] === String(url).split('#')[0])) return false;
  const lang = subtitleLangOf(url, subs.length + 1);
  subs.push({ lang, name: /^alt\d+$/.test(lang) ? `Altyazı ${subs.length + 1}` : `Altyazı`, uri: url });
  card.hlsSubtitles = subs;
  MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: card });
  persistCapturedSoon();
  return true;
}

/** Sabitlenen karta, sekmede ayrı kart olarak bekleyen (doğrulanmış) altyazıları taşı. */
function absorbSubtitleCards(tabId, card) {
  const map = capturedByTab.get(tabId);
  if (!map || !card || card.kind === 'mse') return;
  for (const [key, c] of Array.from(map.entries())) {
    if (!c || c.category !== 'subtitle' || !c.subtitleVetted) continue;
    attachSubtitleToCard(tabId, card, c.url);
    map.delete(key);
  }
  applyTabSubtitles(tabId, card);
}

/** Küçük-resim haritası (seek önizlemesi) mi? Gerçek altyazıda resim adresi ve #xywh= olmaz. */
function isThumbnailTrackText(txt) {
  const t = String(txt || '').slice(0, 65536);
  if (/#xywh=\d/i.test(t)) return true;
  const lines = t.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/-->/.test(l) && !/^(WEBVTT|NOTE|\d+$)/.test(l));
  if (!lines.length) return false;
  const img = lines.filter((l) => /\.(jpe?g|png|webp|gif)(\?|#|$)/i.test(l)).length;
  return img >= Math.max(2, Math.ceil(lines.length * 0.6));
}

/**
 * Altyazı yakalaması ayrı kart olmaz. true dönerse çağıran (addCaptured) durur; karar eşzamansız verilir:
 * küçük-resim VTT → atılır; hedef kart varsa → altyazı seçeneği; yoksa → doğrulanmış ayrı kart
 * (bir video sabitlenince ona taşınır).
 */
function routeSubtitleCapture(tabId, rawItem, cleanedUrl) {
  if (!rawItem || rawItem.subtitleVetted) return false;
  if (rawItem.category !== 'subtitle' && rawItem.kind !== 'subtitle') return false;
  if (!/^https?:/i.test(cleanedUrl || '')) return false;
  let rejected = rejectedSubsByTab.get(tabId);
  if (rejected && rejected.has(cleanedUrl)) return true;
  (async () => {
    let txt = null;
    try { txt = await fetchTextViaPage(tabId, cleanedUrl, 65536); } catch {}
    if (txt == null) {
      try { const r = await fetch(cleanedUrl, { credentials: 'include' }); if (r.ok) txt = (await r.text()).slice(0, 65536); } catch {}
    }
    if (txt != null && isThumbnailTrackText(txt)) {
      if (!rejected) { rejected = new Set(); rejectedSubsByTab.set(tabId, rejected); }
      rejected.add(cleanedUrl);
      return;
    }
    const target = focusTargetCard(tabId);
    if (target) { attachSubtitleToCard(tabId, target, cleanedUrl); return; }
    addCaptured(tabId, Object.assign({}, rawItem, { url: cleanedUrl, subtitleVetted: true }));
  })().catch(() => {});
  return true;
}
