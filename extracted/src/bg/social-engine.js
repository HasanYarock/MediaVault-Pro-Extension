/* bg/social-engine.js — Instagram/Facebook izleme motoru.
 * background.js tarafından importScripts ile sırayla yüklenir; hepsi aynı global kapsamı paylaşır. */
/* =========================================================================================
 * v5 — Instagram & Facebook "watch-only" engine (byte-for-byte sibling of the YouTube engine).
 *
 * ROOT CAUSE this architecture removes:
 *   The old pipeline created cards straight from `webRequest` fbcdn.net / cdninstagram.com
 *   responses. On a live Reels feed 3–5 neighbouring videos are prefetched by Meta's player, so
 *   every prefetched chunk became a card ("Diğer yakalanan videolar (3)"), each pinned to a single
 *   ABR bitrate and named after a CDN leaf. YouTube never has this problem because it (a) ignores
 *   raw `googlevideo.com/videoplayback` traffic and (b) synthesizes exactly ONE card from the watch
 *   URL, resolving qualities on demand.
 *
 *   So on real instagram.com / facebook.com tabs we now do the same:
 *     1. `webRequest` media responses are NOT turned into cards (silent fallback cache only).
 *     2. The MAIN world keeps a silent catalog (fetch/XHR/embedded JSON) — never a card.
 *     3. Exactly ONE card exists per playing/reel/story identity (`social:ig:<code>`): created by
 *        `ensureSocialWatchCard` (URL or active-<video> identity) and re-probed on demand with
 *        `probeSocialMedia` -> all DASH/progressive qualities + paired audio + real creator/caption.
 * ======================================================================================= */

/**
 * Remember an audio-only IG/FB stream for A/V pairing. Meta DASH audio usually carries no media id,
 * so it is indexed both under the video identity (when known) and as the tab's newest audio-only
 * stream. It never becomes a card — it only lets a video variant carry sound.
 */
function indexSocialAudio(tabId, url, videoId, mediaGroupId) {
  if (typeof tabId !== 'number' || !url) return;
  let st = socialAudioByTab.get(tabId);
  if (!st) {
    st = { latestUrl: null, byGroup: new Map(), byIdentity: new Map() };
    socialAudioByTab.set(tabId, st);
  }
  if (!st.byIdentity) st.byIdentity = new Map();
  st.latestUrl = url;
  st.latestAt = Date.now();
  const ids = new Set();
  if (videoId) ids.add('vid:' + String(videoId).split('_')[0]);
  if (mediaGroupId) ids.add(String(mediaGroupId).startsWith('vid:') ? String(mediaGroupId) : 'vid:' + String(mediaGroupId));
  const active = socialActiveIdByTab.get(tabId);
  if (active && active.videoId) ids.add('vid:' + String(active.videoId).split('_')[0]);
  for (const id of ids) st.byIdentity.set(id, url);
  if (mediaGroupId) st.byGroup.set(mediaGroupId, url);
  // The audio track usually arrives AFTER the video's first probe: refresh the watch card at once so
  // its variants can be paired (and the download is guaranteed to have sound).
  const key = socialCardKeyByTab.get(tabId);
  const card = key && capturedByTab.get(tabId) && capturedByTab.get(tabId).get(key);
  if (card && !(card.variants || []).some((v) => v.pairedAudioUrl)) {
    socialProbeAtByTab.delete(tabId + '|' + (card.videoId || card.shortcode || card.key));
    probeSocialMedia(tabId, key, 250).catch(() => {});
  }
}

/**
 * Silent ring buffer of live IG/FB media responses for this tab. These URLs are NEVER turned into
 * cards (that was the old root cause); they exist only as a last-resort fallback for the single
 * watch card when the on-demand catalog/API cannot produce a quality ladder.
 */
function rememberSocialStream(tabId, rawItem, cleanedUrl) {
  if (typeof tabId !== 'number' || tabId < 0 || !cleanedUrl) return;
  const role = rawItem.streamRole || (rawItem.kind === 'audio' ? 'audio' : 'progressive');
  let list = socialRawStreamsByTab.get(tabId);
  if (!list) { list = []; socialRawStreamsByTab.set(tabId, list); }
  if (list.some((e) => e.url === cleanedUrl)) return;
  list.push({
    url: cleanedUrl,
    resolution: rawItem.resolution || null,
    streamRole: role,
    bitrate: Number(rawItem.bitrate) || 0,
    container: rawItem.container || 'mp4',
    at: Date.now()
  });
  if (list.length > 24) list.splice(0, list.length - 24);
}

