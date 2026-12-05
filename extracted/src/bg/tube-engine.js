/* bg/tube-engine.js — Oynayan medya yardımcıları + tube izleme kapısı (oynayan klip, kalite merdiveni).
 * background.js tarafından importScripts ile sırayla yüklenir; hepsi aynı global kapsamı paylaşır. */
/**
 * v2.2 — TUBE WATCH GATE. On generic player sites (adult tube sites and the same player stack) only
 * the video being watched may become a card; its sibling qualities merge into ONE card's variants
 * exactly like Instagram/Facebook.
 */
const TUBE_MASTER_MAX = 2 * 1024 * 1024;
const tubePendingByTab = new Map(); // tabId -> { at, items: [] } captures held until playback starts
// v2.2.2 — the clip the player is currently using = the asset of the NEWEST manifest captured in the
// tab. SPA navigation has no reload, and the playing <video> often exposes no id at all.
const tubeActiveAssetByTab = new Map();

/**
 * v2.4.0 — fetch a media resource AS THE PAGE (its origin, its cookies, its headers). Some tube CDNs
 * reject extension-origin requests outright; the page's own fetch is then the only transport that works.
 * Returns { ok, status, bytes, contentType, contentRange, arrayBuffer } or { ok:false }.
 */
async function fetchBytesViaPage(tabId, url, headers, start, end) {
  if (typeof tabId !== 'number' || !url) return { ok: false, error: 'no tab' };
  try {
    const res = await chrome.tabs.sendMessage(tabId, {
      type: 'MV_TUBE_FETCH',
      url,
      headers: headers || null,
      start: start == null ? null : start,
      end: end == null ? null : end
    }, { frameId: 0 });
    if (!res || !res.ok || typeof res.b64 !== 'string') return { ok: false, status: res && res.status, error: (res && res.error) || 'page fetch failed' };
    const bin = atob(res.b64);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) buf[i] = bin.charCodeAt(i);
    return { ok: true, status: res.status, bytes: buf.length, contentType: res.contentType || '', contentRange: res.contentRange || '', arrayBuffer: buf.buffer };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

async function fetchTextViaPage(tabId, url, maxBytes, body) {
  if (typeof tabId !== 'number') return null;
  try {
    const res = await chrome.tabs.sendMessage(tabId, {
      type: MV.MSG.PAGE_FETCH,
      url,
      maxBytes: maxBytes || TUBE_MASTER_MAX,
      body: body || null
    }, { frameId: 0 });
    if (res && res.ok && typeof res.text === 'string') return res.text;
  } catch {}
  return null;
}

/** Turn an m3u8 master into a quality ladder; returns null for media playlists or DRM manifests. */
async function resolveTubeHlsLadder(tabId, masterUrl, pageUrl) {
  // The master must be read with the SAME headers the CDN expects; the page transport is preferred
  // because it carries the site's origin + cookies (this is what turned 410 into 200 on pornhub).
  const headers = MV.tube ? MV.tube.requestHeaders(pageUrl || masterUrl, masterUrl) : {};
  let text = null;
  const viaPage = await fetchBytesViaPage(tabId, masterUrl, headers);
  if (viaPage.ok && viaPage.bytes > 0) {
    try { text = new TextDecoder().decode(new Uint8Array(viaPage.arrayBuffer)); } catch { text = null; }
  }
  if (!text || !/#EXTM3U/.test(text)) {
    text = await fetchTextViaPage(tabId, masterUrl);
    if (!text || !/#EXTM3U/.test(text)) {
      // last resort: extension fetch with the profile headers (DNR has already been applied)
      try {
        const r = await fetch(masterUrl, { headers, credentials: 'include' });
        if (r.ok || r.status === 206) text = await r.text();
      } catch { /* give up */ }
    }
  }
  if (!text || !MV.hlsParse) return null;
  let parsed;
  try { parsed = MV.hlsParse.parse(text, masterUrl); } catch { return null; }
  if (!parsed || parsed.type !== 'master') return null;
  if (parsed.drm) return { drm: true, variants: [] };
  /* v2.7 — REFERANS KART PARİTESİ (her site): ses ayrı bir rendition ise (EXT-X-MEDIA TYPE=AUDIO) kalite
   * satırı MASTER'ı gösterir (`#mv-h=<yükseklik>`), böylece indirme motoru seçilen kaliteyi VE seçilen
   * ses dilini birlikte birleştirir. Eskiden satır yalnız video playlist'ini gösteriyordu → sessiz dosya. */
  const medias = parsed.medias || [];
  const externalAudio = (parsed.variants || []).some((v) => v.audioGroup &&
    medias.some((m) => m.type === 'AUDIO' && m.uri && m.groupId === v.audioGroup));
  const masterBase = String(masterUrl).split('#')[0];
  const seenLang = new Set();
  const audioTracks = medias.filter((m) => m.type === 'AUDIO' && m.uri).map((m) => ({
    lang: String(m.language || m.name || 'und'), name: m.name || m.language || 'Ses', default: Boolean(m.default)
  })).filter((t) => (seenLang.has(t.lang) ? false : (seenLang.add(t.lang), true)));
  const seenSub = new Set();
  const subtitles = medias.filter((m) => m.type === 'SUBTITLES' && m.uri).map((m) => ({
    lang: String(m.language || m.name || 'und'), name: m.name || m.language || 'Altyazı', uri: m.uri
  })).filter((t) => (seenSub.has(t.lang) ? false : (seenSub.add(t.lang), true)));
  const variants = (parsed.variants || []).map((v) => {
    // xvideos-style masters declare "738x554" (a 480p rendition): the height is NOT a standard
    // resolution, so the height must be snapped to the ladder and NAME="480p" wins when present.
    const declared = Number(v.height) || Number(v.resolution && String(v.resolution).split('x')[1]) || 0;
    const named = Number(String(v.name || '').match(/(\d{3,4})\s*[pP]?/)?.[1]) || 0;
    const h = named >= 144 && named <= 4320 ? named
      : (declared >= 144 && declared <= 4320 ? (declared % 2 ? Math.round(declared / 10) * 10 : declared) : 0);
    return {
      // hls-parse emits `uri` for playlist entries; older call sites used `url`.
      url: externalAudio && h ? `${masterBase}#mv-h=${h}` : (v.uri || v.url),
      viaMaster: Boolean(externalAudio && h),
      kind: 'hls',
      container: 'mp4',
      height: h,
      width: Number(v.width) || 0,
      bitrate: Number(v.bandwidth) || Number(v.averageBandwidth) || 0,
      hasPairedAudio: true,
      streamRole: 'progressive',
      label: h ? formatVariantLabel({ height: h, kind: 'hls', streamRole: 'progressive' }) : 'HLS Akış'
    };
  }).filter((v) => v.url && v.height > 0);
  variants.sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);
  return { drm: false, variants, audioTracks: parsed.medias || [], tracks: { audio: audioTracks, subtitles, externalAudio } };
}

