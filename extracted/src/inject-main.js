/* inject-main.js — MAIN-world hook (fetch, XHR, YouTube live playerResponse/PO-token/InnerTube,
 * Instagram Reels/Posts, Facebook Watch/Reels, X/Twitter variants, TikTok, Bilibili, MSE & EME).
 * Communicates with content.js (ISOLATED world) via the unified `__mv_pro__` postMessage protocol. */
(function () {
  if (window.__mvMainHooked) return;
  window.__mvMainHooked = true;

  const sent = new Map();
  /* v2.8 — sayfa JSON'unda bir medya URL'si bulunduğunda, onu taşıyan nesnelerin (gönderi, öğe, medya)
   * kimlik alanları. Oynayan öğenin poster/bağlantı kimliğiyle eşleşerek "hangi kart oynuyor"u belirler. */
  const jsonOwnerStack = [];
  const OWNER_ID_KEYS = /^(id|id_str|rest_id|item_id|media_id|media_key|video_id|vid|pk|aweme_id|post_id|clip_id|uuid|guid)$/i;
  function ownerIdsOfNode(node) {
    const out = [];
    try {
      for (const k of Object.keys(node)) {
        if (!OWNER_ID_KEYS.test(k)) continue;
        const v = node[k];
        if ((typeof v === 'string' || typeof v === 'number') && /^[\w:-]{6,64}$/.test(String(v))) out.push(String(v));
        if (out.length >= 4) break;
      }
    } catch {}
    return out;
  }
  const state = {
    poToken: null,
    visitorData: null,
    playerResponses: new Map(), // videoId -> playerResponse JSON
    signedUrls: {},             // itag -> exact signed googlevideo URL the player requested
    mseRecorders: new Map(),    // id -> { mime, chunks:[], bytes:0, url }
    drmKeys: new Set()
  };

  /** `&#039;` / `&amp;` — page titles and player titles reach us HTML-escaped (sometimes twice). */
  function decodeEntities(text) {
    const el = document.createElement('textarea');
    let t = String(text == null ? '' : text);
    for (let pass = 0; pass < 3; pass += 1) {
      el.innerHTML = t;
      const next = el.value;
      if (next === t) break;
      t = next;
    }
    return t;
  }

  /**
   * v2.3.0 — tube players publish their quality table as PAGE GLOBALS (pornhub `flashvars_…`,
   * xhamster `window.initials`, xvideos `html5player.setVideo*`), which an isolated content script
   * cannot see. The reading itself is done by the ONE engine (`src/extractors/tube.js`), which also
   * runs in the service worker — this hook only bridges it here, so the rules never drift apart.
   */
  function readTubeSources() {
    if (!MV.tube || !MV.tube.readPageSources) return { ok: false, error: 'tube engine missing', streams: [] };
    try {
      const res = MV.tube.readPageSources();
      if (res && res.title) res.title = decodeEntities(res.title);
      res.docTitle = decodeEntities(document.title);
      return res;
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err).slice(0, 200), streams: [] };
    }
  }

  function post(kind, extra) {
    try {
      window.postMessage(Object.assign({ __mv_pro__: 1, dir: 'to-cs', kind }, extra || {}), '*');
    } catch {}
  }

  function cleanSocialUrl(u) {
    try {
      const parsed = new URL(u, location.href);
      if (/cdninstagram\.com$|fbcdn\.net$/i.test(parsed.hostname)) {
        parsed.searchParams.delete('bytestart');
        parsed.searchParams.delete('byteend');
      }
      return parsed.href;
    } catch {
      return u;
    }
  }

  /**
   * CDN video/asset identity of a social stream URL.
   * Priority: efg.video_id > efg.xpv_asset_id > efg.asset_id > efg.media_id > CDN numeric path fallback.
   */
  function socialAssetIdOf(u) {
    try {
      const parsed = new URL(u, location.href);
      const h = parsed.hostname.toLowerCase();
      const efg = parsed.searchParams.get('efg');
      if (efg) {
        const b64 = decodeURIComponent(efg).replace(/-/g, '+').replace(/_/g, '/');
        const obj = JSON.parse(atob(b64 + '==='.slice((b64.length + 3) % 4)));
        if (obj && typeof obj === 'object') {
          for (const key of ['video_id', 'xpv_asset_id', 'asset_id', 'media_id']) {
            const v = obj[key];
            if (v !== undefined && v !== null && String(v).trim() !== '') {
              return 'vid:' + String(v).trim();
            }
          }
        }
      }
      if (h.endsWith('cdninstagram.com') || h.endsWith('fbcdn.net')) {
        const m = parsed.pathname.match(/\/(\d{8,})_\d+_[a-z]{1,2}\.(?:mp4|m4a|m4s)/i) || parsed.pathname.match(/\/(\d{10,})[\/_\-]/);
        if (m) return 'path:' + m[1];
      }
      if (h.endsWith('twimg.com')) {
        const tm = parsed.pathname.match(/\/(?:ext_tw_video|amplify_video|tweet_video)\/(\d+)\//);
        if (tm) return 'asset:tw' + tm[1];
      }
    } catch {}
    return null;
  }

  function extractVideoIdOf(u) {
    const id = socialAssetIdOf(u);
    return id && id.startsWith('vid:') ? id.slice(4) : null;
  }

  // In-page social reel/post metadata registry (exact IG/FB sibling of YouTube's state.playerResponses)
  const socialMetaByAsset = new Map();     // 'vid:...' -> { shortcode, videoId, author, title, thumbnailCandidates }
  const socialMetaByShortcode = new Map(); // shortcode -> { streamId, videoId, author, title, thumbnailCandidates }

  function currentPageSocialIdentity() {
    try {
      const h = location.hostname.toLowerCase();
      const p = location.pathname;
      if (h === 'instagram.com' || h.endsWith('.instagram.com')) {
        const m = p.match(/\/(?:reels?|p|tv)\/([A-Za-z0-9_-]{5,32})(?:\/|$)/i);
        return m ? { site: 'instagram', shortcode: m[1], videoId: null } : { site: 'instagram', shortcode: null, videoId: null };
      }
      if (h === 'facebook.com' || h.endsWith('.facebook.com') || h === 'fb.watch') {
        const v = new URLSearchParams(location.search).get('v');
        if (v && /^\d{5,}$/.test(v)) return { site: 'facebook', shortcode: null, videoId: v };
        const m = p.match(/\/(?:reels?|videos?|watch)\/(\d{5,})(?:\/|$)/i);
        return m ? { site: 'facebook', shortcode: null, videoId: m[1] } : { site: 'facebook', shortcode: null, videoId: null };
      }
    } catch {}
    return null;
  }

  function registerSocialMeta(assetIds, info) {
    if (!info) return;
    for (const rawId of (assetIds || [])) {
      if (!rawId) continue;
      const key = String(rawId);
      const prev = socialMetaByAsset.get(key) || {};
      const merged = Object.assign({}, prev, info, {
        thumbnailCandidates: (info.thumbnailCandidates && info.thumbnailCandidates.length) ? info.thumbnailCandidates : prev.thumbnailCandidates
      });
      socialMetaByAsset.set(key, merged);
      if (merged.shortcode) socialMetaByShortcode.set(merged.shortcode, Object.assign({ streamId: key }, merged));
    }
    if (info.shortcode && (!assetIds || !assetIds.length)) {
      const prev = socialMetaByShortcode.get(info.shortcode) || {};
      socialMetaByShortcode.set(info.shortcode, Object.assign({}, prev, info));
    }
  }

  /* ---- v5 silent social catalog (IG/FB) ------------------------------------------------------
   * Everything the page itself already downloaded lands here (GraphQL/Relay JSON, /api/ responses,
   * <script type="application/json">). It is a LOOKUP TABLE, never a card source: the background
   * asks for exactly one media identity (the watched reel/post/video) and gets back its full
   * quality ladder. This is the IG/FB equivalent of YouTube's `playerResponse.streamingData`.
   * ------------------------------------------------------------------------------------------ */
  const SOCIAL_B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  // MAIN world has no access to the isolated-world MV namespace, so the exact BigInt Base64URL
  // conversions are duplicated here (JS Number would corrupt 19-digit media PKs).
  function socialShortcodeToPk(shortcode) {
    if (!shortcode || typeof shortcode !== 'string' || shortcode.length > 20) return null;
    let id = 0n;
    for (let i = 0; i < shortcode.length; i++) {
      const v = SOCIAL_B64.indexOf(shortcode[i]);
      if (v < 0) return null;
      id = id * 64n + BigInt(v);
    }
    return id > 0n ? id.toString() : null;
  }
  function socialPkToShortcode(mediaId) {
    const raw = String(mediaId || '').split('_')[0].trim();
    if (!/^\d{5,}$/.test(raw)) return null;
    let n = BigInt(raw);
    let code = '';
    while (n > 0n) {
      code = SOCIAL_B64[Number(n % 64n)] + code;
      n /= 64n;
    }
    return code || null;
  }

  const SOCIAL_CATALOG = new Map(); // 'ig:<pk|code>' / 'fb:<id>' -> { node, meta, at }
  const SOCIAL_CATALOG_MAX = 120;
  let SOCIAL_AUDIO_COOKIE = null;   // newest audio-only CDN URL (paired to the watched media by cookie)

  function socialCatalogKey(site, id) {
    if (!id) return null;
    const clean = String(id).split('_')[0].trim();
    if (!clean) return null;
    return (site === 'facebook' ? 'fb:' : 'ig:') + clean;
  }

  /** Does this media node carry an explicit id that CONTRADICTS the catalog key it was found under? */
  function socialNodeContradictsId(node, key) {
    try {
      if (!node || typeof node !== 'object' || !key) return false;
      const want = String(key).slice(3).split('_')[0];
      if (!want) return false;
      // Only `video_id` is unambiguous; `pk`/`id` can be a post/story container that legitimately
      // holds several videos, so they are never treated as a contradiction.
      const own = node.video_id != null ? String(node.video_id).split('_')[0] : null;
      if (!own) return false;                       // no explicit media id -> cannot contradict
      return own !== want;
    } catch {
      return false;
    }
  }

  function registerSocialCatalog(site, id, node, meta) {
    try {
      if (!node || typeof node !== 'object') return;
      const keys = new Set();
      for (const cand of [id, meta && meta.mediaPk, meta && meta.videoId, meta && meta.shortcode, node.pk, node.id, node.code, node.shortcode, node.video_id]) {
        const k = socialCatalogKey(site, cand);
        if (k) keys.add(k);
      }
      // Instagram shortcode <-> pk equivalence lets a /reel/<code> URL find a pk-keyed object.
      if (site === 'instagram') {
        for (const cand of Array.from(keys)) {
          const raw = cand.slice(3);
          const pk = /^\d{5,}$/.test(raw) ? raw : socialShortcodeToPk(raw);
          const code = /^\d{5,}$/.test(raw) ? socialPkToShortcode(raw) : raw;
          if (pk) keys.add('ig:' + pk);
          if (code) keys.add('ig:' + code);
        }
      }
      for (const k of keys) {
        const prev = SOCIAL_CATALOG.get(k) || {};
        // v5.3: never let a node overwrite a key it does not belong to (this is how a prefetched
        // neighbour used to win the lookup and become the downloaded file).
        if (socialNodeContradictsId(node, k)) continue;
        if (prev.node && !socialNodeContradictsId(prev.node, k) && socialNodeContradictsId(node, k)) continue;
        SOCIAL_CATALOG.set(k, {
          node,
          meta: Object.assign({}, prev.meta || {}, meta || {}),
          site,
          at: Date.now()
        });
      }
      if (SOCIAL_CATALOG.size > SOCIAL_CATALOG_MAX) {
        const oldest = SOCIAL_CATALOG.keys().next().value;
        SOCIAL_CATALOG.delete(oldest);
      }
    } catch {}
  }

  function lookupSocialCatalog(site, ids) {
    const list = [];
    for (const id of (ids || [])) {
      const k = socialCatalogKey(site, id);
      if (!k) continue;
      const hit = SOCIAL_CATALOG.get(k);
      // v5.3: defence in depth — a key must never resolve to a node that provably belongs to a
      // different media (Facebook stores many videos under one page id).
      if (hit && hit.node && !socialNodeContradictsId(hit.node, k) && !list.some((x) => x.node === hit.node)) list.push(hit);
      if (site === 'instagram') {
        const raw = k.slice(3);
        const alt = /^\d{5,}$/.test(raw) ? socialPkToShortcode(raw) : socialShortcodeToPk(raw);
        if (alt) {
          const h2 = SOCIAL_CATALOG.get('ig:' + alt);
          if (h2 && h2.node && !list.some((x) => x.node === h2.node)) list.push(h2);
        }
      }
    }
    return list;
  }

  /** Extract the quality ladder (DASH reps + progressive MP4s + audio) out of one catalog node. */
  function socialNodeVariants(node, opts) {
    const o = opts || {};
    const out = { videos: [], audios: [], progressive: [], author: null, caption: null, poster: null, videoId: null, shortcode: null };
    if (!node || typeof node !== 'object') return out;
    const isFB = Boolean(node.browser_native_hd_url || node.progressive_urls || node.playable_url || node.playable_url_quality_hd || node.dash_manifest || node.dash_manifest_xml_string);
    const isIG = Boolean(Array.isArray(node.video_versions) || typeof node.video_dash_manifest === 'string');

    out.shortcode = (typeof node.code === 'string' && node.code) || (typeof node.shortcode === 'string' && node.shortcode) || null;
    out.videoId = String(node.video_id || node.pk || node.id || '').split('_')[0] || null;
    out.author = (node.user && (node.user.username || node.user.full_name))
      || (node.owner && (node.owner.name || node.owner.username))
      || (node.actors && node.actors[0] && node.actors[0].name)
      || (node.video_owner && (node.video_owner.name || node.video_owner.username))
      || null;
    const rawCaption = (node.caption && typeof node.caption.text === 'string' && node.caption.text)
      || (node.title && typeof node.title.text === 'string' && node.title.text)
      || (typeof node.message === 'string' && node.message)
      || (node.savable_description && typeof node.savable_description.text === 'string' && node.savable_description.text)
      || null;
    out.caption = rawCaption ? String(rawCaption).replace(/\s+/g, ' ').trim().slice(0, 120) : null;

    // Posters (highest resolution candidate first)
    const posters = [];
    const iv2 = node.image_versions2 && Array.isArray(node.image_versions2.candidates)
      ? node.image_versions2.candidates.slice().sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)))
      : [];
    const prefT = node.preferred_thumbnail && node.preferred_thumbnail.image && node.preferred_thumbnail.image.uri;
    for (const u of [node.video_cover_image_url, iv2[0] && iv2[0].url, prefT, node.thumbnail_src, node.display_url, node.picture && node.picture.uri]) {
      if (typeof u === 'string' && /^https?:\/\//i.test(u) && !posters.includes(u)) posters.push(u);
    }
    out.poster = posters[0] || null;

    // 1. DASH manifests (IG `video_dash_manifest`, FB `dash_manifests[]` / `dash_manifest_xml_string`)
    const dashXmls = [];
    if (typeof node.video_dash_manifest === 'string') dashXmls.push(node.video_dash_manifest);
    if (typeof node.dash_manifest_xml_string === 'string') dashXmls.push(node.dash_manifest_xml_string);
    if (typeof node.dash_manifest === 'string') dashXmls.push(node.dash_manifest);
    const vdr = node.videoDeliveryResponseFragment && node.videoDeliveryResponseFragment.videoDeliveryResponseResult;
    if (vdr && Array.isArray(vdr.dash_manifests)) {
      for (const m of vdr.dash_manifests) if (m && typeof m.manifest_xml === 'string') dashXmls.push(m.manifest_xml);
    }
    for (const xml of dashXmls) {
      if (!xml || xml.indexOf('MPD') < 0) continue;
      const parsed = parseDashRepresentations(xml);
      for (const r of (parsed.reps || [])) {
        if (!r.url) continue;
        const isAudio = r.mime.indexOf('audio/') === 0 || (/mp4a|opus|vorbis/.test(r.codecs) && !r.h);
        if (isAudio) out.audios.push({ url: r.url, bandwidth: r.bw || 0 });
        else out.videos.push({ url: r.url, width: r.w || 0, height: r.h || 0, bandwidth: r.bw || 0, codecs: r.codecs || '' });
      }
    }

    // 2. Progressive MP4s with built-in audio
    const pushProg = (u, width, height, quality, bandwidth) => {
      if (typeof u !== 'string' || !/^https?:\/\//i.test(u)) return;
      if (out.progressive.some((p) => p.url === u)) return;
      out.progressive.push({ url: u, width: width || 0, height: height || 0, quality: quality || null, bandwidth: bandwidth || 0 });
    };
    if (Array.isArray(node.video_versions)) {
      for (const v of node.video_versions) if (v && v.url) pushProg(v.url, v.width, v.height, null, v.bandwidth || v.bitrate);
    }
    if (vdr && Array.isArray(vdr.progressive_urls)) {
      for (const p of vdr.progressive_urls) {
        const q = (p && p.metadata && p.metadata.quality) || null;
        pushProg(p && p.progressive_url, 0, q === 'HD' ? 720 : (q === 'SD' ? 480 : 0), q, 0);
      }
    }
    pushProg(node.browser_native_hd_url || node.playable_url_quality_hd || node.hd_src, 0, 720, 'HD', 0);
    pushProg(node.browser_native_sd_url || node.playable_url || node.sd_src, 0, 480, 'SD', 0);
    const legacy = vdr && vdr.videoDeliveryLegacyFields;
    if (legacy) {
      pushProg(legacy.browser_native_hd_url || legacy.playable_url_quality_hd, 0, 720, 'HD', 0);
      pushProg(legacy.browser_native_sd_url || legacy.playable_url, 0, 480, 'SD', 0);
      if (typeof legacy.dash_manifest === 'string' || typeof legacy.dash_manifest_xml_string === 'string') {
        const xml = legacy.dash_manifest || legacy.dash_manifest_xml_string;
        if (xml && xml.indexOf('MPD') >= 0) {
          const parsed = parseDashRepresentations(xml);
          for (const r of (parsed.reps || [])) {
            if (!r.url) continue;
            const isAudio = r.mime.indexOf('audio/') === 0 || (/mp4a|opus|vorbis/.test(r.codecs) && !r.h);
            if (isAudio) out.audios.push({ url: r.url, bandwidth: r.bw || 0 });
            else out.videos.push({ url: r.url, width: r.w || 0, height: r.h || 0, bandwidth: r.bw || 0, codecs: r.codecs || '' });
          }
        }
      }
    }
    if (!out.videos.length && !out.progressive.length && Array.isArray(node.playback_video_versions)) {
      for (const v of node.playback_video_versions) if (v && v.url) pushProg(v.url, v.width, v.height, null, 0);
    }
    return out;
  }

  /** Newest audio-only CDN URL seen for this page (IG/FB serve DASH audio as its own request). */
  function rememberSocialAudio(url) {
    if (!url || typeof url !== 'string') return;
    if (!/\.(m4a|mp4)(\?|#|$)/i.test(url) && !/[?&]efg=/i.test(url)) return;
    const aid = socialAssetIdOf(url);
    if (!aid) return;
    SOCIAL_AUDIO_COOKIE = { url: cleanSocialUrl(url), at: Date.now() };
  }

  async function fetchSocialJson(path, opts) {
    const o = opts || {};
    const headers = Object.assign({
      'X-IG-App-ID': '936619743392459',
      'X-Requested-With': 'XMLHttpRequest',
      'X-ASBD-ID': '129477',
      'Accept': '*/*'
    }, o.headers || {});
    try {
      const res = await origFetch(new URL(path, location.origin).toString(), {
        method: o.method || 'GET',
        headers,
        credentials: 'include',
        body: o.body || undefined
      });
      if (!res || !res.ok) return null;
      const txt = await res.text();
      if (!txt) return null;
      const cleaned = txt.replace(/^\s*for\s*\(\s*;\s*;\s*\)\s*;\s*/, '');
      try { return JSON.parse(cleaned); } catch {
        for (const line of cleaned.split('\n')) {
          const t = line.trim();
          if (!t || (t[0] !== '{' && t[0] !== '[')) continue;
          try { return JSON.parse(t); } catch {}
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  function igDtsg() {
    try {
      for (const k of Object.keys(window)) {
        if (/^DTSG/i.test(k)) {
          const v = window[k];
          if (v && typeof v === 'object' && typeof v.value === 'string') return v.value;
          if (typeof v === 'string' && v.length > 8) return v;
        }
      }
    } catch {}
    try {
      const m = document.documentElement.innerHTML.match(/"dtsg":\{"value":"([^"]+)"/);
      if (m) return m[1];
    } catch {}
    return null;
  }

  /** Instagram: live same-origin `/api/v1/media/<pk>/info/` (exact 2025–2026 method). */
  async function fetchInstagramMedia(pk, shortcode) {
    const ids = [];
    if (pk && /^\d{5,}$/.test(String(pk))) ids.push(String(pk));
    if (shortcode) {
      const conv = socialShortcodeToPk(shortcode);
      if (conv) ids.push(conv);
    }
    for (const id of ids) {
      const json = await fetchSocialJson(`/api/v1/media/${id}/info/`);
      const item = json && json.items && json.items[0];
      if (item && (item.video_versions || item.video_dash_manifest || item.image_versions2)) return item;
    }
    return null;
  }

  /** Facebook: fetch the media page HTML and parse its embedded JSON (exact 2025–2026 method). */
  async function fetchFacebookMedia(videoId, pathHint) {
    const targets = [];
    if (pathHint && /^\//.test(pathHint)) targets.push(pathHint);
    if (videoId) {
      targets.push(`/reel/${videoId}/`);
      targets.push(`/watch/?v=${videoId}`);
      targets.push(`/videos/${videoId}/`);
    }
    for (const path of targets) {
      let txt = '';
      try {
        const res = await origFetch(new URL(path, location.origin).toString(), { method: 'GET', credentials: 'include' });
        if (!res || !res.ok) continue;
        txt = await res.text();
      } catch { continue; }
      if (!txt || txt.length > 9_000_000) continue;
      const found = [];
      const scriptRe = /<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;
      let sm;
      while ((sm = scriptRe.exec(txt)) !== null) {
        const raw = sm[1];
        if (!raw || raw.length < 60) continue;
        if (!/browser_native_hd_url|playable_url|dash_manifest|progressive_urls|videoDeliveryResponse/i.test(raw)) continue;
        try {
          const obj = JSON.parse(raw);
          const node = findSocialMediaNode(obj, videoId);
          if (node) found.push(node);
        } catch {}
      }
      if (found.length) return found[0];
      // Fallback: escaped DASH XML directly in HTML
      const dashRe = /"((?:[^"\\]|\\.)*<MPD[\s\S]*?<\/MPD>(?:[^"\\]|\\.)*)"/i;
      const dm = txt.match(dashRe);
      if (dm) {
        const xml = decodeJsonStringEscape(dm[1]);
        if (xml && xml.indexOf('<MPD') >= 0) return { dash_manifest_xml_string: xml, video_id: videoId };
      }
    }
    return null;
  }

  /** Depth-limited search for the media object of a specific FB video id (or the first one). */
  /**
   * v5.3 — "card shows A, download is B" root cause: when the requested video id was absent this
   * walker returned the FIRST media node it met, i.e. a PREFETCHED NEIGHBOUR from the same page.
   * The card then described the watched media while its URL pointed at another video. A specific
   * request must now resolve to that exact media or to nothing at all.
   */
  function findSocialMediaNode(root, videoId) {
    const seen = new WeakSet();
    let fallback = null;
    let mediaNodes = 0;
    const wanted = videoId ? String(videoId).split('_')[0] : null;
    const walk = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > 16 || seen.has(node)) return null;
      seen.add(node);
      if (Array.isArray(node)) {
        for (let i = 0; i < Math.min(node.length, 40); i++) {
          const r = walk(node[i], depth + 1);
          if (r) return r;
        }
        return null;
      }
      const looksMedia = node.browser_native_hd_url || node.playable_url || node.playable_url_quality_hd
        || (node.videoDeliveryResponseFragment && node.videoDeliveryResponseFragment.videoDeliveryResponseResult)
        || (Array.isArray(node.progressive_urls) && node.progressive_urls.length)
        || typeof node.dash_manifest_xml_string === 'string';
      if (looksMedia) {
        mediaNodes += 1;
        const ids = [node.video_id, node.pk, node.id, node.videoId].filter((x) => x != null).map((x) => String(x).split('_')[0]);
        if (wanted && ids.indexOf(wanted) >= 0) return node;
        // Only keep an id-less fallback: a node that explicitly belongs to ANOTHER media id must
        // never be handed back as if it were the watched one.
        if (!fallback && (ids.length === 0 || !wanted)) fallback = node;
      }
      for (const k of Object.keys(node)) {
        const child = node[k];
        if (!child || typeof child !== 'object') continue;
        const r = walk(child, depth + 1);
        if (r) return r;
      }
      return null;
    };
    const hit = walk(root, 0);
    if (hit) return hit;
    if (!wanted) return fallback;
    // Exactly one media node on the page -> unambiguous even without an id. Several nodes with no
    // id match means the watched one is NOT in this payload: returning any of them would swap the
    // user's video for a neighbour.
    return mediaNodes === 1 ? fallback : null;
  }

  function emitUrl(url, meta) {
    if (!url || typeof url !== 'string') return;
    if (url.startsWith('blob:') || url.startsWith('data:')) return;
    let abs = url;
    try { abs = cleanSocialUrl(new URL(url, location.href).href); } catch { return; }
    // Skip raw media segments (.m4s, .ts, byte-sliced googlevideo videoplayback)
    if (/\.(m4s|ts|cmfv|cmfa)(\?|#|$)/i.test(abs)) return;
    if (/googlevideo\.com\/videoplayback\?(?=.*(&|\?)(range|rn|sq)=)/i.test(abs)) return;
    if (/video\.twimg\.com\/.+\/(aud|vid|avc1|hevc|mp4a)\/.+\.(m4s|m3u8)/i.test(abs)) return;
    const dedupKey = abs.split('#')[0];
    // Auto-enrich social network captures from our in-page GraphQL/Fiber metadata registry
    const aid = socialAssetIdOf(abs);
    const regMeta = aid ? socialMetaByAsset.get(aid) : null;
    const enrichedMeta = regMeta
      ? Object.assign({
          shortcode: regMeta.shortcode || undefined,
          author: regMeta.author || undefined,
          videoId: regMeta.videoId || undefined,
          thumbnail: (regMeta.thumbnailCandidates && regMeta.thumbnailCandidates[0]) || undefined,
          thumbnailCandidates: (regMeta.thumbnailCandidates && regMeta.thumbnailCandidates.length) ? regMeta.thumbnailCandidates : undefined,
          title: regMeta.title || undefined
        }, meta || {})
      : (meta || {});
    if (jsonOwnerStack.length && !enrichedMeta.ownerIds) {
      enrichedMeta.ownerIds = Array.from(new Set(jsonOwnerStack.slice(-4).flat())).slice(0, 12);
    }
    // v2.8 — tampon taraması: sayfa içi gezinmeden ÖNCE görülmüş bir akış yeniden bildirilir
    // (sayfa bunu bellekten oynatır, ağa tekrar çıkmaz). Aynı sayfa adresi için bir kez.
    if (enrichedMeta.rescan) {
      const rk = 'rescan|' + location.href + '|' + dedupKey;
      if (sent.has(rk)) return;
      sent.set(rk, 1);
      post('capture', Object.assign({ url: abs, pageUrl: location.href }, enrichedMeta));
      return;
    }
    // Re-emit a previously seen URL when JSON/Fiber parsing adds trustworthy metadata.
    const flags = (enrichedMeta?.title ? 1 : 0) | (enrichedMeta?.pairedAudioUrl ? 2 : 0) | (enrichedMeta?.mediaGroupId ? 4 : 0) | (enrichedMeta?.resolution ? 8 : 0) | (enrichedMeta?.thumbnail || (enrichedMeta?.thumbnailCandidates && enrichedMeta.thumbnailCandidates.length) ? 16 : 0) | (enrichedMeta?.isActiveReel ? 32 : 0) | (enrichedMeta?.ownerIds && enrichedMeta.ownerIds.length ? 64 : 0);
    const oldFlags = sent.get(dedupKey);
    if (oldFlags !== undefined && (flags & ~oldFlags) === 0) return;
    sent.set(dedupKey, (oldFlags || 0) | flags);
    if (sent.size > 1500) {
      const first = sent.values().next().value;
      sent.delete(first);
    }
    post('capture', Object.assign({ url: abs, pageUrl: location.href }, enrichedMeta));
  }

  function extractVideoIdFromUrl(u) {
    try {
      const parsed = new URL(u || location.href, location.href);
      if (parsed.hostname === 'youtu.be') return parsed.pathname.slice(1).split('/')[0] || null;
      const v = parsed.searchParams.get('v');
      if (v && /^[\w-]{11}$/.test(v)) return v;
      const m = parsed.pathname.match(/\/(?:shorts|embed|live|v)\/([\w-]{11})/);
      return m ? m[1] : null;
    } catch {
      return null;
    }
  }

  /**
   * Remember the exact signed googlevideo URL the player itself requested for an itag
   * (carries pot / n / ump / srfvp / c …). Downloads reuse it byte-for-byte -> no HTTP 403.
   */
  function registerSignedUrl(u) {
    if (!u || typeof u !== 'string') return;
    if (!/googlevideo\.com\/videoplayback/i.test(u)) return;
    try {
      const parsed = new URL(u, location.href);
      const itag = parsed.searchParams.get('itag');
      if (!itag) return;
      if (!parsed.searchParams.get('n') && !parsed.searchParams.get('pot')) return;
      const prev = state.signedUrls[itag];
      // Keep the freshest URL of each itag (they expire)
      if (!prev || prev !== u) state.signedUrls[itag] = u;
    } catch {}
  }

  function cachePlayerResponse(pr) {
    if (!pr || typeof pr !== 'object') return;
    const vid = pr.videoDetails && pr.videoDetails.videoId;
    if (vid && pr.streamingData) {
      state.playerResponses.set(vid, pr);
      if (state.playerResponses.size > 12) {
        const oldest = state.playerResponses.keys().next().value;
        state.playerResponses.delete(oldest);
      }
    }
  }

  // ---- 1. Sniff PO-token & visitorData from googlevideo / youtubei traffic ----
  function inspectYoutubeUrl(u) {
    try {
      const parsed = new URL(u, location.href);
      if (/googlevideo\.com$/i.test(parsed.hostname)) {
        const pot = parsed.searchParams.get('pot');
        if (pot && pot !== state.poToken) {
          state.poToken = pot;
          post('youtube_ctx', readYoutubeContext());
        }
      }
    } catch {}
  }

  // ---- 2. Parse inline Instagram / Facebook MPD XML (`video_dash_manifest`) for A/V pairing ----
  // All streams parsed out of ONE manifest share ONE manifest id, and that id is the only key
  // used to pair video + audio. A pre-buffered different video has a different MPD -> different id.
  let dashManifestSeq = 0;

  function unescapeDashXml(xmlStr) {
    return String(xmlStr || '')
      .replace(/\\u003C/gi, '<')
      .replace(/\\u003E/gi, '>')
      .replace(/\\u0026/gi, '&')
      .replace(/\\u002F/gi, '/')
      .replace(/\\\//g, '/')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&');
  }

  /** Extract Representation descriptors (id + BaseURL + mime) from an MPD using a DOM or regex fallback. */
  function parseDashRepresentations(xmlStr) {
    const xml = unescapeDashXml(xmlStr);
    if (!/<MPD[\s>]/i.test(xml)) return { id: null, reps: [] };
    const declaredId = (xml.match(/<MPD[^>]*\bid=["']([^"']+)["']/i) || [])[1] || null;
    const reps = [];
    try {
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      if (doc && !doc.querySelector('parsererror')) {
        for (const r of Array.from(doc.querySelectorAll('Representation'))) {
          const baseEl = r.querySelector('BaseURL');
          if (!baseEl || !baseEl.textContent) continue;
          const parentMime = (r.parentElement && r.parentElement.getAttribute('mimeType')) || '';
          reps.push({
            id: r.getAttribute('id') || null,
            url: cleanSocialUrl(baseEl.textContent.trim()),
            mime: (r.getAttribute('mimeType') || parentMime || '').toLowerCase(),
            codecs: (r.getAttribute('codecs') || '').toLowerCase(),
            bw: parseInt(r.getAttribute('bandwidth') || '0', 10) || 0,
            h: parseInt(r.getAttribute('height') || '0', 10) || 0,
            w: parseInt(r.getAttribute('width') || '0', 10) || 0
          });
        }
      }
    } catch {}
    if (!reps.length) {
      // Regex fallback: escaped/odd MPD payloads (Instagram often omits the XML prologue)
      const repRe = /<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/gi;
      let m;
      while ((m = repRe.exec(xml)) !== null) {
        const attrs = m[1] || '';
        const body = m[2] || '';
        const urlM = body.match(/<BaseURL[^>]*>([\s\S]*?)<\/BaseURL>/i);
        if (!urlM) continue;
        const getA = (n) => (attrs.match(new RegExp(`\\b${n}=["']([^"']+)["']`, 'i')) || [])[1] || null;
        const fbQ = getA('FBQualityLabel') || '';
        const fbQM = fbQ.match(/(\d{3,4})p/i);
        const parsedH = parseInt(getA('height') || '0', 10) || (fbQM ? parseInt(fbQM[1], 10) : 0);
        const parsedW = parseInt(getA('width') || '0', 10) || 0;
        const rawBaseUrl = urlM[1].replace(/&amp;/g, '&').replace(/\\u0026/g, '&').trim();
        reps.push({
          id: getA('id'),
          url: cleanSocialUrl(rawBaseUrl),
          mime: (getA('mimeType') || '').toLowerCase(),
          codecs: (getA('codecs') || '').toLowerCase(),
          bw: parseInt(getA('bandwidth') || '0', 10) || 0,
          h: parsedH,
          w: parsedW
        });
      }
    }
    return { id: declaredId, reps };
  }

  function emitPairedFromDashXml(xmlStr, metaBase) {
    if (!xmlStr || typeof xmlStr !== 'string' || !xmlStr.includes('MPD')) return;
    try {
      const parsed = parseDashRepresentations(xmlStr);
      const reps = parsed.reps || [];
      if (!reps.length) return;
      // Stable manifest id: MPD@id when present, otherwise a hash of the representation id/baseURL set.
      let manifestId = parsed.id;
      if (!manifestId) {
        let h = 0x811c9dc5;
        const seedSrc = reps.map((r) => `${r.id || ''}|${r.url}`).join('§');
        for (let i = 0; i < seedSrc.length; i++) {
          h ^= seedSrc.charCodeAt(i);
          h = (h * 0x01000193) >>> 0;
        }
        manifestId = 'mpd_' + h.toString(36) + '_' + (++dashManifestSeq);
      }
      // Pair ONLY within this manifest: all video representations + best audio carrying the same identity.
      const dashId = 'dash:' + manifestId;
      const videoReps = [];
      let bestAudio = null;
      for (const r of reps) {
        if (!r.url) continue;
        const isAudio = r.mime.startsWith('audio/') || (/mp4a|opus|vorbis/.test(r.codecs) && !r.h);
        if (isAudio) {
          if (!bestAudio || r.bw > bestAudio.bw) bestAudio = r;
        } else if (r.mime.startsWith('video/') || r.h > 0 || r.w > 0) {
          const resH = r.h && r.w ? Math.min(r.h, r.w) : r.h;
          videoReps.push(Object.assign({ resH }, r));
        }
      }
      videoReps.sort((a, b) => ((b.resH || 0) - (a.resH || 0)) || ((b.bw || 0) - (a.bw || 0)));
      if (bestAudio) {
        const aVid = extractVideoIdOf(bestAudio.url) || (metaBase && metaBase.videoId) || null;
        emitUrl(bestAudio.url, Object.assign({}, metaBase, {
          kind: 'audio',
          container: 'm4a',
          streamRole: 'audio',
          videoId: aVid,
          assetId: socialAssetIdOf(bestAudio.url),
          dashId,
          dashManifestId: manifestId,
          bitrate: bestAudio.bw || null,
          source: 'dash-manifest-audio'
        }));
      }
      for (const vRep of videoReps) {
        const vVid = extractVideoIdOf(vRep.url) || (metaBase && metaBase.videoId) || null;
        emitUrl(vRep.url, Object.assign({}, metaBase, {
          kind: 'video',
          container: 'mp4',
          streamRole: bestAudio ? 'video_only' : 'progressive',
          pairedAudioUrl: bestAudio ? bestAudio.url : null,
          hasPairedAudio: Boolean(bestAudio),
          videoId: vVid,
          assetId: socialAssetIdOf(vRep.url),
          dashId,
          dashManifestId: manifestId,
          resolution: vRep.resH ? `${vRep.resH}p` : null,
          bitrate: vRep.bw || null,
          source: 'dash-manifest-paired'
        }));
      }
    } catch {}
  }

  // ---- 3. Deep JSON walker for YouTube, Instagram, Facebook, X/Twitter, TikTok, Bilibili ----
  function scanSiteJson(data, reqUrl, opts) {
    if (!data || typeof data !== 'object') return;
    try {
      // YouTube InnerTube `/youtubei/v1/player`
      if (/youtubei\/v1\/player/i.test(reqUrl || '') && data.streamingData && data.videoDetails) {
        cachePlayerResponse(data);
        post('youtube_ctx', readYoutubeContext(data.videoDetails.videoId));
        return;
      }

      // v2.9 — her sitede: medya taşıyan JSON sayfa kataloğuna işlenir (kart üretmez).
      if (!(opts && opts.skipCatalog)) harvestPageCatalog(data);

      const host = location.hostname.toLowerCase();
      const isX = /(^|\.)(x|twitter)\.com$/.test(host);
      const isIG = /instagram\.com$/.test(host);
      const isFB = /facebook\.com$|fb\.watch$/.test(host);
      const isTikTok = /tiktok\.com$/.test(host);
      const isBili = /bilibili\.com$/.test(host);

      if (!isX && !isIG && !isFB && !isTikTok && !isBili) return;

      const seen = new WeakSet();
      const walk = (node, depth, ctxTitle) => {
        if (!node || typeof node !== 'object' || depth > 18 || seen.has(node)) return;
        seen.add(node);
        if (Array.isArray(node)) {
          for (let i = 0; i < Math.min(node.length, 60); i++) walk(node[i], depth + 1, ctxTitle);
          return;
        }

        const ownIds = ownerIdsOfNode(node);
        if (ownIds.length) jsonOwnerStack.push(ownIds);
        const localTitle =
          (typeof node.full_text === 'string' && node.full_text) ||
          (node.caption && typeof node.caption.text === 'string' && node.caption.text) ||
          (typeof node.title === 'string' && node.title) ||
          (typeof node.desc === 'string' && node.desc) ||
          ctxTitle || null;

        // X / Twitter: pick highest-bitrate progressive MP4 + master HLS m3u8 per media ID
        if (isX && node.video_info && Array.isArray(node.video_info.variants)) {
          const mediaId = String(node.id_str || node.media_key || '');
          const groupId = mediaId ? `tw:${mediaId}` : null;
          let bestMp4 = null;
          let masterHls = null;
          for (const v of node.video_info.variants) {
            if (!v || !v.url) continue;
            if (/mpegurl/i.test(v.content_type || '') || /\.m3u8/i.test(v.url)) {
              masterHls = v.url;
            } else if (/mp4/i.test(v.content_type || '')) {
              const br = v.bitrate || 0;
              if (!bestMp4 || br > (bestMp4.bitrate || 0)) bestMp4 = v;
            }
          }
          const cleanTitle = localTitle ? String(localTitle).replace(/https?:\/\/\S+/g, '').trim().slice(0, 90) : null;
          if (bestMp4) {
            const rm = bestMp4.url.match(/\/(\d+)x(\d+)\//);
            const res = rm ? `${Math.min(+rm[1], +rm[2])}p` : null;
            emitUrl(bestMp4.url, {
              kind: 'video',
              container: 'mp4',
              streamRole: 'progressive',
              resolution: res,
              bitrate: bestMp4.bitrate || null,
              mediaGroupId: groupId,
              title: cleanTitle,
              source: 'x-graphql'
            });
          } else if (masterHls) {
            emitUrl(masterHls, {
              kind: 'hls',
              container: 'hls',
              mediaGroupId: groupId,
              title: cleanTitle,
              source: 'x-graphql-hls'
            });
          }
        }

        // Instagram Reels / Posts: `video_versions` (full progressive MP4 with audio!) + `video_dash_manifest`
        if (isIG && (Array.isArray(node.video_versions) || typeof node.video_dash_manifest === 'string')) {
          const igCode = (typeof node.code === 'string' && node.code) || (typeof node.shortcode === 'string' && node.shortcode) || null;
          const igPk = String(node.pk || node.id || '').replace(/_.*/, '') || '';
          const igAuthor = (node.user && (node.user.username || node.user.full_name))
            || (node.owner && (node.owner.username || node.owner.full_name))
            || null;
          const rawCaption = (node.caption && typeof node.caption.text === 'string' && node.caption.text)
            || (node.edge_media_to_caption && node.edge_media_to_caption.edges && node.edge_media_to_caption.edges[0] && node.edge_media_to_caption.edges[0].node && node.edge_media_to_caption.edges[0].node.text)
            || localTitle
            || null;
          const cleanCap = rawCaption ? String(rawCaption).replace(/\s+/g, ' ').trim().slice(0, 85) : null;
          const igTitle = igAuthor && cleanCap ? `@${igAuthor} · ${cleanCap}`.slice(0, 96)
            : (cleanCap || (igAuthor ? `@${igAuthor} · Instagram Reel` : null));

          const igThumbs = [];
          const candRaw = node.image_versions2 && Array.isArray(node.image_versions2.candidates)
            ? node.image_versions2.candidates.slice().sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)))
            : [];
          for (const rawT of [node.video_cover_image_url, node.display_url, node.thumbnail_src, candRaw[0] && candRaw[0].url, candRaw[1] && candRaw[1].url]) {
            if (typeof rawT === 'string' && /^https?:\/\//i.test(rawT) && !igThumbs.includes(rawT)) igThumbs.push(rawT);
          }

          const pageId = currentPageSocialIdentity();
          const isActiveReel = Boolean(pageId && pageId.site === 'instagram' && pageId.shortcode && igCode && pageId.shortcode === igCode);
          const discoveredAssets = new Set();
          if (Array.isArray(node.video_versions)) {
            for (const v of node.video_versions) {
              const aid = v && v.url ? socialAssetIdOf(v.url) : null;
              if (aid) discoveredAssets.add(aid);
            }
          }
          if (typeof node.video_dash_manifest === 'string') {
            const urlRe = /<BaseURL[^>]*>([^<]+)<\/BaseURL>/gi;
            let bm;
            while ((bm = urlRe.exec(node.video_dash_manifest))) {
              const bu = bm[1].replace(/&amp;/g, '&').trim();
              const aid = socialAssetIdOf(bu);
              if (aid) discoveredAssets.add(aid);
            }
          }
          const primaryAssetVid = Array.from(discoveredAssets).find((a) => a.startsWith('vid:'));
          const effectiveVid = primaryAssetVid ? primaryAssetVid.slice(4) : (igPk || null);
          registerSocialMeta(Array.from(discoveredAssets), {
            shortcode: igCode,
            videoId: effectiveVid,
            author: igAuthor,
            title: igTitle,
            thumbnailCandidates: igThumbs
          });

          const commonMeta = {
            shortcode: igCode,
            author: igAuthor,
            isActiveReel,
            videoId: effectiveVid,
            mediaGroupId: effectiveVid ? `vid:${effectiveVid}` : (igCode ? `ig:${igCode}` : null),
            thumbnail: igThumbs[0] || null,
            thumbnailCandidates: igThumbs.length ? igThumbs : undefined,
            title: igTitle
          };
          // v5 silent catalog: remember every IG media object the page itself received. The
          // background uses it on demand for the ONE watched card; it never emits cards itself.
          registerSocialCatalog(isIG ? 'instagram' : 'facebook', igCode || igPk, node, {
            shortcode: igCode,
            videoId: effectiveVid,
            mediaPk: igPk || effectiveVid,
            author: igAuthor,
            caption: cleanCap,
            poster: igThumbs[0] || null
          });

          if (Array.isArray(node.video_versions) && node.video_versions.length) {
            const sorted = node.video_versions.slice().sort((a, b) => ((b.height || 0) * (b.width || 0)) - ((a.height || 0) * (a.width || 0)));
            for (const v of sorted) {
              if (!v || !v.url) continue;
              const resH = v.width && v.height ? Math.min(v.width, v.height) : (v.height || null);
              emitUrl(v.url, Object.assign({}, commonMeta, {
                kind: 'video',
                container: 'mp4',
                streamRole: 'progressive',
                resolution: resH ? `${resH}p` : null,
                bitrate: v.bandwidth || v.bitrate || null,
                videoId: extractVideoIdOf(v.url) || effectiveVid,
                assetId: socialAssetIdOf(v.url) || primaryAssetVid || null,
                source: 'ig-video-versions'
              }));
            }
          }
          if (typeof node.video_dash_manifest === 'string') {
            emitPairedFromDashXml(node.video_dash_manifest, commonMeta);
          }
        }

        // Facebook Watch / Reels: HD/SD progressive URLs + inline DASH manifest
        if (isFB && (node.browser_native_hd_url || node.playable_url_quality_hd || node.hd_src || node.browser_native_sd_url || node.playable_url || node.sd_src || node.dash_manifest_xml_string || node.dash_manifest)) {
          const fbId = String(node.video_id || node.id || '').trim();
          const fbAuthor = (node.owner && (node.owner.name || node.owner.username))
            || (node.actors && node.actors[0] && node.actors[0].name)
            || null;
          const fbThumbs = [];
          const prefThumb = node.preferred_thumbnail && node.preferred_thumbnail.image && node.preferred_thumbnail.image.uri;
          const imgUri = node.image && node.image.uri;
          const firstFrame = node.first_frame_thumbnail && (node.first_frame_thumbnail.uri || node.first_frame_thumbnail);
          for (const rawT of [node.thumbnail_src, prefThumb, firstFrame, imgUri, node.poster]) {
            if (typeof rawT === 'string' && /^https?:\/\//i.test(rawT) && !fbThumbs.includes(rawT)) fbThumbs.push(rawT);
          }
          const hdUrl = node.browser_native_hd_url || node.playable_url_quality_hd || node.hd_src_no_ratelimit || node.hd_src;
          const sdUrl = node.browser_native_sd_url || node.playable_url || node.sd_src_no_ratelimit || node.sd_src;
          const cleanCap = localTitle ? String(localTitle).replace(/\s+/g, ' ').trim().slice(0, 85) : null;
          const fbTitle = fbAuthor && cleanCap ? `@${fbAuthor} · ${cleanCap}`.slice(0, 96)
            : (cleanCap || (fbAuthor ? `${fbAuthor} · Facebook Video` : null));

          const pageId = currentPageSocialIdentity();
          const isActiveReel = Boolean(pageId && pageId.site === 'facebook' && pageId.videoId && fbId && pageId.videoId === fbId);
          const discoveredAssets = new Set();
          for (const u of [hdUrl, sdUrl]) {
            const aid = typeof u === 'string' ? socialAssetIdOf(u) : null;
            if (aid) discoveredAssets.add(aid);
          }
          const dashXml = node.dash_manifest_xml_string || node.dash_manifest;
          if (typeof dashXml === 'string' && dashXml.includes('<MPD')) {
            const urlRe = /<BaseURL[^>]*>([^<]+)<\/BaseURL>/gi;
            let bm;
            while ((bm = urlRe.exec(dashXml))) {
              const aid = socialAssetIdOf(bm[1].replace(/&amp;/g, '&').trim());
              if (aid) discoveredAssets.add(aid);
            }
          }
          const primaryAssetVid = Array.from(discoveredAssets).find((a) => a.startsWith('vid:'));
          const effectiveVid = primaryAssetVid ? primaryAssetVid.slice(4) : (fbId || null);
          registerSocialMeta(Array.from(discoveredAssets), {
            shortcode: fbId || null,
            videoId: effectiveVid,
            author: fbAuthor,
            title: fbTitle,
            thumbnailCandidates: fbThumbs
          });

          const commonFbMeta = {
            shortcode: fbId || null,
            author: fbAuthor,
            isActiveReel,
            videoId: effectiveVid,
            mediaGroupId: effectiveVid ? `vid:${effectiveVid}` : (fbId ? `fb:${fbId}` : null),
            thumbnail: fbThumbs[0] || null,
            thumbnailCandidates: fbThumbs.length ? fbThumbs : undefined,
            title: fbTitle
          };
          registerSocialCatalog('facebook', fbId, node, {
            shortcode: null,
            videoId: effectiveVid,
            mediaPk: fbId,
            author: fbAuthor,
            caption: cleanCap,
            poster: fbThumbs[0] || null
          });

          for (const entry of [
            typeof hdUrl === 'string' && hdUrl.startsWith('http') ? { u: hdUrl, res: '720p' } : null,
            typeof sdUrl === 'string' && sdUrl.startsWith('http') && sdUrl !== hdUrl ? { u: sdUrl, res: '480p' } : null
          ]) {
            if (!entry) continue;
            emitUrl(entry.u, Object.assign({}, commonFbMeta, {
              kind: 'video',
              container: 'mp4',
              streamRole: 'progressive',
              resolution: entry.res,
              videoId: extractVideoIdOf(entry.u) || effectiveVid,
              assetId: socialAssetIdOf(entry.u) || primaryAssetVid || null,
              source: 'fb-graphql'
            }));
          }
          if (typeof dashXml === 'string' && dashXml.includes('<MPD')) {
            emitPairedFromDashXml(dashXml, commonFbMeta);
          }
        }

        // TikTok playAddr
        if (isTikTok && node.video && (node.video.playAddr || node.video.downloadAddr)) {
          const addr = node.video.playAddr || node.video.downloadAddr;
          const u = typeof addr === 'string' ? addr : (addr.UrlList && addr.UrlList[0]);
          if (u) emitUrl(u, { kind: 'video', container: 'mp4', streamRole: 'progressive', title: localTitle, source: 'tiktok-json' });
        }

        // Bilibili dash video + audio
        if (isBili && node.dash && Array.isArray(node.dash.video)) {
          const v = node.dash.video[0];
          const a = Array.isArray(node.dash.audio) && node.dash.audio[0];
          const vUrl = v && (v.baseUrl || v.base_url);
          const aUrl = a && (a.baseUrl || a.base_url);
          if (vUrl) {
            emitUrl(vUrl, {
              kind: 'video',
              container: 'mp4',
              streamRole: aUrl ? 'video_only' : 'progressive',
              pairedAudioUrl: aUrl || null,
              hasPairedAudio: Boolean(aUrl),
              resolution: v.height ? `${v.height}p` : null,
              source: 'bilibili-dash'
            });
          }
        }

        for (const k of Object.keys(node)) {
          walk(node[k], depth + 1, localTitle);
        }
        if (ownIds.length) jsonOwnerStack.pop();
      };
      jsonOwnerStack.length = 0;
      walk(data, 0, null);
    } catch {}
    jsonOwnerStack.length = 0;
  }

  /* ---- 3b. v2.9 SAYFA KATALOĞU (genel, siteye özgü kural yok) ----------------------------------
   * Sayfa, oynattığı her medyanın kimliğini, açıklamasını, yazarını ve kapağını kendi JSON'unda taşır
   * (arama sonuçları, akış listeleri, gönderi detayı, sunucu tarafı başlangıç verisi). Ağdan yakalanan
   * akış adresinin YOLU bu JSON'da geçiyorsa o akış o öğeye aittir. Bu bölüm kart ÜRETMEZ; yalnızca
   * "akış yolu → {kimlikler, başlık, yazar, kapak}" kataloğunu arka plana bildirir. Arka plan bununla
   *   - kartlara doğru adı ve kapağı verir (sayfa başlığı / oynayan karenin görüntüsü yerine),
   *   - oynayan öğenin kimliğini (sayfa adresi / gönderi bağlantısı) doğru akışla eşleştirir. */
  const CAT_STRONG_KEY_RE = /^(play_?addr|download_?addr|video_?url|playable_url\w*|browser_native_\w*_url|hd_src|sd_src|content_?url|hls_?url|dash_?url|mp4_?url|stream_?url|video_?src)$/i;
  const CAT_LIST_KEY_RE = /^url_?list$/i;
  const CAT_TEXT_KEYS = ['full_text', 'desc', 'caption', 'title', 'headline', 'text', 'description', 'name'];
  const CAT_AUTHOR_BOX_RE = /^(author|user|owner|uploader|channel|creator|core|user_results|result|legacy|profile|publisher)$/i;
  const CAT_AUTHOR_KEYS = ['uniqueId', 'unique_id', 'username', 'screen_name', 'handle', 'nickname', 'full_name', 'name'];
  const CAT_COVER_KEYS = ['cover', 'originCover', 'origin_cover', 'poster', 'poster_url', 'posterUrl', 'thumbnail', 'thumbnailUrl', 'thumbnail_url',
    'thumbnail_src', 'preview_image_url', 'previewImageUrl', 'media_url_https', 'display_url', 'image_url', 'imageUrl', 'first_frame', 'still'];
  const CATALOG_HINT_RE = /\.m3u8|\.mpd|\.mp4|\.webm|mime_type=video|playAddr|play_addr|video_url|contentUrl|playable_url|video_info/i;
  function catLooksMediaUrl(u) {
    try {
      const x = new URL(u);
      if (/\.(jpe?g|png|webp|gif|avif|svg|ico|css|js|mp3|m4a|aac|ogg|opus|wav|flac|vtt|srt)$/i.test(x.pathname)) return false;
      return /\.(mp4|m4v|webm|mov|m3u8|mpd)$/i.test(x.pathname) || /(^|&)mime_?type=video/i.test(x.search.slice(1)) || /(^|&)mime=video/i.test(x.search.slice(1));
    } catch { return false; }
  }
  function catIsHttp(v) { return typeof v === 'string' && v.length < 4096 && /^https?:\/\//i.test(v); }
  function catCleanText(v) {
    if (v && typeof v === 'object' && typeof v.text === 'string') v = v.text;
    if (typeof v !== 'string') return '';
    return v.replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  }
  function catImageOf(v) {
    if (catIsHttp(v)) return v;
    if (v && typeof v === 'object') {
      const l = v.url_list || v.UrlList || v.urlList;
      if (Array.isArray(l) && catIsHttp(l[0])) return l[0];
      if (catIsHttp(v.url)) return v.url;
      if (catIsHttp(v.uri)) return v.uri;
    }
    return null;
  }
  function catAuthorOf(obj, depth) {
    if (!obj || typeof obj !== 'object' || depth > 5) return null;
    for (const k of Object.keys(obj)) {
      if (!CAT_AUTHOR_BOX_RE.test(k)) continue;
      const box = obj[k];
      if (typeof box === 'string' && k === 'author' && box.length <= 80) return box;
      if (!box || typeof box !== 'object' || Array.isArray(box)) continue;
      for (const ak of CAT_AUTHOR_KEYS) {
        const v = box[ak];
        if (typeof v === 'string' && v.trim() && v.length <= 80) return v.trim();
      }
      const deeper = catAuthorOf(box, depth + 1);
      if (deeper) return deeper;
    }
    return null;
  }
  /** JSON ağacından "medya akışı → sahibi" kataloğu (kart üretmez). */
  // v3.0 hız: aynı JSON'un alt nesneleri (gönderi içindeki medya düğümü) ayrıca taranırken ağaç bir kez
  // daha yürünmüyor — üst ağaç yürünürken her düğüm zaten kendi tam bağlamıyla işlendi.
  const catalogWalked = new WeakSet();
  function harvestPageCatalog(root) {
    if (!root || typeof root !== 'object' || catalogWalked.has(root)) return;
    const entries = new Map(); // owner object -> entry
    const stack = [];          // [{ node, key }]
    let visits = 0;
    const seen = catalogWalked;
    const addUrl = (url) => {
      // Sahip: medyaya en yakın, kimliği VE metni olan üst nesne (yoksa kimliği olan ilk nesne).
      let owner = null; let firstWithId = null; let firstWithText = null;
      const ids = [];
      for (let i = stack.length - 1, n = 0; i >= 0 && n < 9; i--, n++) {
        const o = stack[i].node;
        if (Array.isArray(o)) continue;
        const oid = ownerIdsOfNode(o);
        for (const id of oid) if (!ids.includes(id)) ids.push(id);
        const hasText = CAT_TEXT_KEYS.some((k) => catCleanText(o[k]));
        if (oid.length && firstWithId == null) firstWithId = i;
        if (hasText && firstWithText == null) firstWithText = i;
        if (oid.length && hasText) { owner = i; break; }
      }
      const idx = owner != null ? owner : (firstWithId != null ? firstWithId : firstWithText);
      if (idx == null) return;
      const ownerNode = stack[idx].node;
      let e = entries.get(ownerNode);
      if (!e) {
        // Metin ve yazar sahibin kendisinde ya da YAKIN atasındadır (gönderi → medya listesi → medya).
        // Kalabalık bir listeyi (sayfadaki öğe listesi) aşan ata artık bu öğenin değildir.
        const near = [];
        for (let i = idx, n = 0; i >= 0 && n < 7; i--, n++) {
          const o = stack[i].node;
          if (Array.isArray(o)) { if (i !== idx && o.length > 4) break; continue; }
          near.push(o);
        }
        let title = '';
        for (const o of near) {
          for (const k of CAT_TEXT_KEYS) { title = catCleanText(o[k]); if (title) break; }
          if (title) break;
        }
        let author = null;
        for (const o of near) { author = catAuthorOf(o, 0); if (author) break; }
        e = { ids: [], title, author: author ? String(author).slice(0, 80) : null, cover: null, urls: [] };
        entries.set(ownerNode, e);
      }
      for (const id of ids) if (!e.ids.includes(id) && e.ids.length < 8) e.ids.push(id);
      if (!e.cover) {
        for (let i = stack.length - 1; i >= idx && !e.cover; i--) {
          const o = stack[i].node;
          if (Array.isArray(o)) continue;
          for (const ck of CAT_COVER_KEYS) { const img = catImageOf(o[ck]); if (img && !catLooksMediaUrl(img)) { e.cover = img; break; } }
        }
      }
      if (!e.urls.includes(url) && e.urls.length < 16) e.urls.push(url);
    };
    const walk = (node, key, depth) => {
      if (visits++ > 80000 || depth > 24) return;
      if (typeof node === 'string') {
        if (!catIsHttp(node)) return;
        const parentKey = stack.length > 1 ? stack[stack.length - 2].key : '';
        const strong = CAT_STRONG_KEY_RE.test(key || '') || (CAT_LIST_KEY_RE.test(key || '') && /addr|play|video|stream/i.test(parentKey || ''));
        if (catLooksMediaUrl(node) || (strong && !/\.(jpe?g|png|webp|gif|avif)(\?|$)/i.test(node))) addUrl(node);
        return;
      }
      if (!node || typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);
      stack.push({ node, key });
      if (Array.isArray(node)) {
        for (let i = 0; i < Math.min(node.length, 250); i++) walk(node[i], key, depth + 1);
      } else {
        for (const k of Object.keys(node)) walk(node[k], k, depth + 1);
      }
      stack.pop();
    };
    try { walk(root, '', 0); } catch {}
    const out = [];
    for (const e of entries.values()) {
      if (!e.urls.length || (!e.ids.length && !e.title)) continue;
      out.push(e);
      if (out.length >= 150) break;
    }
    if (out.length) post('catalog', { entries: out, pageUrl: location.href });
  }
  /* Sunucu tarafı başlangıç verisi (<script type="application/json">, ld+json, __NEXT_DATA__ …): sayfa
   * ilk açıldığında oynayan öğenin bilgisi ağ isteğiyle DEĞİL bu betikle gelir. Her adres için bir kez. */
  const catScriptSeen = new Set();
  function scanEmbeddedCatalogScripts() {
    try {
      const scripts = document.querySelectorAll('script[type="application/json"],script[type="application/ld+json"],script#__NEXT_DATA__');
      for (const sc of scripts) {
        const txt = sc.textContent || '';
        if (txt.length < 40 || txt.length > 5_000_000 || !CATALOG_HINT_RE.test(txt)) continue;
        const sig = location.href + '|' + txt.length + '|' + txt.slice(0, 64);
        if (catScriptSeen.has(sig)) continue;
        catScriptSeen.add(sig);
        try { harvestPageCatalog(JSON.parse(txt)); } catch {}
      }
    } catch {}
  }

  function scanEmbeddedRelayScripts() {
    const host = location.hostname.toLowerCase();
    if (!/instagram\.com$|facebook\.com$|fb\.watch$/i.test(host)) return;
    try {
      const scripts = document.querySelectorAll('script[type="application/json"]');
      for (const s of scripts) {
        const txt = s.textContent || '';
        if (txt.length < 40 || txt.length > 4_000_000) continue;
        if (!/video_versions|video_dash_manifest|playable_url|browser_native_hd_url|dash_manifest/i.test(txt)) continue;
        try { scanSiteJson(JSON.parse(txt), location.href); } catch {}
      }
    } catch {}
  }

  // ---- 4. Patch window.fetch ----
  const KNOWN_JSON_URL_RE = /youtubei\/v1\/player|TweetDetail|TweetResultByRestId|UserTweets|HomeTimeline|SearchTimeline|Bookmarks|graphql|api\/v1\/|clips|item_list|playurl/i;
  // v3.0 hız: metninde hiçbir medya adresi/anahtarı geçmeyen yanıt için katalog ağacı yürünmez.
  const CAT_TEXT_GATE_RE = /\.m3u8|\.mpd|\.mp4|\.m4v|\.webm|\.mov|mime_?type=video|mime=video|play_?addr|download_?addr|video_?url|playable_url|browser_native|hd_src|sd_src|content_?url|hls_?url|dash_?url|mp4_?url|stream_?url|video_?src|url_?list/i;
  const MEDIA_JSON_HINT_RE = /\.m3u8|\.mpd|\.mp4|\.webm|mime_type=video|playAddr|play_addr|video_url|contentUrl|video_versions|video_info|dash_manifest|playable_url/i;
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = async function (...args) {
      let reqUrl = '';
      let reqBody = null;
      try {
        const input = args[0];
        reqUrl = typeof input === 'string' ? input : (input && input.url) || '';
        if (args[1] && typeof args[1].body === 'string') reqBody = args[1].body;
      } catch {}
      if (reqUrl) { inspectYoutubeUrl(reqUrl); registerSignedUrl(reqUrl); }
      if (reqBody && /youtubei\/v1\/player/i.test(reqUrl)) {
        try {
          const parsedBody = JSON.parse(reqBody);
          const pot = parsedBody?.serviceIntegrityDimensions?.poToken;
          if (pot && pot !== state.poToken) state.poToken = pot;
        } catch {}
      }
      const res = await origFetch.apply(this, args);
      try {
        const ct = (res.headers && res.headers.get('content-type')) || '';
        const finalUrl = res.url || reqUrl;
        if (finalUrl) registerSignedUrl(finalUrl);
        if (/mpegurl|dash\+xml/i.test(ct) || /\.(m3u8|mpd)(\?|#|$)/i.test(finalUrl)) {
          emitUrl(finalUrl, { contentType: ct, source: 'fetch' });
        } else if ((/^(video|audio)\//i.test(ct) || /[?&]efg=/i.test(finalUrl)) && !/googlevideo\.com\/videoplayback/i.test(finalUrl)) {
          emitUrl(finalUrl, { contentType: ct, source: 'fetch-media' });
        } else if (/json|javascript|text\/plain/i.test(ct) && (KNOWN_JSON_URL_RE.test(finalUrl) || /json/i.test(ct))) {
          res.clone().text().then((txt) => {
            if (!txt || txt.length > 6_000_000) return;
            // v2.8 — adres listesi yerine İÇERİK ipucu: medya URL'si taşımayan JSON taranmaz.
            if (!KNOWN_JSON_URL_RE.test(finalUrl) && !MEDIA_JSON_HINT_RE.test(txt)) return;
            const cleaned = txt.replace(/^\s*for\s*\(\s*;\s*;\s*\)\s*;\s*/, '');
            const scanOpts = { skipCatalog: !CAT_TEXT_GATE_RE.test(txt) };
            try {
              scanSiteJson(JSON.parse(cleaned), finalUrl, scanOpts);
            } catch {
              // Facebook/Instagram GraphQL frequently streams NDJSON (one JSON object per line)
              for (const line of cleaned.split('\n')) {
                const t = line.trim();
                if (!t || (t[0] !== '{' && t[0] !== '[')) continue;
                try { scanSiteJson(JSON.parse(t), finalUrl, scanOpts); } catch {}
              }
            }
          }).catch(() => {});
        }
      } catch {}
      return res;
    };
  }

  // ---- 5. Patch XMLHttpRequest ----
  const XProto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  if (XProto) {
    const origOpen = XProto.open;
    const origSend = XProto.send;
    XProto.open = function (method, url, ...rest) {
      try { this.__mvUrl = typeof url === 'string' ? url : String(url || ''); } catch {}
      return origOpen.call(this, method, url, ...rest);
    };
    XProto.send = function (...args) {
      try {
        if (this.__mvUrl) inspectYoutubeUrl(this.__mvUrl);
        this.addEventListener('load', function () {
          try {
            const finalUrl = this.responseURL || this.__mvUrl || '';
            if (finalUrl) registerSignedUrl(finalUrl);
            const ct = this.getResponseHeader('content-type') || '';
            if (/mpegurl|dash\+xml/i.test(ct) || /\.(m3u8|mpd)(\?|#|$)/i.test(finalUrl)) {
              emitUrl(finalUrl, { contentType: ct, source: 'xhr' });
            } else if (/json/i.test(ct) && (!this.responseType || this.responseType === 'text' || this.responseType === 'json')) {
              const known = KNOWN_JSON_URL_RE.test(finalUrl);
              const txt = this.responseType === 'json' ? '' : String(this.responseText || '');
              if (known || (txt && txt.length <= 6_000_000 && MEDIA_JSON_HINT_RE.test(txt))) {
                const obj = this.responseType === 'json' ? this.response : JSON.parse(txt);
                scanSiteJson(obj, finalUrl, { skipCatalog: Boolean(txt) && !CAT_TEXT_GATE_RE.test(txt) });
              }
            }
          } catch {}
        }, { once: true });
      } catch {}
      return origSend.apply(this, args);
    };
  }

  // ---- 5c. v2.8 Kaynak-zamanlama tamponu (Resource Timing) ----
  // Tek sayfa uygulamaları (SPA) gezinmede belgeyi yenilemez; oynatıcı daha önce indirdiği akışı
  // BELLEKTEN oynatır ve ağa tekrar çıkmaz. Sekme kayıtları gezinmede temizlendiği için o video ancak
  // sayfa yenilenince görünüyordu. Tarayıcının kendi tamponu ise belge boyunca kalır: bir video oynamaya
  // başladığında tampondaki akış listeleri (m3u8/mpd) yeniden bildirilir. Siteye özgü kural yoktur.
  try { if (performance && performance.setResourceTimingBufferSize) performance.setResourceTimingBufferSize(3000); } catch {}
  function idTokensIn(values) {
    const out = new Set();
    const nowS = Date.now() / 1000;
    for (const raw of values) {
      if (!raw) continue;
      for (const r of String(raw).match(/\d{8,24}/g) || []) {
        const n = Number(r);
        if (r.length === 10 && Math.abs(n - nowS) < 94608000) continue;
        if (r.length === 13 && Math.abs(n / 1000 - nowS) < 94608000) continue;
        out.add(r);
      }
    }
    return out;
  }
  let rescanTimer = null;
  function rescanResourceBuffer(el) {
    let entries = [];
    try { entries = performance.getEntriesByType('resource') || []; } catch { return; }
    const manifests = entries.filter((e) => e && typeof e.name === 'string' && /^https?:/i.test(e.name) && /\.(m3u8|mpd)(\?|#|$)/i.test(e.name));
    if (!manifests.length) return;
    let anchor = null;
    try {
      let node = el;
      for (let i = 0; i < 12 && node && node !== document.body && !anchor; i++) {
        anchor = node.querySelector && node.querySelector('a[href*="/status/"],a[href*="/video/"],a[href*="/videos/"],a[href*="/watch"]');
        node = node.parentElement;
      }
    } catch {}
    const tokens = idTokensIn([el && el.getAttribute && el.getAttribute('poster'), anchor && anchor.getAttribute('href'),
      el && el.getAttribute && el.getAttribute('data-id'), location.pathname]);
    let picked = tokens.size
      ? manifests.filter((e) => { for (const t of tokens) if (e.name.includes(t)) return true; return false; })
      : [];
    // Kimlik yoksa: oynatıcının en son istediği akış listesi.
    if (!picked.length) picked = [manifests[manifests.length - 1]];
    for (const e of picked.slice(-4)) {
      emitUrl(e.name, { source: 'resource-timing', rescan: true, contentType: /\.mpd/i.test(e.name) ? 'application/dash+xml' : 'application/vnd.apple.mpegurl' });
    }
  }
  try {
    document.addEventListener('playing', (ev) => {
      const el = ev && ev.target;
      if (!el || el.tagName !== 'VIDEO') return;
      clearTimeout(rescanTimer);
      rescanTimer = setTimeout(() => { rescanResourceBuffer(el); scanEmbeddedCatalogScripts(); }, 350);
    }, true);
  } catch {}

  // ---- 6. Patch MediaSource / SourceBuffer for live MSE buffer capture ----
  const MS = window.MediaSource;
  if (MS && MS.prototype && typeof MS.prototype.addSourceBuffer === 'function') {
    const origAddSB = MS.prototype.addSourceBuffer;
    const urlsBySource = new WeakMap();
    const originalCreateObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = function(object) { const url=originalCreateObjectURL(object); if (object instanceof MS) urlsBySource.set(object,url); return url; };
    function mseVideo(ms) { const url=urlsBySource.get(ms); if (!url) return null; return Array.from(document.querySelectorAll('video,audio')).find(el => el.src === url || el.currentSrc === url) || null; }
    let seq = 0;
    MS.prototype.addSourceBuffer = function (mime) {
      const sb = origAddSB.call(this, mime);
      const recId = 'mse_' + (++seq);
      const MAX_MSE_BYTES = 160 * 1024 * 1024;
      // Bind this buffer to the <video> element that owns this MediaSource, so its bytes always
      // land on the card of the video that is actually playing them.
      const mediaSource = this;
      const ownerVideo = mseVideo(this) || findVideoForMediaSource(this);
      const ownerInfo = ownerVideo ? describeVideoElement(ownerVideo, -1) : null;
      const rec = {
        id: recId,
        mime: String(mime || ''),
        chunks: [],
        bytes: 0,
        capped: false,
        pageUrl: location.href,
        streamId: ownerInfo ? ownerInfo.streamId : null,
        postKey: ownerInfo ? ownerInfo.postKey : null,
        sourceUrl: ownerInfo ? ownerInfo.src : null
      };
      state.mseRecorders.set(recId, rec);
      if (state.mseRecorders.size > 6) {
        const oldest = state.mseRecorders.keys().next().value;
        state.mseRecorders.delete(oldest);
      }
      const origAppend = sb.appendBuffer;
      sb.appendBuffer = function (buf) {
        try {
          if (!rec.capped && buf) {
            const view = buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            if (rec.bytes + view.byteLength <= MAX_MSE_BYTES) {
              rec.chunks.push(view.slice());
              rec.bytes += view.byteLength;
              if (rec.chunks.length === 1 || rec.chunks.length % 25 === 0) {
                const currentOwner = mseVideo(mediaSource) || ownerVideo;
                const owner = currentOwner ? describeVideoElement(currentOwner, -1) : null;
                if (owner) {
                  rec.streamId = owner.streamId || rec.streamId;
                  rec.postKey = owner.postKey || rec.postKey;
                  rec.sourceUrl = owner.src || rec.sourceUrl;
                }
                post('mse_status', {
                  tracks: summarizeMseTracks(),
                  session: rec.id,
                  streamId: rec.streamId,
                  postKey: rec.postKey,
                  sourceUrl: rec.sourceUrl,
                  pageUrl: location.href
                });
              }
            } else {
              rec.capped = true;
            }
          }
        } catch {}
        return origAppend.call(this, buf);
      };
      return sb;
    };
  }


  // ---- 5b. "Şu An Oynatılan": inspect <video> elements (MAIN world sees paused/currentTime/area) ----
  function isElementVisible(el, rect) {
    if (!el || !rect || rect.width < 80 || rect.height < 60) return false;
    try {
      const cs = getComputedStyle(el);
      if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    } catch { return false; }
    const vh = window.innerHeight || 0;
    const vw = window.innerWidth || 0;
    // Must overlap the viewport at all (ignore fully scrolled-out pre-buffered players)
    if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= vh || rect.left >= vw) return false;
    return true;
  }

  function visibleArea(rect) {
    const vh = window.innerHeight || 0;
    const vw = window.innerWidth || 0;
    const w = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0));
    const h = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
    return w * h;
  }

  function findPostAnchor(el) {
    // Walk up to the nearest post/reel container holding a permalink (Instagram/Facebook/X)
    let node = el;
    for (let i = 0; i < 12 && node && node !== document.body; i++) {
      const a = node.querySelector && node.querySelector('a[href*="/reel/"],a[href*="/reels/"],a[href*="/p/"],a[href*="/tv/"],a[href*="/videos/"],a[href*="/watch?v="],a[href*="/status/"],a[href*="/video/"]');
      if (a) return a.getAttribute('href');
      node = node.parentElement;
    }
    return null;
  }

  function postKeyFromHref(href) {
    if (!href) return null;
    try {
      const u = new URL(href, location.href);
      const h = u.hostname.toLowerCase();
      if (h.endsWith('instagram.com')) {
        const m = u.pathname.match(/\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/i);
        if (m) return `post:ig:${m[1]}`;
      }
      if (h.endsWith('facebook.com') || h.endsWith('fb.watch')) {
        const v = u.searchParams.get('v');
        if (v) return `post:fb:${v}`;
        const m = u.pathname.match(/\/(?:reel|reels|videos|watch)\/([A-Za-z0-9_-]+)/i);
        if (m) return `post:fb:${m[1]}`;
      }
      if (h === 'x.com' || h.endsWith('.x.com') || h.endsWith('twitter.com')) {
        const m = u.pathname.match(/\/status\/(\d+)/i);
        if (m) return `post:tw:${m[1]}`;
      }
      if (h.endsWith('tiktok.com')) {
        const m = u.pathname.match(/\/video\/(\d+)/i);
        if (m) return `post:tt:${m[1]}`;
      }
    } catch {}
    return null;
  }

  /**
   * Instagram / Facebook React Fiber Inspector (exact IG/FB equivalent of YouTube's `#movie_player.getPlayerResponse()`).
   * Walks up the React fiber tree of a visible `<video>` element to read the exact media object
   * (`code`/`shortcode`, `pk`/`video_id`, `video_versions`, `video_dash_manifest`, `browser_native_hd_url`,
   * `dash_manifest_xml_string`, `image_versions2`, `preferred_thumbnail`, `user.username`, `caption`)
   * even when `<video src>` is a `blob:` MSE URL!
   */
  function extractSocialFiberFromVideo(videoEl) {
    try {
      const host = location.hostname.toLowerCase();
      const isIG = host === 'instagram.com' || host.endsWith('.instagram.com');
      const isFB = host === 'facebook.com' || host.endsWith('.facebook.com') || host === 'fb.watch';
      if (!isIG && !isFB) return null;

      let fiber = null;
      for (const k of Object.keys(videoEl)) {
        if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) {
          fiber = videoEl[k];
          break;
        }
      }
      if (!fiber) return null;

      const visited = new WeakSet();
      const found = {
        shortcode: null,
        videoId: null,
        streamId: null,
        author: null,
        title: null,
        thumbnailCandidates: [],
        emitted: false
      };

      const inspectObj = (obj, depth) => {
        if (!obj || typeof obj !== 'object' || depth > 5 || visited.has(obj)) return;
        visited.add(obj);
        if (Array.isArray(obj)) {
          for (let i = 0; i < Math.min(obj.length, 6); i++) inspectObj(obj[i], depth + 1);
          return;
        }
        const hasIGMedia = isIG && (Array.isArray(obj.video_versions) || typeof obj.video_dash_manifest === 'string' || (typeof obj.code === 'string' && (obj.pk || obj.media_type === 2)));
        const hasFBMedia = isFB && (obj.browser_native_hd_url || obj.playable_url_quality_hd || obj.browser_native_sd_url || obj.playable_url || obj.dash_manifest_xml_string || obj.dash_manifest || (obj.video_id && (obj.preferred_thumbnail || obj.playable_url)));

        if (hasIGMedia || hasFBMedia) {
          // Run scanSiteJson on this exact active media object so all variants + DASH audio + cover thumbnails emit!
          scanSiteJson(obj, location.href);
          found.emitted = true;

          if (!found.shortcode && typeof obj.code === 'string') found.shortcode = obj.code;
          if (!found.shortcode && typeof obj.shortcode === 'string') found.shortcode = obj.shortcode;
          if (!found.author) {
            found.author = (obj.user && (obj.user.username || obj.user.full_name))
              || (obj.owner && (obj.owner.username || obj.owner.name))
              || (obj.actors && obj.actors[0] && obj.actors[0].name)
              || null;
          }
          if (!found.title) {
            const cap = (obj.caption && typeof obj.caption.text === 'string' && obj.caption.text)
              || (obj.title && typeof obj.title.text === 'string' && obj.title.text)
              || (typeof obj.title === 'string' && obj.title)
              || null;
            if (cap) {
              const clean = cap.replace(/\s+/g, ' ').trim().slice(0, 85);
              found.title = found.author ? `@${found.author} · ${clean}`.slice(0, 96) : clean;
            }
          }
          const cands = [];
          const iv2 = obj.image_versions2 && Array.isArray(obj.image_versions2.candidates)
            ? obj.image_versions2.candidates.slice().sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)))
            : [];
          const prefT = obj.preferred_thumbnail && obj.preferred_thumbnail.image && obj.preferred_thumbnail.image.uri;
          for (const u of [obj.video_cover_image_url, obj.display_url, obj.thumbnail_src, iv2[0] && iv2[0].url, prefT]) {
            if (typeof u === 'string' && /^https?:\/\//i.test(u) && !found.thumbnailCandidates.includes(u)) {
              found.thumbnailCandidates.push(u);
              cands.push(u);
            }
          }
          // Extract canonical assetId (efg.video_id / efg.xpv_asset_id) from any stream URL in this active object
          const urlsToCheck = [];
          if (Array.isArray(obj.video_versions)) {
            for (const v of obj.video_versions) if (v && v.url) urlsToCheck.push(v.url);
          }
          for (const u of [obj.browser_native_hd_url, obj.playable_url_quality_hd, obj.browser_native_sd_url, obj.playable_url]) {
            if (typeof u === 'string') urlsToCheck.push(u);
          }
          const xml = obj.video_dash_manifest || obj.dash_manifest_xml_string || obj.dash_manifest;
          if (typeof xml === 'string' && xml.includes('<BaseURL')) {
            const m = xml.match(/<BaseURL[^>]*>([^<]+)<\/BaseURL>/i);
            if (m) urlsToCheck.push(m[1].replace(/&amp;/g, '&').trim());
          }
          for (const u of urlsToCheck) {
            const sid = socialAssetIdOf(u);
            if (sid && sid.startsWith('vid:')) {
              found.streamId = sid;
              found.videoId = sid.slice(4);
              break;
            }
          }
          if (!found.videoId && (obj.video_id || obj.pk)) {
            found.videoId = String(obj.video_id || obj.pk).replace(/_.*/, '');
            if (!found.streamId && found.videoId) found.streamId = 'vid:' + found.videoId;
          }
          return;
        }

        const keys = ['media', 'item', 'post', 'clip', 'video', 'videoData', 'videoPlayerData', 'node', 'data', 'story', 'feedItem', 'playableMedia', 'originalMedia', 'xdt_shortcode_media', 'mediaInfo', 'implementations'];
        for (const k of keys) {
          if (obj[k] && typeof obj[k] === 'object') inspectObj(obj[k], depth + 1);
        }
      };

      let cur = fiber;
      for (let hop = 0; hop < 35 && cur; hop++, cur = cur.return) {
        if (cur.memoizedProps && typeof cur.memoizedProps === 'object') inspectObj(cur.memoizedProps, 0);
        if (found.streamId && found.shortcode && found.thumbnailCandidates.length) break;
      }

      if (!found.streamId && found.shortcode && socialMetaByShortcode.has(found.shortcode)) {
        const reg = socialMetaByShortcode.get(found.shortcode);
        if (reg.streamId) found.streamId = reg.streamId;
        if (reg.videoId && !found.videoId) found.videoId = reg.videoId;
        if (reg.title && !found.title) found.title = reg.title;
        if (reg.author && !found.author) found.author = reg.author;
        if (reg.thumbnailCandidates && !found.thumbnailCandidates.length) found.thumbnailCandidates = reg.thumbnailCandidates.slice();
      }
      return (found.streamId || found.shortcode || found.videoId || found.emitted) ? found : null;
    } catch {
      return null;
    }
  }

  function describeVideoElement(el, idx) {
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const visible = isElementVisible(el, rect);
    const src = el.currentSrc || el.src || '';
    // v5.1: Facebook rarely puts `data-video-id` on the <video> itself — it lives on an ancestor
    // wrapper (`div[data-video-id]`, `[data-id]`) or in a nearby reel permalink.
    const ancestorVideoId = (() => {
      try {
        const holder = el.closest && (el.closest('[data-video-id]') || el.closest('[data-id]'));
        if (holder && holder.dataset) {
          const raw = holder.dataset.videoId || holder.dataset.id;
          if (raw && /^\d{5,}/.test(String(raw))) return String(raw).split('_')[0];
        }
        const link = findPostAnchor(el);
        if (link) {
          const m = String(link).match(/\/(?:reel|reels|videos|watch)\/(\d{5,})/i) || String(link).match(/[?&]v=(\d{5,})/);
          if (m) return m[1];
        }
      } catch {}
      return null;
    })();
    const dataVid = (el.getAttribute && (el.getAttribute('data-video-id') || el.getAttribute('data-media-id'))) || ancestorVideoId || null;
    let streamId = (src && !/^blob:|^data:/i.test(src) && socialAssetIdOf(src) && socialAssetIdOf(src).startsWith('vid:'))
      ? socialAssetIdOf(src)
      : (dataVid ? 'vid:' + String(dataVid).trim() : (src && !/^blob:|^data:/i.test(src) ? socialAssetIdOf(src) : null));

    // On Instagram/Facebook, extract active reel identity & metadata from React Fiber (just like YouTube's #movie_player!)
    const fiberMeta = (visible && (!streamId || /^blob:/i.test(src))) ? extractSocialFiberFromVideo(el) : null;
    const pageMeta = currentPageSocialIdentity();
    const pageReg = (pageMeta && pageMeta.shortcode && socialMetaByShortcode.get(pageMeta.shortcode)) || null;

    if (!streamId && fiberMeta && fiberMeta.streamId) streamId = fiberMeta.streamId;
    if (!streamId && pageReg && pageReg.streamId) streamId = pageReg.streamId;

    const shortcode = (fiberMeta && fiberMeta.shortcode) || (pageMeta && pageMeta.shortcode) || null;
    const videoId = (streamId && streamId.startsWith('vid:'))
      ? streamId.slice(4)
      : ((fiberMeta && fiberMeta.videoId) || dataVid || (pageMeta && pageMeta.videoId) || (pageReg && pageReg.videoId) || null);

    const hrefPostKey = postKeyFromHref(findPostAnchor(el));
    const postKey = hrefPostKey || (shortcode ? `post:ig:${shortcode}` : null) || (streamId ? `grp:${streamId}` : null);
    const container = el.closest ? (el.closest('[data-e2e="reel"],article,[role="article"]') ? 'post' : 'video') : 'video';
    const fiberPoster = (fiberMeta && fiberMeta.thumbnailCandidates && fiberMeta.thumbnailCandidates[0])
      || (pageReg && pageReg.thumbnailCandidates && pageReg.thumbnailCandidates[0])
      || null;
    return {
      idx,
      visible,
      area: visible ? Math.round(visibleArea(rect)) : 0,
      paused: Boolean(el.paused),
      muted: Boolean(el.muted),
      ended: Boolean(el.ended),
      currentTime: Number(el.currentTime) || 0,
      duration: Number.isFinite(el.duration) ? el.duration : 0,
      videoWidth: el.videoWidth || 0,
      videoHeight: el.videoHeight || 0,
      src: src && !/^blob:|^data:/i.test(src) ? src : null,
      streamId,
      videoId,
      shortcode,
      author: (fiberMeta && fiberMeta.author) || (pageReg && pageReg.author) || null,
      postKey,
      poster: (el.getAttribute ? (el.getAttribute('poster') || null) : null) || fiberPoster,
      thumbnailCandidates: (fiberMeta && fiberMeta.thumbnailCandidates && fiberMeta.thumbnailCandidates.length)
        ? fiberMeta.thumbnailCandidates
        : ((pageReg && pageReg.thumbnailCandidates) || undefined),
      anchor: container,
      title: (fiberMeta && fiberMeta.title) || (pageReg && pageReg.title) || el.getAttribute('title') || el.getAttribute('aria-label') || null
    };
  }

  /** Find the media element that plays a given MediaSource instance. */
  function findVideoForMediaSource(ms) {
    try {
      const media = document.querySelectorAll('video, audio');
      for (const el of media) {
        try {
          if (el.srcObject === ms) return el;
        } catch {}
      }
      // Some players assign via `video.src = URL.createObjectURL(ms)` -> match src URL registry
      for (const el of media) {
        try {
          if (el.__mvMsRef === ms || (el.__mvMseRecId && state.mseRecorders.get(el.__mvMseRecId) && el.__mvMseRecId === ms.__mvRecId)) return el;
        } catch {}
      }
      // No owner evidence: never guess based on the currently playing element.
      return null;
    } catch {
      return null;
    }
  }

  function pickNowPlayingIndex(infos) {
    const list = (infos || []).filter((e) => e && e.visible !== false);
    if (!list.length) return -1;
    const score = (e) => {
      let s = Math.max(0, Number(e.area) || 0);
      if (e.paused === false) s += 1e9;
      if (e.ended) s -= 5e8;
      if (e.muted && e.paused === false) s += 1e6;
      if (e.currentTime > 0) s += 1e5;
      return s;
    };
    let bestIdx = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < infos.length; i++) {
      const e = infos[i];
      if (!e || e.visible === false) continue;
      const s = score(e) + (e.visible ? 1e4 : 0);
      if (s > bestScore) { bestScore = s; bestIdx = i; }
    }
    return bestIdx;
  }

  function readNowPlayingContext() {
    try {
      const list = Array.from(document.querySelectorAll('video'));
      const infos = list.map((el, i) => describeVideoElement(el, i));
      const bestIdx = pickNowPlayingIndex(infos);
      const chosen = bestIdx >= 0 ? infos[bestIdx] : null;
      if (!chosen) return { configured: true, found: false, info: null };
      const reason = (chosen.paused === false && chosen.visible) ? 'playing' : 'largest-visible';
      return {
        configured: true,
        found: true,
        info: Object.assign({}, chosen, { reason, configured: true, pageUrl: location.href })
      };
    } catch {
      return { configured: true, found: false, info: null };
    }
  }

  function summarizeMseTracks() {
    const out = [];
    for (const r of state.mseRecorders.values()) {
      if (r.bytes > 0) out.push({ id: r.id, mime: r.mime, bytes: r.bytes, capped: r.capped });
    }
    return out;
  }

  // ---- 7. Real DRM evidence (EME) ----
  // A successful requestMediaKeySystemAccess() call only proves the BROWSER supports a key system;
  // practically every media site probes Widevine/PlayReady/FairPlay on load (SoundCloud probes all
  // three on /discover). Reporting those probes produced a bogus "DRM korumalı içerik" card and made
  // real downloads unusable. DRM is now reported only when an ENCRYPTED stream is actually seen:
  // a MediaKeys session created with a key system, or an encrypted init segment delivered to MSE.
  const drmEvidence = { keys: new Set(), sessions: 0 };

  function reportRealDrm(keySystem, reason) {
    const ks = String(keySystem || 'Widevine/EME');
    if (drmEvidence.keys.has(ks)) return;
    drmEvidence.keys.add(ks);
    post('drm', { keySystem: ks, reason: reason || 'eme', pageUrl: location.href });
  }

  if (typeof MediaKeys === 'function') {
    const OrigMediaKeys = MediaKeys;
    const PatchedMediaKeys = function (keySystem) {
      const inst = new OrigMediaKeys(keySystem);
      drmEvidence.sessions += 1;
      reportRealDrm(keySystem, 'MediaKeys');
      return inst;
    };
    PatchedMediaKeys.prototype = OrigMediaKeys.prototype;
    try {
      Object.setPrototypeOf(PatchedMediaKeys, OrigMediaKeys);
      window.MediaKeys = PatchedMediaKeys;
    } catch { /* keep the original if the page froze it */ }
  }
  if (typeof MediaSource === 'function' && MediaSource.isTypeSupported) {
    const origIsTypeSupported = MediaSource.isTypeSupported.bind(MediaSource);
    MediaSource.isTypeSupported = function (type) {
      if (typeof type === 'string' && /encrypted|\bcenc\b|\bcbcs\b|\bcks\b|\bcbcs\b/i.test(type)) {
        reportRealDrm('Widevine/EME', 'encrypted-mime');
      }
      return origIsTypeSupported(type);
    };
  }

  // ---- 8. Read live YouTube context INCLUDING active `playerResponse` ----
  function readLivePlayerResponse(targetVideoId) {
    const wantedId = targetVideoId || extractVideoIdFromUrl(location.href);
    try {
      // 1) Active YouTube player API (#movie_player or #shorts-player) — always up to date across SPA navigations!
      for (const id of ['movie_player', 'shorts-player']) {
        const el = document.getElementById(id);
        if (el && typeof el.getPlayerResponse === 'function') {
          const pr = el.getPlayerResponse();
          if (pr && pr.streamingData && (!wantedId || pr?.videoDetails?.videoId === wantedId)) {
            cachePlayerResponse(pr);
            return pr;
          }
        }
      }
      // 2) Cached response intercepted from `/youtubei/v1/player`
      if (wantedId && state.playerResponses.has(wantedId)) {
        return state.playerResponses.get(wantedId);
      }
      // 3) Initial server-rendered `window.ytInitialPlayerResponse`
      const ipr = window.ytInitialPlayerResponse;
      if (ipr && ipr.streamingData && (!wantedId || ipr?.videoDetails?.videoId === wantedId)) {
        cachePlayerResponse(ipr);
        return ipr;
      }
      // 4) ytplayer.config.args.raw_player_response
      const rawPr = window.ytplayer?.config?.args?.raw_player_response;
      if (rawPr && rawPr.streamingData && (!wantedId || rawPr?.videoDetails?.videoId === wantedId)) {
        return rawPr;
      }
    } catch {}
    return null;
  }

  function readYoutubeContext(targetVideoId) {
    try {
      const ytcfg = window.ytcfg;
      const get = ytcfg && typeof ytcfg.get === 'function' ? (k) => ytcfg.get(k) : (k) => (ytcfg && ytcfg.data_ && ytcfg.data_[k]);
      const visitorData = (get && (get('VISITOR_DATA') || (get('INNERTUBE_CONTEXT') && get('INNERTUBE_CONTEXT').client && get('INNERTUBE_CONTEXT').client.visitorData))) || state.visitorData || null;
      const apiKey = (get && get('INNERTUBE_API_KEY')) || null;
      const clientVersion = (get && (get('INNERTUBE_CLIENT_VERSION') || get('INNERTUBE_CONTEXT_CLIENT_VERSION'))) || null;
      const sts = (get && get('STS')) || null;
      const playerJsUrl = (get && (get('PLAYER_JS_URL') || (get('WEB_PLAYER_CONTEXT_CONFIGS') && Object.values(get('WEB_PLAYER_CONTEXT_CONFIGS'))[0]?.jsUrl))) || null;
      const hl = (get && get('HL')) || document.documentElement.lang || 'en';
      const gl = (get && get('GL')) || 'US';
      const loggedIn = Boolean(get && (get('LOGGED_IN') || get('DELEGATED_SESSION_ID') || get('USER_SESSION_ID')));
      const playerResponse = readLivePlayerResponse(targetVideoId);

      return {
        poToken: state.poToken || null,
        visitorData,
        apiKey,
        clientVersion,
        sts,
        playerJsUrl: playerJsUrl ? new URL(playerJsUrl, 'https://www.youtube.com').href : null,
        hl,
        gl,
        loggedIn,
        videoId: (playerResponse && playerResponse.videoDetails && playerResponse.videoDetails.videoId) || targetVideoId || extractVideoIdFromUrl(location.href),
        playerResponse: playerResponse || null,
        signedUrls: Object.assign({}, state.signedUrls),
        pageUrl: location.href
      };
    } catch {
      return { poToken: state.poToken || null, pageUrl: location.href };
    }
  }

  /**
   * Instagram / Facebook on-demand stream prober (exact sibling of `readYoutubeContext`).
   * Re-scans Relay JSON, inspects active `<video>` React Fiber, scrapes clean creator/caption
   * metadata, and if multi-quality DASH/versions aren't yet available for the active Reel URL,
   * fetches the page HTML with same-origin cookies to parse embedded DASH XML & video_versions.
   */
  const probedSocialUrls = new Set();

  function scrapeVisibleSocialDomMeta() {
    try {
      const host = location.hostname.toLowerCase();
      const isIG = host === 'instagram.com' || host.endsWith('.instagram.com');
      const isFB = host === 'facebook.com' || host.endsWith('.facebook.com') || host === 'fb.watch';
      if (!isIG && !isFB) return {};

      const list = Array.from(document.querySelectorAll('video'));
      const infos = list.map((el, i) => describeVideoElement(el, i));
      const bestIdx = pickNowPlayingIndex(infos);
      const bestEl = bestIdx >= 0 ? list[bestIdx] : list[0];
      const bestInfo = bestIdx >= 0 ? infos[bestIdx] : null;
      const scope = (bestEl && (bestEl.closest('article,[role="article"],[data-e2e="reel"],[role="main"],main') || bestEl.parentElement)) || document.body;

      let author = (bestInfo && bestInfo.author) || null;
      let caption = (bestInfo && bestInfo.title) || null;

      if (scope && (!author || !caption)) {
        // Creator handle / display name on FB & IG Reels
        if (!author) {
          const authorEl = scope.querySelector('a[href^="/"][role="link"] span, h2 a, header a[href^="/"], a[aria-label][href*="/reels/"]');
          const txt = authorEl && authorEl.textContent ? authorEl.textContent.replace(/\s+/g, ' ').trim() : '';
          if (txt && txt.length >= 2 && txt.length <= 50 && !/^(takip et|follow|beğen|like|yorum|comment|paylaş|share|reel|reels|video)$/i.test(txt)) {
            author = txt.replace(/^@+/, '');
          }
        }
        // Caption text
        if (!caption) {
          const spans = Array.from(scope.querySelectorAll('h1, span[dir="auto"], div[dir="auto"]'));
          for (const sp of spans) {
            if (sp.closest('button,nav,header')) continue;
            const t = (sp.textContent || '').replace(/\s+/g, ' ').trim();
            if (t.length < 6 || t.length > 140) continue;
            if (author && t.toLowerCase() === author.toLowerCase()) continue;
            if (/^(takip et|follow|orijinal ses|original audio|\d+[.,]?\d*\s*[bkmn]?)$/i.test(t)) continue;
            caption = t.slice(0, 90);
            break;
          }
        }
      }
      return {
        author,
        caption,
        shortcode: (bestInfo && bestInfo.shortcode) || (currentPageSocialIdentity() && currentPageSocialIdentity().shortcode) || null,
        videoId: (bestInfo && bestInfo.videoId) || (currentPageSocialIdentity() && currentPageSocialIdentity().videoId) || null,
        streamId: (bestInfo && bestInfo.streamId) || null,
        poster: (bestInfo && bestInfo.poster) || null,
        videoWidth: (bestInfo && bestInfo.videoWidth) || 0,
        videoHeight: (bestInfo && bestInfo.videoHeight) || 0
      };
    } catch {
      return {};
    }
  }

  function decodeJsonStringEscape(raw) {
    try { return JSON.parse('"' + raw + '"'); } catch {
      return raw.replace(/\\u003C/gi, '<').replace(/\\u003E/gi, '>').replace(/\\u0026/gi, '&').replace(/\\\//g, '/').replace(/\\"/g, '"').replace(/\\n/g, '\n');
    }
  }

  async function probeSocialContext(targetShortcode, targetVideoId, extra) {
    const o = extra || {};
    const pageId = currentPageSocialIdentity();
    const isIG = Boolean((o.site || (pageId && pageId.site)) === 'instagram');
    const isFB = Boolean((o.site || (pageId && pageId.site)) === 'facebook');
    const host = location.hostname.toLowerCase();
    const onLiveHost = /(^|\.)instagram\.com$/i.test(host) || /(^|\.)facebook\.com$/i.test(host) || /(^|\.)fb\.watch$/i.test(host);

    // 1. Re-scan inline Relay JSON + active <video> React Fiber (fills the silent catalog)
    scanEmbeddedRelayScripts();
    const domMeta = scrapeVisibleSocialDomMeta();
    const activeShortcode = targetShortcode || domMeta.shortcode || (pageId && pageId.shortcode) || null;
    const activeVideoId = String(targetVideoId || domMeta.videoId || (pageId && pageId.videoId) || o.mediaPk || o.storyId || '').split('_')[0] || null;

    // 2. Resolve the watched media object: silent catalog -> live same-origin API -> SSR HTML
    let node = null;
    let apiUsed = null;
    if (isIG || isFB) {
      const hits = lookupSocialCatalog(isIG ? 'instagram' : 'facebook', [activeVideoId, o.mediaPk, activeShortcode, o.storyId]);
      if (hits.length) node = hits[0].node;
      if (!node && isIG && onLiveHost && (activeVideoId || activeShortcode)) {
        node = await fetchInstagramMedia(activeVideoId, activeShortcode);
        if (node) apiUsed = 'ig-media-info';
      }
      if (!node && isFB && onLiveHost && (activeVideoId || o.mediaPk)) {
        node = await fetchFacebookMedia(activeVideoId, location.pathname);
        if (node) apiUsed = 'fb-page-json';
      }
      if (!node && onLiveHost) {
        // 3. SSR HTML fallback: the page itself already carries the media JSON / DASH manifests
        try {
          const res = await origFetch(location.href, { method: 'GET', credentials: 'include' });
          if (res && res.ok) {
            const html = await res.text();
            if (html && html.length < 9_000_000) {
              const scriptRe = /<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;
              let sm;
              while ((sm = scriptRe.exec(html)) !== null) {
                const raw = sm[1];
                if (!raw || raw.length < 60) continue;
                if (!/video_versions|video_dash_manifest|playable_url|browser_native_hd_url|dash_manifest|progressive_urls/i.test(raw)) continue;
                try {
                  const obj = JSON.parse(raw);
                  if (isIG) scanSiteJson(obj, location.href);
                  const found = findSocialMediaNode(obj, activeVideoId);
                  if (found && (found.video_versions || found.dash_manifest_xml_string || found.playable_url || found.videoDeliveryResponseFragment)) {
                    node = found;
                    apiUsed = apiUsed || 'ssr-json';
                    break;
                  }
                } catch {}
              }
              if (!node) {
                const dashRe = /"((?:[^"\\]|\\.)*<MPD[\s\S]*?<\/MPD>(?:[^"\\]|\\.)*)"/i;
                const dm = html.match(dashRe);
                if (dm) {
                  const xml = decodeJsonStringEscape(dm[1]);
                  if (xml && xml.indexOf('<MPD') >= 0) {
                    node = { dash_manifest_xml_string: xml, video_id: activeVideoId };
                    apiUsed = 'ssr-dash';
                  }
                }
              }
            }
          }
        } catch {}
      }
    }

    // 4. Build the full quality ladder (DASH video reps + progressive MP4s + audio)
    const bundle = node ? socialNodeVariants(node) : { videos: [], audios: [], progressive: [], author: null, caption: null, poster: null };
    const variants = [];
    for (const v of bundle.videos) {
      variants.push({
        url: v.url, width: v.width, height: v.height, bandwidth: v.bandwidth,
        codecs: v.codecs, streamRole: 'video_only', kind: 'video', container: 'mp4'
      });
    }
    for (const p of bundle.progressive) {
      variants.push({
        url: p.url, width: p.width, height: p.height, bandwidth: p.bandwidth,
        quality: p.quality, streamRole: 'progressive', kind: 'video', container: 'mp4'
      });
    }
    // Newest page audio request doubles as the DASH audio track when no manifest lists one.
    if (!bundle.audios.length && SOCIAL_AUDIO_COOKIE && Date.now() - SOCIAL_AUDIO_COOKIE.at < 20 * 60 * 1000) {
      bundle.audios.push({ url: SOCIAL_AUDIO_COOKIE.url, bandwidth: 0 });
    }

    return {
      ok: true,
      pageUrl: location.href,
      source: apiUsed || (node ? 'catalog' : 'dom-fallback'),
      site: isIG ? 'instagram' : (isFB ? 'facebook' : null),
      shortcode: activeShortcode,
      videoId: activeVideoId,
      mediaPk: o.mediaPk || activeVideoId,
      streamId: domMeta.streamId || null,
      author: bundle.author || domMeta.author || null,
      caption: bundle.caption || domMeta.caption || null,
      poster: bundle.poster || domMeta.poster || null,
      thumbnailCandidates: bundle.poster ? [bundle.poster] : undefined,
      videoWidth: domMeta.videoWidth || 0,
      videoHeight: domMeta.videoHeight || 0,
      variants,
      audioUrls: bundle.audios.map((a) => a.url),
      hasCatalog: Boolean(node)
    };
  }

  // ---- 9. Command listener from content.js (`__mv_pro__` dir === 'to-main') ----
  window.addEventListener('message', async (e) => {
    if (e.source !== window || !e.data || !e.data.__mv_pro__ || e.data.dir !== 'to-main') return;
    const d = e.data;
    // v2.7 — every proxied fetch must target a real web address (http/https only).
    if (/_fetch/.test(String(d.kind || '')) && d.url != null) {
      let okUrl = false;
      try { okUrl = /^https?:$/.test(new URL(String(d.url), location.href).protocol); } catch {}
      if (!okUrl) return;
    }
    if (d.kind === 'tube_fetch') {
      // v2.4.0 — last-resort transport for CDNs that refuse extension-origin requests. The page itself
      // fetches with its own origin/cookies; the bytes are relayed back in chunks.
      try {
        const url = String(d.url || '');
        const headers = (d.headers && typeof d.headers === 'object') ? d.headers : {};
        const range = d.start != null ? { Range: `bytes=${Number(d.start) || 0}-${(Number(d.end) || 0)}` } : null;
        const res = await fetch(url, {
          method: 'GET',
          credentials: 'include',
          headers: range ? Object.assign({}, headers, range) : headers,
          cache: 'no-store'
        });
        if (!res.ok && res.status !== 206) {
          post('tube_fetch_res', { reqId: d.reqId, ok: false, status: res.status, error: `page fetch HTTP ${res.status}` });
        } else {
          const buf = new Uint8Array(await res.arrayBuffer());
          let bin = '';
          const CH = 0x8000;
          for (let i = 0; i < buf.length; i += CH) bin += String.fromCharCode.apply(null, buf.subarray(i, i + CH));
          post('tube_fetch_res', {
            reqId: d.reqId,
            ok: true,
            status: res.status,
            bytes: buf.length,
            contentType: res.headers.get('content-type') || '',
            contentRange: res.headers.get('content-range') || '',
            b64: btoa(bin)
          });
        }
      } catch (err) {
        post('tube_fetch_res', { reqId: d.reqId, ok: false, error: String((err && err.message) || err).slice(0, 200) });
      }
    } else if (d.kind === 'tube_sources') {
      let res;
      try { res = readTubeSources(); } catch (err) { res = { ok: false, error: String((err && err.stack) || err).slice(0, 400), streams: [] }; }
      post('tube_sources_res', Object.assign({ reqId: d.reqId }, res));
    } else if (d.kind === 'now_playing') {
      post('now_playing_res', Object.assign({ reqId: d.reqId }, readNowPlayingContext()));
    } else if (d.kind === 'get_social_ctx') {
      const ctx = await probeSocialContext(d.shortcode || null, d.videoId || null, d);
      post('social_ctx_res', Object.assign({ reqId: d.reqId }, ctx));
    } else if (d.kind === 'get_yt_ctx') {
      post('yt_ctx_res', Object.assign(readYoutubeContext(d.videoId || null), { reqId: d.reqId }));
    } else if (d.kind === 'social_fetch_chunk') {
      // Page-proxy fetch for Instagram/Facebook CDN media: the signed fbcdn / cdninstagram URL is
      // replayed from the page origin with its cookies, so Range downloads never fail on 403.
      try {
        const u = new URL(d.url, location.href);
        const start = Number(d.start) || 0;
        const end = Number(d.end) || (start + 1572863);
        const res = await origFetch(u.toString(), {
          method: 'GET',
          headers: { Range: `bytes=${start}-${end}` },
          credentials: 'include',
          mode: 'cors'
        });
        if (!res) {
          post('social_fetch_res', { reqId: d.reqId, ok: false, error: 'fetch failed' });
        } else if (!res.ok && res.status !== 206) {
          post('social_fetch_res', { reqId: d.reqId, ok: false, status: res.status });
        } else {
          const buf = await res.arrayBuffer();
          const cr = res.headers.get('content-range') || '';
          const m = cr.match(/\/(\d+)$/);
          const u8 = new Uint8Array(buf);
          const CH = 0x8000;
          const parts = [];
          for (let i = 0; i < u8.byteLength; i += CH) parts.push(String.fromCharCode.apply(null, u8.subarray(i, i + CH)));
          post('social_fetch_res', {
            reqId: d.reqId,
            ok: true,
            status: res.status,
            byteLength: buf.byteLength,
            totalSize: m ? (parseInt(m[1], 10) || 0) : 0,
            contentType: res.headers.get('content-type') || '',
            b64: btoa(parts.join(''))
          });
        }
      } catch (e) {
        post('social_fetch_res', { reqId: d.reqId, ok: false, error: String((e && e.message) || e) });
      }
      return;
    } else if (d.kind === 'yt_page_fetch_chunk') {
      // MAIN-world Page Proxy Fetch: downloads googlevideo.com / YouTube media chunks directly
      // inside the active YouTube page context (using the tab's cookies, CHIPS partition & poToken)!
      try {
        const start = Number(d.start) || 0;
        const end = Number(d.end) || (start + 1572863);
        const u = new URL(d.url, location.href);
        const isGoogleVideo = /googlevideo\.com$/i.test(u.hostname);

        let res;
        if (isGoogleVideo) {
          // Keep the player's own signed parameters (pot, n, ump, srfvp, c, mn, mv, mvi, ms, mt…)
          // EXACTLY as-is: they are part of the signature. Only the byte window is expressed, via
          // the standard `Range` header — adding a `range` query param invalidates the signature
          // (`sparams`/`sig`) and is what produced HTTP 403 before.
          registerSignedUrl(u.toString());
          const headers = { Range: `bytes=${start}-${end}` };
          try {
            res = await origFetch(u.toString(), { method: 'GET', headers, credentials: 'include', mode: 'cors' });
          } catch {
            res = await origFetch(u.toString(), { method: 'GET', headers, credentials: 'omit', mode: 'cors' });
          }
          if (res.status === 403) {
            // Retry without credentials in case the signed URL was issued for a wildcard-ACAO
            // client (ANDROID_VR / IOS) inside a different cookie partition.
            const retryRes = await origFetch(u.toString(), { method: 'GET', headers, credentials: 'omit', mode: 'cors' }).catch(() => null);
            if (retryRes && retryRes.ok) res = retryRes;
          }
        } else {
          res = await origFetch(u.toString(), {
            method: 'GET',
            headers: { Range: `bytes=${start}-${end}` },
            credentials: u.origin === location.origin ? 'include' : 'omit',
            mode: 'cors'
          });
        }

        if (!res.ok && res.status !== 206) {
          post('yt_page_fetch_res', { reqId: d.reqId, ok: false, status: res.status, error: `PageProxy HTTP ${res.status}` });
          return;
        }

        let ab = await res.arrayBuffer();
        let totalSize = Number(d.totalHint) || 0;
        const cr = res.headers && res.headers.get && res.headers.get('content-range');
        if (cr) {
          const m = cr.match(/\/(\d+)$/);
          if (m) totalSize = parseInt(m[1], 10) || totalSize;
        }

        const expectedMax = end - start + 1;
        let eof = false;
        if (!isGoogleVideo && res.status === 200 && ab.byteLength > expectedMax) {
          // Server ignored Range header and returned full file -> slice requested window
          totalSize = ab.byteLength;
          ab = ab.slice(start, Math.min(ab.byteLength, end + 1));
          eof = (start + ab.byteLength) >= totalSize;
        } else {
          if (ab.byteLength < expectedMax) eof = true;
          if (totalSize > 0 && (start + ab.byteLength) >= totalSize) eof = true;
        }

        window.postMessage({
          __mv_pro__: 1,
          dir: 'to-cs',
          kind: 'yt_page_fetch_res',
          reqId: d.reqId,
          ok: true,
          status: res.status,
          byteLength: ab.byteLength,
          totalSize,
          eof,
          buf: ab
        }, '*', [ab]);
      } catch (err) {
        post('yt_page_fetch_res', { reqId: d.reqId, ok: false, status: 0, error: String((err && err.message) || err) });
      }
    } else if (d.kind === 'yt_innertube') {
      // Execute InnerTube POST directly inside the active YouTube page context (native cookies + Origin)
      try {
        const res = await origFetch(d.endpoint || '/youtubei/v1/player?prettyPrint=false', {
          method: 'POST',
          credentials: 'include',
          headers: Object.assign({ 'content-type': 'application/json' }, d.headers || {}),
          body: typeof d.body === 'string' ? d.body : JSON.stringify(d.body)
        });
        const data = res.ok ? await res.json() : null;
        post('yt_innertube_res', { reqId: d.reqId, ok: res.ok, status: res.status, data });
      } catch (err) {
        post('yt_innertube_res', { reqId: d.reqId, ok: false, status: 0, error: String(err && err.message || err) });
      }
    } else if (d.kind === 'mse_export') {
      const out = [];
      for (const r of state.mseRecorders.values()) {
        if (!d.recId || r.id !== d.recId) continue;
        if (!r.bytes) continue;
        const blob = new Blob(r.chunks, { type: r.mime.split(';')[0] || 'video/mp4' });
        const url = URL.createObjectURL(blob);
        out.push({ id: r.id, mime: r.mime, bytes: r.bytes, blobUrl: url });
      }
      post('mse_export_res', { reqId: d.reqId, tracks: out });
    }
  });

  const onReadyScan = () => {
    scanEmbeddedCatalogScripts();
    if (/youtube\.com$/i.test(location.hostname)) {
      post('youtube_ctx', readYoutubeContext());
    } else {
      scanEmbeddedRelayScripts();
      if (/instagram\.com$|facebook\.com$|fb\.watch$/i.test(location.hostname)) {
        setTimeout(() => {
          scanEmbeddedRelayScripts();
          readNowPlayingContext();
        }, 900);
      }
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onReadyScan, { once: true });
  } else {
    setTimeout(onReadyScan, 150);
  }
  window.addEventListener('yt-navigate-finish', () => {
    setTimeout(() => post('youtube_ctx', readYoutubeContext()), 250);
  });

  // Instagram & Facebook SPA navigation hook (scrolling between Reels changes URL via pushState/replaceState)
  if (/instagram\.com$|facebook\.com$|fb\.watch$/i.test(location.hostname)) {
    let lastSocialHref = location.href;
    const onSocialNav = () => {
      if (location.href === lastSocialHref) return;
      lastSocialHref = location.href;
      setTimeout(() => {
        scanEmbeddedRelayScripts();
        const np = readNowPlayingContext();
        if (np && np.info) post('social_nav', { pageUrl: location.href, info: np.info });
      }, 350);
    };
    try {
      const origPush = history.pushState;
      const origRep = history.replaceState;
      history.pushState = function (...a) { const r = origPush.apply(this, a); onSocialNav(); return r; };
      history.replaceState = function (...a) { const r = origRep.apply(this, a); onSocialNav(); return r; };
      window.addEventListener('popstate', onSocialNav);
    } catch {}
  }
})();