/**
 * v5.3 — Which raw stream may stand in for the watched media?
 *
 * Facebook preloads the queue, so the NEWEST streams on the wire usually belong to NEIGHBOURS.
 * "Newest wins" therefore delivered a different video than the one on the card. A stream may only
 * be used when it is the <video> element's own currentSrc or when it provably belongs to the watched
 * media id; anything else is rejected even if that leaves no stream at all.
 */
function pickSocialFallbackStream(tabId, sinceAt, preferredUrl, wantedId) {
  const list = socialRawStreamsByTab.get(tabId) || [];
  // Exact identity first: the <video> element's own currentSrc is the stream the user is watching.
  if (preferredUrl && MV.normalizeMediaKey) {
    const want = MV.normalizeMediaKey(preferredUrl);
    const exact = list.find((e) => MV.normalizeMediaKey(e.url) === want);
    if (exact) return exact;
  }
  const streamable = list.filter((e) => e.streamRole !== 'audio');
  const fresh = streamable.filter((e) => !sinceAt || e.at >= sinceAt - 1500);
  const pool = fresh.length ? fresh : streamable;
  if (!pool.length) return null;
  const want = wantedId ? String(wantedId).split('_')[0] : null;
  if (want && MV.efgInfoFromUrl) {
    // Keep only streams that carry the watched media's id (efg video_id behind the CDN URL).
    const owned = pool.filter((e) => {
      const info = MV.efgInfoFromUrl(e.url) || (e.videoId ? { videoId: String(e.videoId).split('_')[0] } : null);
      if (!info) return false;
      const ids = [info.videoId, info.assetId].filter(Boolean).map((x) => String(x).split('_')[0]);
      return ids.indexOf(want) >= 0;
    });
    if (owned.length) {
      return owned.sort((a, b) => {
        const ah = parseResHeight(a.resolution);
        const bh = parseResHeight(b.resolution);
        if (bh !== ah) return bh - ah;
        return b.at - a.at;
      })[0];
    }
    // v5.5: Instagram pk != stream asset id, and some CDNs publish no id at all. When NO stream
    // carries the wanted id we cannot prove ownership, so fall back to the freshest stream instead of
    // refusing outright (refusing here is what made Instagram downloads disappear entirely).
    const unidentifiable = pool.filter((e) => {
      const info = MV.efgInfoFromUrl(e.url);
      return !info || (!info.videoId && !info.assetId);
    });
    const candidates = unidentifiable.length ? unidentifiable : pool;
    return candidates.slice().sort((a, b) => {
      const ah = parseResHeight(a.resolution);
      const bh = parseResHeight(b.resolution);
      if (bh !== ah) return bh - ah;
      return b.at - a.at;
    })[0];
  }
  return pool.slice().sort((a, b) => {
    const ah = parseResHeight(a.resolution);
    const bh = parseResHeight(b.resolution);
    if (bh !== ah) return bh - ah;
    return b.at - a.at;
  })[0];
}

/** True when this tab is a real Instagram/Facebook watch page whose cards must be watch-only. */
function isSocialWatchTab(tabId, pageUrl) {
  if (!MV.social) return false;
  const meta = tabMetaByTab.get(tabId) || {};
  const url = pageUrl || meta.url || '';
  return MV.social.isSocialSiteUrl(url);
}

/** Drop every card of this tab that is not the single active social card (visible prefetch noise). */
function pruneSocialCards(tabId, keepKey) {
  const map = capturedByTab.get(tabId);
  if (!map) return [];
  const removed = [];
  for (const [k, it] of map.entries()) {
    if (k === keepKey) continue;
    if (!it) { map.delete(k); continue; }
    if (it.site !== 'instagram' && it.site !== 'facebook') continue;
    if (it.kind === 'image' || it.category === 'image') continue; // gallery images stay
    map.delete(k);
    removed.push(it);
  }
  const rawMap = rawCapturesByTab.get(tabId);
  if (rawMap) {
    for (const k of Array.from(rawMap.keys())) rawMap.delete(k);
  }
  mseByTab.delete(tabId);
  return removed;
}