/** Does this URL/streamId belong to the video that is playing right now? */
function streamMatchesNowPlaying(np, url, streamId) {
  if (!np || !np.found) return false;
  const src = np.src || np.currentSrc || '';
  const key = src ? MV.normalizeMediaKey(src) : '';
  if (key && url && MV.normalizeMediaKey(url) === key) return true;
  if (np.streamId && streamId && np.streamId === streamId) return true;
  // HLS media sequence URLs differ per segment but share the ancestor directory / playlist id.
  try {
    if (src && url) {
      const a = new URL(src); const b = new URL(url);
      if (a.hostname === b.hostname && a.pathname.split('/').filter(Boolean)[0] === b.pathname.split('/').filter(Boolean)[0]) {
        const sa = a.pathname.split('/'); const sb = b.pathname.split('/');
        if (sa.length > 2 && sb.length > 2 && sa[1] === sb[1]) return true;
      }
    }
  } catch {}
  return false;
}

/**
 * One row per quality. The same clip exposes several URLs per height (the page table, a media playlist,
 * the progressive fallback), and the panel must list each quality ONCE — with the page's own URL when we
 * have it, because that is exactly what the player offers.
 */
function collapseTubeVariants(variants) {
  const byHeight = new Map();
  const extra = [];
  for (const v of variants || []) {
    const h = Number(v.height) || 0;
    // Rows without a height are only kept when they carry a REAL rendition (HLS). A raw progressive
    // file with no quality is the player's own file, not a quality option, so it must not appear.
    if (!h) {
      if (!v.fromPage && !/mpegurl|\.m3u8/i.test(v.url || '')) continue;
      extra.push(v);
      continue;
    }
    const prev = byHeight.get(h);
    if (!prev) { byHeight.set(h, v); continue; }
    const score = (x) => (x.fromPage ? 4 : 0) + (/mpegurl|\.m3u8/i.test(x.url || '') ? 2 : 0) + (x.kind === 'hls' ? 1 : 0);
    if (score(v) > score(prev)) byHeight.set(h, v);
  }
  return Array.from(byHeight.values())
    .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0))
    .concat(extra);
}

