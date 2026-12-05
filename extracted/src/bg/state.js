/* bg/state.js — Ortak durum: sabitler, ayarlar, kalıcılık, rozet, başlık ve varyant yardımcıları.
 * background.js tarafından importScripts ile sırayla yüklenir; hepsi aynı global kapsamı paylaşır. */
const MV = self.MV;
const OFFSCREEN_PATH = 'src/offscreen.html';
const CAPTURED_KEY = 'mv_captured_by_tab_v2';
const YT_CTX_KEY = 'mv_yt_ctx_v2';
const SETTINGS_KEY = 'mv_settings_v2';

const DEFAULT_SETTINGS = {
  autoFolder: true,
  filenameTemplate: 'MediaVault/{site}/{category}/{title}_{resolution}.{ext}',
  defaultVideoFormat: 'mp4',
  defaultAudioFormat: 'mp3',
  defaultMp3Bitrate: 320,
  preferredHeight: 1080,
  preferredAudioLang: 'default',
  concurrency: 6,
  lowResource: false,
  minImageSizeKb: 25,
  floatingBar: true
};

// v3.1 — Düşük kaynak modu: aynı anda tek iş (indirme/dönüştürme) → CPU/RAM tepe değerleri düşer.
// Normal modda da eşzamanlı iş sayısı cihaza göre: ≤4 çekirdek veya ≤4 GB RAM → 2, aksi halde 3.
function applyResourceMode(settings) {
  try {
    if (!MV.jobStore) return;
    if (settings && settings.lowResource) { MV.jobStore.limit = 1; return; }
    const cores = Number(self.navigator && navigator.hardwareConcurrency) || 4;
    const mem = Number(self.navigator && navigator.deviceMemory) || 8;
    MV.jobStore.limit = (cores <= 4 || mem <= 4) ? 2 : 3;
  } catch {}
}

let cachedSettings = Object.assign({}, DEFAULT_SETTINGS);
const capturedByTab = new Map(); // tabId -> Map<normKey, mediaItem>
const rawCapturesByTab = new Map(); // tabId -> Map<identity|formatKey, rawCapture>
const metaFetchCache = new Map(); // tabId|videoId -> timestamp
const tabMetaByTab = new Map();  // tabId -> { url, title, ogTitle }
const socialAudioByTab = new Map(); // tabId -> { latestUrl, byGroup: Map<groupId, url> }
const mseByTab = new Map();      // tabId -> { session, tracks, size, pageUrl }
const pageSourceCache = new Map(); // tabId -> { key, at, card }  (page-owned catalogue, 60 s TTL)
const pageStreamPool = new Map();  // tabId -> [{url,kind,container,trackId,label,at}]  (silent, never cards)
// ---- v5: sosyal izleme motoru durumu (oynayan kart + kalite merdiveni) ----
const socialCardKeyByTab = new Map(); // tabId -> active social card key (`social:ig:<code>` / `social:fb:<id>`)
const socialActiveIdByTab = new Map(); // tabId -> canonical active media descriptor (shortcode/videoId)
const socialProbeAtByTab = new Map(); // tabId|mediaKey -> last PROBE_SOCIAL timestamp
const socialRawStreamsByTab = new Map(); // tabId -> [{ url, resolution, streamRole, bitrate, at }] (NEVER cards)
const ytCtxByTab = new Map();    // tabId -> { visitorData, apiKey, clientVersion, sts, playerJsUrl, poToken }
let globalPoToken = null;
const speedTrackers = new Map(); // jobId -> SpeedTracker
const downloadToJob = new Map(); // chromeDownloadId -> jobId
let offscreenLock = null;