/** Build the single canonical watch card for the currently watched IG/FB media. */
function ensureSocialWatchCard(tabId, active, pageUrl, pageTitle) {
  if (isSuppressed(tabId, pageUrl)) return null;
  if (typeof tabId !== 'number' || tabId < 0 || !active || !MV.social) return null;
  const key = active.cardKey || ('social:' + active.site + ':' + (active.shortcode || active.videoId));
  const map = capturedByTab.get(tabId);
  const prev = map ? map.get(key) : null;
  const siteLabel = active.site === 'instagram' ? 'Instagram' : 'Facebook';
  const cleanPageTitle = pageTitle && !MV.isHashFilename(pageTitle) ? MV.cleanPageTitle(pageTitle, pageUrl) : '';
  const title = MV.social.formatCleanSocialTitle({
    site: active.site,
    author: (prev && prev.author) || active.authorHint || null,
    caption: '',
    title: cleanPageTitle,
    shortcode: active.shortcode,
    videoId: active.videoId
  });

  // Remove prefetched noise cards FIRST so the UI only ever shows the watched video.
  pruneSocialCards(tabId, key);

  const card = {
    id: (prev && prev.id) || ('s_' + Math.random().toString(36).slice(2, 10)),
    key,
    url: pageUrl || (prev && prev.url) || '',
    pageUrl: pageUrl || (prev && prev.pageUrl) || '',
    kind: (prev && prev.kind) || 'video',
    container: 'mp4',
    category: 'video',
    site: active.site,
    shortcode: active.shortcode || null,
    videoId: active.videoId || null,
    mediaGroupId: active.videoId ? 'vid:' + String(active.videoId) : (active.shortcode ? 'ig:' + active.shortcode : null),
    mediaKind: active.mediaKind || 'reel',
    storyId: active.storyId || null,
    author: (prev && prev.author) || active.authorHint || null,
    title: (prev && prev.title) || title,
    nowPlaying: true,
    nowPlayingAt: (prev && prev.nowPlayingAt) || Date.now(),
    nowPlayingReason: 'watch-only',
    variants: (prev && Array.isArray(prev.variants)) ? prev.variants : [],
    thumbnail: (prev && prev.thumbnail) || null,
    thumbnailCandidates: (prev && prev.thumbnailCandidates) || [],
    watchOnly: true,
    seenAt: Date.now()
  };
  // KANIT: sayfa başlığından kurulan ad; önceki kartın (motor/medya) kanıtı depoyla taşınır.
  inheritEvidence(card, prev);
  noteTitle(card, 'page', title);
  decideCard(card);

  // Show the ONE card immediately when the watched media's stream is already on the wire; the full
  // ladder is filled in by the probe right after (this is what removes Facebook's "çok yavaş").
  try { enrichSocialCardFromStreams(tabId, card); } catch {}

  capturedByTab.set(tabId, capturedByTab.get(tabId) || new Map());
  capturedByTab.get(tabId).set(key, card);
  socialCardKeyByTab.set(tabId, key);
  socialActiveIdByTab.set(tabId, active);
  pinCard(tabId, card, 'watch-only');
  updateBadge(tabId);
  persistCapturedSoon();
  MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: card });
  // Metadata (cover thumbnail + real creator/caption) then every quality, resolved on demand.
  enrichTabMediaMeta(tabId, key, card.videoId || null);
  probeSocialMedia(tabId, key, 120).catch(() => {});
  return card;
}

/**
 * v5.4 — INSTANT card for a watched social media.
 *
 * The full quality ladder needs a page probe (silent catalogue / same-origin JSON), which on Facebook
 * arrives seconds later — that was the reported "Facebook çok geç tespit ediyor". A stream that is
 * already on the wire for the watched media id is enough to show the ONE card immediately with a
 * usable quality; the ladder is refined in place right after.
 */
function socialStreamsForId(tabId, mediaId) {
  const want = mediaId ? String(mediaId).split('_')[0] : null;
  if (!want) return { videos: [], audios: [] };
  const videos = [];
  const audios = [];
  for (const e of (socialRawStreamsByTab.get(tabId) || [])) {
    const info = MV.efgInfoFromUrl ? MV.efgInfoFromUrl(e.url) : null;
    const ids = info ? [info.videoId, info.assetId].filter(Boolean).map((x) => String(x).split('_')[0]) : [];
    if (ids.indexOf(want) < 0) continue;
    if (info && info.isAudio === true || e.streamRole === 'audio') audios.push(e);
    else videos.push(e);
  }
  return { videos, audios };
}