function mergeIntoTubeCard(tabId, raw, cleanedUrl, streamId, streamRole, opts) {
  const map = capturedByTab.get(tabId);
  if (!map) return null;
  const fromPlayback = Boolean(opts && opts.fromPlayback);
  const pageUrl = raw.pageUrl || (tabMetaByTab.get(tabId) || {}).url || '';
  const existing = Array.from(map.values()).find((c) => c.kind !== 'mse' && c.isTubeWatch);
  // v2.2.2 — a rendition's height lives in its URL on sites like pornhub (one stream per quality).
  const height = Number(raw.height) || parseResHeight(raw.resolution) || (MV.renditionHeightFromUrl ? MV.renditionHeightFromUrl(cleanedUrl) : 0) || 0;
  const variant = {
    url: cleanedUrl,
    kind: raw.kind || 'video',
    container: raw.container || 'mp4',
    height,
    resolution: height ? height + 'p' : (raw.resolution || null),
    bitrate: Number(raw.bitrate) || 0,
    // Tube streams are progressive HLS renditions with muxed audio; without an explicit role the
    // label drops the "Video (Sesli)" suffix and the ladder looks inconsistent.
    streamRole: streamRole || raw.streamRole || 'progressive',
    hasPairedAudio: (raw.hasAudio !== false) && (raw.hasPairedAudio !== undefined ? Boolean(raw.hasPairedAudio) : true),
    label: formatVariantLabel({ height, kind: raw.kind, streamRole: streamRole || raw.streamRole })
  };
  // A tube card may only be born from a PLAYING video; stray captures are held, not shown.
  if (!existing && !fromPlayback) return null;
  // While the page's own table is in force it decides what is a quality option. A rendition the table
  // declares at the same height replaces the row (fresh URL); a height the table does not declare is
  // ignored — EXCEPT a height the HLS master proved exists (xvideos/xhamster leave the top quality out
  // of the inline table and only the master lists it).
  const masterHeights = (existing && Array.isArray(existing.tubeMasterRows) ? existing.tubeMasterRows : []).map((v) => Number(v.height) || 0).filter(Boolean);
  if (existing && existing.sourcesFromPage && Array.isArray(existing.pageHeights) && existing.pageHeights.length
      && height && !existing.pageHeights.includes(height) && !masterHeights.includes(height)) {
    return existing;
  }
  // v2.2.2 — SPA navigation: the previous clip's card must not absorb the new clip's qualities. The
  // stream id in the URL is what tells two clips apart (the page viewkey does not change in time).
  const incomingAsset = raw.assetId || (MV.streamAssetId ? MV.streamAssetId(cleanedUrl) : null);
  if (existing && !existing.assetId && incomingAsset && pageIdentityDiffers(existing.pageUrl, pageUrl)) {
    // The page moved to another clip, but the playing stream never exposed an id we could read:
    // the card must not inherit the previous clip's ladder.
    for (const v of existing.variants || []) {
      const va = streamAssetOf(v.url);
      if (va && va !== incomingAsset) { existing.variants = existing.variants.filter((x) => x !== v); }
    }
  }
  if (existing && incomingAsset && existing.assetId && incomingAsset !== existing.assetId) {
    map.delete(existing.key);
    const stale = tubePendingByTab.get(tabId);
    if (stale) stale.items = stale.items.filter((it) => !streamAssetOf(it.cleanedUrl) || streamAssetOf(it.cleanedUrl) === incomingAsset);
    return mergeIntoTubeCard(tabId, Object.assign({}, raw, { assetId: incomingAsset }), cleanedUrl, streamId, streamRole, opts);
  }
  if (!existing) {
    const card = {
      // The popup addresses cards by `id` (data-card-id / .js-dl data-id): without it every action
      // silently did nothing.
      id: 'tube_' + tabId,
      key: 'tube:' + tabId,
      url: cleanedUrl,
      pageUrl,
      kind: raw.kind || 'video',
      container: raw.container || 'mp4',
      category: 'video',
      site: MV.siteOf(pageUrl || cleanedUrl),
      title: bestTitleForTab(tabId, raw.title, pageUrl || cleanedUrl),
      thumbnail: raw.thumbnail || null,
      thumbnailCandidates: raw.thumbnailCandidates || [],
      streamId,
      height,
      resolution: variant.resolution,
      variants: [variant],
      assetId: incomingAsset || null,
      assetFromPlayback: Boolean(incomingAsset && fromPlayback),
      pageIdentity: pageIdentityOf(pageUrl) || null,
      isTubeWatch: true,
      instantStream: true,
      seenAt: Date.now()
    };
    // KANIT: sekme başlığı (video sitelerinde klibin adıdır) + yakalamanın kapağı.
    noteTitle(card, raw.titleSource === 'media' ? 'media' : 'page', card.title);
    noteThumbs(card, 'media', raw.thumbnailCandidates, raw.thumbnail);
    map.set(card.key, card);
    return card;
  }
  if (!existing.assetId && incomingAsset) existing.assetId = incomingAsset;
  // The tube card is per-tab by design, so its title must always mirror the page the user is on
  // (the previous clip's name survived navigation because the refresh only fixed "junk" titles).
  // v2.2.2 — a stale page title must never survive a navigation: when the page identity moved, the
  // previous clip's name/cover evidence is dropped (Karar Merkezi then decides from fresh evidence).
  const incomingPageId = pageIdentityOf(pageUrl);
  if (existing && incomingPageId && existing.pageIdentity && incomingPageId !== existing.pageIdentity) {
    existing.pageIdentity = incomingPageId;
    forgetEvidence(existing);
  }
  noteTitle(existing, 'page', bestTitleForTab(tabId, raw.title || '', pageUrl));
  // v2.2.4 — one row per QUALITY, not per URL: xhamster asks up to four HLS master URLs for the same
  // qualities ("HLS Akış · Video (Sesli)" x4 in the panel). A page-derived or named rendition beats a
  // guessed one at the same height; a height-less HLS entry never becomes a row of its own.
  if (!height) {
    variant.height = 0;
  }
  const sameHeight = height ? (existing.variants || []).find((v) => Number(v.height) === height) : null;
  if (sameHeight && height) {
    const score = (x) => (x.fromPage ? 4 : 0) + (/mpegurl|\.m3u8/i.test(x.url || '') ? 2 : 0) + (x.height ? 1 : 0);
    if (score(variant) >= score(sameHeight)) {
      sameHeight.url = variant.url;
      sameHeight.kind = variant.kind;
      sameHeight.fromPage = sameHeight.fromPage || variant.fromPage;
      sameHeight.label = variant.label;
    }
  } else {
    const vkey = (u) => MV.normalizeMediaKey(u) + ((String(u).match(/#mv-h=\d+/) || [''])[0]);
    const dup = existing.variants.find((v) => v.url && vkey(v.url) === vkey(cleanedUrl));
    if (dup) {
      // Same URL learned a height afterwards (playlist resolved later): upgrade the existing row.
      if (height > (dup.height || 0)) { dup.height = height; dup.resolution = variant.resolution; dup.label = formatVariantLabel(dup); }
    } else {
      existing.variants.push(variant);
    }
  }
  existing.variants = collapseTubeVariants(existing.variants);
  const best = existing.variants[0];
  if (best && (best.height || 0) >= (existing.height || 0)) {
    existing.url = best.url;
    existing.kind = best.kind || existing.kind;
    existing.height = best.height;
    existing.resolution = best.resolution;
    existing.streamId = MV.streamIdentity({ url: best.url }) || existing.streamId;
  }
  existing.seenAt = Date.now();
  return existing;
}

/**
 * v2.2.2 — Pornhub-style players expose ONE playlist per quality:
 *   /hls/videos/202404/16/451146941/720P_4000K_451146941.mp4/index-v1-a1.m3u8?h=…&e=…
 *   /hls/videos/202404/16/451146941/1080P_4000K_451146941.mp4/master.m3u8?h=…&e=…
 * Same clip (same numeric asset id), different quality dirs and different signed tokens. The card must
 * merge all of them into one ladder and point at the best one.
 */
function streamAssetOf(url) {
  return (MV.streamAssetId ? MV.streamAssetId(url) : null) || null;
}

function renditionKey(url) {
  return String(url || '').split(/[?#]/)[0];
}

/** Add every sibling rendition of `assetId` known in this tab to the card's ladder. */
/** The clip identity from the newest manifest captured in this tab (players fetch the ladder first). */
function pickBucketAssetId(tabId) {
  const bucket = tubePendingByTab.get(tabId);
  if (!bucket) return null;
  const manifests = bucket.items.filter((it) => it.isManifest && it.cleanedUrl);
  for (let i = manifests.length - 1; i >= 0; i -= 1) {
    const id = streamAssetOf(manifests[i].cleanedUrl);
    if (id) return id;
  }
  return null;
}

function rebuildTubeLadder(tabId, card, assetId) {
  if (!card || !assetId) return false;
  if (card.sourcesFromPage && (card.variants || []).length >= 2) return false;
  const bucket = tubePendingByTab.get(tabId);
  const urls = [];
  if (bucket) {
    // Drop playlists that belong to another clip: they would otherwise come back as qualities of the
    // new video (this is exactly how the previous clip ended up being downloaded again).
    bucket.items = bucket.items.filter((it) => !streamAssetOf(it.cleanedUrl) || streamAssetOf(it.cleanedUrl) === assetId);
    for (const it of bucket.items) {
      if (!it.isManifest || !it.cleanedUrl) continue;
      urls.push(it.cleanedUrl);
    }
  }
  for (const v of card.variants || []) {
    if (v.url && streamAssetOf(v.url) === assetId) urls.push(v.url);
  }
  const seen = new Set();
  for (const url of urls) {
    const key = renditionKey(url);
    if (seen.has(key)) continue;
    seen.add(key);
    const h = MV.renditionHeightFromUrl ? MV.renditionHeightFromUrl(url) : 0;
    mergeIntoTubeCard(tabId, { url, kind: 'hls', container: 'mp4', assetId, height: h, pageUrl: card.pageUrl, title: card.title }, url, null, 'progressive', { fromPlayback: true });
  }
  const fresh = capturedByTab.get(tabId) && capturedByTab.get(tabId).get(card.key);
  if (!fresh) return false;
  // Qualities of ANOTHER clip must never stay in this card's ladder.
  fresh.variants = fresh.variants.filter((v) => {
    const a = streamAssetOf(v.url);
    return !a || a === assetId;
  });
  fresh.variants = collapseTubeVariants(fresh.variants);
  const best = fresh.variants[0];
  if (best) {
    fresh.url = best.url;
    fresh.kind = best.kind || 'hls';
    fresh.height = best.height;
    fresh.resolution = best.height ? best.height + 'p' : fresh.resolution;
  }
  return true;
}

/**
 * v2.2.2 — Quality playlists arrive a moment after the clip changes (the player fetches them lazily).
 * A single rebuild can run before they land, which left the panel with just the progressive stream.
 * Retry a couple of times instead of waiting for the next user interaction.
 */
const tubeRebuildTimers = new Map();
function scheduleTubeRebuild(tabId, assetId, delayMs) {
  if (typeof tabId !== 'number') return;
  const key = tabId;
  if (tubeRebuildTimers.has(key)) return;
  const timer = setTimeout(() => {
    tubeRebuildTimers.delete(key);
    try {
      const map = capturedByTab.get(tabId);
      const card = map ? Array.from(map.values()).find((c) => c.isTubeWatch) : null;
      if (!card) return;
      const asset = assetId || tubeActiveAssetByTab.get(tabId) || card.assetId;
      if (!asset) return;
      // The page's own source table wins over anything reconstructed from network noise.
      if (card.sourcesFromPage && (card.variants || []).length >= 2) return;
      if (rebuildTubeLadder(tabId, card, asset)) {
        MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: card });
        persistCapturedSoon();
      }
    } catch {}
  }, delayMs || 900);
  tubeRebuildTimers.set(key, timer);
  setTimeout(() => tubeRebuildTimers.delete(key), (delayMs || 900) + 1500);
}

/**
 * v2.2.3 — Ask the page for ITS OWN quality table. The tube players do not ship a multi-variant master;
 * each one embeds its source list (pornhub flashvars / xhamster initials / xvideos html5player). This
 * replaces guessing from network noise, exactly like the Instagram/Facebook engine reads page JSON.
 */
async function fetchTubePageSources(tabId, pageUrl) {
  if (typeof tabId !== 'number') return null;
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: MV.MSG.TUBE_SOURCES || 'MV_TUBE_SOURCES' }, { frameId: 0 });
    if (!res || !res.ok) return null;
    let streams = (res.streams || []).filter((x) => x && x.url);
    // A SPA clip swap leaves the previous table in the page. When several tables exist, keep the one
    // whose clip identity matches what the player is serving now (newest table = current clip).
    const tables = Array.isArray(res.tables) ? res.tables.filter((t) => t && Array.isArray(t.streams) && t.streams.length) : [];
    if (tables.length > 1) {
      // A SPA keeps the previous clip's table around; the page publishes the clip it is playing NOW
      // last, so the newest table is the authoritative one (never a merge of the two).
      const newest = tables[tables.length - 1];
      streams = newest.streams.filter((x) => x && x.url);
    }
    return {
      streams,
      title: res.title || '',
      via: res.via || '',
      remote: res.remote || '',
      pageUrl: res.pageUrl || pageUrl || '',
      docTitle: res.docTitle || ''
    };
  } catch {
    return null;
  }
}