// ---- Offscreen lifecycle ----
async function ensureOffscreen() {
  if (chrome.runtime && chrome.runtime.getContexts) {
    try {
      const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      if (ctx && ctx.length > 0) return;
    } catch {}
  } else if (chrome.offscreen && chrome.offscreen.hasDocument) {
    try {
      if (await chrome.offscreen.hasDocument()) return;
    } catch {}
  }
  if (offscreenLock) return offscreenLock;
  offscreenLock = chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ['BLOBS', 'WORKERS', 'AUDIO_PLAYBACK', 'DOM_PARSER'],
    justification: 'OPFS media segment assembly, WebCodecs/WASM format conversion, and Blob URL delivery'
  }).catch((e) => {
    if (!/single offscreen|already exists/i.test(String((e && e.message) || e))) throw e;
  }).finally(() => { offscreenLock = null; });
  return offscreenLock;
}

// ---- Settings & Session Persistence ----
async function getSettings() {
  try {
    const r = await chrome.storage.local.get(SETTINGS_KEY);
    cachedSettings = Object.assign({}, DEFAULT_SETTINGS, r[SETTINGS_KEY] || {});
    applyResourceMode(cachedSettings);
    return Object.assign({}, cachedSettings);
  } catch {
    return Object.assign({}, cachedSettings);
  }
}

async function saveSettings(patch) {
  const next = Object.assign({}, await getSettings(), patch || {});
  next.concurrency = Math.max(1, Math.min(8, Number(next.concurrency) || 6));
  next.lowResource = Boolean(next.lowResource);
  applyResourceMode(next);
  next.minImageSizeKb = Math.max(0, Number(next.minImageSizeKb != null ? next.minImageSizeKb : 25));
  next.defaultMp3Bitrate = [320, 192, 128].includes(Number(next.defaultMp3Bitrate)) ? Number(next.defaultMp3Bitrate) : 320;
  cachedSettings = next;
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  // Broadcast live settings update to all tabs (floating bar toggle, etc.) and UI
  MV.broadcast({ type: MV.MSG.SETTINGS_UPDATED, settings: next });
  if (chrome.tabs && chrome.tabs.query && chrome.tabs.sendMessage) {
    try {
      const tabs = (await chrome.tabs.query({})) || [];
      for (const t of tabs) {
        if (t && typeof t.id === 'number' && t.url && /^https?:/i.test(t.url)) {
          const p = chrome.tabs.sendMessage(t.id, { type: MV.MSG.SETTINGS_UPDATED, settings: next });
          if (p && typeof p.catch === 'function') p.catch(() => {});
        }
      }
    } catch {}
  }
  return next;
}

let persistTimer = null;
function persistCapturedSoon() {
  if (persistTimer) return;
  persistTimer = setTimeout(async () => {
    persistTimer = null;
    try {
      const serial = {};
      for (const [tabId, map] of capturedByTab.entries()) {
        serial[tabId] = Array.from(map.values()).slice(-150);
      }
      const ytSerial = {};
      for (const [tabId, ctx] of ytCtxByTab.entries()) ytSerial[tabId] = ctx;
      await chrome.storage.session.set({ [CAPTURED_KEY]: serial, [YT_CTX_KEY]: { byTab: ytSerial, globalPoToken } });
    } catch {}
  }, 350);
}

async function restoreSessionState() {
  try {
    const r = await chrome.storage.session.get([CAPTURED_KEY, YT_CTX_KEY]);
    const cap = r[CAPTURED_KEY] || {};
    for (const [k, arr] of Object.entries(cap)) {
      const m = new Map();
      for (const it of (arr || [])) m.set(it.key || MV.normalizeMediaKey(it.url), it);
      capturedByTab.set(Number(k), m);
    }
    const yt = r[YT_CTX_KEY] || {};
    if (yt.globalPoToken) globalPoToken = yt.globalPoToken;
    for (const [k, v] of Object.entries(yt.byTab || {})) ytCtxByTab.set(Number(k), v);
  } catch {}
}