function enrichSocialCardFromStreams(tabId, card) {
  if (!card || !card.videoId) return card;
  const { videos, audios } = socialStreamsForId(tabId, card.videoId);
  if (!videos.length) return card;
  const best = videos.slice().sort((a, b) => {
    const ah = parseResHeight(a.resolution);
    const bh = parseResHeight(b.resolution);
    if (bh !== ah) return bh - ah;
    return (b.at || 0) - (a.at || 0);
  })[0];
  const h = parseResHeight(best.resolution) || card.height || 0;
  const audioUrl = (audios.slice().sort((a, b) => (b.at || 0) - (a.at || 0))[0] || {}).url || null;
  const skip = (u) => !u || !/^https?:/i.test(u) || u === card.pageUrl;
  if (skip(best.url) || !skip(card.url)) return card; // never overwrite a real media URL
  if (Array.isArray(card.variants) && card.variants.some((v) => v && !skip(v.url))) return card;
  const v = {
    id: 'live:' + h,
    kind: 'video',
    url: best.url,
    container: 'mp4',
    height: h || null,
    resolution: best.resolution || (h ? `${h}p` : null),
    bitrate: best.bitrate || null,
    streamRole: best.streamRole || 'progressive',
    videoId: card.videoId,
    pairedAudioUrl: audioUrl,
    hasPairedAudio: Boolean(audioUrl),
    hasAudio: Boolean(audioUrl)
  };
  v.label = formatVariantLabel(v);
  card.variants = [v];
  card.url = best.url;
  if (h) { card.height = h; card.resolution = `${h}p`; }
  card.instantStream = true;
  return card;
}

/** Does this freshly captured URL belong to the watched media (mirrors YouTube's itag check)? */
function socialStreamBelongsToActive(tabId, rawItem, cleanedUrl) {
  const active = socialActiveIdByTab.get(tabId);
  // v2.5 — no active identity yet (page just opened, SPA route without /reel/<shortcode>, feed):
  // the page's single watch card still owns every stream it can PROVE is its own. A stream carrying a
  // DIFFERENT media id is a prefetched neighbour and stays out. (Verified by the fb-noid /
  // fb-dashmix fixtures: answering `true` for all unattributed streams delivered a neighbour's video.)
  if (!active) {
    if (rawItem.watchOnly) return true;
    const ownedKey = socialCardKeyByTab.get(tabId);
    if (!ownedKey) return false;
    const card = capturedByTab.get(tabId) && capturedByTab.get(tabId).get(ownedKey);
    if (!card) return false;
    const mine = writeSocialMediaId(rawItem) || writeSocialMediaId({ url: cleanedUrl });
    if (mine && card.videoId && String(mine).split('_')[0] === String(card.videoId).split('_')[0]) return true;
    if (mine && card.mediaPk && String(card.mediaPk) === String(mine)) return true;
    // No id on the stream: findSocialNode picked the node whose OWN url is this stream, so the ids the
    // card carries come from that node. Accept only when the card has no competing identity.
    if (!mine) return !card.videoId || !socialActiveIdByTab.get(tabId);
    return false;
  }
  const mediaId = writeSocialMediaId(rawItem) || writeSocialMediaId({ url: cleanedUrl });
  if (!mediaId) return false;
  if (active.videoId && String(active.videoId) === String(mediaId)) return true;
  if (active.mediaPk && String(active.mediaPk) === String(mediaId)) return true;
  const shortcode = rawItem.shortcode || (rawItem.meta && rawItem.meta.shortcode) || null;
  if (active.shortcode && shortcode && String(shortcode) === String(active.shortcode)) return true;
  return false;
}

function writeSocialMediaId(rawItem) {
  if (!rawItem) return null;
  const direct = rawItem.videoId || rawItem.mediaId || rawItem.mediaPk || null;
  if (direct) return String(direct).split('_')[0];
  return null;
}

/**
 * Fold live IG/FB stream URLs into the single watch card. Only URLs that can be attributed to the
 * active media identity are accepted; unattributed prefetch chunks are silently dropped.
 */