/** "1080" / "720P_4000K" / "…_360p.mp4" → height */
function heightFromQuality(value, url) {
  const direct = Number(value);
  if (Number.isFinite(direct) && direct >= 144 && direct <= 4320) return Math.round(direct);
  const named = MV.renditionHeightFromUrl ? MV.renditionHeightFromUrl(url || '') : 0;
  if (named) return named;
  if (value != null) {
    const m = String(value).match(/(\d{3,4})/);
    if (m) { const h = Number(m[1]); if (h >= 144 && h <= 4320) return h; }
  }
  const compact = String(url || '').match(/(?:^|[^0-9])(\d{3,4})[pP](?:[^0-9]|$)/);
  if (compact) { const h = Number(compact[1]); if (h >= 144 && h <= 4320) return h; }
  return 0;
}

/** pornhub exposes high qualities through a remote leg; resolve it with the page's own session. */
async function expandTubeRemoteSources(tabId, sources) {
  if (!sources || !sources.remote || !/get_media_definitions/i.test(sources.remote)) return sources;
  if (sources.streams.filter((x) => (Number(x.quality) || 0) >= 720).length >= 2) return sources;
  try {
    const viewkey = (() => { try { return new URL(sources.pageUrl || '').searchParams.get('viewkey') || ''; } catch { return ''; } })();
    const body = new URLSearchParams({ videoId: viewkey, viewkey, check: '' }).toString();
    const text = await fetchTextViaPage(tabId, sources.remote, 262144, body);
    if (!text) return sources;
    const defs = JSON.parse(text);
    if (!Array.isArray(defs)) return sources;
    const extra = defs
      .filter((d) => d && (d.videoUrl || d.video_url))
      .map((d) => ({
        url: d.videoUrl || d.video_url,
        quality: Number(String(d.quality || '').match(/\d{3,4}/)?.[0]) || 0,
        label: String(d.quality || ''),
        format: String(d.format || '').toLowerCase()
      }));
    if (!extra.length) return sources;
    const seen = new Set(sources.streams.map((x) => x.url));
    for (const e of extra) if (!seen.has(e.url)) sources.streams.push(e);
    sources.via = (sources.via || 'page') + '+remote';
  } catch { /* keep the inline table */ }
  return sources;
}

