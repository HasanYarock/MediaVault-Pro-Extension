/* aggregator.js — Pure capture grouping & variant deduplication (ported from CDM).
 * Rules:
 *   - identityOf: efg.video_id priority (NOT xpv_asset_id), explicit videoId, then path fallback.
 *   - Same video_id + different vencode_tag -> ONE MediaItem with variants[].
 *   - Same formatKey -> deduped to ONE variant (merging richest metadata).
 *   - Same video_id with video_only + audio -> auto-paired (pairedAudioUrl + "Video (Sesli)").
 *   - Thumbnail candidate chain (a -> b -> c -> d) preserved and deduplicated per MediaItem. */
(function (root) {
  const MV = (root.MV = root.MV || {});

  const EPHEMERAL_PARAMS = new Set([
    'expire', 'expires', 'exp', 'sig', 'signature', 'lsig', 'token', 'auth', 'hdnea', 'hdnts',
    'policy', 'key-pair-id', 'x-amz-signature', 'x-amz-date', 'x-amz-expires',
    'range', 'bytestart', 'byteend', 'rn', 'rbuf', 'alr', 'ump', 'srfvp', '_'
  ]);

  function decodeBase64Json(raw) {
    if (!raw || typeof raw !== 'string') return null;
    try {
      const b64 = decodeURIComponent(raw).replace(/-/g, '+').replace(/_/g, '/');
      const pad = b64 + '==='.slice((b64.length + 3) % 4);
      const txt = typeof atob === 'function' ? atob(pad) : Buffer.from(pad, 'base64').toString('utf8');
      const obj = JSON.parse(txt);
      return obj && typeof obj === 'object' ? obj : null;
    } catch {
      return null;
    }
  }

  function decodeEfg(url) {
    if (!url || typeof url !== 'string') return null;
    try {
      const u = new URL(url);
      return decodeBase64Json(u.searchParams.get('efg'));
    } catch {
      return null;
    }
  }

  /**
   * Extract canonical video/asset ID from URL `efg` base64 JSON.
   * Priority: `video_id` (highest) > `xpv_asset_id` > `asset_id` > `media_id`.
   * When both `video_id` and `xpv_asset_id` exist, `video_id` always wins; on live
   * 2026 Instagram/Facebook `m366`/`m367` URLs where only `xpv_asset_id` exists,
   * video and audio streams still share one identity and auto-mux cleanly.
   */
  function extractVideoIdFromEfg(url) {
    const efg = decodeEfg(url);
    if (!efg) return null;
    for (const key of ['video_id', 'xpv_asset_id', 'asset_id', 'media_id']) {
      const val = efg[key];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        return String(val).trim();
      }
    }
    return null;
  }

  /** Extract `vencode_tag` (or `encode_tag`) from `efg` JSON. */
  function extractVencodeTag(captureOrUrl) {
    if (!captureOrUrl) return '';
    if (typeof captureOrUrl === 'object' && captureOrUrl.vencodeTag) {
      return String(captureOrUrl.vencodeTag).trim();
    }
    const url = typeof captureOrUrl === 'string' ? captureOrUrl : (captureOrUrl.url || '');
    const efg = decodeEfg(url);
    if (!efg) return '';
    const tag = efg.vencode_tag || efg.encode_tag || '';
    return tag ? String(tag).trim() : '';
  }

  function normalizePath(url) {
    if (!url || typeof url !== 'string') return '';
    try {
      const u = new URL(url);
      return `${u.origin.toLowerCase()}${u.pathname}`;
    } catch {
      return String(url).split(/[?#]/)[0];
    }
  }

  function normalizeUrlNoEphemeral(url) {
    if (!url || typeof url !== 'string') return '';
    try {
      const u = new URL(url);
      const kept = [];
      u.searchParams.forEach((val, key) => {
        if (!EPHEMERAL_PARAMS.has(key.toLowerCase())) kept.push(`${key}=${val}`);
      });
      kept.sort();
      return `${u.origin.toLowerCase()}${u.pathname}${kept.length ? '?' + kept.join('&') : ''}`;
    } catch {
      return String(url).split('#')[0];
    }
  }

  /** Path-based fallback identity when no `video_id` is available. */
  function pathFallbackIdentity(url) {
    if (!url || typeof url !== 'string') return null;
    try {
      const u = new URL(url);
      const h = u.hostname.toLowerCase();
      if (h.endsWith('cdninstagram.com') || h.endsWith('fbcdn.net')) {
        const m = u.pathname.match(/\/(\d{8,})_\d+_[a-z]{1,2}\.(?:mp4|m4a|m4s)/i) ||
                  u.pathname.match(/\/(\d{10,})[\/_-]/);
        if (m) return 'path:' + m[1];
      }
      if (h.endsWith('twimg.com')) {
        const tm = u.pathname.match(/\/(?:ext_tw_video|amplify_video|tweet_video)\/(\d+)\//);
        if (tm) return 'path:tw' + tm[1];
      }
      if (h === 'v.redd.it') {
        const rm = u.pathname.match(/^\/([A-Za-z0-9]+)\//);
        if (rm) return 'path:rd' + rm[1];
      }
      return 'path:' + u.origin.toLowerCase() + u.pathname;
    } catch {
      return 'path:' + String(url).split(/[?#]/)[0];
    }
  }

  /**
   * Canonical capture identity:
   *   1. `efg.video_id` from URL (highest priority — NOT xpv_asset_id)
   *   2. Explicit `capture.videoId`
   *   3. Explicit `dashId` / `dashManifestId`
   *   4. Path fallback
   */
  function identityOf(captureOrUrl) {
    if (!captureOrUrl) return null;
    const c = typeof captureOrUrl === 'string' ? { url: captureOrUrl } : captureOrUrl;
    const url = c.url || '';

    const efgVid = extractVideoIdFromEfg(url);
    if (efgVid) return 'vid:' + efgVid;

    if (c.videoId != null && String(c.videoId).trim()) {
      return 'vid:' + String(c.videoId).trim().replace(/^vid:/, '');
    }

    if (c.streamId && /^vid:/i.test(String(c.streamId))) {
      return String(c.streamId);
    }

    if (c.dashId) return 'dash:' + String(c.dashId).replace(/^dash:/, '');
    if (c.dashManifestId) return 'dash:' + String(c.dashManifestId).replace(/^dash:/, '');

    return pathFallbackIdentity(url);
  }

  function extractVideoId(captureOrUrl) {
    if (!captureOrUrl) return null;
    const c = typeof captureOrUrl === 'string' ? { url: captureOrUrl } : captureOrUrl;
    const efgVid = extractVideoIdFromEfg(c.url || '');
    if (efgVid) return efgVid;
    if (c.videoId != null && String(c.videoId).trim()) {
      return String(c.videoId).trim().replace(/^vid:/, '');
    }
    if (c.streamId && /^vid:(.+)$/i.test(String(c.streamId))) {
      return String(c.streamId).replace(/^vid:/i, '');
    }
    return null;
  }

  function parseHeight(resOrHeight, vencodeTag) {
    if (typeof resOrHeight === 'number' && resOrHeight > 0) return resOrHeight;
    const m = String(resOrHeight || '').match(/(\d{3,4})p?/i);
    if (m) return parseInt(m[1], 10);
    if (vencodeTag) {
      const tm = String(vencodeTag).match(/(\d{3,4})p/i) || String(vencodeTag).match(/_(\d{3,4})(?:_|$)/);
      if (tm && [2160, 1440, 1080, 720, 640, 540, 480, 360, 240].includes(Number(tm[1]))) {
        return Number(tm[1]);
      }
    }
    return 0;
  }

  function inferStreamRole(capture, vencodeTag) {
    if (capture && capture.streamRole) return capture.streamRole;
    const tag = String(vencodeTag || '').toLowerCase();
    const ct = String((capture && capture.contentType) || '').toLowerCase();
    const cont = String((capture && capture.container) || '').toLowerCase();
    const urlStr = String((capture && capture.url) || '');
    const isM367Audio = /\/m367\//i.test(urlStr) && !/progressive|video|h264|avc|vp9|av01|hevc/i.test(tag);
    if (/audio|heaac|aac|opus|mp4a/.test(tag) || /^audio\//.test(ct) || cont === 'm4a' || (capture && capture.kind === 'audio') || isM367Audio) {
      return 'audio';
    }
    if (/progressive/.test(tag)) return 'progressive';
    if (/dash/.test(tag) || /\/m366\/|\/m69\/|\/m82\//i.test(urlStr)) return 'video_only';
    return null;
  }

  /**
   * Dedupe key for a variant within one identity group.
   * Same video_id + different vencode_tag -> different formatKey -> separate variants[].
   * Same formatKey -> merged into ONE variant.
   */
  function formatKeyOf(capture) {
    if (!capture) return '';
    if (capture.kind === 'mse') return 'mse:' + (capture.mseSession || 'live');
    const vtag = extractVencodeTag(capture).toLowerCase();
    const role = inferStreamRole(capture, vtag) || (capture.kind || 'video');
    const cont = String(capture.container || 'mp4').toLowerCase();
    if (vtag) {
      return `${role}|tag:${vtag}|${cont}`;
    }
    const h = parseHeight(capture.height || capture.resolution, '');
    const pathKey = normalizePath(capture.url || '');
    if (h > 0) {
      return `${role}|${h}p|${cont}|${capture.kind || 'video'}`;
    }
    return `${role}|${cont}|${pathKey || normalizeUrlNoEphemeral(capture.url || '')}`;
  }

  /** Deduplicated ordered thumbnail candidates list (a -> b -> c -> d). */
  function mergeThumbnailCandidates(...lists) {
    const out = [];
    const seen = new Set();
    for (const item of lists) {
      if (!item) continue;
      const arr = Array.isArray(item) ? item : [item];
      for (const raw of arr) {
        if (!raw || typeof raw !== 'string') continue;
        const clean = raw.trim();
        if (!/^https?:\/\//i.test(clean) && !/^data:image\/(?!svg)/i.test(clean)) continue;
        if (MV.social && MV.social.isGenericSiteIcon && MV.social.isGenericSiteIcon(clean)) continue;
        if (seen.has(clean)) continue;
        seen.add(clean);
        out.push(clean);
      }
    }
    return out;
  }

  function formatVariantLabel(v) {
    if (!v) return 'Standart';
    if (v.kind === 'mse') {
      const mb = v.size ? ` (${(v.size / (1024 * 1024)).toFixed(1)} MB)` : '';
      return `MSE Tampon${mb}`;
    }
    const h = v.height || parseHeight(v.resolution, v.vencodeTag);
    let base = h >= 2160 ? `2160p 4K` : h >= 1440 ? `1440p 2K` : h >= 1080 ? `1080p Full HD` : h >= 720 ? '720p HD' : (h > 0 ? `${h}p` : (v.resolution || (v.kind === 'hls' ? 'HLS Akış' : '')));
    if (v.hasPairedAudio || v.pairedAudioUrl || v.streamRole === 'progressive') {
      return base ? `${base} · Video (Sesli)` : 'Video (Sesli)';
    }
    return base || 'Standart';
  }

  function sortVariants(variants) {
    return variants.slice().sort((a, b) => {
      if ((a.kind === 'mse') !== (b.kind === 'mse')) return a.kind === 'mse' ? 1 : -1;
      const aAudio = (a.hasPairedAudio || a.pairedAudioUrl || a.streamRole === 'progressive') ? 1 : 0;
      const bAudio = (b.hasPairedAudio || b.pairedAudioUrl || b.streamRole === 'progressive') ? 1 : 0;
      if (bAudio !== aAudio) return bAudio - aAudio;
      if ((b.height || 0) !== (a.height || 0)) return (b.height || 0) - (a.height || 0);
      return (b.bitrate || 0) - (a.bitrate || 0);
    });
  }

  /**
   * v2.1.2 — SoundCloud parity: the same track arrives twice on track pages, once as a progressive
   * MP3 (HLS playlist -> mpeg) and once as an HLS stream, which rendered TWO cards for ONE song.
   * On audio-first sites all audio captures of the tab are one logical track: keep the progressive
   * source (no re-mux needed) and merge the rest into variants so a single card remains.
   */
  const AUDIO_FIRST_SITES = new Set(['soundcloud']);

  function mergeAudioFirstCaptures(captures) {
    if (!Array.isArray(captures) || captures.length < 2) return captures;
    const byTab = new Map();
    for (const c of captures) {
      if (!c) continue;
      const key = String(c.tabId != null ? c.tabId : 'na');
      if (!byTab.has(key)) byTab.set(key, []);
      byTab.get(key).push(c);
    }
    const out = [];
    for (const [tabKey, list] of byTab) {
      const audioFirst = list.filter((c) => AUDIO_FIRST_SITES.has(String(c.site || '')));
      if (audioFirst.length < 2) { out.push(...list); continue; }
      const audioish = audioFirst.filter((c) => c.category === 'audio' || c.kind === 'audio' || c.kind === 'hls' || c.streamRole === 'audio');
      if (audioish.length < 2) { out.push(...list); continue; }
      const rank = (c) => (c.streamRole === 'progressive' ? 0 : (c.kind === 'audio' ? 1 : 2));
      const sorted = audioish.slice().sort((a, b) => rank(a) - rank(b) || (b.bitrate || 0) - (a.bitrate || 0));
      const primary = Object.assign({}, sorted[0]);
      primary.variants = sorted.map((c, i) => ({
        url: c.url,
        kind: c.kind,
        container: c.container,
        streamRole: c.streamRole || null,
        bitrate: c.bitrate || 0,
        label: i === 0 ? 'Orijinal ses (MP3)' : (c.kind === 'hls' ? 'HLS akış' : 'Alternatif kaynak')
      }));
      primary.category = 'audio';
      primary.kind = primary.kind === 'hls' ? 'audio' : primary.kind;
      out.push(primary);
      out.push(...list.filter((c) => !audioish.includes(c)));
    }
    return out;
  }

  function isGroupableCapture(c) {
    if (!c || !c.url) return false;
    if (c.drm || c.kind === 'drm' || c.kind === 'youtube') return false;
    if (c.category === 'image' || c.kind === 'image') return false;
    if (c.category === 'subtitle' || c.kind === 'subtitle') return false;
    return true;
  }

  /**
   * Pure aggregation function: collapses raw captures sharing the same identity
   * (efg.video_id priority, path fallback) into single MediaItem cards with
   * deduped variants[], automatic video_only + audio pairing, and merged
   * thumbnailCandidates chains.
   *
   * @param {Array<Object>} captures
   * @returns {Array<Object>}
   */
  function groupCaptures(captures) {
    if (!Array.isArray(captures) || !captures.length) return [];
    captures = mergeAudioFirstCaptures(captures);

    const passthrough = [];
    const groups = new Map(); // identity -> { captures: [], audio: [] }

    for (const raw of captures) {
      if (!raw || !raw.url) continue;
      if (!isGroupableCapture(raw)) {
        passthrough.push(Object.assign({}, raw));
        continue;
      }
      const id = identityOf(raw);
      if (!id) {
        passthrough.push(Object.assign({}, raw));
        continue;
      }
      let bucket = groups.get(id);
      if (!bucket) {
        bucket = { identity: id, videos: [], audios: [], all: [] };
        groups.set(id, bucket);
      }
      const vtag = extractVencodeTag(raw);
      const role = inferStreamRole(raw, vtag);
      const enriched = Object.assign({}, raw, {
        vencodeTag: vtag || raw.vencodeTag || null,
        streamRole: role || raw.streamRole || null
      });
      bucket.all.push(enriched);
      if (role === 'audio' || raw.category === 'audio' || raw.kind === 'audio') {
        bucket.audios.push(enriched);
      } else {
        bucket.videos.push(enriched);
      }
    }

    const result = [];

    for (const [identity, bucket] of groups.entries()) {
      // Pick best audio in this identity group (highest bitrate/size first)
      const sortedAudios = bucket.audios.slice().sort((a, b) =>
        ((b.bitrate || 0) - (a.bitrate || 0)) || ((b.size || 0) - (a.size || 0))
      );
      const bestAudio = sortedAudios[0] || null;
      const groupVideoId = bucket.all.map(extractVideoId).find(Boolean) || null;

      // Merge thumbnail candidates across all captures in the group (a -> b -> c -> d)
      const thumbCandidates = mergeThumbnailCandidates(
        ...bucket.all.map((c) => c.thumbnailCandidates),
        ...bucket.all.map((c) => c.thumbnail)
      );

      // If only audio captures exist so far for this video_id (video hasn't arrived yet)
      if (!bucket.videos.length && bestAudio) {
        result.push(Object.assign({}, bestAudio, {
          identity,
          videoId: groupVideoId,
          streamId: identity,
          key: 'grp:' + identity,
          thumbnail: thumbCandidates[0] || null,
          thumbnailCandidates: thumbCandidates
        }));
        continue;
      }

      // Dedupe video variants by formatKeyOf
      const byFmtKey = new Map();
      for (const v of bucket.videos) {
        const fKey = formatKeyOf(v);
        const h = parseHeight(v.height || v.resolution, v.vencodeTag);
        const res = v.resolution || (h ? `${h}p` : null);
        // Pair video_only with bestAudio from the SAME identity group
        let pairedAudioUrl = v.pairedAudioUrl || null;
        if (!pairedAudioUrl && (v.streamRole === 'video_only' || (!v.streamRole && bestAudio)) && bestAudio) {
          pairedAudioUrl = bestAudio.url;
        }
        const hasPairedAudio = Boolean(pairedAudioUrl || v.hasPairedAudio);
        const entry = {
          id: fKey,
          formatKey: fKey,
          kind: v.kind || 'video',
          url: v.url,
          container: v.container || 'mp4',
          resolution: res,
          height: h,
          bitrate: v.bitrate || 0,
          size: v.size || null,
          vencodeTag: v.vencodeTag || null,
          streamRole: v.streamRole || (hasPairedAudio ? 'video_only' : null),
          streamId: identity,
          videoId: groupVideoId,
          pairedAudioUrl,
          hasPairedAudio,
          mseSession: v.mseSession || null
        };
        entry.label = formatVariantLabel(entry);

        const prev = byFmtKey.get(fKey);
        if (!prev) {
          byFmtKey.set(fKey, entry);
        } else {
          const mergedVar = Object.assign({}, prev, entry, {
            url: entry.url || prev.url,
            height: Math.max(prev.height || 0, entry.height || 0),
            resolution: (entry.height || 0) >= (prev.height || 0) ? (entry.resolution || prev.resolution) : (prev.resolution || entry.resolution),
            bitrate: Math.max(prev.bitrate || 0, entry.bitrate || 0),
            size: Math.max(prev.size || 0, entry.size || 0) || null,
            pairedAudioUrl: entry.pairedAudioUrl || prev.pairedAudioUrl || null,
            hasPairedAudio: Boolean(entry.pairedAudioUrl || prev.pairedAudioUrl || entry.hasPairedAudio || prev.hasPairedAudio)
          });
          mergedVar.label = formatVariantLabel(mergedVar);
          byFmtKey.set(fKey, mergedVar);
        }
      }

      const variants = sortVariants(Array.from(byFmtKey.values()));
      const primary = variants[0];

      // Pick best title: prefer mediaSpecificTitle, then non-empty title
      const bestMeta = bucket.videos.find((c) => c.mediaSpecificTitle && c.title) ||
                       bucket.all.find((c) => c.title) ||
                       bucket.videos[0];
      const latestSeen = bucket.all.reduce((max, c) => Math.max(max, Number(c.seenAt) || 0), 0) || Date.now();
      const anyNowPlaying = bucket.all.some((c) => Boolean(c.nowPlaying));
      const groupShortcode = bucket.all.map((c) => c.shortcode).find(Boolean) || null;
      const groupAuthor = bucket.all.map((c) => c.author).find(Boolean) || null;
      const groupActiveReel = bucket.all.some((c) => Boolean(c.isActiveReel));
      const baseRef = bucket.videos[0];

      result.push({
        id: baseRef.id || ('m_' + identity.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24)),
        key: 'grp:' + identity,
        identity,
        videoId: groupVideoId,
        shortcode: groupShortcode,
        author: groupAuthor,
        isActiveReel: groupActiveReel,
        streamId: identity,
        dashId: bucket.all.map((c) => c.dashId).find(Boolean) || null,
        mediaGroupId: bucket.all.map((c) => c.mediaGroupId).find(Boolean) || (groupVideoId ? 'vid:' + groupVideoId : null),
        url: primary.url,
        kind: primary.kind,
        container: primary.container,
        category: 'video',
        site: baseRef.site || (MV.siteOf ? MV.siteOf(baseRef.pageUrl || primary.url) : 'unknown'),
        pageUrl: bucket.all.map((c) => c.pageUrl).find(Boolean) || '',
        title: (bestMeta && bestMeta.title) || 'media',
        mediaSpecificTitle: Boolean(bucket.all.some((c) => c.mediaSpecificTitle)),
        resolution: primary.resolution,
        height: primary.height,
        size: primary.size || bucket.videos.map((c) => c.size).find(Boolean) || null,
        duration: bucket.all.map((c) => c.duration).find((d) => Number(d) > 0) || null,
        streamRole: primary.streamRole,
        pairedAudioUrl: primary.pairedAudioUrl || (bestAudio ? bestAudio.url : null),
        hasPairedAudio: Boolean(primary.hasPairedAudio || primary.pairedAudioUrl),
        thumbnail: thumbCandidates[0] || null,
        thumbnailCandidates: thumbCandidates,
        variants,
        nowPlaying: anyNowPlaying,
        seenAt: latestSeen
      });
    }

    return result.concat(passthrough);
  }

  /**
   * v3.0 — yalnız TEK kimliğin kartını üretir. Her yakalamada sekmenin tüm ham kayıtlarını (≤300)
   * yeniden gruplamak yerine yalnız o kimliğe ait kayıtlar gruplanır; sonuç groupCaptures ile aynıdır
   * (ses-önce birleştirmesi kimlikler arası çalıştığı için önce tüm listeye uygulanır, o ucuzdur).
   */
  function groupCapturesFor(captures, identity) {
    if (!Array.isArray(captures) || !captures.length || !identity) return null;
    const merged = mergeAudioFirstCaptures(captures);
    const mine = merged.filter((c) => c && c.url && isGroupableCapture(c) && identityOf(c) === identity);
    if (!mine.length) return null;
    return groupCaptures(mine).find((g) => g.identity === identity) || null;
  }

  const api = {
    decodeEfg,
    extractVideoIdFromEfg,
    extractVideoId,
    extractVencodeTag,
    pathFallbackIdentity,
    identityOf,
    formatKeyOf,
    mergeThumbnailCandidates,
    formatVariantLabel,
    sortVariants,
    mergeAudioFirstCaptures,
    groupCaptures,
    groupCapturesFor
  };

  MV.aggregator = api;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof self !== 'undefined' ? self : globalThis);