function mergeIntoSocialWatchCard(tabId, rawItem) {
  const key = socialCardKeyByTab.get(tabId);
  if (!key) return null;
  const map = capturedByTab.get(tabId);
  const card = map && map.get(key);
  if (!card) return null;
  if (rawItem.category !== 'video' && rawItem.category !== 'audio') return null;
  if (rawItem.kind === 'mse') return null;

  const cleanedUrl = MV.cleanMediaUrl ? MV.cleanMediaUrl(rawItem.url) : rawItem.url;
  const social = MV.inspectSocialStream ? MV.inspectSocialStream(cleanedUrl, rawItem.contentType) : {};
  const height = parseResHeight(rawItem.resolution || social.resolution);
  const role = rawItem.streamRole || social.streamRole || (rawItem.kind === 'audio' ? 'audio' : 'progressive');
  const isAudio = role === 'audio' || rawItem.kind === 'audio';
  if (isAudio) return null; // audio is exposed through each video variant's pairedAudioUrl

  const entry = {
    id: 'live:' + (height || 'auto') + ':' + (role || 'progressive') + ':' + MV.normalizeMediaKey(cleanedUrl),
    kind: 'video',
    url: cleanedUrl,
    container: rawItem.container || 'mp4',
    height,
    resolution: rawItem.resolution || social.resolution || (height ? `${height}p` : null),
    bitrate: Number(rawItem.bitrate) || 0,
    streamRole: role,
    videoId: card.videoId,
    pairedAudioUrl: rawItem.pairedAudioUrl || null,
    hasPairedAudio: Boolean(rawItem.pairedAudioUrl),
    hasAudio: Boolean(rawItem.pairedAudioUrl) || role === 'progressive',
    liveCapture: true
  };
  entry.label = formatVariantLabel(entry);
  const existing = Array.isArray(card.variants) ? card.variants.slice() : [];
  const dupIdx = existing.findIndex((v) => (height && v.height === height) || MV.normalizeMediaKey(v.url) === MV.normalizeMediaKey(cleanedUrl));
  if (dupIdx >= 0) {
    // A raw live stream must NEVER downgrade a catalog variant (that would turn a paired DASH
    // representation back into a silent ABR chunk). It only becomes a hidden fallback.
    const cur = existing[dupIdx];
    existing[dupIdx] = Object.assign({}, cur, {
      fallbackUrl: cur.fallbackUrl || cleanedUrl,
      pairedAudioUrl: cur.pairedAudioUrl || rawItem.pairedAudioUrl || null,
      hasPairedAudio: Boolean(cur.pairedAudioUrl || rawItem.pairedAudioUrl)
    });
  } else {
    existing.push(entry);
  }
  card.variants = sortVariants(existing);
  if (!card.url) card.url = cleanedUrl;
  card.seenAt = Date.now();
  map.set(key, card);
  persistCapturedSoon();
  MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: card });
  return card;
}

/**
 * On-demand probe of the watched media: MAIN-world catalog -> same-origin live API -> DOM fallback.
 * Produces ALL DASH/progressive qualities (+ paired audio) and the real creator/caption/cover.
 */
/**
 * v5.1: Every audio-only stream we can legitimately pair with the watched media.
 *
 * Facebook never exposes a shared A/V id in its CDN URLs (`dash_audio_aac_128kbps` has no
 * `efg.video_id`), so relying on ids alone produced silent downloads. The candidates come from
 * (1) the media's own DASH manifest, (2) the page's live audio requests while this card was the
 * watched one, (3) the silent webRequest ring buffer, and (4) Meta's newest audio in the page JSON.
 */
