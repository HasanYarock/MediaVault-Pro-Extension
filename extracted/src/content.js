/* content.js — Isolated-World Content Script + Shadow-DOM Floating Video Bar.
 * Bridges MAIN-world inject-main.js events (fetch/XHR, YouTube ytcfg, MSE OPFS buffer,
 * EME DRM detection, hidden player configs) to the MV3 Service Worker, scans DOM media
 * & gallery images, and renders an on-video floating quick-download bar. */
(function () {
  if (window.__MV_CONTENT_INSTALLED__) return;
  window.__MV_CONTENT_INSTALLED__ = true;

  const MV = self.MV;
  const BRIDGE = '__mv_pro__';
  let latestYtCtx = null;
  let floatingEnabled = true;
  const pendingRpc = new Map(); // reqId -> resolve
  const reportedUrls = new Map();

  // Load floatingBar preference
  MV.sendBG({ type: MV.MSG.GET_SETTINGS }).then((r) => {
    if (r && r.settings && r.settings.floatingBar === false) {
      floatingEnabled = false;
      hideFloatingBar();
    }
  }).catch(() => {});

  function readBestPageTitle() {
    const og = document.querySelector('meta[property="og:title"]')?.getAttribute('content')
      || document.querySelector('meta[name="twitter:title"]')?.getAttribute('content')
      || document.querySelector('meta[property="og:description"]')?.getAttribute('content')
      || document.title
      || 'media';
    return MV.cleanPageTitle ? MV.cleanPageTitle(og, location.href) : og.trim().slice(0, 100);
  }

  function sendItems(items) {
    if (!items || !items.length) return;
    const bestTitle = readBestPageTitle();
    const fresh = [];
    for (const it of items) {
      if (!it || !it.url || /^blob:/i.test(it.url) || /^data:/i.test(it.url)) continue;
      const cleanedUrl = MV.cleanMediaUrl ? MV.cleanMediaUrl(it.url) : it.url;
      const key = it.key || MV.normalizeMediaKey(cleanedUrl);
      // Forward richer per-media metadata even when the network URL was seen before.
      const flags = (it.titleSource === 'media' && it.title ? 1 : 0) | (it.pairedAudioUrl ? 2 : 0) | (it.mediaGroupId ? 4 : 0) | (it.resolution ? 8 : 0) | (it.thumbnail || (it.thumbnailCandidates && it.thumbnailCandidates.length) ? 16 : 0) | (it.ownerIds && it.ownerIds.length ? 32 : 0);
      const oldFlags = reportedUrls.get(key);
      if (oldFlags !== undefined && (flags & ~oldFlags) === 0 && !it.rescan) continue;
      reportedUrls.set(key, (oldFlags || 0) | flags);
      const itemTitle = (it.title && !(MV.isHashFilename && MV.isHashFilename(it.title)))
        ? (MV.cleanPageTitle ? MV.cleanPageTitle(it.title, location.href) : it.title)
        : bestTitle;
      fresh.push(Object.assign({
        pageUrl: location.href,
        site: MV.siteOf(location.href)
      }, it, {
        url: cleanedUrl,
        title: itemTitle || bestTitle,
        ogTitle: bestTitle,
        key
      }));
    }
    if (fresh.length) {
      MV.sendBG({ type: MV.MSG.PAGE_MEDIA, items: fresh, ogTitle: bestTitle, pageUrl: location.href });
    }
  }

  // ---- 1. Listen to MAIN-world inject-main.js messages ----
  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d[BRIDGE] !== 1 || d.dir !== 'to-cs') return;

    if (d.kind === 'capture' && d.url) {
      const cls = MV.classify({ url: d.url, contentType: d.contentType || d.mime || '' });
      if (!cls) return;
      if (/\.googlevideo\.com\/videoplayback/i.test(d.url)) return;
      sendItems([{
        url: cls.url || d.url,
        kind: d.kindOverride || cls.kind,
        container: d.container || cls.container,
        category: cls.category,
        streamRole: d.streamRole || cls.streamRole || null,
        streamId: d.streamId || cls.streamId || null,
        videoId: d.videoId || cls.videoId || null,
        shortcode: d.shortcode || null,
        author: d.author || null,
        isActiveReel: Boolean(d.isActiveReel),
        vencodeTag: d.vencodeTag || cls.vencodeTag || null,
        dashId: d.dashId || d.dashManifestId || cls.dashId || null,
        dashManifestId: d.dashManifestId || d.dashId || cls.dashId || null,
        assetId: d.assetId || cls.assetId || null,
        postKey: d.postKey || null,
        pairedAudioUrl: d.pairedAudioUrl ? (MV.cleanMediaUrl ? MV.cleanMediaUrl(d.pairedAudioUrl) : d.pairedAudioUrl) : null,
        hasPairedAudio: Boolean(d.hasPairedAudio || d.pairedAudioUrl),
        mediaGroupId: d.mediaGroupId || cls.mediaGroupId || null,
        resolution: d.resolution || cls.resolution || null,
        bitrate: d.bitrate || null,
        qualityLabel: d.quality || d.resolution || null,
        thumbnail: d.thumbnail || (Array.isArray(d.thumbnailCandidates) && d.thumbnailCandidates[0]) || null,
        thumbnailCandidates: Array.isArray(d.thumbnailCandidates) ? d.thumbnailCandidates : (d.thumbnail ? [d.thumbnail] : undefined),
        source: d.source || 'main-hook',
        // v2.8 — sayfa-JSON sahip kimlikleri ve tampon taraması işareti (MAIN zaten sayfa başına sınırlar).
        ownerIds: Array.isArray(d.ownerIds) ? d.ownerIds.slice(0, 12).map(String) : undefined,
        rescan: d.rescan === true ? true : undefined,
        titleSource: d.title ? 'media' : 'page',
        title: d.title || readBestPageTitle()
      }]);
    } else if (d.kind === 'catalog' && Array.isArray(d.entries)) {
      // v2.9 — sayfa kataloğu: yalnızca veri; boyutlar burada da sınırlanır (sayfa güvenilmez).
      const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
      const http = (v) => (typeof v === 'string' && v.length <= 4096 && /^https?:\/\//i.test(v) ? v : null);
      const entries = d.entries.slice(0, 150).map((e) => (e && typeof e === 'object' ? {
        ids: Array.isArray(e.ids) ? e.ids.slice(0, 8).map((x) => String(x).slice(0, 64)) : [],
        title: str(e.title, 160),
        author: str(e.author, 80),
        cover: http(e.cover),
        urls: Array.isArray(e.urls) ? e.urls.map(http).filter(Boolean).slice(0, 16) : []
      } : null)).filter((e) => e && e.urls.length);
      if (entries.length) MV.sendBG({ type: MV.MSG.PAGE_CATALOG, entries, pageUrl: location.href }).catch(() => {});
    } else if (d.kind === 'youtube_ctx') {
      const ctx = d.ctx || d;
      latestYtCtx = ctx;
      // Avoid sending huge playerResponse repeatedly on background pings; send full ctx on demand, lightweight summary proactively
      MV.sendBG({
        type: MV.MSG.YT_CTX,
        ctx: {
          poToken: ctx.poToken || null,
          visitorData: ctx.visitorData || null,
          apiKey: ctx.apiKey || null,
          clientVersion: ctx.clientVersion || null,
          sts: ctx.sts || null,
          playerJsUrl: ctx.playerJsUrl || null,
          hl: ctx.hl,
          gl: ctx.gl,
          loggedIn: ctx.loggedIn,
          videoId: ctx.videoId || null,
          pageUrl: ctx.pageUrl || location.href
        }
      });
    } else if (d.kind === 'social_nav') {
      lastNowPlayingKey = null;
      lastSocialActiveSig = null;
      scheduleNowPlaying();
    } else if (d.kind === 'drm') {
      MV.sendBG({ type: MV.MSG.DRM_DETECTED, keySystem: d.keySystem, pageUrl: d.pageUrl || location.href });
    } else if (d.kind === 'mse_status') {
      const tracks = d.tracks || [];
      const ownTrack = tracks.find((t) => t.id === d.session);
      const totalBytes = ownTrack ? ownTrack.bytes : (d.totalBytes || 0);
      MV.sendBG({
        type: MV.MSG.MSE_STATUS,
        session: d.session,
        streamId: d.streamId || null,
        postKey: d.postKey || null,
        sourceUrl: d.sourceUrl || null,
        pageUrl: d.pageUrl || location.href,
        tracks,
        totalBytes
      });
    } else if ((d.kind === 'yt_ctx_res' || d.kind === 'social_ctx_res' || d.kind === 'social_fetch_res' || d.kind === 'yt_innertube_res' || d.kind === 'yt_page_fetch_res' || d.kind === 'mse_export_res' || d.kind === 'now_playing_res' || d.kind === 'tube_sources_res' || d.kind === 'tube_fetch_res') && d.reqId) {
      const fn = pendingRpc.get(d.reqId);
      if (fn) {
        pendingRpc.delete(d.reqId);
        fn(d);
      }
    }
  });

  function callMainWorld(kind, extra = {}, timeoutMs = 8000) {
    return new Promise((resolve) => {
      const reqId = 'r_' + Math.random().toString(36).slice(2, 10);
      const timer = setTimeout(() => {
        pendingRpc.delete(reqId);
        resolve(null);
      }, timeoutMs);
      pendingRpc.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      window.postMessage(Object.assign({ [BRIDGE]: 1, dir: 'to-main', kind, reqId }, extra), '*');
    });
  }

  // ---- 2. DOM Media + Gallery Image Scanner ----
  function pickBestSrcset(srcset) {
    if (!srcset) return null;
    let bestUrl = null;
    let bestScore = -1;
    for (const part of srcset.split(',')) {
      const tokens = part.trim().split(/\s+/);
      if (!tokens[0]) continue;
      let score = 1;
      if (tokens[1]) {
        const m = tokens[1].match(/^(\d+(?:\.\d+)?)(w|x)$/i);
        if (m) score = m[2].toLowerCase() === 'w' ? parseFloat(m[1]) : parseFloat(m[1]) * 1000;
      }
      if (score > bestScore) { bestScore = score; bestUrl = tokens[0]; }
    }
    if (!bestUrl) return null;
    try { return new URL(bestUrl, location.href).href; } catch { return null; }
  }

  function scanDomMedia() {
    const items = [];
    if (MV.generic && MV.generic.extractPageMedia) {
      items.push(...MV.generic.extractPageMedia(document, location.href));
    }

    // Scan <video>, <audio>, <source>, <track>
    document.querySelectorAll('video, audio').forEach((el) => {
      const urls = new Set();
      if (el.currentSrc) urls.add(el.currentSrc);
      if (el.src) urls.add(el.src);
      el.querySelectorAll('source').forEach((s) => { if (s.src) urls.add(s.src); });
      for (const u of urls) {
        if (/^blob:|^data:/i.test(u)) continue;
        const cls = MV.classify({ url: u }) || {
          kind: el.tagName === 'AUDIO' ? 'audio' : 'video',
          container: el.tagName === 'AUDIO' ? 'mp3' : 'mp4',
          category: el.tagName === 'AUDIO' ? 'audio' : 'video'
        };
        const linkPostKey = postAnchorOf(el) ? MV.extractPostKey(postAnchorOf(el), u, cls.mediaGroupId, cls.streamId) : null;
        const elPoster = el.getAttribute('poster') ? (() => { try { return new URL(el.getAttribute('poster'), location.href).href; } catch { return null; } })() : null;
        const domThumbs = collectPageMeta(cls.videoId || el.getAttribute('data-video-id'), el).thumbnailCandidates;
        const thumbChain = MV.aggregator ? MV.aggregator.mergeThumbnailCandidates(elPoster, domThumbs) : (elPoster ? [elPoster] : domThumbs);
        items.push({
          url: u,
          kind: cls.kind,
          container: cls.container,
          category: cls.category,
          streamRole: cls.streamRole || null,
          streamId: cls.streamId || null,
          videoId: cls.videoId || el.getAttribute('data-video-id') || null,
          vencodeTag: cls.vencodeTag || null,
          dashId: cls.dashId || null,
          assetId: cls.assetId || null,
          postKey: linkPostKey || null,
          thumbnail: thumbChain[0] || null,
          thumbnailCandidates: thumbChain.length ? thumbChain : undefined,
          resolution: el.videoHeight ? `${el.videoHeight}p` : (cls.resolution || undefined),
          duration: Number.isFinite(el.duration) && el.duration > 0 ? Math.round(el.duration) : undefined,
          title: [videoPostMetadata(el).author, videoPostMetadata(el).description, (videoPostMetadata(el).author || videoPostMetadata(el).description) && Number.isFinite(el.duration) && el.duration > 0 ? `${Math.floor(el.duration/60)}:${String(Math.floor(el.duration%60)).padStart(2,'0')}` : '', (videoPostMetadata(el).author || videoPostMetadata(el).description) && el.videoWidth && el.videoHeight ? `${el.videoWidth}×${el.videoHeight}` : ''].filter(Boolean).join(' · ') || el.getAttribute('title') || el.getAttribute('aria-label') || document.title || 'media',
          titleSource: (videoPostMetadata(el).author || videoPostMetadata(el).description) ? 'media' : undefined
        });
      }
      el.querySelectorAll('track').forEach((tr) => {
        if (!tr.src || /^blob:|^data:/i.test(tr.src)) return;
        items.push({
          url: tr.src,
          kind: 'subtitle',
          container: MV.guessContainer(tr.src) === 'srt' ? 'srt' : 'vtt',
          category: 'subtitle',
          language: tr.srclang || tr.label || 'sub',
          title: (document.title || 'subtitle') + (tr.srclang ? ` (${tr.srclang})` : '')
        });
      });
    });

    // Scan high-resolution gallery images (>= 240x240) for Bulk ZIP downloader
    document.querySelectorAll('img').forEach((img, idx) => {
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      const best = pickBestSrcset(img.srcset) || img.currentSrc || img.src || img.getAttribute('data-src');
      if (!best || /^data:|^blob:|\.svg(\?|$)/i.test(best)) return;
      if ((w > 0 && w < 220) || (h > 0 && h < 220)) return;
      if (w === 0 && h === 0 && !img.srcset) return;
      items.push({
        url: best,
        kind: 'image',
        container: MV.guessContainer(best) !== 'unknown' ? MV.guessContainer(best) : 'jpg',
        category: 'image',
        resolution: w && h ? `${w}x${h}` : undefined,
        title: (img.alt || `image_${String(idx + 1).padStart(3, '0')}`).trim().slice(0, 80)
      });
    });

    sendItems(items);
  }

  // ---- 2b. "Şu An Oynatılan" detection (isolated world fallback + push) ----
  // Mirrors the MAIN-world probe so the isolated world also works when MAIN is unavailable.
  let lastNowPlayingKey = null;
  // v2.8 — bg/now-playing.js WATCH_MIN_AREA ile aynı eşik: bunun üstündeki görünür video "ana oynatıcı"dır.
  const MAIN_PLAYER_MIN_AREA = 90000;

  function isVisibleVideo(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 80 || r.height < 60) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    const vh = window.innerHeight || 0;
    const vw = window.innerWidth || 0;
    if (r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw) return false;
    return true;
  }

  function visibleAreaOf(el) {
    const r = el.getBoundingClientRect();
    const vh = window.innerHeight || 0;
    const vw = window.innerWidth || 0;
    const w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
    const h = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
    return w * h;
  }

  function postAnchorOf(el) {
    let node = el;
    for (let i = 0; i < 12 && node && node !== document.body; i++) {
      const a = node.querySelector && node.querySelector('a[href*="/reel/"],a[href*="/reels/"],a[href*="/p/"],a[href*="/tv/"],a[href*="/videos/"],a[href*="/watch?v="],a[href*="/status/"],a[href*="/video/"]');
      if (a) return a.href || a.getAttribute('href');
      node = node.parentElement;
    }
    return null;
  }

  // Only use metadata in the nearest single-video post container. Shared page/section
  // text is not proof that a preloaded asset belongs to that post.
  function videoPostMetadata(el) {
    const box = el.closest?.('article,[role="article"],[data-e2e="reel"]');
    if (!box || box.querySelectorAll('video').length !== 1) return {};
    const clean = v => String(v || '').replace(/\s+/g, ' ').trim();
    const author = clean(box.querySelector('h2 a,h3 a,h4 a,[data-ad-rendering-role="profile_name"] a')?.textContent).slice(0,80);
    const description = clean(box.querySelector('[data-ad-preview="message"],[data-ad-comet-preview="message"],[data-testid="post_message"],[data-e2e="browse-video-desc"]')?.textContent).slice(0,40);
    return { author:author || null, description:description || null };
  }

  function describeDomVideo(el, idx) {
    const visible = isVisibleVideo(el);
    const src = el.currentSrc || el.src || '';
    const cleanSrc = src && !/^blob:|^data:/i.test(src) ? src : null;
    const info = MV.inspectSocialStream ? MV.inspectSocialStream(cleanSrc || '', '') : {};
    const dataVid = el.getAttribute && (el.getAttribute('data-video-id') || el.getAttribute('data-media-id'));
    const streamId = info.streamId || (dataVid ? 'vid:' + String(dataVid).trim() : null);
    const postKey = MV.extractPostKey
      ? (MV.extractPostKey(postAnchorOf(el) || '', cleanSrc || '', info.mediaGroupId, streamId))
      : null;
    return {
      idx,
      visible,
      area: visible ? Math.round(visibleAreaOf(el)) : 0,
      paused: Boolean(el.paused),
      muted: Boolean(el.muted),
      ended: Boolean(el.ended),
      currentTime: Number(el.currentTime) || 0,
      duration: Number.isFinite(el.duration) ? el.duration : 0,
      videoWidth: el.videoWidth || 0,
      videoHeight: el.videoHeight || 0,
      src: cleanSrc,
      streamId,
      videoId: info.videoId || dataVid || null,
      postKey: postKey || (streamId ? `grp:${streamId}` : null),
      poster: el.getAttribute ? (el.getAttribute('poster') || null) : null,
      title: el.getAttribute('title') || el.getAttribute('aria-label') || null,
      idTokens: elementIdTokens(el),
      pageTokens: MV.idTokensOf ? MV.idTokensOf([location.pathname + location.search]) : [],
      ...videoPostMetadata(el)
    };
  }

  /* v2.8 — oynayan öğenin KİMLİK belirteçleri: poster, en yakın gönderi bağlantısı, data-* kimlikleri.
   * Arka plan bunları yakalanan akışların URL/JSON sahipleriyle eşleştirir (blob/MSE oynatıcılarda tek yol). */
  function elementIdTokens(el) {
    if (!MV.idTokensOf || !el) return [];
    const vals = [];
    try {
      vals.push(el.getAttribute('poster'));
      vals.push(postAnchorOf(el));
      for (const a of ['data-video-id', 'data-media-id', 'data-id']) vals.push(el.getAttribute(a));
      const holder = el.closest && el.closest('[data-video-id],[data-media-id],[data-id]');
      if (holder) for (const a of ['data-video-id', 'data-media-id', 'data-id']) vals.push(holder.getAttribute(a));
    } catch {}
    return MV.idTokensOf(vals.filter(Boolean));
  }

  /* v2.8 — sayfada GERÇEKTEN bir oynatıcıya bağlı olan http(s) kaynakları. Hiçbir öğeye bağlı olmayan
   * doğrudan video dosyaları (arayüz süsleri, akış önbellekleri) panelde "Diğer" altında toplanır. */
  function domMediaSrcs() {
    const out = new Set();
    try {
      for (const el of document.querySelectorAll('video, audio, video source, audio source')) {
        for (const u of [el.currentSrc, el.src, el.getAttribute && el.getAttribute('src')]) {
          if (u && /^https?:/i.test(u)) out.add(u);
          if (out.size >= 30) break;
        }
      }
    } catch {}
    return Array.from(out);
  }

  // ---- v5: push the watched media identity to background on live IG/FB (single watch card) ----
  let lastSocialActiveSig = null;
  function sendSocialActive(info, found) {
    if (!MV.social || !MV.social.isSocialSiteUrl(location.href)) return;
    const payload = found && info ? {
      found: true,
      videoId: info.videoId || null,
      shortcode: info.shortcode || null,
      author: info.author || null,
      description: info.description || null,
      anchor: info.anchor || null,
      streamId: info.streamId || null,
      src: info.src || null,
      videoWidth: info.videoWidth || 0,
      videoHeight: info.videoHeight || 0,
      poster: info.poster || null,
      pageUrl: location.href
    } : { found: false, pageUrl: location.href };
    const sig = JSON.stringify([payload.found, payload.shortcode, payload.videoId, payload.anchor, location.pathname]);
    if (sig === lastSocialActiveSig) return;
    lastSocialActiveSig = sig;
    MV.sendBG({ type: (MV.MSG && MV.MSG.SOCIAL_ACTIVE) || 'MV_SOCIAL_ACTIVE', info: payload, pageUrl: location.href }).catch(() => {});
  }

  function captureVideoFrameThumb(videoEl) {
    try {
      if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) return null;
      const w = 160;
      const h = Math.max(60, Math.min(200, Math.round((videoEl.videoHeight / videoEl.videoWidth) * w)));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(videoEl, 0, 0, w, h);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
      return dataUrl && dataUrl.length > 500 ? dataUrl : null;
    } catch {
      return null;
    }
  }

  /** Collect ordered thumbnailCandidates (a -> b -> c -> d) + title from DOM for CDM_GET_META. */
  function collectPageMeta(targetVideoId, videoEl) {
    const isIconOrAvatarUrl = (u) => {
      if (!u) return true;
      if (MV.social && MV.social.isGenericSiteIcon && MV.social.isGenericSiteIcon(u)) return true;
      return false;
    };
    const abs = (raw) => {
      if (!raw || typeof raw !== 'string') return null;
      const t = raw.trim();
      if (!t || /^data:image\/svg/i.test(t)) return null;
      try {
        const href = new URL(t, location.href).href;
        return isIconOrAvatarUrl(href) ? null : href;
      } catch { return null; }
    };
    const metaContent = (sel) => {
      const el = document.querySelector(sel);
      return el ? abs(el.getAttribute('content')) : null;
    };

    let matchedVideo = videoEl || null;
    const videos = Array.from(document.querySelectorAll('video'));
    if (!matchedVideo && targetVideoId) {
      matchedVideo = videos.find((v) => {
        const dv = v.getAttribute('data-video-id') || v.getAttribute('data-media-id') || '';
        if (dv && String(dv) === String(targetVideoId)) return true;
        const s = v.currentSrc || v.src || '';
        const sid = MV.aggregator ? MV.aggregator.extractVideoId(s) : null;
        return sid && String(sid) === String(targetVideoId);
      }) || null;
    }
    if (!matchedVideo && videos.length) {
      const visibleVids = videos.filter(isVisibleVideo);
      matchedVideo = visibleVids.find((v) => !v.paused) || visibleVids[0] || videos[0];
    }

    const poster = matchedVideo ? abs(matchedVideo.getAttribute('poster')) : null;
    const ogImage = metaContent('meta[property="og:image:secure_url"]') || metaContent('meta[property="og:image"]');
    const twitterImage = metaContent('meta[name="twitter:image"]') || metaContent('meta[property="twitter:image"]');

    // Candidate d: large non-avatar poster-like <img> inside the matched video's container
    let containerImg = null;
    const scope = (matchedVideo && (matchedVideo.closest('article,[role="article"],[data-e2e="reel"],main') || matchedVideo.parentElement)) || document;
    const imgs = Array.from(scope.querySelectorAll('img'));
    for (const img of imgs) {
      const alt = (img.getAttribute('alt') || '').toLowerCase();
      if (/profile picture|profil fotoğrafı|avatar|logo|icon/i.test(alt)) continue;
      const rect = img.getBoundingClientRect ? img.getBoundingClientRect() : { width: 0, height: 0 };
      const nw = img.naturalWidth || rect.width || 0;
      const nh = img.naturalHeight || rect.height || 0;
      // Skip tiny square avatars/icons (e.g. 32x32, 44x44, 64x64 profile badges)
      if ((nw > 0 && nw < 160) || (nh > 0 && nh < 120)) continue;
      try {
        const br = getComputedStyle(img).borderRadius || '';
        if (br === '50%' || br === '9999px') continue;
      } catch {}
      const cand = abs(pickBestSrcset(img.srcset) || img.currentSrc || img.src || img.getAttribute('data-src'));
      if (!cand || /\.svg(\?|$)/i.test(cand)) continue;
      containerImg = cand;
      break;
    }

    // Fallback: grab live frame snapshot from playing <video> if no static cover image was found
    const frameThumb = (!poster && !ogImage && !containerImg && matchedVideo) ? captureVideoFrameThumb(matchedVideo) : null;

    const rawCandidates = [poster, ogImage, twitterImage, containerImg, frameThumb].filter(Boolean);
    const thumbnailCandidates = MV.aggregator
      ? MV.aggregator.mergeThumbnailCandidates(rawCandidates)
      : Array.from(new Set(rawCandidates));

    const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content')
      || document.querySelector('meta[name="twitter:title"]')?.getAttribute('content')
      || '';
    const title = (ogTitle && ogTitle.trim()) || (document.title && document.title.trim()) || readBestPageTitle();

    return {
      ok: true,
      title,
      ogImage: ogImage || null,
      poster: poster || null,
      thumbnailCandidates
    };
  }

  /**
   * Ask MAIN world first (it can read `paused`, `currentTime`, `MediaSource` ownership), then
   * fall back to the DOM. Only the video that is really on screen / playing is returned.
   */
  async function detectNowPlaying() {
    if (document.hidden) {
      return { configured: true, hidden: true, found: false };
    }
    const domList = Array.from(document.querySelectorAll('video'));
    // v2.2 — ad creatives and silent hover previews autoplay on tube sites; they must never be
    // mistaken for the video the user is watching. Indices stay RAW so the MAIN-world element can
    // still be matched index-for-index.
    const isNoiseEl = (el) => {
      const src = el.currentSrc || el.src || '';
      if (MV.isAdHost && MV.isAdHost(src)) return true;
      // v2.8 — dosya adı tahmini ("vid_240p.mp4" = önizleme) yalnızca KÜÇÜK öğede geçerlidir. Sayfanın
      // büyük ana oynatıcısı önizleme olamaz; aksi halde oynayan video hiç bildirilmiyordu.
      if (MV.isPreviewStream && MV.isPreviewStream(src, '') && visibleAreaOf(el) < MAIN_PLAYER_MIN_AREA) return true;
      return false;
    };
    const domInfos = domList.map((el, i) => describeDomVideo(el, i))
      .filter((info) => !isNoiseEl(domList[info.idx]));
    const domBestIdx = domInfos.length ? MV.rankVisibleVideos(domInfos) : -1;
    const domBest = domBestIdx >= 0 ? domInfos[domBestIdx] : null;

    const mainRes = await callMainWorld('now_playing', {}, 2500);
    const mainInfo = mainRes && mainRes.info ? mainRes.info : null;

    // MAIN and isolated worlds must refer to the same DOM index; never borrow an
    // identity or title from a different visible/playing element.
    // v2.2 — the MAIN world can be slow or unavailable (heavy pages, media-Source players). In that
    // case the DOM verdict decides; it used to be gated behind a truthy MAIN answer, so nothing was
    // ever reported and no card could be pinned.
    const mainIsNoise = mainInfo && Number.isInteger(mainInfo.idx) && domList[mainInfo.idx] ? isNoiseEl(domList[mainInfo.idx]) : false;
    const mainUsable = Boolean(!mainIsNoise && mainInfo && mainInfo.found !== false && mainInfo.visible && mainInfo.paused === false && !mainInfo.ended);
    let chosen = mainUsable ? mainInfo : null;
    if (chosen && Number.isInteger(chosen.idx) && domInfos[chosen.idx]) chosen = Object.assign({}, domInfos[chosen.idx], chosen, videoPostMetadata(domList[chosen.idx]));
    if (!chosen && domBest && domBest.visible && domBest.paused === false && !domBest.ended) {
      chosen = Object.assign({}, domBest, videoPostMetadata(domList[domBest.idx]));
    }
    const domSrcs = domMediaSrcs();
    if (!chosen) {
      const nf = 'nf|' + domSrcs.join('|');
      // Daha önce oynayan bir şey yoksa bu yalnızca DOM kaynak bildirimidir: hiçbir sabitlemeyi silmez.
      const wasFound = lastNowPlayingKey !== null && !String(lastNowPlayingKey).startsWith('nf|');
      if (lastNowPlayingKey !== nf) { lastNowPlayingKey = nf; MV.sendBG({ type: MV.MSG.NOW_PLAYING, info: {configured:true,found:false,domSrcs,domOnly:!wasFound} }); }
      sendSocialActive(null, false);
      return { configured:true, found:false, domSrcs };
    }
    const key = chosen.streamId || chosen.postKey || (chosen.src ? MV.normalizeMediaKey(chosen.src) : null);
    const payload = Object.assign({}, chosen, { configured:true, found:true, reason:'playing', pageUrl:location.href, key, domSrcs });
    // Send even for an unidentified video: background must clear a stale pin.
    const signature = JSON.stringify([key, chosen.idx, chosen.src || '', chosen.author, chosen.description, chosen.duration, chosen.videoHeight, domSrcs.length, (chosen.idTokens || []).join(',')]);
    if (signature !== lastNowPlayingKey) { lastNowPlayingKey = signature; MV.sendBG({ type:MV.MSG.NOW_PLAYING, info:payload }); }
    sendSocialActive(payload, true);
    return payload;
  }

  // Re-evaluate "now playing" whenever playback / scrolling / visibility changes.
  let npTimer = null;
  function scheduleNowPlaying() {
    if (npTimer) return;
    npTimer = setTimeout(() => {
      npTimer = null;
      detectNowPlaying().catch(() => {});
    }, 350);
  }
  for (const ev of ['play', 'playing', 'pause', 'ended', 'loadedmetadata', 'ratechange']) {
    document.addEventListener(ev, (e) => {
      const t = e.target;
      if (t && t.tagName === 'VIDEO') scheduleNowPlaying();
    }, true);
  }
  window.addEventListener('scroll', scheduleNowPlaying, { passive: true });
  document.addEventListener('visibilitychange', scheduleNowPlaying);
  // v2.2.2 — tube sites swap clips without reloading: watch the URL, and poll while a video plays so a
  // changed <video src> is noticed even when the player fires no event for it.
  let lastHref = location.href;
  const watchHref = () => {
    if (location.href !== lastHref) { lastHref = location.href; scheduleNowPlaying(); }
  };
  setInterval(watchHref, 700);
  for (const ev of ['pushState', 'replaceState']) {
    try { (function (orig) { history[orig] = function () { const r = orig.apply(this, arguments); setTimeout(watchHref, 0); return r; }; })(ev); } catch {}
  }
  window.addEventListener('popstate', watchHref);
  setInterval(() => {
    const v = Array.from(document.querySelectorAll('video')).find((el) => el && !el.paused && el.currentSrc);
    if (v) scheduleNowPlaying();
  }, 2500);
  setTimeout(scheduleNowPlaying, 1200);

  // ---- 3. Shadow-DOM Floating Video Bar ----
  let hostEl = null;
  let barRoot = null;
  let activeVideo = null;
  let hideTimer = null;
  const dismissedVideos = new WeakSet();

  function ensureFloatingBar() {
    if (hostEl) return;
    hostEl = document.createElement('div');
    hostEl.id = 'mv-pro-floating-host';
    hostEl.style.cssText = 'position:fixed;z-index:2147483646;top:0;left:0;width:0;height:0;pointer-events:none;';
    barRoot = hostEl.attachShadow({ mode: 'closed' });
    barRoot.innerHTML = `
      <style>
        .bar {
          position: fixed;
          display: none;
          align-items: center;
          gap: 6px;
          padding: 5px 8px;
          border-radius: 10px;
          background: rgba(15, 23, 42, 0.90);
          backdrop-filter: blur(10px);
          border: 1px solid rgba(99, 102, 241, 0.55);
          box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
          font: 600 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          color: #f8fafc;
          pointer-events: auto;
          user-select: none;
          transition: opacity 0.15s ease;
        }
        .bar.visible { display: inline-flex; }
        .badge {
          width: 8px; height: 8px; border-radius: 50%;
          background: #22c55e; box-shadow: 0 0 8px #22c55e;
        }
        select {
          background: rgba(30, 41, 59, 0.95);
          color: #e2e8f0;
          border: 1px solid rgba(148, 163, 184, 0.35);
          border-radius: 6px;
          padding: 4px 6px;
          font-size: 11px;
          font-weight: 600;
          cursor: pointer;
          outline: none;
        }
        button {
          border: none;
          border-radius: 6px;
          padding: 5px 9px;
          font-size: 11px;
          font-weight: 700;
          cursor: pointer;
          color: #fff;
          background: linear-gradient(135deg, #6366f1, #4f46e5);
          transition: filter 0.15s;
        }
        button:hover { filter: brightness(1.12); }
        button.ghost {
          background: rgba(51, 65, 85, 0.85);
          color: #cbd5e1;
          padding: 5px 7px;
        }
      </style>
      <div class="bar" id="mvBar">
        <span class="badge"></span>
        <select id="mvFmt" title="Hedef Format">
          <option value="mp4">MP4 (En Yüksek)</option>
          <option value="mkv">MKV</option>
          <option value="webm">WebM</option>
          <option value="mp3">MP3 320k</option>
          <option value="m4a">M4A / AAC</option>
          <option value="wav">WAV</option>
        </select>
        <button id="mvDlBtn">İndir</button>
        <button class="ghost" id="mvPanelBtn" title="Yan Paneli Aç">Panel</button>
        <button class="ghost" id="mvCloseBtn" title="Gizle">×</button>
      </div>
    `;
    (document.documentElement || document.body).appendChild(hostEl);

    const bar = barRoot.getElementById('mvBar');
    const fmtSel = barRoot.getElementById('mvFmt');
    const dlBtn = barRoot.getElementById('mvDlBtn');
    const panelBtn = barRoot.getElementById('mvPanelBtn');
    const closeBtn = barRoot.getElementById('mvCloseBtn');

    bar.addEventListener('mouseenter', () => { if (hideTimer) clearTimeout(hideTimer); });
    bar.addEventListener('mouseleave', () => scheduleHideBar());

    dlBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      e.preventDefault();
      const fmt = fmtSel.value || 'mp4';
      dlBtn.textContent = 'Başlatıldı ✓';
      await triggerQuickVideoDownload(activeVideo, fmt);
      setTimeout(() => { dlBtn.textContent = 'İndir'; }, 1800);
    });

    panelBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      e.preventDefault();
      const list = await MV.sendBG({ type: MV.MSG.LIST_MEDIA });
      if (list && typeof list.tabId === 'number') {
        MV.sendBG({ type: MV.MSG.OPEN_SIDEPANEL, tabId: list.tabId });
      }
    });

    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (activeVideo) dismissedVideos.add(activeVideo);
      hideFloatingBar();
    });
  }

  async function triggerQuickVideoDownload(videoEl, container) {
    const pageUrl = location.href;
    // 1. YouTube direct full-engine download
    if (/youtube\.com\/(watch|shorts|live)|youtu\.be\//i.test(pageUrl)) {
      await MV.sendBG({
        type: MV.MSG.DOWNLOAD_MEDIA,
        pageUrl,
        target: { container, height: 2160 },
        item: {
          url: pageUrl,
          pageUrl,
          kind: 'youtube',
          container: 'mp4',
          category: 'video',
          site: 'youtube',
          title: document.title.replace(/\s*-\s*YouTube$/i, '').trim() || 'YouTube Video'
        }
      });
      return;
    }

    // 1b. Instagram / Facebook: download the WATCH card (clean ladder + guaranteed audio), never the
    // raw ABR chunk that happens to be in the <video src> (that would produce a silent file).
    if (MV.social && MV.social.isSocialSiteUrl(pageUrl)) {
      const npInfo = await detectNowPlaying().catch(() => null);
      if (npInfo && npInfo.key) MV.sendBG({ type: MV.MSG.NOW_PLAYING, info: npInfo });
      const list = await MV.sendBG({ type: MV.MSG.LIST_MEDIA });
      const watchCard = ((list && list.items) || []).find((i) => i.nowPlaying && i.category === 'video' && i.kind !== 'mse')
        || ((list && list.items) || []).find((i) => i.watchOnly);
      if (watchCard) {
        await MV.sendBG({
          type: MV.MSG.DOWNLOAD_MEDIA,
          tabId: list.tabId,
          pageUrl,
          target: { container, height: 2160 },
          explicitVariant: false,
          item: watchCard
        });
        return;
      }
    }

    // 2. Direct non-blob <video> src if available
    const src = videoEl && (videoEl.currentSrc || videoEl.src);
    if (src && !/^blob:/i.test(src)) {
      const cls = MV.classify({ url: src }) || { kind: 'video', container: 'mp4', category: 'video' };
      const anchorKey = postAnchorOf(videoEl) ? MV.extractPostKey(postAnchorOf(videoEl), src, cls.mediaGroupId, cls.streamId) : null;
      // Pin this exact element first so the download can never resolve to another feed video.
      const npInfo = await detectNowPlaying().catch(() => null);
      if (npInfo && npInfo.key) MV.sendBG({ type: MV.MSG.NOW_PLAYING, info: npInfo });
      await MV.sendBG({
        type: MV.MSG.DOWNLOAD_MEDIA,
        explicitVariant: true,
        pageUrl,
        target: { container, height: 2160 },
        item: {
          url: src,
          pageUrl,
          kind: cls.kind,
          container: cls.container,
          category: cls.category,
          streamId: cls.streamId || null,
          dashId: cls.dashId || null,
          assetId: cls.assetId || null,
          postKey: anchorKey || null,
          site: MV.siteOf(pageUrl),
          title: document.title || 'video'
        }
      });
      return;
    }

    // 3. Otherwise use the pinned "Şu An Oynatılan" card (or best captured stream of this tab)
    const npInfo = await detectNowPlaying().catch(() => null);
    if (npInfo && npInfo.key) MV.sendBG({ type: MV.MSG.NOW_PLAYING, info: npInfo });
    const res = await MV.sendBG({ type: MV.MSG.LIST_MEDIA });
    const items = (res && res.items) || [];
    const best = items.find((i) => i.nowPlaying && i.kind !== 'mse')
      || items.find((i) => i.kind === 'hls' || i.kind === 'dash' || i.kind === 'video')
      || items.find((i) => i.kind === 'mse');
    if (best) {
      await MV.sendBG({
        type: MV.MSG.DOWNLOAD_MEDIA,
        tabId: res.tabId,
        pageUrl,
        target: { container, height: 2160 },
        item: best
      });
    }
  }

  function positionFloatingBar(video) {
    if (!floatingEnabled || !video || dismissedVideos.has(video)) return;
    const rect = video.getBoundingClientRect();
    if (rect.width < 220 || rect.height < 130) return;
    ensureFloatingBar();
    activeVideo = video;
    const bar = barRoot.getElementById('mvBar');
    const top = Math.max(8, rect.top + 10);
    const left = Math.max(8, Math.min(window.innerWidth - 290, rect.right - 285));
    bar.style.top = `${top}px`;
    bar.style.left = `${left}px`;
    bar.classList.add('visible');
    if (hideTimer) clearTimeout(hideTimer);
  }

  function scheduleHideBar() {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => hideFloatingBar(), 900);
  }

  function hideFloatingBar() {
    if (!barRoot) return;
    const bar = barRoot.getElementById('mvBar');
    if (bar) bar.classList.remove('visible');
  }

  document.addEventListener('mouseover', (e) => {
    if (!floatingEnabled) return;
    const v = e.target && e.target.closest ? e.target.closest('video') : null;
    if (v) positionFloatingBar(v);
  }, { passive: true });

  document.addEventListener('mouseout', (e) => {
    const v = e.target && e.target.closest ? e.target.closest('video') : null;
    if (v) scheduleHideBar();
  }, { passive: true });

  function arrayBufferToBase64(ab) {
    const u8 = new Uint8Array(ab);
    const CHUNK = 0x8000;
    const parts = [];
    for (let i = 0; i < u8.byteLength; i += CHUNK) {
      parts.push(String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK)));
    }
    return btoa(parts.join(''));
  }

  // ---- 3b. (v2.7) The old page->background "test relay" was removed: any web page could use it to
  // drive the service worker (read other tabs, start downloads). The harness talks to the SW directly.

  // ---- 4. Handle Background RPCs (CDM_GET_META, GET_YT_CONTEXT, YT_PAGE_FETCH_CHUNK, SETTINGS_UPDATED, MSE_EXPORT, MV_SCAN_NOW) ----
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return false;
    if (msg.type === 'CDM_GET_META' || msg.type === MV.MSG.GET_META) {
      if (window !== window.top) return false;
      sendResponse(collectPageMeta(msg.videoId || null, null));
      return false;
    }
    // v2.2 — read a playlist/manifest the page itself just loaded (HLS master -> quality ladder).
    // Only same tab, only text manifests, only up to maxBytes: never a blind proxy.
    // v2.2.3 — tube sites publish their quality table in the page itself (pornhub flashvars,
    // xhamster window.initials, xvideos html5player.setVideo*). This is the same "read the page's own
    // structured data" approach that Instagram/Facebook use, and the only way to see EVERY quality.
    if (msg.type === (MV.MSG.TUBE_SOURCES || 'MV_TUBE_SOURCES')) {
      if (window !== window.top) return false;
      // The player's table is a PAGE GLOBAL, so it must be read in the MAIN world (an isolated content
      // script cannot see `window.flashvars_…` / `window.initials`). Fall back to the isolated reader
      // (inline <script> tags) if the bridge is unavailable.
      callMainWorld('tube_sources', {}, 4000).then((res) => {
        // The MAIN-world answer is forwarded verbatim: trimming it here would silently drop fields
        // (this is what hid `tables` and made the SW read a stale table).
        if (res && res.ok && Array.isArray(res.streams)) {
          sendResponse(Object.assign({}, res, { pageUrl: res.pageUrl || location.href, docTitle: res.docTitle || document.title }));
          return;
        }
        sendResponse({ ok: false, error: 'page world bridge unavailable', pageUrl: location.href, docTitle: document.title });
      }).catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
      return true;
    }

    // v2.2.1 — diagnostics: report what the PAGE says about the current media (title identity,
    // page-level ids, player state). Used to fix title/quality mismatches on real sites instead of
    // guessing from a fixture.
    if (msg.type === (MV.MSG.COLLECT_DIAG || 'MV_COLLECT_DIAG')) {
      if (window !== window.top) return false;
      try {
        const pick = (sel, attr) => {
          const el = document.querySelector(sel);
          return el ? (attr ? el.getAttribute(attr) : el.textContent || '').trim().slice(0, 300) : null;
        };
        const metaContent = (prop) => {
          const el = document.querySelector(`meta[property="${prop}"],meta[name="${prop}"]`);
          return el ? (el.getAttribute('content') || '').trim().slice(0, 400) : null;
        };
        const ld = Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
          .map((n) => { try { return JSON.parse(n.textContent); } catch { return null; } })
          .filter(Boolean)
          .flatMap((j) => (Array.isArray(j) ? j : (Array.isArray(j['@graph']) ? j['@graph'] : [j])))
          .map((o) => ({ type: o['@type'] || null, name: o.name || o.headline || null, duration: o.duration || null }))
          .filter((o) => o && o.name);
        const videos = Array.from(document.querySelectorAll('video')).map((v, i) => {
          const r = v.getBoundingClientRect();
          return {
            idx: i,
            id: v.id || null,
            cls: (v.className || '').toString().slice(0, 80),
            src: (v.currentSrc || v.src || '').slice(0, 300),
            paused: Boolean(v.paused),
            w: Math.round(r.width), h: Math.round(r.height),
            videoWidth: v.videoWidth || 0, videoHeight: v.videoHeight || 0,
            dataAttrs: ['data-video-id', 'data-media-id', 'data-viewkey', 'data-mp4', 'data-hls']
              .map((a) => v.getAttribute(a) ? a + '=' + String(v.getAttribute(a)).slice(0, 120) : null).filter(Boolean)
          };
        });
        // Page-level ids used by tube sites (viewkey on pornhub, data-xplayer-* on xhamster, etc.)
        const pageIds = {};
        for (const el of document.querySelectorAll('[data-video-id],[data-viewkey],[data-mp4],[data-mp4-hd],[data-xplayer-meta],[data-xplayer-id]')) {
          for (const a of ['data-video-id', 'data-viewkey', 'data-mp4', 'data-mp4-hd', 'data-xplayer-id']) {
            const val = el.getAttribute && el.getAttribute(a);
            if (val && !pageIds[a]) pageIds[a] = String(val).slice(0, 200);
          }
        }
        const canonical = document.querySelector('link[rel="canonical"]');
        sendResponse({
          ok: true,
          diag: {
            url: location.href,
            documentTitle: document.title,
            canonical: canonical ? canonical.href : null,
            ogTitle: metaContent('og:title'),
            twitterTitle: metaContent('twitter:title'),
            ogImage: metaContent('og:image'),
            h1: pick('h1'),
            // The <title> of the PLAYER card, not of the page (this is where tube sites put the real clip name)
            playerTitle: pick('[class*="video-title" i],[class*="videoTitle" i],[id*="video-title" i],.title-container h1,h1.title'),
            ldJsonNames: ld.slice(0, 4),
            pageIds,
            videos,
            readyState: document.readyState
          }
        });
      } catch (err) {
        sendResponse({ ok: false, error: String((err && err.message) || err) });
      }
      return true;
    }

    if (msg.type === 'MV_TUBE_FETCH') {
      if (window !== window.top) return false;
      callMainWorld('tube_fetch', {
        url: msg.url,
        headers: msg.headers || null,
        start: msg.start == null ? null : msg.start,
        end: msg.end == null ? null : msg.end
      }, Math.max(8000, Number(msg.timeoutMs) || 20000)).then((res) => {
        sendResponse(res || { ok: false, error: 'page bridge unavailable' });
      }).catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
      return true;
    }
    if (msg.type === (MV.MSG.PAGE_FETCH || 'MV_PAGE_FETCH')) {
      if (window !== window.top) return false;
      // v2.7 — only real web addresses; never file:, chrome:, data: or javascript:.
      if (!/^https?:\/\//i.test(String(msg.url || ''))) { sendResponse({ ok: false, error: 'bad-url' }); return false; }
      const maxBytes = Math.min(Number(msg.maxBytes) || 2 * 1024 * 1024, 4 * 1024 * 1024);
      (async () => {
        try {
          // v2.2.3 — some resolvers need a POST body (pornhub /video/get_media_definitions_v2).
          const body = msg.body == null ? null : (typeof msg.body === 'string' ? msg.body : new URLSearchParams(msg.body).toString());
          const res = await fetch(msg.url, {
            method: body ? 'POST' : 'GET',
            credentials: 'include',
            cache: 'no-store',
            headers: body ? { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' } : undefined,
            body: body || undefined
          });
          if (!res.ok) { sendResponse({ ok: false, status: res.status }); return; }
          const ct = res.headers.get('content-type') || '';
          const text = (await res.text()).slice(0, maxBytes);
          sendResponse({ ok: true, status: res.status, contentType: ct, text });
        } catch (e) {
          sendResponse({ ok: false, error: String((e && e.message) || e) });
        }
      })();
      return true;
    }
    if (msg.type === MV.MSG.PROBE_SOCIAL || msg.type === 'MV_PROBE_SOCIAL') {
      if (window !== window.top) return false;
      callMainWorld('get_social_ctx', {
        shortcode: msg.shortcode || null,
        videoId: msg.videoId || null,
        mediaPk: msg.mediaPk || null,
        site: msg.site || null,
        mediaKind: msg.mediaKind || null,
        storyId: msg.storyId || null,
        isolate: Boolean(msg.isolate)
      }, 12000).then((res) => {
        sendResponse(res || { ok: false });
      });
      return true;
    }
    if (msg.type === 'MV_SOCIAL_PAGE_FETCH_CHUNK') {
      if (window !== window.top) return false;
      if (!/^https?:\/\//i.test(String(msg.url || ''))) { sendResponse({ ok: false, error: 'bad-url' }); return false; }
      callMainWorld('social_fetch_chunk', {
        url: msg.url,
        start: msg.start,
        end: msg.end
      }, 60000).then((res) => {
        if (!res || !res.ok) {
          sendResponse({ ok: false, status: (res && res.status) || 0, error: (res && res.error) || 'Page proxy fetch başarısız' });
          return;
        }
        sendResponse({
          ok: true,
          status: res.status || 200,
          byteLength: res.byteLength,
          totalSize: res.totalSize || 0,
          contentType: res.contentType || '',
          b64: res.b64
        });
      });
      return true;
    }
    if (msg.type === 'MV_SCAN_NOW') {
      scanDomMedia();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === MV.MSG.SETTINGS_UPDATED && msg.settings) {
      floatingEnabled = msg.settings.floatingBar !== false;
      if (!floatingEnabled) hideFloatingBar();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'MV_NOW_PLAYING' || msg.type === MV.MSG.NOW_PLAYING) {
      detectNowPlaying().then((info) => sendResponse({ ok: true, info }));
      return true;
    }
    if (msg.type === MV.MSG.GET_YT_CONTEXT) {
      if (window !== window.top) return false;
      callMainWorld('get_yt_ctx', { videoId: msg.videoId || null }, 8000).then((res) => {
        // MAIN world answers flat: { playerResponse, signedUrls, ytcfg… }; older shapes wrapped it
        // in `ctx`. Both are accepted, and pageUrl marks a real MAIN-world answer.
        const payload = (res && res.ctx) || (res && res.playerResponse ? res : null) || latestYtCtx || {};
        sendResponse(payload);
      });
      return true;
    }
    if (msg.type === MV.MSG.YT_INNERTUBE) {
      if (window !== window.top) return false;
      callMainWorld('yt_innertube', {
        endpoint: msg.endpoint,
        headers: msg.headers,
        body: msg.body
      }, 10000).then((res) => {
        sendResponse(res || { ok: false, status: 0 });
      });
      return true;
    }
    if (msg.type === MV.MSG.YT_PAGE_FETCH_CHUNK) {
      if (window !== window.top) return false;
      callMainWorld('yt_page_fetch_chunk', {
        url: msg.url,
        start: msg.start,
        end: msg.end,
        totalHint: msg.totalHint || 0
      }, 45000).then((res) => {
        if (!res || !res.ok || !res.buf) {
          sendResponse({
            ok: false,
            status: (res && res.status) || 0,
            error: (res && res.error) || 'Page proxy fetch başarısız'
          });
          return;
        }
        sendResponse({
          ok: true,
          status: res.status || 200,
          byteLength: res.byteLength,
          totalSize: res.totalSize || 0,
          eof: Boolean(res.eof),
          b64: arrayBufferToBase64(res.buf)
        });
      });
      return true;
    }
    if (msg.type === MV.MSG.MSE_EXPORT) {
      if (!msg.mseSession) { sendResponse({ ok: false, error: 'MSE oturumu belirlenemedi; tamponlar birleştirilemez' }); return false; }
      callMainWorld('mse_export', { recId: msg.mseSession }, 15000).then((res) => {
        const tracks = (res && res.tracks) || (res && res.res && res.res.tracks) || [];
        if (!tracks.length) {
          sendResponse({ ok: false, error: 'MSE tamponu boş' });
          return;
        }
        const safeBase = MV.sanitize(msg.title || readBestPageTitle() || 'live_capture', 90);
        for (const t of tracks) {
          const url = t.blobUrl || (t.blob ? URL.createObjectURL(t.blob) : null);
          if (!url) continue;
          const ext = /webm/i.test(t.mime || '') ? 'webm' : (/mp4a|audio/i.test(t.mime || '') ? 'm4a' : 'mp4');
          const a = document.createElement('a');
          a.href = url;
          a.download = `${safeBase}_${t.id || 'mse'}.${ext}`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 60000);
        }
        sendResponse({ ok: true });
      });
      return true;
    }
    return false;
  });

  // Initial & debounced MutationObserver scans
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scanDomMedia, { once: true });
  } else {
    scanDomMedia();
  }

  let scanDebounce = null;
  const obs = new MutationObserver(() => {
    if (scanDebounce) return;
    scanDebounce = setTimeout(() => {
      scanDebounce = null;
      scanDomMedia();
    }, 1200);
  });
  obs.observe(document.documentElement || document, { childList: true, subtree: true });
})();
