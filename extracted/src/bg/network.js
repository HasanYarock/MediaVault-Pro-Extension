/* bg/network.js — Ağ dinleme (webRequest) ve medya bayt yardımcıları.
 * background.js tarafından importScripts ile sırayla yüklenir; hepsi aynı global kapsamı paylaşır. */
// ---- Passive Network Sniffing & YouTube SABR poToken Extraction ----
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    try {
      const rb = details.requestBody;
      if (!rb || !rb.raw || !rb.raw.length) return;
      for (const part of rb.raw) {
        if (!part.bytes) continue;
        const token = MV.youtube.extractPoTokenFromBody(part.bytes);
        if (token) {
          globalPoToken = token;
          if (details.tabId >= 0) {
            const cur = ytCtxByTab.get(details.tabId) || {};
            cur.poToken = token;
            ytCtxByTab.set(details.tabId, cur);
          }
          persistCapturedSoon();
          break;
        }
      }
    } catch {}
  },
  { urls: ['*://*.googlevideo.com/videoplayback*'] },
  ['requestBody']
);

/** Which social tab (if any) owns a request that Chrome reports without a tab id? */
function socialTabForOpaqueRequest(details) {
  try {
    const origin = String(details.initiator || details.documentUrl || details.originUrl || '');
    if (!origin || !MV.social || !MV.social.isSocialSiteUrl(origin)) return -1;
    // Prefer a tab that already owns a watch card on the same site.
    const wantIg = MV.social.isInstagramUrl(origin);
    for (const tabId of socialCardKeyByTab.keys()) {
      const meta = tabMetaByTab.get(tabId) || {};
      if (!meta.url) continue;
      if (wantIg ? MV.social.isInstagramUrl(meta.url) : MV.social.isFacebookUrl(meta.url)) return tabId;
    }
  } catch {}
  return -1;
}

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    // v5.2: Facebook loads media through its own service worker, where Chrome reports tabId -1.
    // Those requests are attributed to the tracked watch tab so its audio track is not lost.
    if (details.tabId < 0) {
      const owner = socialTabForOpaqueRequest(details);
      if (owner < 0) return;
      details = Object.assign({}, details, { tabId: owner });
    }
    if (details.statusCode < 200 || details.statusCode >= 400) return;
    /* v2.6.1 — sayfanın kendi imzalı isteğinden `client_id`'yi öğren (401'in ilacı). */
    rememberClientId(details.tabId, details.url);
    const headers = {};
    for (const h of (details.responseHeaders || [])) headers[h.name.toLowerCase()] = h.value || '';
    const ct = headers['content-type'] || '';
    const cl = parseInt(headers['content-length'] || '0', 10) || 0;
    const cr = headers['content-range'] || '';

    // CRITICAL FIX: For HTTP 206 Partial Content OR Meta `?bytestart=`/`?byteend=` slice requests,
    // Content-Length is ONLY the slice length (e.g. 56 B init probe) — NEVER store it as total file size!
    const isByteSliceUrl = /[?&](?:bytestart|byteend|range)=/i.test(details.url);
    let totalSize = (details.statusCode === 206 || isByteSliceUrl) ? 0 : cl;
    if (cr) {
      const m = cr.match(/\/(\d+)$/);
      if (m) totalSize = parseInt(m[1], 10) || 0;
    }
    // v2.5 — the single rule lives in capture-rules.js and is ALSO enforced where the label is drawn:
    // unknown (`0`) or absurdly small (<64 KB) lengths are not a file size at all.
    if (MV.captureRules && !MV.captureRules.trustedBytes({ size: totalSize })) totalSize = 0;

    const classified = MV.classify({ url: details.url, contentType: ct });
    if (!classified) return;
    const minImgBytes = Math.max(0, Number(cachedSettings.minImageSizeKb || 25)) * 1024;
    if (classified.kind === 'image' && cl > 0 && cl < minImgBytes) return;
    // Drop tiny non-ranged MP4 probe/error responses (< 2 KB without bytestart or Content-Range)
    if (classified.category === 'video' && !isByteSliceUrl && !cr && details.statusCode === 200 && cl > 0 && cl < 2048) return;
    // Do not suppress short valid videos or paired audio tracks; only drop tiny UI sound effects (<4KB without efg).
    if (classified.kind === 'audio' && !classified.videoId && details.statusCode === 200 && cl > 0 && cl < 4 * 1024) return;
    // Skip raw googlevideo SABR chunks; YouTube extractor provides clean streams
    if (/\.googlevideo\.com\/videoplayback/i.test(details.url)) return;

    const tabMeta = tabMetaByTab.get(details.tabId) || {};
    const pageUrl = tabMeta.url || details.initiator || '';

    // ---- v5: EXACT YouTube parity for Instagram & Facebook ----
    // YouTube is clean because its CDN traffic never becomes a card. For live IG/FB tabs the same
    // rule now applies: fbcdn.net / cdninstagram.com responses are never card sources. Only the
    // single watch card exists (synthesized from the URL/active <video>), and its qualities come
    // from the on-demand PROBE_SOCIAL catalog. This is what removes every prefetch/ABR duplicate.
    if (MV.social && MV.social.isSocialSiteUrl(pageUrl || details.initiator || '')) {
      if (classified.category === 'video' || classified.category === 'audio' || classified.streamRole) {
        // Keep a silent, card-less memory of what actually played (last-resort fallback only).
        rememberSocialStream(details.tabId, classified, classified.url);
        return;
      }
    }
    const urlLeaf = decodeURIComponent((classified.url.split('/').pop() || 'media').split('?')[0]).slice(0, 100);

    addCaptured(details.tabId, {
      url: classified.url,
      kind: classified.kind,
      container: classified.container,
      category: classified.category,
      streamRole: classified.streamRole,
      streamId: classified.streamId,
      videoId: classified.videoId,
      vencodeTag: classified.vencodeTag,
      dashId: classified.dashId,
      assetId: classified.assetId,
      mediaGroupId: classified.mediaGroupId,
      resolution: classified.resolution,
      contentType: ct,
      size: totalSize || null,
      pageUrl,
      site: MV.siteOf(pageUrl || classified.url),
      title: bestTitleForTab(details.tabId, urlLeaf, pageUrl || classified.url)
    });
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