function collectSocialAudioCandidates(tabId, card, probeAudioUrls) {
  const out = [];
  const seen = new Set();
  const since = (card && (card.nowPlayingAt || card.seenAt)) || 0;
  const push = (u) => {
    if (!u || typeof u !== 'string' || !/^https?:/i.test(u)) return;
    const key = MV.normalizeMediaKey ? MV.normalizeMediaKey(u) : u;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(u);
  };
  for (const u of (probeAudioUrls || [])) push(u);
  const audioState = socialAudioByTab.get(tabId);
  if (audioState) {
    const idKey = card && card.videoId ? 'vid:' + String(card.videoId) : null;
    if (idKey && audioState.byIdentity && audioState.byIdentity.has(idKey)) push(audioState.byIdentity.get(idKey));
    if (audioState.latestUrl && audioState.latestAt && Date.now() - audioState.latestAt < 10 * 60 * 1000) push(audioState.latestUrl);
  }
  for (const e of (socialRawStreamsByTab.get(tabId) || [])) {
    if (e && e.streamRole === 'audio') push(e.url);
    else if (e && e.url) {
      const info = MV.efgInfoFromUrl ? MV.efgInfoFromUrl(e.url) : null;
      if (info && info.isAudio) push(e.url);
      else if (/\.(m4a|aac)(\?|#|$)/i.test(e.url)) push(e.url);
    }
  }
  // Drop candidates that provably belong to a DIFFERENT media id.
  const compatible = out.filter((u) => (MV.pairCompatible ? MV.pairCompatible({ url: card && card.url, videoId: card && card.videoId }, u) : true));
  // Prefer the track that was requested while THIS media was the one being watched.
  const stamp = new Map();
  for (const e of (socialRawStreamsByTab.get(tabId) || [])) stamp.set(e.url, e.at);
  const latestAt = (socialAudioByTab.get(tabId) || {}).latestAt || 0;
  const at = (u) => stamp.get(u) || latestAt || 0;
  const fresh = compatible.filter((u) => !since || at(u) >= since - 1500);
  return (fresh.length ? fresh : compatible).sort((a, b) => at(b) - at(a));
}

/** Apply one MAIN-world probe answer to the watch card (catalog ladder + real metadata). */
function applySocialProbeResult(tabId, card, res) {
  if (!card || !res || !res.ok) return card;
  const active = socialActiveIdByTab.get(tabId) || {};
  const mediaId = active.videoId || card.videoId || null;
  const live = Array.isArray(res.variants) ? res.variants : [];
  const audioCandidates = collectSocialAudioCandidates(tabId, card, (res.audioUrls || []).concat(live.filter((v) => v.streamRole === 'audio').map((v) => v.url)));
  const normalized = MV.social.buildSocialVariants({
    videoId: mediaId,
    dashVideos: live.filter((v) => v.streamRole !== 'audio' && v.kind !== 'audio'),
    dashAudios: audioCandidates,
    progressiveVideos: live.filter((v) => v.streamRole === 'progressive')
  });

  const merged = [];
  const seen = new Set();
  const pushVariant = (v, asFallback) => {
    if (!v || !v.url) return;
    const k = MV.normalizeMediaKey(v.url);
    if (seen.has(k)) return;
    seen.add(k);
    merged.push(asFallback ? Object.assign({}, v, { fallbackOnly: true, label: formatVariantLabel(Object.assign({}, v, { fallbackOnly: true })) }) : v);
  };
  for (const v of normalized.variants) pushVariant(v, false);
  // Live-captured CDN streams become hidden fallbacks of the same resolution (used only if the
  // catalog URL later fails), never the primary choice — this is what keeps the ladder clean.
  for (const v of (card.variants || [])) {
    const same = merged.find((m) => m.height && m.height === v.height);
    if (same) {
      if (v.url && !same.fallbackUrl) same.fallbackUrl = v.url;
      if (!same.pairedAudioUrl && v.pairedAudioUrl) same.pairedAudioUrl = v.pairedAudioUrl;
      continue;
    }
    pushVariant(v, true);
  }
  if (!merged.length) {
    const fb = pickSocialFallbackStream(tabId, card.nowPlayingAt || card.seenAt || 0, card.activeSrc || null, card.videoId || mediaId || null);
    if (fb) {
      const h = parseResHeight(fb.resolution);
      const v = {
        id: 'fallback:' + h,
        kind: 'video',
        url: fb.url,
        container: fb.container,
        height: h,
        resolution: fb.resolution || (h ? `${h}p` : null),
        bitrate: fb.bitrate,
        streamRole: fb.streamRole,
        videoId: card.videoId,
        hasPairedAudio: fb.streamRole === 'progressive',
        hasAudio: fb.streamRole === 'progressive',
        fallbackOnly: true
      };
      v.label = formatVariantLabel(v);
      merged.push(v);
    }
  }
  if (!merged.length) return card;

  // Sanity: a variant may only claim "with sound" when it really carries an audio track.
  for (const v of merged) {
    if (v.streamRole === 'video_only' && !v.pairedAudioUrl) {
      v.hasPairedAudio = false;
      v.hasAudio = false;
    }
  }
  card.variants = sortVariants(merged);
  // v5: sortVariants is height-first; for the IG/FB ladder prefer the highest resolution whose audio
  // is GUARANTEED (DASH representation + paired audio track), then the rest descending.
  const byHeight = (a, b) => (b.height || 0) - (a.height || 0);
  const pairedTop = card.variants.filter((v) => v.hasPairedAudio).sort(byHeight)[0];
  const ordered = pairedTop
    ? [pairedTop].concat(card.variants.filter((v) => v !== pairedTop).sort(byHeight))
    : card.variants.slice().sort(byHeight);
  card.variants = ordered;
  const best = card.variants[0];
  if (!card.url || /^social:/.test(card.url) || !/^https?:/i.test(card.url) || card.url === card.pageUrl) card.url = best.url;
  if (best.height && (!card.height || best.height >= card.height)) {
    card.height = best.height;
    card.resolution = `${best.height}p`;
  }
  const author = (res.author || card.author || active.authorHint || '').toString().replace(/^@+/, '').trim() || null;
  const caption = res.caption || '';
  if (author || caption) {
    const cleanTitle = MV.social.formatCleanSocialTitle({
      site: card.site,
      author,
      caption,
      title: caption || card.title,
      shortcode: card.shortcode,
      videoId: card.videoId
    });
    noteTitle(card, 'engine', cleanTitle); // KANIT: sitenin kendi verisi (yazar + açıklama)
    if (author) card.author = author;
  }
  noteThumbs(card, 'engine', res.poster, res.thumbnailCandidates);
  if (res.videoWidth && res.videoHeight && !card.height && MV.social.snapStandardHeight) {
    const h = MV.social.snapStandardHeight(res.videoWidth, res.videoHeight);
    if (h) { card.height = h; card.resolution = `${h}p`; }
  }
  card.probedAt = Date.now();
  card.probeSource = res.source || 'probe';
  // Diagnostics (E2E + user support): proves the ladder came from the live catalog/API.
  card.probeDebug = {
    source: res.source || null,
    hasCatalog: Boolean(res.hasCatalog),
    probeVariants: Array.isArray(res.variants) ? res.variants.length : 0,
    probeAudios: Array.isArray(res.audioUrls) ? res.audioUrls.length : 0,
    normalized: normalized.variants.length,
    merged: merged.map((v) => ({ h: v.height, role: v.streamRole, paired: Boolean(v.hasPairedAudio), fb: Boolean(v.fallbackOnly) })),
    at: Date.now()
  };
  card.probeAttempts = (card.probeAttempts || 0) + 1;
  return card;
}

/**
 * On-demand probe of the watched media: MAIN-world catalog -> same-origin live API -> DOM fallback.
 * Produces ALL DASH/progressive qualities (+ paired audio) and the real creator/caption/cover.
 */
async function probeSocialMedia(tabId, cardKey, delayMs) {
  if (typeof tabId !== 'number' || tabId < 0) return null;
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  const map = capturedByTab.get(tabId);
  const key = cardKey || socialCardKeyByTab.get(tabId);
  const card = map && map.get(key);
  if (!card) return null;
  const active = socialActiveIdByTab.get(tabId) || (MV.social ? MV.social.extractActivePageMediaId(card.pageUrl) : null) || {};
  const mediaId = active.videoId || card.videoId || null;
  const ready = Array.isArray(card.variants) && card.variants.some((v) => v.hasPairedAudio) && card.variants.length >= 2 && card.mediaSpecificTitle;
  const throttleKey = tabId + '|' + (mediaId || card.shortcode || card.key);
  const lastAt = socialProbeAtByTab.get(throttleKey) || 0;
  const gap = ready ? 6000 : 500;
  if (Date.now() - lastAt < gap) return card;
  if ((card.probeAttempts || 0) > 12) return card;
  socialProbeAtByTab.set(throttleKey, Date.now());

  let res = null;
  if (chrome.tabs && chrome.tabs.sendMessage) {
    try {
      res = await chrome.tabs.sendMessage(tabId, {
        type: M.PROBE_SOCIAL,
        shortcode: card.shortcode || active.shortcode || null,
        videoId: mediaId,
        mediaPk: active.mediaPk || mediaId,
        site: card.site,
        mediaKind: card.mediaKind || active.mediaKind || null,
        storyId: card.storyId || active.storyId || null,
        isolate: true
      }, { frameId: 0 });
    } catch {
      res = null;
    }
  }
  if (!res || !res.ok) return card;
  applySocialProbeResult(tabId, card, res);
  // v5.2: read the actual container of the primary variant once. Facebook's progressive URL is
  // often video-only, in which case the card MUST be paired with the separate audio track.
  if (!card.audioVerifiedAt || Date.now() - card.audioVerifiedAt > 60000) {
    card.audioVerifiedAt = Date.now();
    const primary = card.variants && card.variants[0];
    if (primary && primary.url && !primary.pairedAudioUrl) {
      const tracks = await inspectRemoteTracks(tabId, primary.url).catch(() => null);
      if (tracks) {
        card.fileTracks = tracks;
        if (tracks.hasAudio) {
          primary.hasAudio = true;
          primary.streamRole = 'progressive';
          primary.label = formatVariantLabel(primary);
        } else {
          const audio = (collectSocialAudioCandidates(tabId, card, []) || [])[0] || null;
          if (audio) {
            primary.pairedAudioUrl = audio;
            primary.hasPairedAudio = true;
            primary.hasAudio = true;
            primary.label = formatVariantLabel(primary);
          }
        }
      }
    }
  }
  map.set(key, card);
  persistCapturedSoon();
  MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: card });
  // The page usually streams its own media JSON a beat after the first play event: keep probing
  // until the ladder is complete (full resolution list + paired audio + creator/caption).
  const complete = card.mediaSpecificTitle && Array.isArray(card.variants) &&
    card.variants.filter((v) => !v.fallbackOnly).length >= 2 &&
    card.variants.some((v) => v.hasPairedAudio);
  if (!complete && (card.probeAttempts || 0) < 6) {
    setTimeout(() => { probeSocialMedia(tabId, key, 0).catch(() => {}); }, 400);
  }
  return card;
}

