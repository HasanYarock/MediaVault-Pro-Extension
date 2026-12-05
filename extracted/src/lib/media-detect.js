/* media-detect.js — URL/response classification, social byte-range normalization,
 * Instagram/Facebook/X stream-role & A/V pairing metadata, and clean title extraction. */
(function (root) {
  const MV = (root.MV = root.MV || {});

  const MANIFEST_EXT_RE = /\.(m3u8|mpd)(\?|#|$)/i;
  const MANIFEST_MIME_RE = /(mpegurl|vnd\.apple\.mpegurl|dash\+xml)/i;

  /* v3.3 — segment kalıpları genişletildi (site-bağımsız, "her sitede çalış" ilkesi):
   *   `.m4o/.mka`       : fragmented-MP4 / DASH parça uzantıları (bazı CDN'ler)
   *   `.sra.N`          : NAVER/WARP audio parçaları (`foo.mp4.sra.1`)
   *   `ext.<a>-<b>`     : boyut-aralıklı parça adları (`movie.mp4.0-99`, `x.m4a.5-7`)
   *   `(audio|video)_N` : DASH ayrıt dosyaları (`audio_128k-00034.m4a`, `video-1080p-7.m4s`)
   * Gerçek tam dosyalar (`song.mp3`, `podcast.m4a` — sayı/aralık yok) eskisi gibi DOSYA kalır. */
  const SEGMENT_RE =
    /\.(ts|m4s|cmfv|cmfa|f4s|f4v|m4o|mka|mks)(\?|#|$)|\.(sra|m3u8m)\.\d+(\?|#|$)|\.(?:mp4|m4a|aac|webm|ogg|opus|mkv)\.\d+-\d+(\?|#|$)|\/(seg|segment|segments|frag|fragment|chunk|chunks)[\/_-]\d+|([\/_-](seg|frag|chunk|init|audio|video|aud|vid)[-_]?\d[\w.-]*\.(mp4|m4a|m4v|aac|webm|vtt))|googlevideo\.com\/videoplayback\?(?=.*(&|\?)(range|rn|sq)=)|video\.twimg\.com\/.+\/(aud|vid)\/\d+x?\d*\/[^?]+\.(m4s|aac|mp4s)/i;

  const TRACKING_NOISE_RE =
    /\.(js|css|json|woff2?|ttf|otf|svg|ico)(\?|#|$)|\/(analytics|ptracking|log_event|stats\/qoe|stats\/watchtime|heartbeat|beacon|pixel)\b/i;

  /**
   * v2.2 — Ad-network and hover-preview CDNs. Adult tube sites (pornhub / xhamster / xvideos) embed
   * dozens of silent 350x620 hover previews from thumbnail hosts plus autoplay video creatives from
   * ad exchanges. Both used to become "video" cards, drowning the one clip the user is watching.
   */
  const AD_AND_PREVIEW_HOST_RE =
    /(^|\.)(adtng|adnxs|doubleclick|googlesyndication|exoclick|juicyads|trafficjunky|trafficfactory|popads|propellerads|tsyndicate|realsrv|clickadu|hilltopads|adsterra|clickaine|adcash|mgid|taboola|outbrain|revcontent|zergnet|smartadserver|adroll|rubiconproject|pubmatic|casalemedia|33across|sharethrough|triplelift|teads|spotxchange|criteo|yieldmo|sovrn|indexww|openx|aol|yieldlab|emxdgt|krxd|mathtag|agkn|bluekai|demdex|everesttech|rlcdn|adsrvr|bing|facebook\.com\/tr|moatads|doubleverify|adcolony|unityads|applovin|vungle|chartboost|ironsrc|supersonicads|fyber|tapjoy|vserv|inmobi|mopub|smaato|pubnative|adfox|yandex\.ru\/ads|an\.yandex|adsystem|amazon-adsystem|taboola|zemanta|outbrain|ligatus|stroeerdigital|gandalf|1rx|exdynsrv|clickhq|rocoads|adspy|adplugg|trafficshop|popcash|popmyads|juicyads)\b/i;

  /** Silent hover-preview / thumbnail reels: usually tiny (<= 480px) and always named like a sprite. */
  function isPreviewStream(url, contentType) {
    try {
      const u = new URL(url);
      const name = (u.pathname.split('/').pop() || '').toLowerCase();
      if (/(^|\/)(thumb|thumbnail|preview|sprite|hover|trailer|sample|teaser)[-_./]/i.test(u.pathname)) return true;
      if (/(^|[-_.])(thumb|preview|sprite|hover|trailer)[-_.]/i.test(name)) return true;
      // ad exchange creatives: 1207850_video.mp4, ad-creative-*, preroll*, banner*
      if (/(^|[-_.])(ad|ads|adv|advert|adcreative|adcreativevideo|creative|creatives|preroll|midroll|sponsor|sponsored|promo|banner)([-_.]|$)/i.test(name)) return true;
      if (/^\d{6,}_video\.(mp4|webm)$/i.test(name)) return true;
      // explicit small dimensions encoded in the file name: 350x620.mp4, 240p.mp4, 180x320.mp4
      const dim = /(\d{2,4})x(\d{2,4})\.(mp4|webm|m4v)/i.exec(name);
      if (dim) {
        const w = Number(dim[1]); const h = Number(dim[2]);
        if (Math.min(w, h) <= 480) return true;
      }
      if (/(^|[-_])(\d{2,3})p\.(mp4|webm|m4v)$/i.test(name)) {
        const m = /(\d{2,3})p\.(mp4|webm|m4v)$/i.exec(name);
        if (Number(m[1]) <= 360) return true;
      }
      if (/heatmap|timeline|storyboard|\.vtt$/i.test(name)) return true;
    } catch { return false; }
    return false;
  }

  const EPHEMERAL_PARAMS = new Set([
    'expire', 'expires', 'exp', 'sig', 'signature', 'lsig', 'token', 'auth', 'hdnea', 'hdnts',
    'Policy', 'Signature', 'Key-Pair-Id', 'X-Amz-Signature', 'X-Amz-Date', 'X-Amz-Expires',
    'range', 'bytestart', 'byteend', 'rn', 'rbuf', 'alr', 'ump', 'srfvp', '_'
  ]);

  const CONTAINER_EXT = {
    mp4: 'mp4', m4v: 'mp4', mov: 'mp4', webm: 'webm', mkv: 'mkv', flv: 'flv', avi: 'avi',
    mp3: 'mp3', m4a: 'm4a', aac: 'aac', opus: 'opus', ogg: 'ogg', oga: 'ogg',
    wav: 'wav', flac: 'flac', m3u8: 'hls', mpd: 'dash',
    vtt: 'vtt', srt: 'srt', ass: 'ass', ssa: 'ssa',
    jpg: 'jpg', jpeg: 'jpg', png: 'png', webp: 'webp', gif: 'gif', avif: 'avif'
  };

  const VIDEO_MIME = /^(video\/(?!mp2t)|application\/(mp4|x-matroska))/i;
  const AUDIO_MIME = /^audio\//i;
  const IMAGE_MIME = /^image\/(jpeg|jpg|png|webp|gif|avif)/i;
  const SUB_MIME = /^(text\/(vtt|srt)|application\/x-subrip)/i;

  function hostOf(url) {
    try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
  }

  function registrableDomain(hostname) {
    if (!hostname) return '';
    const h = hostname.toLowerCase().replace(/^\.+|\.+$/g, '');
    if (h === 'localhost' || /^[\d.]+$/.test(h) || /^\[/.test(h)) return h;
    const parts = h.split('.');
    if (parts.length <= 2) return h;
    const twoLabelSuffix = /^(com|net|org|co|gov|ac|edu|mil|or|ne|go|gob|gen|biz|info)\.[a-z]{2}$/;
    if (parts.length >= 3 && twoLabelSuffix.test(parts.slice(-2).join('.'))) {
      return parts.slice(-3).join('.');
    }
    return parts.slice(-2).join('.');
  }

  function matchesDomain(candidateHostOrUrl, domain) {
    if (!candidateHostOrUrl || !domain) return false;
    const h = (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidateHostOrUrl) ? hostOf(candidateHostOrUrl) : candidateHostOrUrl).toLowerCase();
    const d = domain.toLowerCase();
    return Boolean(h) && (h === d || h.endsWith('.' + d));
  }

  function siteOf(url) {
    const r = registrableDomain(hostOf(url));
    if (!r) return url ? 'site' : 'unknown';
    if (r === 'cdninstagram.com') return 'instagram';
    if (r === 'fbcdn.net' || r === 'fb.watch') return 'facebook';
    if (r === 'twimg.com' || r === 'twitter.com') return 'x';
    if (r === 'youtu.be' || r === 'googlevideo.com') return 'youtube';
    return r.split('.')[0];
  }

  /**
   * Strip MSE byte-range query parameters (`bytestart`, `byteend`) on Instagram/Facebook CDNs
   * (`cdninstagram.com`, `fbcdn.net`) so fetching the URL returns the complete MP4/M4A file
   * starting at byte 0 (`ftyp` + `moov` intact) instead of a headless middle `moof+mdat` slice.
   */
  function cleanMediaUrl(url) {
    if (!url || typeof url !== 'string') return url;
    try {
      const u = new URL(url);
      const h = u.hostname.toLowerCase();
      if (h.endsWith('cdninstagram.com') || h.endsWith('fbcdn.net') || h.endsWith('instagram.com') || h.endsWith('facebook.com') || u.searchParams.has('efg')) {
        // (signed `oh`/`oe` params are stripped by the caller; identity falls back to the path)
        u.searchParams.delete('bytestart');
        u.searchParams.delete('byteend');
        return u.toString();
      }
      return url;
    } catch {
      return url;
    }
  }

  function decodeBase64Json(raw) {
    if (!raw) return null;
    try {
      const b64 = decodeURIComponent(raw).replace(/-/g, '+').replace(/_/g, '/');
      const pad = b64 + '==='.slice((b64.length + 3) % 4);
      const txt = typeof atob === 'function' ? atob(pad) : Buffer.from(pad, 'base64').toString('utf8');
      return JSON.parse(txt);
    } catch {
      return null;
    }
  }

  /**
   * Extract a DASH manifest / representation group identity from a media or manifest URL.
   * Instagram (`video_dash_manifest`), Facebook (`dash_manifest_xml_string`) and generic
   * CDNs keep the same manifest/representation group for every stream (video + audio) of
   * ONE asset — and a *different* one for every other pre-buffered video in the feed.
   * This is the only safe key to pair a video stream with an audio stream.
   */
  function dashIdentityFromUrl(url) {
    if (!url) return null;
    try {
      const u = new URL(url);
      const hay = u.pathname + '?' + u.searchParams.toString();
      let m =
        hay.match(/[?&](?:manifest_id|mpd_id|dash_id|representation_id|rep_id|as_id)=([A-Za-z0-9._-]{4,})/i) ||
        hay.match(/\/(?:dash|dash_manifest|mpd)\/([A-Za-z0-9._-]{6,})/i);
      if (m) return 'dash:' + m[1];
      // fMP4/DASH representation folder pattern, e.g. /dash/1080p_avc/seg_0.m4s or /rep_720/init.mp4
      m = u.pathname.match(/\/((?:rep|representation|adaptation)[-_]?[A-Za-z0-9]{2,})[\/_]/i);
      if (m) return 'dashrep:' + m[1].toLowerCase();
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Extract the CDN asset identity embedded in Instagram/Facebook/X stream URLs.
   * Precedence: efg `video_id` (NOT xpv_asset_id) > Facebook/Instagram numeric CDN object id > null.
   */
  /**
   * v5.1: FULL Meta `efg` decode. Facebook CDN URLs usually carry only `vencode_tag`
   * (`dash_h264_640p`, `dash_audio_aac_128kbps`, …) and no `video_id`, so the asset-id based
   * identity is null for BOTH the video and its audio track. Without this the A/V pair can never be
   * verified and Facebook downloads end up silent.
   */
  function efgInfoFromUrl(url) {
    if (!url) return null;
    try {
      const u = new URL(url, 'http://x');
      const raw = u.searchParams.get('efg');
      if (!raw) return null;
      let b64 = raw.replace(/-/g, '+').replace(/_/g, '/');
      while (b64.length % 4) b64 += '=';
      const json = typeof atob === 'function'
        ? atob(b64)
        : Buffer.from(b64, 'base64').toString('binary');
      const obj = JSON.parse(json);
      if (!obj || typeof obj !== 'object') return null;
      const tag = String(obj.vencode_tag || obj.vencodeTag || '').toLowerCase();
      const videoId = obj.video_id != null && String(obj.video_id).trim() ? String(obj.video_id).trim()
        : (obj.xpv_asset_id != null && String(obj.xpv_asset_id).trim() ? String(obj.xpv_asset_id).trim()
          : (obj.asset_id != null && String(obj.asset_id).trim() ? String(obj.asset_id).trim() : null));
      const isAudio = /audio|_aac|mp4a/.test(tag);
      const isVideo = !isAudio && /dash_|h264|h265|hevc|avc|video/.test(tag);
      return { tag, videoId, isAudio, isVideo };
    } catch {
      return null;
    }
  }

  function socialAssetIdFromUrl(url) {
    if (!url) return null;
    try {
      const u = new URL(url);
      const h = u.hostname.toLowerCase();
      // Check efg base64 JSON first (Meta/IG/FB CDN & fixture servers carrying ?efg=...)
      // Strict precedence: video_id (highest) > xpv_asset_id > asset_id > media_id
      const efgParam = u.searchParams.get('efg');
      if (efgParam) {
        const efg = decodeBase64Json(efgParam);
        if (efg && typeof efg === 'object') {
          const vid = efg.video_id != null && String(efg.video_id).trim() ? String(efg.video_id).trim() : '';
          if (vid) return 'vid:' + vid;
          const xpv = efg.xpv_asset_id != null && String(efg.xpv_asset_id).trim() ? String(efg.xpv_asset_id).trim() : '';
          if (xpv) return 'vid:' + xpv;
          const aid = efg.asset_id != null && String(efg.asset_id).trim() ? String(efg.asset_id).trim() : '';
          if (aid) return 'vid:' + aid;
          const mid = efg.media_id != null && String(efg.media_id).trim() ? String(efg.media_id).trim() : '';
          if (mid) return 'vid:' + mid;
        }
      }
      if (h.endsWith('cdninstagram.com') || h.endsWith('fbcdn.net')) {
        // `/v/t39.25447-2/10000000_1234567890_n.mp4` -> 1234567890 is the canonical object id
        const m = u.pathname.match(/\/(\d{8,})_\d+_[a-z]{1,2}\.(?:mp4|m4a|m4s)/i) ||
                  u.pathname.match(/\/(\d{10,})[\/_-]/);
        if (m) return 'path:' + m[1];
        // Object-less CDN paths (`/v/t39.25447-2/10000000_1_n.mp4`, `/v/t42.1790-2/...`): the
        // first numeric path segment is the media object, the trailing suffix tells A/V apart.
        const pm = u.pathname.match(/^\/v\/[^/]+\/(\d{6,})_(\d+)_[a-z]{1,2}\.(mp4|m4a|m4s)$/i);
        if (pm) return 'path:' + pm[1];
        const am = u.pathname.match(/^\/v\/[^/]+\/(\d{6,})_(\d+)_[a-z]{1,2}\.(m4a|aac)$/i);
        if (am) return 'path:' + am[1];
        const oh = u.searchParams.get('oh') || u.searchParams.get('_nc_ohc');
        if (oh) return null;
      }
      if (h.endsWith('twimg.com')) {
        const tm = u.pathname.match(/\/(?:ext_tw_video|amplify_video|tweet_video)\/(\d+)\//);
        if (tm) return 'asset:tw' + tm[1];
      }
      if (h === 'v.redd.it') {
        const rm = u.pathname.match(/^\/([A-Za-z0-9]+)\//);
        if (rm) return 'asset:rd' + rm[1];
      }
    } catch {}
    return null;
  }

  /**
   * Canonical stream identity used for STRICT A/V pairing.
   * Two streams may only be muxed together when their identities are non-empty and equal.
   * Order: efg `video_id` > explicit `videoId` > DASH manifest/representation id > CDN path id > explicit mediaGroupId.
   */
  function streamIdentity(meta) {
    if (!meta) return null;
    const m = typeof meta === 'string' ? { url: meta } : meta;
    // 1. Highest priority: `efg.video_id` directly from URL (guarantees offscreen A/V check matches!)
    const assetFromUrl = socialAssetIdFromUrl(m.url);
    if (assetFromUrl && assetFromUrl.startsWith('vid:')) return assetFromUrl;
    if (!assetFromUrl) {
      const efg = efgInfoFromUrl(m.url);
      if (efg && efg.videoId) return 'vid:' + efg.videoId;
      if (efg && efg.isAudio && !efg.videoId) return m.videoId != null && String(m.videoId).trim()
        ? 'vid:' + String(m.videoId).trim()
        : null;
      if (efg && efg.isVideo && !efg.videoId && m.videoId != null && String(m.videoId).trim()) {
        return 'vid:' + String(m.videoId).trim();
      }
    }
    if (m.videoId != null && String(m.videoId).trim()) {
      return 'vid:' + String(m.videoId).trim().replace(/^vid:/, '');
    }
    if (m.dashId) return 'dash:' + String(m.dashId).replace(/^dash:/, '');
    if (m.dashManifestId) return 'dash:' + String(m.dashManifestId).replace(/^dash:/, '');
    const fromUrl = dashIdentityFromUrl(m.url);
    if (fromUrl) return fromUrl;
    if (m.assetId) {
      const a = String(m.assetId);
      return /^(vid|path|asset|dash):/.test(a) ? a : 'asset:' + a;
    }
    if (assetFromUrl) return assetFromUrl;
    if (m.mediaGroupId) return 'grp:' + String(m.mediaGroupId).replace(/^grp:/, '');
    return null;
  }

  /**
   * Is this URL an unmistakable audio-only representation ON a Meta CDN?
   * Facebook publishes its DASH audio as `…/t39.25447-2/<id>_<n>_n.mp4` with only
   * `efg.vencode_tag=dash_audio_aac_*` (no media id) — such a URL is valid audio for the video the
   * user is watching, but it carries no id to compare against.
   */
  function isMetaAudioOnlyUrl(url) {
    if (!url) return false;
    try {
      const u = new URL(url, 'http://x');
      const h = u.hostname.toLowerCase();
      const metaHost = h.endsWith('fbcdn.net') || h.endsWith('cdninstagram.com') ||
        h.endsWith('facebook.com') || h.endsWith('instagram.com');
      if (!metaHost) return false;
      const efg = efgInfoFromUrl(url);
      if (efg && efg.isAudio) return true;
      if (efg && efg.isVideo) return false;
      const p = u.pathname.toLowerCase();
      if (/\.(m4a|aac)$/.test(p)) return true;
      if (/(^|\/)audio\//.test(p) || /(^|_)audio(_|\.)/.test(p)) return true;
      if (/dash_audio|audio_aac|mp4a/i.test(u.search.toLowerCase())) return true;
      if (/^aud\//i.test(u.searchParams.get('tag') || '')) return true;
      return false;
    } catch {
      return false;
    }
  }

  /** True only when both sides carry the same non-empty stream identity. */
  function sameStreamIdentity(a, b) {
    const ia = streamIdentity(a);
    const ib = streamIdentity(b);
    const aUrl = typeof a === 'string' ? a : (a && a.url);
    const bUrl = typeof b === 'string' ? b : (b && b.url);
    // v5.1 (Facebook): Meta publishes the DASH audio as a separate `.mp4` object with an efg tag of
    // only `dash_audio_aac_*` (no media id). Its CDN object id (`path:…`) is NOT comparable with the
    // video's media id, so an exact string match was impossible -> silent downloads. Pairing is
    // allowed only when exactly ONE side is such an audio-only Meta representation; two videos,
    // two audios, or two different explicit media ids stay rejected.
    const aAudioOnly = isMetaAudioOnlyUrl(aUrl);
    const bAudioOnly = isMetaAudioOnlyUrl(bUrl);
    if (aAudioOnly !== bAudioOnly) {
      const explicit = aAudioOnly ? ib : ia;
      if (!explicit) return false;
      const audioSide = aAudioOnly ? a : b;
      if (audioSide && audioSide.videoId && !aAudioOnly) return false;
      return true;
    }
    if (!ia || !ib) return false;
    return ia === ib;
  }

  /**
   * Can `audioUrl` be muxed into `videoMeta`'s stream WITHOUT risking a wrong-audio download?
   *
   * Conflicting explicit media ids (efg.video_id / xpv_asset_id / videoId) always lose.
   * Facebook/Meta CDNs frequently expose NO shared id at all for their DASH audio
   * (`dash_audio_aac_128kbps` with no video_id), so an unidentified audio track is accepted when
   * it is unmistakably an audio-only representation — it was requested by the very same player for
   * the very same media while the watch card was active.
   */
  function pairCompatible(videoMeta, audioUrl) {
    if (!videoMeta || !audioUrl) return false;
    if (sameStreamIdentity(videoMeta, { url: audioUrl })) return true;
    // DASH audio listed by the SAME inline manifest (IG/FB `video_dash_manifest`) always pairs.
    const adash = dashIdentityFromUrl(audioUrl);
    if (adash && videoMeta.dashId && String(adash) === String(videoMeta.dashId).replace(/^dash:/, '')) return true;
    const vId = streamIdentity(videoMeta) || (videoMeta.videoId ? 'vid:' + String(videoMeta.videoId) : null);
    const aId = streamIdentity({ url: audioUrl });
    if (vId && isMetaAudioOnlyUrl(audioUrl) && !sameStreamIdentity(videoMeta, { url: audioUrl })) return true;
    // Two DIFFERENT explicit ids -> never pair (would be the wrong video's audio)
    if (vId && aId && vId !== aId) {
      const vExplicit = /^vid:/.test(vId);
      const aExplicit = /^vid:/.test(aId);
      if (vExplicit && aExplicit) return false;
      if (vExplicit !== aExplicit) return false;
    }
    if (!aId) {
      const info = efgInfoFromUrl(audioUrl);
      if (info && info.videoId && vId && String(info.videoId) !== String(vId).replace(/^vid:/, '')) return false;
      if (info && info.isAudio) return true;
      // No efg at all: only accept an obvious audio container/extension.
      try {
        const u = new URL(audioUrl, 'http://x');
        if (/\.(m4a|aac|opus|mp3)(\?|#|$)/i.test(u.pathname)) return true;
        if (/(^|\/)audio\//i.test(u.pathname)) return true;
        if (/dash_audio|audio_aac|mp4a/i.test(u.search)) return true;
      } catch {}
      return !vId && !aId;
    }
    return true;
  }

  /**
   * Pick the media element the user is actually watching:
   *   1. a visible, NOT paused element that is playing right now (`!video.paused`)
   *   2. otherwise the visible element covering the LARGEST on-screen area
   * Invisible / zero-size / fully scrolled-out elements are never selected.
   */
  function rankVisibleVideos(entries) {
    const list = entries || [];
    const score = (e) => {
      let s = Math.max(0, Number(e.area) || 0);
      if (e.paused === false) s += 1e9;           // actively playing wins
      if (e.ended) s -= 5e8;
      if (e.muted && e.paused === false) s += 1e6; // muted autoplay preview still "now playing"
      if (e.currentTime > 0) s += 1e5;
      return s;
    };
    // Returns an index into the ORIGINAL array (never the filtered one).
    let best = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (!e || e.visible === false) continue;
      const s = score(e);
      if (s > bestScore) { bestScore = s; best = i; }
    }
    return best;
  }

  /** Stable per-video-element identity used to pin the "Şu An Oynatılıyor" card. */
  function videoElementKey(info) {
    if (!info) return null;
    if (info.postKey) return info.postKey;
    if (info.streamId) return info.streamId;
    if (info.src && !/^blob:|^data:/i.test(info.src)) return normalizeMediaKey(info.src);
    return null;
  }

  /**
   * Inspect Instagram/Facebook (`efg=` base64 JSON) & X/Twitter (`twimg.com`) URLs to determine:
   *   - streamRole: 'audio' | 'video_only' | 'progressive' | 'hls_subvariant' | null
   *   - resolution: e.g. '1080p', '720p'
   *   - mediaGroupId: shared ID to pair video+audio or deduplicate variants of the same post
   *   - streamId / dashId / assetId: STRICT identity used for A/V pairing
   */
  function inspectSocialStream(url, contentType) {
    const out = { streamRole: null, resolution: null, mediaGroupId: null, isSubVariant: false, dashId: null, assetId: null, streamId: null };
    if (!url) return out;
    try {
      const u = new URL(url);
      const h = u.hostname.toLowerCase();

      // 1. Instagram & Facebook (cdninstagram.com / fbcdn.net, or any URL carrying Meta ?efg= JSON)
      const rawEfg = u.searchParams.get('efg');
      if (h.endsWith('cdninstagram.com') || h.endsWith('fbcdn.net') || rawEfg) {
        const efgObj = decodeBase64Json(rawEfg);
        const vtag = String((efgObj && (efgObj.vencode_tag || efgObj.encode_tag)) || '').toLowerCase();
        const vidId = (efgObj && (
          (efgObj.video_id != null && String(efgObj.video_id).trim()) ||
          (efgObj.xpv_asset_id != null && String(efgObj.xpv_asset_id).trim()) ||
          (efgObj.asset_id != null && String(efgObj.asset_id).trim()) ||
          (efgObj.media_id != null && String(efgObj.media_id).trim())
        )) || null;
        if (vidId) {
          out.videoId = vidId;
          out.mediaGroupId = 'vid:' + vidId;
        }
        if (vtag) out.vencodeTag = vtag;
        out.assetId = socialAssetIdFromUrl(url);
        out.dashId = dashIdentityFromUrl(url);
        const repTag = vtag.match(/(?:dash|dash_hd|dash_sd|dash_audio)[-_]?([a-z0-9]+)/i);
        if (repTag) out.representationTag = repTag[1];

        const isM367Audio = /\/m367\//i.test(u.pathname) && !/progressive|video|h264|avc|vp9|av01|hevc/i.test(vtag);
        // v5.1: Facebook DASH sends its audio-only representation as a `.mp4` object whose efg tag
        // is only `dash_audio*` (no video_id). Classifying it as AUDIO is what makes the A/V pairing
        // (and the "video has sound" guarantee) work on facebook.com.
        const isMetaAudioTag = /(^|_)audio(_|$)|dash_audio|audio_aac|audio_opus/i.test(vtag);
        if (isMetaAudioTag || /^audio\//i.test(contentType || '') || /\/t16\/.*audio/i.test(u.pathname) || isM367Audio) {
          out.streamRole = 'audio';
        } else if (/progressive/i.test(vtag)) {
          out.streamRole = 'progressive';
        } else if (vtag.includes('dash') || u.searchParams.has('bytestart') || /\/m366\/|\/m69\/|\/m82\/|\/t16\//i.test(u.pathname)) {
          out.streamRole = 'video_only';
        }

        const rm = vtag.match(/(\d{3,4})p/) || vtag.match(/_(\d{3,4})(?:_|$)/) || vtag.match(/(\d{3,4})x(\d{3,4})/);
        if (rm) {
          const val = rm[2] ? Math.min(Number(rm[1]), Number(rm[2])) : Number(rm[1]);
          if ([2160, 1440, 1080, 720, 640, 540, 480, 360, 240].includes(val)) {
            out.resolution = val + 'p';
          }
        }
      }

      // 2. X / Twitter (video.twimg.com)
      if (h.endsWith('twimg.com')) {
        const tm = u.pathname.match(/\/(?:ext_tw_video|amplify_video|tweet_video)\/(\d+)\//);
        if (tm) {
          out.mediaGroupId = 'tw:' + tm[1];
          out.assetId = 'asset:tw' + tm[1];
        }
        // Sub-playlists like /pl/avc1/720x1280/xyz.m3u8 or /pl/mp4a/.../xyz.m3u8 have NO master #EXT-X-MEDIA pairing!
        // Only the master playlist (which contains ?tag=... or /pl/<hash>.m3u8 without /vid/ or /aud/ or /avc1/) should be shown.
        if (/\.m3u8$/i.test(u.pathname) && /\/(vid|aud|avc1|hevc|vp09|mp4a)\//i.test(u.pathname)) {
          out.isSubVariant = true;
        }
        const resM = u.pathname.match(/\/(\d+)x(\d+)\//);
        if (resM) {
          const smaller = Math.min(Number(resM[1]), Number(resM[2]));
          out.resolution = smaller + 'p';
        }
        if (/\.mp4$/i.test(u.pathname) && /\/(pu\/vid|vid)\//i.test(u.pathname)) {
          out.streamRole = 'progressive';
        }
      }

      // 3. Reddit v.redd.it separate DASH video + audio
      if (h === 'v.redd.it') {
        const rm = u.pathname.match(/^\/([A-Za-z0-9]+)\/(DASH_[A-Za-z0-9_]+)\.(mp4|m4a)/i);
        if (rm) {
          out.mediaGroupId = 'reddit:' + rm[1];
          out.assetId = 'asset:rd' + rm[1];
          out.streamRole = /audio/i.test(rm[2]) ? 'audio' : 'video_only';
          const qm = rm[2].match(/DASH_(\d+)/i);
          if (qm) out.resolution = qm[1] + 'p';
        }
      }
    } catch {}
    out.streamId = streamIdentity({ url, dashId: out.dashId, assetId: out.assetId, mediaGroupId: out.mediaGroupId });
    return out;
  }

  /** Detect unreadable CDN hash filenames like `AQNPx8kL...mp4`, `10000000_98123..._n.mp4`, `master.m3u8`. */
  function isHashFilename(name) {
    if (!name) return true;
    const base = String(name).trim().replace(/\.[a-z0-9]{2,5}$/i, '');
    if (!base || base.length < 3) return true;
    if (/^(master|index|playlist|manifest|video|audio|media|playback|stream|init|chunklist)([_-]\w+)?$/i.test(base)) return true;
    // Instagram/Facebook AQ... base64url asset names or numeric CDN IDs
    if (/^AQ[A-Za-z0-9_-]{14,}$/.test(base)) return true;
    if (/^\d{5,}(?:_\d+){1,}_[a-z]$/i.test(base)) return true;
    if (/^[A-Za-z0-9_-]{22,}$/.test(base) && !/\s/.test(base)) return true;
    if (/^[0-9a-f-]{16,}$/i.test(base)) return true;
    return false;
  }

  /**
   * v2.2.4 — titles reach us from three places (page `<title>`, `og:title`, JSON metadata) and the last two
   * are frequently HTML-escaped, sometimes twice ("&amp;#039;"). Cards were showing the raw escape.
   */
  function decodeEntities(text) {
    let t = String(text == null ? '' : text);
    for (let pass = 0; pass < 3; pass += 1) {
      const before = t;
      t = t
        .replace(/&amp;/gi, '&')
        .replace(/&#0*39;|&apos;|&#x0*27;/gi, "'")
        .replace(/&quot;|&#0*34;|&#x0*22;/gi, '"')
        .replace(/&#0*38;|&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&nbsp;|\u00a0/gi, ' ')
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
          const code = parseInt(hex, 16);
          return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : _;
        })
        .replace(/&#(\d+);/g, (_, dec) => {
          const code = Number(dec);
          return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : _;
        })
        .replace(/&[a-z]+;/gi, ' ');
      if (t === before) break;
    }
    return t;
  }

  /** Clean page `<title>` / `og:title` into a readable filename stem. */
  function cleanPageTitle(rawTitle, pageUrl) {
    const site = siteOf(pageUrl || '');
    // Decode FIRST: "&amp;#039;" must become "'" before any suffix rule looks at the text.
    rawTitle = decodeEntities(rawTitle).replace(/\s+/g, ' ').trim();
    // v2.2.2 — tube sites suffix the document title with the site name: "Clip name - Pornhub.com".
    // Strip it before the generic suffix pass so the card shows only the clip.
    if (isTubeSiteUrl(pageUrl || '')) {
      return String(rawTitle || '')
        .replace(/^\s*\(\d+\)\s*/, '')
        // "Clip - Pornhub.com" / "Clip | XVIDEOS.COM" / "Clip - xnxx.com" — the trailing site token only.
        .replace(/\s*[-|–—·•]\s*(?:www\.)?(?:pornhub|xhamster|xvideos2?|xnxx|eporner|redtube|spankbang|youporn|txxx|beeg|tube8|hqporner|hclips|tnaflix|drtuber|sunporno|porntrex|sexvid|anysex|motherless|porn\.com|hqporner|sex\.com)(?:\.[a-z]{2,4}){0,2}\s*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
    }
    let t = String(rawTitle || '')
      .replace(/^\(\d+\)\s*/, '') // strip leading notification count "(3) "
      .replace(/\s+/g, ' ')
      .trim();

    if (t) {
      // Strip common platform suffixes
      t = t
        .replace(/\s*[•|·\-–—]\s*(Instagram(?:\s+fotoğrafları ve videoları|\s+photos and videos)?|Facebook|Watch|X|Twitter|YouTube|TikTok|SoundCloud|Vimeo|Bilibili).*$/i, '')
        .replace(/\s*\/\s*X$/i, '')
        .replace(/^(.+?)\s+on\s+(?:Instagram|X|Twitter)\s*:\s*["“]?(.+?)["”]?$/i, '$1 - $2')
        .replace(/^Instagram$/i, '')
        .replace(/^Facebook$/i, '')
        .replace(/^X$/i, '')
        .trim();
    }

    // Generic marketing/document titles ("Discover the top streamed music and songs online on
    // SoundCloud") describe the SITE, not the track. Prefer the URL slug for the real media title.
    const GENERIC_TITLE = /^(discover|listen to|stream and|stream |buy |download |home|welcome|sign in|log in|music|songs|audio|video|media|untitled|this track was not found|page not found|\d+\s*(songs?|tracks?|videos?))/i;
    const looksGeneric = !t || t.length < 2 || GENERIC_TITLE.test(t) || /\b(top|best)\s+(streamed|songs|music|tracks)\b/i.test(t);
    if (looksGeneric) {
      let slug = '';
      try {
        const parts = new URL(pageUrl).pathname.split('/').filter(Boolean);
        if (parts.length >= 2) {
          const leaf = parts[parts.length - 1].replace(/-/g, ' ').replace(/_/g, ' ').trim();
          const author = parts[parts.length - 2];
          slug = leaf ? (/^(discover|you|stream|feed|library|search|upload|charts)$/i.test(leaf) ? '' : leaf) : '';
          if (slug && author && !/^(discover|you|stream|feed|library|search|upload|charts)$/i.test(author)) {
            slug = `${slug} — ${author}`;
          }
        }
      } catch {}
      if (slug && slug.length >= 3) return slug.slice(0, 110);
    }

    if (!t || t.length < 2) {
      const cap = site && site !== 'unknown' ? (site.charAt(0).toUpperCase() + site.slice(1)) : 'Media';
      let slug = '';
      try {
        const parts = new URL(pageUrl).pathname.split('/').filter(Boolean);
        slug = parts.slice(-1)[0] || parts[0] || '';
      } catch {}
      return slug ? `${cap}_${slug}` : `${cap}_${Date.now().toString(36)}`;
    }
    return t.slice(0, 110);
  }

  function isManifestUrl(url, contentType) {
    if (contentType && MANIFEST_MIME_RE.test(contentType)) return true;
    if (!url) return false;
    return MANIFEST_EXT_RE.test(url);
  }

  function isSegmentUrl(url, contentType) {
    if (!url) return false;
    if (isManifestUrl(url, contentType)) {
      // Hide X/Twitter non-master fMP4 sub-variant m3u8 playlists (master m3u8 handles them all!)
      const social = inspectSocialStream(url, contentType);
      return Boolean(social.isSubVariant);
    }
    if (contentType && /^video\/mp2t/i.test(contentType)) return true;
    try {
      const u = new URL(url, 'http://x');
      const full = u.hostname + u.pathname + u.search;
      return SEGMENT_RE.test(full);
    } catch {
      return SEGMENT_RE.test(url);
    }
  }

  /**
   * v2.2.2 — The stream identity a player page uses. On pornhub (and clones) every quality of the same
   * clip shares the numeric id in the path: /hls/videos/202404/16/451146941/720P_4000K_451146941.mp4/…
   * Meanwhile the PAGE identity (viewkey / data-video-id / og:image) is unrelated to it, and those
   * page values do not change on SPA navigation between clips. So grouping by page identity is wrong.
   */
  function streamAssetId(url) {
    if (!url) return null;
    const u = String(url).split(/[?#]/)[0];
    let m = u.match(/\/(\d{6,})\/[^/]*?\.(?:mp4|m3u8|ts|m4s)\//i);   // /…/451146941/720P_4000K_451146941.mp4/…
    if (m) return m[1];
    m = u.match(/\/(\d{6,})_(\d{3,4})P(?:_|\/|\.)/i);                 // …/451146941_720P…
    if (m) return m[1];
    m = u.match(/_([a-z0-9]{10,})_?(?:\d{3,4}[pP])?(?:[_.\/]|$)/i);      // …_451146941_1080P…
    if (m) return m[1];
    return null;
  }

  /**
   * v2.2.2 — Rendition height straight from the URL. Pornhub hands out ONE variant per stream:
   *   …/720P_4000K_451146941.mp4/index-v1-a1.m3u8  → 720
   *   …/1080P_4000K_398650441.mp4/master.m3u8      → 1080
   * Without reading the name there is nothing to build a ladder from (the master playlist inside such
   * a stream is a MEDIA playlist with a single quality).
   */
  function renditionHeightFromUrl(url) {
    if (!url) return 0;
    const u = String(url).split(/[?#]/)[0];
    const m = u.match(/(?:^|[^a-z0-9])(\d{3,4})[pP](?:[^a-z0-9]|$)/) || u.match(/_(\d{3,4})P_/);
    if (!m) return 0;
    const h = Number(m[1]);
    return Number.isFinite(h) && h >= 144 && h <= 4320 ? h : 0;
  }

  MV.streamAssetId = streamAssetId;
  MV.renditionHeightFromUrl = renditionHeightFromUrl;

  /**
   * v2.2 — Generic "tube" video sites (adult sites plus the same player stack): the page plays ONE
   * video that the user selected, but the site prefetches every hover preview and autoplays ads.
   * These sites get the YouTube/Instagram treatment: one watch-only card for the playing video, with
   * its quality ladder, instead of one card per captured stream.
   */
  const TUBE_SITE_RE =
    /(^|\.)(pornhub\.com|phncdn\.com|xhamster\.com|xhcdn\.com|xhamster\d*\.com|xhamster\.desi|xhamster\.one|xhamster\.video|xhamster\.xxx|xvideos\.com|xvideos2\.com|xvideos\.es|xvideos\.de|xvideos\.fr|xvideos\.com\.br|xvideos\.com\.mx|xv-ru\.com|xvideos\.com\.co|xvideos\.net|xvideos\.org|xnxx\.com|xnxx\.tv|xnnx\.com|xhaccess\.com|eporner\.com|eporner\.to|txxx\.com|hclips\.com|upornia\.com|hdzog\.com|vjav\.com|hotmovs\.com|tube8\.com|redtube\.com|youporn\.com|you-porn\.com|spankbang\.com|spankbang\d*\.com|beeg\.com|beeg\d*\.com|tnaflix\.com|drtuber\.com|sunporno\.com|pornhat\.com|porn300\.com|porntrex\.com|sexvid\.xxx|anysex\.com|ok\.xxx|porn\.com|hqporner\.com|porn00\.org|fullhdxxx\.com|nuvid\.com|pornoxo\.com|gotporn\.com|dachix\.com|perfectgirls\.net|fuq\.com|sex\.com|pornone\.com|pornid\.xxx|porn-star\.com|watchmygf\.me|letmejerk\.com|pornyfap\.com|pornburst\.xxx|faphouse\.com|zbporn\.com|pornhub\.org|pornhubpremium\.com)\b/i;

  /** True on a tube/player page (never on the local test fixture host). */
  function isTubeSiteUrl(url) {
    if (!url) return false;
    try {
      const host = new URL(url).hostname.toLowerCase();
      if (/^(127\.0\.0\.1|localhost)$/.test(host)) return false;
      return TUBE_SITE_RE.test(host);
    } catch {
      return false;
    }
  }

  function isNoiseUrl(url) {
    if (!url || /^data:|^chrome-extension:|^about:/i.test(url)) return true;
    // v2.2 — an HLS/DASH MANIFEST is a real downloadable entry (quality ladder), never "noise".
    if (/\.(m3u8|mpd)(\?|#|$)/i.test(url) || /mpegurl|dash\+xml/i.test(url)) return false;
    try {
      const u = new URL(url);
      if ((u.hostname === 'youtube.com' || u.hostname.endsWith('.youtube.com')) && /^\/s\/search\/audio\/(?:open|success|no_input|failure)\.mp3$/i.test(u.pathname)) return true;
    } catch {}
    return TRACKING_NOISE_RE.test(url);
  }

  function guessContainer(url, contentType) {
    if (contentType) {
      if (/mpegurl/i.test(contentType)) return 'hls';
      if (/dash\+xml/i.test(contentType)) return 'dash';
    }
    /* v2.6.4 — uzantısız manifest (`…/stream/hls`, `…:stream/dash`): manifest olarak tanınmalı,
     * yoksa 'unknown' dönüp playlist dosya sanılıyor ve 1 KB bozuk çıktı üretiliyordu (image-18). */
    try {
      const u = new URL(url, 'http://x');
      if (/\/stream\/(hls|dash)(\?|#|$)/i.test(u.pathname)) return u.pathname.toLowerCase().endsWith('dash') ? 'dash' : 'hls';
      if (/\/(manifest|master|index)\.?(m3u8|mpd)?$/i.test(u.pathname)) return /\.mpd$/i.test(u.pathname) ? 'dash' : 'hls';
    } catch {}
    let ext = '';
    try {
      const p = new URL(url, 'http://x').pathname;
      const last = p.split('/').pop() || '';
      if (last.includes('.')) ext = last.split('.').pop().toLowerCase();
    } catch {}
    if (ext && CONTAINER_EXT[ext]) return CONTAINER_EXT[ext];
    if (contentType) {
      const ct = contentType.split(';')[0].trim().toLowerCase();
      const map = {
        'video/mp4': 'mp4', 'video/webm': 'webm', 'video/x-matroska': 'mkv', 'video/quicktime': 'mp4',
        'video/mp2t': 'ts', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a',
        'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/aacp': 'aac', 'audio/webm': 'webm',
        'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
        'audio/flac': 'flac', 'text/vtt': 'vtt', 'application/x-subrip': 'srt',
        'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif'
      };
      if (map[ct]) return map[ct];
      if (VIDEO_MIME.test(ct)) return 'mp4';
      if (AUDIO_MIME.test(ct)) return 'm4a';
    }
    if (/\.m3u8(\?|#|$)/i.test(url || '')) return 'hls';
    if (/\.mpd(\?|#|$)/i.test(url || '')) return 'dash';
    return 'unknown';
  }

  function codecFromMime(mime) {
    const m = /codecs="?([^";]+)"?/i.exec(mime || '');
    return m ? m[1].toLowerCase() : null;
  }

  function classifyMedia(urlOrObj, opts = {}) {
    let url = urlOrObj;
    if (urlOrObj && typeof urlOrObj === 'object') {
      opts = urlOrObj;
      url = urlOrObj.url || '';
    }
    if (!url || isNoiseUrl(url)) {
      return { url: url || '', host: hostOf(url), site: siteOf(url), container: 'unknown', category: 'ignore', kind: 'ignore', isSegment: false };
    }
    const ct = opts.contentType || '';
    const social = inspectSocialStream(url, ct);
    if (social.isSubVariant) {
      return { url, host: hostOf(url), site: siteOf(url), container: 'hls', category: 'ignore', kind: 'ignore', isSegment: true };
    }

    const cleanedUrl = cleanMediaUrl(url);
    const container = opts.container || (social.streamRole === 'audio' ? 'm4a' : guessContainer(cleanedUrl, ct));
    const host = hostOf(cleanedUrl);
    const isSeg = opts.isSegment != null ? !!opts.isSegment : isSegmentUrl(url, ct);
    const streamId = opts.streamId || streamIdentity({
      url: cleanedUrl,
      dashId: opts.dashId || opts.dashManifestId || social.dashId,
      assetId: opts.assetId || social.assetId,
      mediaGroupId: opts.mediaGroupId || social.mediaGroupId
    });

    let category = 'ignore';
    let kind = 'ignore';

    if (container === 'hls') {
      category = 'video';
      kind = 'hls';
    } else if (container === 'dash') {
      category = 'video';
      kind = 'dash';
    } else if (social.streamRole === 'audio') {
      category = 'audio';
      kind = 'audio';
    } else if (VIDEO_MIME.test(ct) || ['mp4', 'webm', 'mkv', 'mov', 'm4v', 'flv', 'avi'].includes(container)) {
      category = 'video';
      kind = 'video';
    } else if (AUDIO_MIME.test(ct) || ['mp3', 'm4a', 'aac', 'opus', 'ogg', 'wav', 'flac'].includes(container)) {
      category = 'audio';
      kind = 'audio';
    } else if (SUB_MIME.test(ct) || ['vtt', 'srt', 'ssa', 'ass'].includes(container) || /\/api\/timedtext/i.test(cleanedUrl)) {
      category = 'subtitle';
      kind = 'subtitle';
    } else if (IMAGE_MIME.test(ct) || ['jpg', 'png', 'webp', 'gif', 'avif'].includes(container)) {
      category = 'image';
      kind = 'image';
    }

    let res = opts.resolution || social.resolution || null;
    if (!res && cleanedUrl) {
      const rm = /(?:^|[\/_.-])(2160|1440|1080|720|480|360|240)p?(?:[\/_.-]|$|\?)/i.exec(cleanedUrl);
      if (rm) res = rm[1] + 'p';
    }

    return {
      url: cleanedUrl,
      host,
      site: siteOf(cleanedUrl),
      container: container === 'hls' || container === 'dash' ? 'mp4' : container,
      streamFormat: container,
      streamRole: social.streamRole,
      mediaGroupId: social.mediaGroupId,
      streamId,
      videoId: opts.videoId || social.videoId || null,
      vencodeTag: opts.vencodeTag || social.vencodeTag || null,
      dashId: opts.dashId || social.dashId || null,
      assetId: opts.assetId || social.assetId || null,
      category,
      kind,
      isSegment: isSeg,
      codec: opts.codec || codecFromMime(ct),
      resolution: res,
      language: opts.language || null,
      groupId: opts.groupId || social.mediaGroupId || null,
      size: opts.size || null
    };
  }

  function classify(urlOrObj, opts = {}) {
    const c = classifyMedia(urlOrObj, opts);
    if (!c || c.category === 'ignore' || c.kind === 'ignore') return null;
    return c;
  }

  function normalizeMediaKey(urlOrItem) {
    if (!urlOrItem) return '';
    if (typeof urlOrItem === 'object') {
      if (urlOrItem.key) return String(urlOrItem.key);
      urlOrItem = urlOrItem.url || '';
    }
    const raw = cleanMediaUrl(String(urlOrItem).trim());
    try {
      const u = new URL(raw);
      const kept = [];
      u.searchParams.forEach((val, key) => {
        if (!EPHEMERAL_PARAMS.has(key) && !EPHEMERAL_PARAMS.has(key.toLowerCase())) {
          kept.push(`${key}=${val}`);
        }
      });
      kept.sort();
      return `${u.origin}${u.pathname}${kept.length ? '?' + kept.join('&') : ''}`;
    } catch {
      return raw.split('#')[0];
    }
  }

  function mediaGroupKey(m) {
    if (typeof m === 'string') return normalizeMediaKey(m);
    if (!m) return '';
    return m.groupId || (m.host + '|' + m.container + '|' + (m.resolution || '') + '|' + (m.language || '') + '|' + (m.codec || ''));
  }

  /**
   * Extract canonical social post grouping key (`post:<site>:<shortcodeOrId>`) so all streams
   * (1080p, 720p, progressive, DASH, and MSE live buffer) belonging to the same Instagram Reel /
   * Post (`DgZ1zz3NxTf`), Facebook video, X tweet, TikTok, or Reddit post merge into ONE single card.
   */
  function extractPostKey(pageUrl, mediaUrl, mediaGroupId, streamId) {
    // STRICT: a per-asset identity always wins. Two different pre-buffered feed videos
    // therefore never collapse into the same card (and never share audio).
    const identity = streamId || streamIdentity({ url: mediaUrl, mediaGroupId });
    if (identity) return `grp:${identity}`;
    if (pageUrl && !/^https?:\/\/(www\.|m\.)?(instagram\.com|facebook\.com)\/?(?:[?#].*)?$/i.test(pageUrl)) {
      try {
        const u = new URL(pageUrl);
        const h = u.hostname.toLowerCase();
        if (h.endsWith('instagram.com')) {
          const m = u.pathname.match(/\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/i);
          if (m) return `post:ig:${m[1]}`;
        }
        if (h.endsWith('facebook.com') || h.endsWith('fb.watch')) {
          const vParam = u.searchParams.get('v');
          if (vParam) return `post:fb:${vParam}`;
          const m = u.pathname.match(/\/(?:reel|reels|videos|watch)\/([A-Za-z0-9_-]+)/i);
          if (m) return `post:fb:${m[1]}`;
        }
        if (h === 'x.com' || h.endsWith('.x.com') || h === 'twitter.com' || h.endsWith('.twitter.com')) {
          const m = u.pathname.match(/\/status\/(\d+)/i);
          if (m) return `post:tw:${m[1]}`;
        }
        if (h.endsWith('tiktok.com')) {
          const m = u.pathname.match(/\/video\/(\d+)/i);
          if (m) return `post:tt:${m[1]}`;
        }
        if (h.endsWith('reddit.com')) {
          const m = u.pathname.match(/\/comments\/([A-Za-z0-9]+)/i);
          if (m) return `post:rd:${m[1]}`;
        }
      } catch {}
    }
    if (mediaGroupId) return `grp:${mediaGroupId}`;
    return null;
  }

  /* v2.8 — ORTAK KİMLİK BELİRTEÇLERİ. Oynayan <video>'nun poster/gönderi bağlantısı ile yakalanan akışın
   * URL'si/sayfa-JSON sahibi aynı uzun sayısal kimliği taşıyorsa ikisi aynı medyadır. Siteye özgü
   * kural değildir: yalnızca ≥8 haneli sayılar kullanılır; zaman damgaları (imza süreleri) sayılmaz. */
  function idTokensOf(values) {
    const out = new Set();
    const nowS = Date.now() / 1000;
    for (const raw of [].concat(values || [])) {
      if (raw == null) continue;
      let text = String(raw);
      try { const u = new URL(text); text = u.pathname + ' ' + u.search + ' ' + u.hash; } catch {}
      const runs = text.match(/\d{8,24}/g) || [];
      for (const r of runs) {
        const n = Number(r);
        if (r.length === 10 && Math.abs(n - nowS) < 3 * 365 * 86400) continue;       // unix saniye
        if (r.length === 13 && Math.abs(n / 1000 - nowS) < 3 * 365 * 86400) continue; // unix ms
        out.add(r);
        if (out.size >= 24) return Array.from(out);
      }
    }
    return Array.from(out);
  }

  MV.hostOf = hostOf;
  MV.idTokensOf = idTokensOf;
  MV.registrableDomain = registrableDomain;
  MV.matchesDomain = matchesDomain;
  MV.siteOf = siteOf;
  MV.cleanMediaUrl = cleanMediaUrl;
  MV.inspectSocialStream = inspectSocialStream;
  MV.dashIdentityFromUrl = dashIdentityFromUrl;
  MV.socialAssetIdFromUrl = socialAssetIdFromUrl;
  MV.streamIdentity = streamIdentity;
  MV.sameStreamIdentity = sameStreamIdentity;
  MV.pairCompatible = pairCompatible;
  MV.isMetaAudioOnlyUrl = isMetaAudioOnlyUrl;
  MV.efgInfoFromUrl = efgInfoFromUrl;
  MV.rankVisibleVideos = rankVisibleVideos;
  MV.videoElementKey = videoElementKey;
  MV.extractPostKey = extractPostKey;
  MV.isHashFilename = isHashFilename;
  MV.cleanPageTitle = cleanPageTitle;
  MV.isManifestUrl = isManifestUrl;
  MV.isSegmentUrl = isSegmentUrl;
  MV.isNoiseUrl = isNoiseUrl;
  MV.isTubeSiteUrl = isTubeSiteUrl;
  MV.isPreviewStream = isPreviewStream;
  MV.isAdHost = (url) => { try { return AD_AND_PREVIEW_HOST_RE.test(new URL(url).hostname); } catch { return false; } };
  MV.guessContainer = guessContainer;
  MV.classifyMedia = classifyMedia;
  MV.classify = classify;
  MV.normalizeMediaKey = normalizeMediaKey;
  MV.mediaGroupKey = mediaGroupKey;
})(typeof self !== 'undefined' ? self : this);