/* =========================================================================================
 * v5 media access probe for Instagram/Facebook CDNs.
 *
 * Root cause of "video downloads but there is no sound / the file is broken": the offscreen
 * downloader fetches the signed fbcdn.net / cdninstagram.com URL from an extension origin, which
 * Meta answers with HTTP 403 (or a partitioned/mismatched response). YouTube never hits this
 * because its own page-proxy fetch replays the signed googlevideo URL inside the tab.
 *
 * So for IG/FB cards we (a) test the URL with a 1-byte Range request from the page context and
 * (b) if the extension cannot read it, mark the job so the offscreen engine knows the media is
 * delivered through `MV_SOCIAL_PAGE_FETCH_CHUNK` instead of a direct fetch.
 * ======================================================================================= */
async function probeSocialMediaAccess(tabId, url) {
  if (typeof tabId !== 'number' || !url || !chrome.tabs || !chrome.tabs.sendMessage) return { ok: false };
  try {
    const res = await chrome.tabs.sendMessage(tabId, {
      type: 'MV_SOCIAL_PAGE_FETCH_CHUNK',
      url,
      start: 0,
      end: 0
    }, { frameId: 0 });
    return res && res.ok
      ? { ok: true, status: res.status, totalSize: res.totalSize || 0, contentType: res.contentType || '' }
      : { ok: false, status: (res && res.status) || 0, error: (res && res.error) || '' };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/**
 * v5.2 — Byte-level A/V audit of the file we are about to deliver.
 *
 * Facebook's progressive `playable_url`/`browser_native_hd_url` is frequently VIDEO-ONLY for Reels
 * while the sound lives in a separate id-less `dash_audio_aac_*` representation. URL heuristics are
 * not enough, so the selected container header is fetched and its `moov/trak/mdia/hdlr` handler
 * types are read: `soun` -> has audio, `vide` -> has video. If the chosen file has no audio track we
 * mux the media's own audio representation into it (ffmpeg inside the extension) instead of handing
 * the user a silent video.
 */
function bytesToBase64(bytes) {
  let out = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(out);
}

function base64ToBytes(b64) {
  const bin = atob(b64 || '');
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Read a small header window of `url` from the page context (falls back to a direct fetch). */
async function fetchMediaHeaderBytes(tabId, url, maxBytes, rangeStart) {
  const want = Math.max(64 * 1024, Math.min(Number(maxBytes) || 512 * 1024, 3 * 1024 * 1024));
  const from = Math.max(0, Number(rangeStart) || 0);
  const pageFetch = async () => {
    if (typeof tabId !== 'number' || !chrome.tabs || !chrome.tabs.sendMessage) return null;
    try {
      const r = await chrome.tabs.sendMessage(tabId, {
        type: 'MV_SOCIAL_PAGE_FETCH_CHUNK',
        url,
        start: from,
        end: from + want - 1
      }, { frameId: 0 });
      if (r && r.ok && r.b64) return { bytes: base64ToBytes(r.b64), totalSize: r.totalSize || 0 };
      return null;
    } catch {
      return null;
    }
  };
  const directFetch = async () => {
    try {
      const r = await fetch(url, { headers: { Range: `bytes=${from}-${from + want - 1}` }, credentials: 'omit' });
      if (!r || (!r.ok && r.status !== 206)) return null;
      const buf = await r.arrayBuffer();
      let total = 0;
      const m = (r.headers.get('content-range') || '').match(/\/(\d+)$/);
      if (m) total = parseInt(m[1], 10) || 0;
      return { bytes: new Uint8Array(buf), totalSize: total };
    } catch {
      return null;
    }
  };
  return (await pageFetch()) || (await directFetch());
}

/** Inspect a remote media file: does it really carry an audio track? */
async function inspectRemoteTracks(tabId, url) {
  if (!url || !MV.mp4Probe) return null;
  const head = await fetchMediaHeaderBytes(tabId, url, 512 * 1024);
  if (!head || !head.bytes || !head.bytes.length) return null;
  const scan = MV.mp4Probe.scanMp4Tracks(head.bytes);
  let extra = null;
  // `moov` can sit at the END of the file (no faststart): fetch the tail as well.
  if (!scan.handlers.length && head.totalSize > head.bytes.length) {
    const tailStart = Math.max(0, head.totalSize - 1024 * 1024);
    const tail = await fetchMediaHeaderBytes(tabId, url, 1024 * 1024, tailStart).catch(() => null);
    if (tail && tail.bytes && tail.bytes.length) extra = MV.mp4Probe.scanMp4Tracks(tail.bytes);
  }
  const merged = extra && extra.handlers.length ? extra : scan;
  if (!merged.handlers.length) return null; // unknown container -> caller falls back to URL rules
  return { hasAudio: merged.hasAudio, hasVideo: merged.hasVideo, handlers: merged.handlers, size: head.totalSize || head.bytes.length, complete: merged.complete };
}

/**
 * v5.3 — Is the stream we are about to download really the media on the card?
 *
 * Every Meta stream URL carries its own `efg` (video id / asset id). When that id contradicts the
 * card's video id, the URL belongs to another video (a preloaded neighbour) and delivering it would
 * hand the user the wrong clip. In that case the variant is REPAIRED from a stream that provably
 * belongs to the watched media; if none exists the download is refused instead of guessing.
 */
function verifySocialVariantIdentity(tabId, item) {
  const out = { ok: true, repaired: false, reason: null };
  const want = String(item && item.videoId || '').split('_')[0];
  if (!want || !item || !item.url || !MV.efgInfoFromUrl) return out;
  // v5.5: on Instagram the post `pk` and the stream's own `efg.xpv_asset_id`/`video_id` are DIFFERENT
  // numbers, and the card's videoId may legitimately be the pk. Only a stream that conflicts with
  // ids this SAME card presents elsewhere can be called a mismatch — otherwise the media's own
  // stream was being rejected and the download silently disappeared.
  const known = new Set([want]);
  for (const v of (Array.isArray(item.variants) ? item.variants : [])) {
    if (!v) continue;
    if (v.assetId) known.add(String(v.assetId).split('_')[0]);
    const inf = v.url && MV.efgInfoFromUrl ? MV.efgInfoFromUrl(v.url) : null;
    for (const id of (inf ? [inf.videoId, inf.assetId] : [])) if (id) known.add(String(id).split('_')[0]);
  }
  // A card that exposes several different media ids cannot prove anything -> never block it.
  if (known.size > 1) return out;
  const contradicts = (url) => {
    if (!url) return false;
    const info = MV.efgInfoFromUrl(url);
    if (!info) return false;
    const ids = [info.videoId, info.assetId].filter(Boolean).map((x) => String(x).split('_')[0]);
    if (!ids.length) return false;
    return ids.indexOf(want) < 0;
  };
  if (!contradicts(item.url)) return out;
  out.reason = 'variant-url-belongs-to-another-media';
  const preferred = item.activeSrc || null;
  const fallback = pickSocialFallbackStream(tabId, 0, preferred, want);
  if (fallback && fallback.url && !contradicts(fallback.url)) {
    item.url = fallback.url;
    item.streamRole = fallback.streamRole || item.streamRole;
    if (fallback.resolution) item.resolution = fallback.resolution;
    out.repaired = true;
    return out;
  }
  out.ok = false;
  return out;
}

/**
 * v5.2 — Last-resort audio discovery by BYTES.
 *
 * Facebook sometimes serves a Reel's audio track as an ordinary-looking `.mp4` object with no `efg`
 * hint at all, so neither URL rules nor manifest entries reveal it. In that case we inspect the real
 * container of the streams this tab recently fetched and pick the one whose ONLY track is `soun` —
 * that is the media's audio representation, whatever its URL looks like.
 */
async function findSocialAudioByBytes(tabId, excludeUrl, afterAt) {
  if (typeof tabId !== 'number') return null;
  const exclude = excludeUrl && MV.normalizeMediaKey ? MV.normalizeMediaKey(excludeUrl) : null;
  const list = (socialRawStreamsByTab.get(tabId) || [])
    .filter((e) => e && e.url && e.streamRole !== 'audio')
    .filter((e) => !exclude || !MV.normalizeMediaKey || MV.normalizeMediaKey(e.url) !== exclude)
    .filter((e) => !afterAt || e.at >= afterAt - 2000)
    .sort((a, b) => b.at - a.at)
    .slice(0, 6);
  for (const e of list) {
    const tracks = await inspectRemoteTracks(tabId, e.url).catch(() => null);
    if (tracks && tracks.hasAudio && !tracks.hasVideo) {
      indexSocialAudio(tabId, e.url, null, null);
      return e.url;
    }
  }
  return null;
}

/**
 * Guarantee that a social media download really contains sound.
 * Returns { verified, hasAudio, source, audioUrl }.
 */
async function ensureSocialDownloadHasAudio(tabId, item) {
  const out = { verified: false, hasAudio: null, audioUrl: null, source: null };
  if (!item || !item.url) return out;
  const isSocial = item.site === 'instagram' || item.site === 'facebook' ||
    (MV.social && MV.social.isSocialSiteUrl(item.pageUrl || ''));
  if (!isSocial) return out;
  const audioUrl = item.pairedAudioUrl || null;
  out.audioUrl = audioUrl;

  // 1. Does the selected stream itself carry audio already? (many progressive URLs do)
  const tracks = await inspectRemoteTracks(tabId, item.url).catch(() => null);
  if (tracks && tracks.handlers.length) {
    out.verified = true;
    out.hasAudio = Boolean(tracks.hasAudio);
    if (tracks.hasAudio) {
      if (item.streamRole === 'video_only' && !item.pairedAudioUrl) item.streamRole = 'progressive';
      item.hasAudio = true;
      return out;
    }
  }

  // 2. No audio track inside the file -> we MUST mux this media's own audio representation.
  let effectiveAudio = audioUrl;
  if (effectiveAudio && MV.pairCompatible && !MV.pairCompatible({ url: item.url, videoId: item.videoId }, effectiveAudio)) {
    effectiveAudio = null; // a stale or foreign pairing must never be honoured
  }
  if (!effectiveAudio) {
    effectiveAudio = (collectSocialAudioCandidates(tabId, item, []) || [])[0] || null;
    out.audioUrl = effectiveAudio;
  }
  if (!effectiveAudio) {
    // No URL/manifest hint at all: inspect recent streams' containers for an audio-only file.
    effectiveAudio = await findSocialAudioByBytes(tabId, item.url, item.nowPlayingAt || item.seenAt || 0).catch(() => null);
  }
  if (!effectiveAudio) return out; // nothing to pair: leave the file as-is (video-only)
  out.source = 'audio-mux';
  out.audioUrl = effectiveAudio;
  item.pairedAudioUrl = effectiveAudio;
  item.hasPairedAudio = true;
  item.hasAudio = true;
  if (!item.mediaGroupId && item.videoId) item.mediaGroupId = 'vid:' + String(item.videoId).split('_')[0];
  return out;
}