/** `MV_SOCIAL_ACTIVE`: MAIN world reports the <video> actually being watched (feed/home included). */
function handleSocialActive(tabId, info) {
  if (typeof tabId !== 'number' || tabId < 0 || !MV.social) return null;
  const meta = tabMetaByTab.get(tabId) || {};
  if (!MV.social.isSocialSiteUrl(meta.url || info.pageUrl || '')) return null;
  const maps = capturedByTab.get(tabId);
  const prevKey = socialCardKeyByTab.get(tabId);

  if (!info || info.found === false) {
    // Playback stopped: feed/home keeps nothing (YouTube parity); dedicated URLs keep their card.
    const active = prevKey ? maps && maps.get(prevKey) : null;
    if (active && active.watchOnly && !MV.social.extractActivePageMediaId(meta.url || '')) {
      maps.delete(prevKey);
      socialCardKeyByTab.delete(tabId);
      socialActiveIdByTab.delete(tabId);
      updateBadge(tabId);
      persistCapturedSoon();
    }
    return null;
  }

  const pageActive = MV.social.extractActivePageMediaId(meta.url || info.pageUrl || '');
  const videoId = info.videoId ? String(info.videoId).split('_')[0] : null;
  const shortcode = info.shortcode || (pageActive && pageActive.shortcode) || null;

  // On a dedicated reel/post/watch URL the page identity is authoritative: never let a
  // pre-buffered neighbour (its own fiber/shortcode) hijack the single card.
  const activeDescriptor = pageActive
    ? Object.assign({}, pageActive, {
        videoId: pageActive.videoId || videoId,
        mediaPk: pageActive.mediaPk || videoId,
        authorHint: pageActive.authorHint || info.author || null
      })
    : (shortcode || videoId) ? {
        site: MV.social.isInstagramUrl(meta.url) ? 'instagram' : 'facebook',
        mediaKind: info.anchor === 'post' ? 'post' : 'reel',
        shortcode: shortcode || null,
        mediaPk: videoId,
        videoId: videoId || shortcode,
        storyId: null,
        authorHint: info.author || null,
        cardKey: 'social:' + (MV.social.isInstagramUrl(meta.url) ? 'ig' : 'fb') + ':' + (shortcode || videoId),
        postKey: 'post:' + (MV.social.isInstagramUrl(meta.url) ? 'ig' : 'fb') + ':' + (shortcode || videoId)
      } : null;

  if (!activeDescriptor) return null;
  const key = activeDescriptor.cardKey;
  const switching = prevKey !== key;
  const card = ensureSocialWatchCard(tabId, activeDescriptor, meta.url || info.pageUrl, meta.title);
  if (card && info.src) card.activeSrc = info.src;
  if (card && (switching || !card.variants || card.variants.length < 2)) {
    probeSocialMedia(tabId, key, switching ? 150 : 900).catch(() => {});
  }
  return card;
}

function clearSocialEngineState(tabId) {
  socialRawStreamsByTab.delete(tabId);
  socialCardKeyByTab.delete(tabId);
  socialActiveIdByTab.delete(tabId);
  for (const k of Array.from(socialProbeAtByTab.keys())) {
    if (String(k).startsWith(tabId + '|')) socialProbeAtByTab.delete(k);
  }
}