function updateBadge(tabId) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  const map = capturedByTab.get(tabId);
  const items = map ? Array.from(map.values()) : [];
  // v5.6: captured IMAGES are counted only inside the panel's own "Görsel ZIP (n)" tab. They must not
  // add to the toolbar badge next to the extension icon (that badge is for media/audio/subtitles).
  const mediaCount = items.filter((i) => i && i.category !== 'image' && i.kind !== 'image').length;
  chrome.action.setBadgeText({ tabId, text: mediaCount ? String(mediaCount) : '' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#6366f1' }).catch(() => {});
}

function parseResHeight(resStr) {
  const m = String(resStr || '').match(/(\d{3,4})p/i);
  return m ? parseInt(m[1], 10) : 0;
}

function bestTitleForTab(tabId, candidateTitle, fallbackUrl) {
  const meta = tabMetaByTab.get(tabId) || {};
  const pageUrl = meta.url || fallbackUrl || '';
  // v2.2.2 — on tube sites the player rewrites document.title on every clip change, while our cached
  // og:title snapshot only refreshes on the next capture. Prefer the live document title.
  const isTubePage = isWatchEnginePage(tabId, pageUrl);
  if (isTubePage && meta.title && !/\.(mp4|m3u8|mpd|ts|m4s|webm|mkv)(\?|#|$)/i.test(meta.title)) {
    const live = MV.cleanPageTitle(meta.title, pageUrl);
    if (live && !/^MediaVault Pro/i.test(live)) return live;
  }
  if (meta.ogTitle && !MV.isHashFilename(meta.ogTitle)) {
    return MV.cleanPageTitle(meta.ogTitle, pageUrl);
  }
  const looksLikeFileName = (t) => /\.(mp4|m4v|webm|mkv|mov|m3u8|mpd|ts|m4s|aac|m4a|mp3)(\?|#|$)/i.test(String(t || ''));
  if (candidateTitle && !MV.isHashFilename(candidateTitle) && !looksLikeFileName(candidateTitle) && !/^MediaVault Pro/i.test(candidateTitle)) {
    return MV.cleanPageTitle(candidateTitle, pageUrl);
  }
  const rawPageTitle = (meta.title && !/^MediaVault Pro/i.test(meta.title)) ? meta.title : '';
  if (rawPageTitle) {
    return MV.cleanPageTitle(rawPageTitle, pageUrl);
  }
  return MV.cleanPageTitle(candidateTitle || '', pageUrl);
}

/**
 * v2.2.2 — Which page does a capture belong to? viewkey/asset containers do NOT change on SPA swaps
 * (pornhub keeps the old viewkey in the URL while the next clip loads), but they are definitive when
 * they DO change, so they are checked first.
 */
const PAGE_ID_RE = /[?&](?:viewkey|videokey|key|v|id|video_id)=([a-z0-9]{6,})|\/view_video(?:\/|_)|\/video\/(\d{6,})/i;

/** v3.0 — oynatıcı boyutundan standart yükseklik (tek tanım: MV.social.snapStandardHeight).
 *  strict: standart bir yüksekliğe oturmuyorsa 0 döner (adresten okunan yükseklik tercih edilsin diye). */
function snapVideoHeight(w, h, strict) {
  const s = (MV.social && MV.social.snapStandardHeight) ? MV.social.snapStandardHeight(w, h) : 0;
  if (strict && ![2160, 1440, 1080, 720, 540, 480, 360, 240].includes(s)) return 0;
  return s;
}

function pageIdentityOf(url) {
  try {
    const u = new URL(url);
    const m = u.search.match(/[?&](?:viewkey|videokey|video_id|videoid)=([a-z0-9]{6,})/i) ||
      u.pathname.match(/\/video\/(\d{6,})/i) ||
      u.pathname.match(/\/view_video(?:\/|_)/i);
    const id = m ? (m[1] || m[0]) : '';
    return id ? u.hostname.replace(/^www\./, '') + '|' + id.toLowerCase() : '';
  } catch { return ''; }
}

function pageIdentityDiffers(a, b) {
  const pa = pageIdentityOf(a);
  const pb = pageIdentityOf(b);
  return Boolean(pa && pb && pa !== pb);
}

function formatVariantLabel(v) {
  if (v && v.fallbackOnly) {
    const h = v.height || parseResHeight(v.resolution);
    const base = h ? (h >= 2160 ? `4K (${h}p)` : h >= 1440 ? `${h}p 2K` : h >= 1080 ? `${h}p Full HD` : `${h}p`) : 'Orijinal Kalite';
    return `${base} · Canlı Akış`;
  }
  if (MV.aggregator && MV.aggregator.formatVariantLabel) {
    return MV.aggregator.formatVariantLabel(v);
  }
  if (v.kind === 'mse') {
    const mb = v.size ? ` (${(v.size / (1024 * 1024)).toFixed(1)} MB)` : '';
    return `MSE Tampon${mb}`;
  }
  const h = v.height || parseResHeight(v.resolution);
  let lbl = h >= 2160 ? `4K (${h}p)` : h >= 1080 ? `${h}p HD` : h >= 720 ? '720p HD' : (v.resolution || (v.kind === 'hls' ? 'HLS Akış' : 'Standart'));
  if (v.hasPairedAudio || v.pairedAudioUrl) lbl += ' · Video (Sesli)';
  else if (v.streamRole === 'progressive') lbl += ' · Video (Sesli)';
  return lbl;
}

function buildVariantEntry(itemData) {
  const h = parseResHeight(itemData.resolution);
  const vidKey = itemData.kind === 'mse'
    ? 'mse_' + (itemData.mseSession || 'unknown')
    : `${itemData.kind || 'video'}_${h || 'auto'}_${MV.normalizeMediaKey(itemData.url)}`;
  const entry = {
    id: vidKey,
    kind: itemData.kind || 'video',
    url: itemData.url,
    container: itemData.container || 'mp4',
    resolution: itemData.resolution || (h ? `${h}p` : null),
    height: h,
    bitrate: itemData.bitrate || 0,
    size: itemData.size || null,
    streamRole: itemData.streamRole || null,
    streamId: itemData.streamId || null,
    pairedAudioUrl: itemData.pairedAudioUrl || null,
    hasPairedAudio: Boolean(itemData.hasPairedAudio || itemData.pairedAudioUrl),
    mseSession: itemData.mseSession || null
  };
  entry.label = formatVariantLabel(entry);
  return entry;
}

// ---- "Şu An Oynatılan" (currently playing) pinning ----
// Keeps the card of the video the user is actually watching at the very top of the list and
// guarantees that a card-level download (no explicit URL) resolves to THAT video.
let nowPlayingByTab = new Map(); // tabId -> { postKey, streamId, at, reason }

/* ---- v2.7 TEK KARAR NOKTASI: "bu sekme bir oynatıcı sayfası mı?" -------------------------------
 * Eskiden "oynayan klip + kalite merdiveni" motoru (tube motoru) yalnızca elle yazılmış ~70 sitelik
 * listede açılıyordu. Artık HER sitede, sayfada BÜYÜK bir ana video gerçekten oynadığı an açılır
 * (öğrenilir). Liste yalnızca "ilk karede bile açık olsun" ipucu olarak kalır.
 * Kendi motoru olan sayfalar (video sitesi modülü, sosyal birleştirici, sayfa kataloğu) bu karara girmez. */
const SOCIAL_ENGINE_SITES = new Set(['instagram', 'facebook', 'x', 'reddit', 'tiktok', 'bilibili']);
const watchEngineTabs = new Map(); // tabId -> host (oynatmadan öğrenildi)

function hostOfUrl(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}
function isLocalTestHost(host) {
  return /^(127\.0\.0\.1|localhost)$/.test(host || '');
}
function hasDedicatedEngine(url) {
  const site = MV.siteOf ? MV.siteOf(url || '') : '';
  if (site === 'youtube' || SOCIAL_ENGINE_SITES.has(site)) return true;
  return typeof pageModeOf === 'function' && pageModeOf(url) === 'extract';
}
function isWatchEnginePage(tabId, url) {
  if (!url) return false;
  if (MV.isTubeSiteUrl && MV.isTubeSiteUrl(url)) return true;
  if (typeof tabId !== 'number') return false;
  const host = hostOfUrl(url);
  return Boolean(host && watchEngineTabs.get(tabId) === host);
}