/**
 * Rebuild a tube card's ladder from the page's own source table. Every entry keeps its own absolute URL
 * (signed, per-quality); the best one becomes the card URL. Two entries of the same height collapse to
 * one row so the panel matches what the player lists.
 */
/**
 * v2.2.4 — a page table must describe QUALITY OPTIONS. xvideos (and others) publish a single HLS master
 * whose only variant is one MOV/fMP4 file (`#EXT-X-MAP`, 1440p): that is one rendition, not a ladder.
 * Without this guard the panel showed "HLS Akış · Video (Sesli)" x4 and lost the real qualities.
 */
function isSingleRenditionTable(streams) {
  const list = (streams || []).filter((s) => s && s.url);
  if (list.length !== 1) return false;
  const only = list[0];
  const h = heightFromQuality(only.quality, only.url);
  return !h || Number(only.quality) === 0;
}

function applyTubePageSources(tabId, card, sources, extraRows) {
  if (!card || !sources || !Array.isArray(sources.streams) || !sources.streams.length) return false;
  // A one-entry table is one rendition, not a quality table: keep the qualities already known.
  if (isSingleRenditionTable(sources.streams) && (card.variants || []).some((v) => Number(v.height) > 0)) return false;
  const table = {
    streams: sources.streams,
    title: sources.title || '',
    id: sources.clipId || sources.id || '',
    remote: sources.remote || ''
  };
  // One ladder for the whole extension: the engine decides what is a quality, which row wins, and
  // which clip the table belongs to.
  const built = MV.tube.ladder({ table, master: extraRows || card.tubeMasterRows || null, via: sources.via });
  if (!built.rows.length) return false;
  const tableAsset = MV.tube.clipKeyOf(table.streams[0].url) || built.clipId || null;
  const cardAsset = card.assetId || tubeActiveAssetByTab.get(tabId) || MV.tube.clipKeyOf(card.url) || null;
  if (tableAsset && cardAsset && tableAsset !== cardAsset) {
    // The page moved on: the previous clip's renditions must not survive on the card.
    card.variants = (card.variants || []).filter((v) => !streamAssetOf(v.url));
    card.assetFromPlayback = false;
    card.sourcesFromPage = '';
  }
  const rows = built.rows;
  card.variants = rows.map((r) => ({
    url: r.url,
    kind: r.kind,
    container: 'mp4',
    height: r.height,
    resolution: r.height + 'p',
    bitrate: 0,
    streamRole: 'progressive',
    hasPairedAudio: true,
    fromPage: r.page,
    // a refused copy of the SAME quality falls back to its sibling (other codec/host), never to
    // another quality
    fallbackUrl: (r.alternates || []).find((u) => u && u !== r.url) || null,
    label: formatVariantLabel({ height: r.height, kind: 'hls', streamRole: 'progressive' })
  }));
  card.url = card.variants[0].url;
  card.kind = card.variants[0].kind;
  card.height = rows[0].height;
  card.resolution = rows[0].height + 'p';
  card.sourcesFromPage = sources.via || 'page';
  // The page table defines the list; only a height the MASTER proved may be added later.
  card.pageHeights = built.heights.slice();
  card.sourcesAt = Date.now();
  card.assetId = tableAsset || cardAsset || null;
  card.tubeMasterRows = extraRows || card.tubeMasterRows || null;
  const pageTitle = MV.cleanPageTitle ? MV.cleanPageTitle(sources.title || '', sources.pageUrl || card.pageUrl || '') : '';
  if (pageTitle && !/\.(mp4|m3u8)(\?|#|$)/i.test(pageTitle)) {
    noteTitle(card, 'engine', pageTitle); // KANIT: oynatıcı yapılandırmasındaki klip adı
  }
  return true;
}

/**
 * v2.4.0 — re-read the page right before a tube download and let the ENGINE decide:
 *   1. a FRESH url for the chosen quality (expired signatures are the 404/410 cause),
 *   2. a quality the player really offers (`nearestHeight` never invents one),
 *   3. the exact headers the CDN demands (pornhub: page referer + cross-site fetch context),
 *   4. refusal when the page has moved to another clip (never the previous video).
 */
async function refreshTubeForDownload(tabId, item, wantedHeight) {
  const pageUrl = item.pageUrl || (tabMetaByTab.get(tabId) || {}).url || '';
  const sources = await fetchTubePageSources(tabId, pageUrl).catch(() => null);
  const table = sources && Array.isArray(sources.streams) && sources.streams.length
    ? { streams: sources.streams, title: sources.title, id: sources.clipId || sources.id || '', remote: sources.remote }
    : null;

  // The master proves the qualities the page keeps out of its inline table (xhamster/xvideos).
  let masterRows = null;
  const masterUrl = (table && (table.streams.find((x) => /mpegurl|\.m3u8/i.test(x.url)) || {}).url) || item.tubeMasterUrl || '';
  if (masterUrl) {
    const ml = await resolveTubeHlsLadder(tabId, masterUrl, pageUrl).catch(() => null);
    if (ml && Array.isArray(ml.variants) && ml.variants.length) masterRows = ml.variants;
  }

  const withTransport = (row) => ({
    media: Object.assign({}, item.media || {}, {
      transportHeaders: MV.tube.requestHeaders(pageUrl, row.url),
      tubePageTransport: MV.tube.requiresPageReferer(pageUrl),
      size: 0
    })
  });

  if (!table) {
    const heights = (item.variants || []).map((v) => Number(v.height) || 0).filter(Boolean);
    if (!heights.length) return { item };
    const h = wantedHeight ? MV.tube.nearestHeight(wantedHeight, heights) : heights[0];
    const row = (item.variants || []).find((v) => Number(v.height) === h) || item.variants[0];
    if (!row || !row.url) return { item };
    return { item: Object.assign({}, item, { url: row.url, height: h, resolution: h + 'p' }, withTransport(row)) };
  }

  const resolved = MV.tube.resolveDownload({
    pageUrl,
    table,
    master: masterRows,
    wantedHeight: Number(wantedHeight) || Number(item.height) || 0,
    cardAssetId: item.assetId || MV.tube.clipKeyOf(item.url)
  });

  if (!resolved.ok && resolved.reason === 'stale-clip') {
    return { blocked: true, error: 'Sayfa başka bir videoya geçti; bu kart eski klip. Sayfayı yenileyip doğru videoyu bir kez oynatın.' };
  }
  if (!resolved.ok) {
    const heights = (item.variants || []).map((v) => Number(v.height) || 0).filter(Boolean);
    if (!heights.length) return { item };
    const h = wantedHeight ? MV.tube.nearestHeight(wantedHeight, heights) : heights[0];
    const row = (item.variants || []).find((v) => Number(v.height) === h) || item.variants[0];
    if (!row || !row.url) return { item };
    return { item: Object.assign({}, item, { url: row.url, height: h, resolution: h + 'p' }, withTransport(row)) };
  }

  return {
    item: Object.assign({}, item, {
      url: resolved.url,
      kind: resolved.kind,
      container: 'mp4',
      height: resolved.height,
      resolution: resolved.height + 'p',
      streamRole: 'progressive',
      hasPairedAudio: true,
      refreshedAt: Date.now(),
      assetId: resolved.clipId || item.assetId || null,
      // Alternates for the SAME quality (a second codec/host). A duplicate copy must never become a
      // second quality option; it is only carried so a later resolve can fall back to it.
      fallbackUrl: (() => {
        const alt = (resolved.rows.find((r) => r.height === resolved.height) || {}).alternates || [];
        return alt.find((u) => u && u !== resolved.url) || null;
      })(),
      variants: resolved.rows.map((r) => ({
        url: r.url, kind: r.kind, container: 'mp4', height: r.height, resolution: r.height + 'p',
        bitrate: 0, streamRole: 'progressive', hasPairedAudio: true, fromPage: true,
        label: formatVariantLabel({ height: r.height, kind: 'hls', streamRole: 'progressive' })
      }))
    }, withTransport(resolved))
  };
}
