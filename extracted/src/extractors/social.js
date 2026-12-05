/* social.js — Instagram & Facebook Engine (YouTube-Identical Watch-Only Architecture).
 * Mirrors `extractors/youtube.js`:
 *   - Canonical Instagram shortcodes (/reels/<code>, /reel/<code>, /p/<code>, /tv/<code>)
 *     + exact BigInt Base64URL shortcode <-> numeric media PK conversion
 *   - Canonical Facebook video IDs (/reel/<id>, /videos/<id>, /watch?v=<id>) & Story card IDs
 *   - Clean structured variant builder combining DASH (video_only + auto-paired audio)
 *     and progressive MP4 (built-in audio) streams, sorted highest resolution first
 *   - Filters out generic site logos, avatars, and rsrc icons from thumbnail candidates
 *   - Produces clean, human-readable video titles (never dumping raw CDN URLs or [vid:...] tags) */
(function (root) {
  const MV = (root.MV = root.MV || {});

  const IG_B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

  const GENERIC_ICON_RE =
    /(?:^|\/)(?:rsrc\.php|favicon|apple-touch-icon|logo|brand|branding|og_image_default|default_avatar|profile_pic)|static\.cdninstagram\.com|static\.xx\.fbcdn\.net|youtube\.com\/img\/|s150x150|p150x150|s100x100|p100x100|s64x64|t51\.2885-19/i;

  function isInstagramUrl(url) {
    if (!url) return false;
    try {
      const h = new URL(url).hostname.toLowerCase();
      return h === 'instagram.com' || h.endsWith('.instagram.com');
    } catch {
      return false;
    }
  }

  function isFacebookUrl(url) {
    if (!url) return false;
    try {
      const h = new URL(url).hostname.toLowerCase();
      return h === 'facebook.com' || h.endsWith('.facebook.com') || h === 'fb.watch' || h.endsWith('.fb.watch');
    } catch {
      return false;
    }
  }

  /** True ONLY on live instagram.com / facebook.com / fb.watch pages (never on 127.0.0.1 test fixtures). */
  function isSocialSiteUrl(url) {
    return isInstagramUrl(url) || isFacebookUrl(url);
  }

  /** Exact BigInt Base64URL conversion: Instagram shortcode -> numeric media PK string. */
  function shortcodeToPk(shortcode) {
    if (!shortcode || typeof shortcode !== 'string') return null;
    const clean = shortcode.trim();
    if (!clean || clean.length > 20) return null;
    try {
      let id = 0n;
      for (let i = 0; i < clean.length; i++) {
        const v = IG_B64_ALPHABET.indexOf(clean[i]);
        if (v < 0) return null;
        id = id * 64n + BigInt(v);
      }
      return id > 0n ? id.toString() : null;
    } catch {
      return null;
    }
  }

  /** Exact BigInt Base64URL conversion: numeric media PK string -> Instagram shortcode. */
  function pkToShortcode(mediaId) {
    if (!mediaId) return null;
    try {
      const raw = String(mediaId).split('_')[0].trim();
      if (!/^\d{5,}$/.test(raw)) return null;
      let n = BigInt(raw);
      if (n <= 0n) return null;
      let code = '';
      while (n > 0n) {
        code = IG_B64_ALPHABET[Number(n % 64n)] + code;
        n /= 64n;
      }
      return code || null;
    } catch {
      return null;
    }
  }

  function extractInstagramShortcode(url) {
    if (!url) return null;
    try {
      const u = new URL(url);
      const h = u.hostname.toLowerCase();
      if (!(h === 'instagram.com' || h.endsWith('.instagram.com'))) return null;
      const m = u.pathname.match(/\/(?:reels?|p|tv)\/([A-Za-z0-9_-]{5,32})(?:\/|$)/i);
      return m ? m[1] : null;
    } catch {
      return null;
    }
  }

  function extractInstagramStoryId(url) {
    if (!url) return null;
    try {
      const u = new URL(url);
      const h = u.hostname.toLowerCase();
      if (!(h === 'instagram.com' || h.endsWith('.instagram.com'))) return null;
      const m = u.pathname.match(/^\/stories\/(?!highlights\/)([^/]+)\/(\d{5,})(?:\/|$)/i);
      if (m) return { username: m[1], storyId: m[2] };
      const hm = u.pathname.match(/^\/stories\/highlights\/(\d{5,})(?:\/|$)/i);
      if (hm) return { username: null, storyId: hm[1], isHighlight: true };
      return null;
    } catch {
      return null;
    }
  }

  function extractFacebookVideoId(url) {
    if (!url) return null;
    try {
      const u = new URL(url);
      const h = u.hostname.toLowerCase();
      if (!(h === 'facebook.com' || h.endsWith('.facebook.com') || h === 'fb.watch' || h.endsWith('.fb.watch'))) return null;
      const v = u.searchParams.get('v');
      if (v && /^\d{5,}$/.test(v)) return v;
      const m = u.pathname.match(/\/(?:reels?|videos?|watch)\/(\d{5,})(?:\/|$)/i)
        || u.pathname.match(/\/share\/[rv]\/([A-Za-z0-9_-]{5,})(?:\/|$)/i);
      return m ? m[1] : null;
    } catch {
      return null;
    }
  }

  function extractFacebookStoryId(url) {
    if (!url) return null;
    try {
      const u = new URL(url);
      const h = u.hostname.toLowerCase();
      if (!(h === 'facebook.com' || h.endsWith('.facebook.com'))) return null;
      if (!u.pathname.startsWith('/stories/')) return null;
      const cardId = u.searchParams.get('card_id') || (u.pathname.match(/^\/stories\/[^/]+\/([^/?#]+)/)?.[1] || null);
      return cardId ? decodeURIComponent(cardId) : null;
    } catch {
      return null;
    }
  }

  function extractActivePageMediaId(pageUrl) {
    const igCode = extractInstagramShortcode(pageUrl);
    if (igCode) {
      const mediaPk = shortcodeToPk(igCode);
      const isReel = /\/reels?\//i.test(pageUrl);
      return {
        site: 'instagram',
        mediaKind: isReel ? 'reel' : 'post',
        shortcode: igCode,
        mediaPk,
        videoId: mediaPk || igCode,
        storyId: null,
        cardKey: 'social:ig:' + igCode,
        postKey: 'post:ig:' + igCode
      };
    }
    const igStory = extractInstagramStoryId(pageUrl);
    if (igStory) {
      return {
        site: 'instagram',
        mediaKind: 'story',
        shortcode: null,
        mediaPk: igStory.storyId,
        videoId: igStory.storyId,
        storyId: igStory.storyId,
        authorHint: igStory.username || null,
        cardKey: 'social:ig:story:' + igStory.storyId,
        postKey: 'post:ig:story:' + igStory.storyId
      };
    }
    const fbId = extractFacebookVideoId(pageUrl);
    if (fbId) {
      const isReel = /\/reels?\//i.test(pageUrl);
      return {
        site: 'facebook',
        mediaKind: isReel ? 'reel' : 'video',
        shortcode: null,
        mediaPk: fbId,
        videoId: fbId,
        storyId: null,
        cardKey: 'social:fb:' + fbId,
        postKey: 'post:fb:' + fbId
      };
    }
    const fbStory = extractFacebookStoryId(pageUrl);
    if (fbStory) {
      return {
        site: 'facebook',
        mediaKind: 'story',
        shortcode: null,
        mediaPk: fbStory,
        videoId: fbStory,
        storyId: fbStory,
        cardKey: 'social:fb:story:' + fbStory,
        postKey: 'post:fb:story:' + fbStory
      };
    }
    return null;
  }

  function isGenericSiteIcon(url) {
    if (!url || typeof url !== 'string') return true;
    const clean = url.trim();
    if (!clean) return true;
    if (/^data:image\/svg/i.test(clean)) return true;
    if (GENERIC_ICON_RE.test(clean)) return true;
    return false;
  }

  /** v2.5 — a raw media URL is never a title ("Instagram_mx7rf6f3 [path:https://…/AQOU….mp4]"). */
  function stripRawUrlFromTitle(title) {
    if (!title || typeof title !== 'string') return '';
    return title
      .replace(/\s*\[(?:path|vid|asset|dash|grp|media|iso):[^\]]*\]\s*/gi, ' ')
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(/\b[\w-]{2,}\.(?:fna|xx)\.fbcdn\.net\S*/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function stripIdentityBracketSuffix(title) {
    if (!title || typeof title !== 'string') return '';
    return title
      .replace(/\s*\[(?:path|vid|asset|dash|grp|media|iso):[^\]]+\]\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function normalizeSocialMediaUrl(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const unescaped = raw
      .replace(/\\u0026/gi, '&')
      .replace(/\\u003d/gi, '=')
      .replace(/\\\//g, '/')
      .replace(/&amp;/gi, '&')
      .trim();
    if (!/^https?:\/\//i.test(unescaped)) return null;
    try {
      const u = new URL(unescaped);
      u.searchParams.delete('bytestart');
      u.searchParams.delete('byteend');
      u.searchParams.delete('range');
      return u.toString();
    } catch {
      return unescaped;
    }
  }

  /**
   * Decode Meta's `efg` query parameter (base64url JSON) to the media asset id it belongs to.
   * Instagram/Facebook CDN URLs carry `efg.video_id` / `efg.xpv_asset_id`; comparing them is what
   * guarantees a DASH video is only ever paired with the audio of the SAME media (never a
   * neighbouring prefetched reel's audio).
   */
  function efgAssetId(url) {
    if (!url || typeof url !== 'string') return null;
    try {
      const u = new URL(url, 'https://x');
      const raw = u.searchParams.get('efg');
      if (!raw) return null;
      let b64 = raw.replace(/-/g, '+').replace(/_/g, '/');
      while (b64.length % 4) b64 += '=';
      const json = typeof atob === 'function' ? atob(b64) : Buffer.from(b64, 'base64').toString('binary');
      const obj = JSON.parse(json);
      const id = obj && (obj.video_id || obj.xpv_asset_id || obj.asset_id);
      return id ? String(id) : null;
    } catch {
      return null;
    }
  }

  function snapStandardHeight(w, h) {
    const ww = Number(w) || 0;
    const hh = Number(h) || 0;
    if (!ww && !hh) return 0;
    const shortEdge = (ww > 0 && hh > 0) ? Math.min(ww, hh) : Math.max(ww, hh);
    if (shortEdge < 140) return 0;
    const standards = [2160, 1440, 1080, 720, 540, 480, 360, 240];
    for (const s of standards) {
      if (Math.abs(shortEdge - s) <= 44) return s;
    }
    return shortEdge;
  }

  function heightLabel(h, fallbackQuality) {
    if (h >= 2160) return '2160p 4K';
    if (h >= 1440) return '1440p 2K';
    if (h >= 1080) return '1080p Full HD';
    if (h >= 720) return '720p HD';
    if (h > 0) return `${h}p`;
    if (fallbackQuality === 'HD') return 'HD (Orijinal)';
    if (fallbackQuality === 'SD') return 'SD (Standart)';
    return 'Orijinal Kalite';
  }

  /**
   * Build clean, YouTube-style deduplicated variants[] from structured DASH + progressive streams.
   * Every DASH video track is automatically paired with the highest-bitrate DASH audio track;
   * progressive MP4 tracks (video_versions / browser_native_hd_url / progressive_urls) carry built-in audio.
   */
  function buildSocialVariants(opts) {
    const o = opts || {};
    const dashVideos = Array.isArray(o.dashVideos) ? o.dashVideos : [];
    const dashAudios = Array.isArray(o.dashAudios) ? o.dashAudios : (o.dashAudio ? [o.dashAudio] : []);
    const progressiveVideos = Array.isArray(o.progressiveVideos) ? o.progressiveVideos : [];
    const videoId = o.videoId || null;

    // Pick DASH audio tracks (highest bandwidth/bitrate), keeping their asset identity so that a
    // video representation is only ever paired with the audio of the SAME media.
    const validAudios = dashAudios
      .map((a) => {
        const u = normalizeSocialMediaUrl(typeof a === 'string' ? a : (a && a.url));
        return u ? { url: u, bandwidth: Number((a && (a.bandwidth || a.bitrate)) || 0), assetId: efgAssetId(u) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.bandwidth - a.bandwidth);
    const pickAudioFor = (videoUrl) => {
      const vid = efgAssetId(videoUrl) || (videoId ? String(videoId) : null);
      if (vid) {
        const exact = validAudios.find((a) => a.assetId && String(a.assetId) === vid);
        if (exact) return exact.url;
      }
      const neutral = validAudios.find((a) => !a.assetId);
      if (neutral) return neutral.url;
      return validAudios.length === 1 ? validAudios[0].url : null;
    };
    const bestAudioUrl = validAudios[0] ? validAudios[0].url : null;

    const rawEntries = [];
    const seenUrls = new Set();

    // 1. Progressive MP4s (native audio+video in one file — ultra reliable!)
    for (const pv of progressiveVideos) {
      const url = normalizeSocialMediaUrl(pv && pv.url);
      if (!url || seenUrls.has(url)) continue;
      seenUrls.add(url);
      // (URL dedupe below prefers the DASH representation when both describe the same file)
      const q = String((pv && pv.quality) || '').toUpperCase();
      let h = snapStandardHeight(pv.width, pv.height);
      if (!h && pv.height) h = Number(pv.height) || 0;
      if (!h && q === 'HD') h = 720;
      if (!h && q === 'SD') h = 480;
      const baseLbl = heightLabel(h, q);
      rawEntries.push({
        id: `prog:${h || q || rawEntries.length}`,
        kind: 'video',
        url,
        container: 'mp4',
        height: h,
        width: Number(pv.width) || 0,
        resolution: h ? `${h}p` : (q || null),
        bitrate: Number(pv.bandwidth || pv.bitrate) || (q === 'HD' ? 2500000 : 1000000),
        codecs: pv.codecs || 'avc1',
        streamRole: 'progressive',
        videoId,
        pairedAudioUrl: null,
        hasPairedAudio: false,
        hasAudio: true,
        label: `${baseLbl} · Video (Sesli)`
      });
    }

    // 2. DASH video tracks paired with best DASH audio
    for (const dv of dashVideos) {
      const url = normalizeSocialMediaUrl(dv && dv.url);
      if (!url) continue;
      let h = snapStandardHeight(dv.width, dv.height);
      if (!h && dv.qualityLabel) {
        const m = String(dv.qualityLabel).match(/(\d{3,4})p/i);
        if (m) h = parseInt(m[1], 10);
      }
      if (!h && dv.height) h = Number(dv.height) || 0;
      const baseLbl = heightLabel(h, '');
      const videoAudioUrl = pickAudioFor(url);
      const hasAudio = Boolean(videoAudioUrl);
      const codecStr = String(dv.codecs || '').toLowerCase();
      // Prefer H.264 (avc1) over VP9/AV1 at equal height for universal player compatibility
      const codecBonus = codecStr.startsWith('avc') ? 2 : (codecStr.startsWith('vp9') ? 1 : 0);
      rawEntries.push({
        id: `dash:${h || rawEntries.length}:${codecStr || 'mp4'}`,
        kind: 'video',
        url,
        container: 'mp4',
        height: h,
        width: Number(dv.width) || 0,
        resolution: h ? `${h}p` : null,
        bitrate: Number(dv.bandwidth || dv.bitrate) || 0,
        codecs: dv.codecs || '',
        codecBonus,
        streamRole: 'video_only',
        videoId,
        pairedAudioUrl: videoAudioUrl,
        hasPairedAudio: hasAudio,
        hasAudio,
        label: hasAudio ? `${baseLbl} · Video (Sesli)` : baseLbl
      });
    }

    // URL-level dedupe: when a DASH representation and a progressive MP4 point at the SAME file,
    // keep the DASH entry (it can be paired with the audio track -> guaranteed sound).
    const byUrl = new Map();
    for (const e of rawEntries) {
      const prev = byUrl.get(e.url);
      if (!prev) { byUrl.set(e.url, e); continue; }
      const prevScore = (prev.hasPairedAudio ? 2 : 0) + (prev.streamRole === 'video_only' ? 1 : 0);
      const nextScore = (e.hasPairedAudio ? 2 : 0) + (e.streamRole === 'video_only' ? 1 : 0);
      if (nextScore > prevScore) byUrl.set(e.url, e);
    }
    const uniqueEntries = Array.from(byUrl.values());
    rawEntries.length = 0;
    for (const e of uniqueEntries) rawEntries.push(e);

    // Sort: audio-bearing first -> highest height -> GUARANTEED audio (DASH + paired audio track)
    // -> progressive MP4 -> H.264 preference -> highest bitrate. A DASH representation paired with a
    // real audio track is preferred over a progressive URL at the same height because the mux path
    // always yields a file with sound, which is what the user actually asked for.
    rawEntries.sort((a, b) => {
      const aAud = a.hasAudio ? 1 : 0;
      const bAud = b.hasAudio ? 1 : 0;
      if (bAud !== aAud) return bAud - aAud;
      if ((b.height || 0) !== (a.height || 0)) return (b.height || 0) - (a.height || 0);
      const aPair = a.hasPairedAudio ? 1 : 0;
      const bPair = b.hasPairedAudio ? 1 : 0;
      if (bPair !== aPair) return bPair - aPair;
      const aProg = a.streamRole === 'progressive' ? 1 : 0;
      const bProg = b.streamRole === 'progressive' ? 1 : 0;
      if (bProg !== aProg) return bProg - aProg;
      if ((b.codecBonus || 0) !== (a.codecBonus || 0)) return (b.codecBonus || 0) - (a.codecBonus || 0);
      if ((b.height || 0) !== (a.height || 0)) return (b.height || 0) - (a.height || 0);
      return (b.bitrate || 0) - (a.bitrate || 0);
    });

    // Deduplicate identical-height variants cleanly (keep the best ranked one per resolution)
    const deduped = [];
    const seenHeight = new Set();
    for (const v of rawEntries) {
      const hKey = v.height > 0 ? String(v.height) : v.label;
      if (seenHeight.has(hKey)) continue;
      seenHeight.add(hKey);
      deduped.push(v);
    }

    return {
      variants: deduped,
      bestAudioUrl
    };
  }

  function formatCleanSocialTitle(opts) {
    const o = opts || {};
    const site = o.site || '';
    const author = o.author ? String(o.author).replace(/^@+/, '').replace(/\s+/g, ' ').trim() : '';
    const rawCaption = o.caption ? stripIdentityBracketSuffix(String(o.caption)) : '';
    const rawTitle = o.title ? stripIdentityBracketSuffix(String(o.title)) : '';
    const shortcode = o.shortcode ? String(o.shortcode).trim() : '';
    const videoId = o.videoId ? String(o.videoId).trim() : '';

    const isGenericLabel = (s) => {
      if (!s) return true;
      if (/^(instagram|facebook|reels?|watch|video|media|untitled|facebook video|instagram reel|instagram video)$/i.test(s)) return true;
      if (/^(Instagram|Facebook)\s+(Video|Reel)\s*·\s*[A-Za-z0-9_-]+$/i.test(s)) return true;
      if (/^(Instagram|Facebook)_[A-Za-z0-9_-]{4,16}$/i.test(s)) return true;
      if (/^\(\d+\)\s*(Facebook|Instagram)\s*$/i.test(s)) return true;
      if (/^AQ[A-Za-z0-9_-]{12,}/i.test(s)) return true;
      if (MV.isHashFilename && MV.isHashFilename(s)) return true;
      return false;
    };

    const captionClean = !isGenericLabel(rawCaption) ? rawCaption.slice(0, 90) : '';
    const titleClean = !isGenericLabel(rawTitle) ? rawTitle.slice(0, 90) : '';

    if (author && captionClean) {
      if (captionClean.toLowerCase().startsWith(author.toLowerCase())) return captionClean.slice(0, 100);
      const prefix = site === 'instagram' ? `@${author}` : author;
      return `${prefix} · ${captionClean}`.slice(0, 100);
    }
    if (captionClean) return captionClean;
    if (author && titleClean && !titleClean.toLowerCase().includes(author.toLowerCase())) {
      const prefix = site === 'instagram' ? `@${author}` : author;
      return `${prefix} · ${titleClean}`.slice(0, 100);
    }
    if (titleClean) return titleClean;
    if (author) {
      const prefix = site === 'instagram' ? `@${author}` : author;
      const label = site === 'facebook' ? 'Facebook Reel' : 'Instagram Reel';
      return `${prefix} · ${label}`;
    }
    if (site === 'instagram') {
      return shortcode ? `Instagram Reel · ${shortcode}` : 'Instagram Video';
    }
    if (site === 'facebook') {
      return videoId ? `Facebook Reel · ${videoId}` : 'Facebook Video';
    }
    return titleClean || 'Medya';
  }

  MV.social = {
    isInstagramUrl,
    isFacebookUrl,
    isSocialSiteUrl,
    shortcodeToPk,
    pkToShortcode,
    extractInstagramShortcode,
    extractInstagramStoryId,
    extractFacebookVideoId,
    extractFacebookStoryId,
    extractActivePageMediaId,
    isGenericSiteIcon,
    stripRawUrlFromTitle,
    stripIdentityBracketSuffix,
    normalizeSocialMediaUrl,
    snapStandardHeight,
    buildSocialVariants,
    efgAssetId,
    formatCleanSocialTitle
  };
})(typeof self !== 'undefined' ? self : this);
