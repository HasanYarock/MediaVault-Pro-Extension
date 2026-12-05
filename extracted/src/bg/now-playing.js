/* bg/now-playing.js — Şu an oynatılıyor: oynayan <video> -> kart sabitleme, meta zenginleştirme.
 * background.js tarafından importScripts ile sırayla yüklenir; hepsi aynı global kapsamı paylaşır. */
/* v2.7 — OYNATMADAN ÖĞRENME. Kullanıcının izlediği şey sayfadaki BÜYÜK, görünür, oynayan videodur.
 * Küçük önizlemeler (≈96×140) ve reklam kutuları (300×250) bu eşiğin altında kalır. Öğrenilince o
 * sekmedeki eski "akış başına kart" kartları tek karta katlanır: kart = oynayan medya + merdiveni. */
const WATCH_MIN_AREA = 90000; // px² (≈ 400×225)
function maybeLearnWatchEngine(tabId, np) {
  const pageUrl = np.pageUrl || (tabMetaByTab.get(tabId) || {}).url || '';
  const host = hostOfUrl(pageUrl);
  if (!host || isLocalTestHost(host) || !/^https?:/i.test(pageUrl)) return false;
  if (watchEngineTabs.get(tabId) === host) return false;
  if ((MV.isTubeSiteUrl && MV.isTubeSiteUrl(pageUrl)) || hasDedicatedEngine(pageUrl)) return false;
  if (!(Number(np.area) >= WATCH_MIN_AREA)) return false;
  const dur = Number(np.duration) || 0;
  if (dur > 0 && dur < 3) return false; // GIF-benzeri döngü klipleri
  watchEngineTabs.set(tabId, host);
  foldTabCardsIntoWatchBucket(tabId);
  return true;
}
function foldTabCardsIntoWatchBucket(tabId) {
  const map = capturedByTab.get(tabId);
  if (!map) return;
  const bucket = tubePendingByTab.get(tabId) || { at: Date.now(), items: [] };
  let moved = 0;
  for (const [key, c] of Array.from(map.entries())) {
    if (!c || c.isTubeWatch || c.category !== 'video' || c.kind === 'mse' || c.drm) continue;
    const entries = [{ url: c.url, height: c.height, resolution: c.resolution, kind: c.kind }]
      .concat((c.variants || []).map((v) => v && { url: v.url, height: v.height, resolution: v.resolution, kind: v.kind }))
      .filter((e) => e && typeof e.url === 'string' && /^https?:/i.test(e.url));
    const seen = new Set();
    for (const e of entries) {
      if (seen.has(e.url)) continue;
      seen.add(e.url);
      const isManifest = /\.(m3u8|mpd)(\?|#|$)/i.test(e.url) || (e.kind === 'hls' || e.kind === 'dash');
      bucket.items.push({
        rawItem: Object.assign({}, c, { url: e.url, height: e.height || c.height, resolution: e.resolution || c.resolution, kind: e.kind || c.kind }),
        cleanedUrl: e.url, streamId: c.streamId || null, streamRole: c.streamRole || 'progressive', isManifest
      });
    }
    map.delete(key);
    moved += 1;
  }
  if (!bucket.items.length) return;
  bucket.items = bucket.items.slice(-40);
  tubePendingByTab.set(tabId, bucket);
  if (moved) { persistCapturedSoon(); MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId }); }
}

function setNowPlaying(tabId, np) {
  if (typeof tabId !== 'number' || tabId < 0 || !np || !np.configured) return null;
  // v2.8 — sayfanın oynatıcılara bağlı kaynakları (sahipsiz kart kararı için). Yalnızca DOM bildirimi
  // ise (henüz hiçbir şey oynamadı) hiçbir sabitlemeye dokunulmaz.
  if (Array.isArray(np.domSrcs)) rememberDomSrcs(tabId, np.domSrcs);
  if (np.domOnly) return null;
  rememberPlayInfo(tabId, np); // v2.9 — katalog oynatmadan sonra gelirse sabitleme yeniden denenir
  // v2.2.2 — never wipe a pin just because the tab got hidden, BUT keep updating while a video is
  // still playing: opening the extension popup hides the page, and that used to freeze the pin on the
  // previous clip (the panel kept showing the old video/quality while the user was looking at it).
  if (np.hidden && !(np.found !== false && np.paused === false)) return null;
  const map = capturedByTab.get(tabId); if (!map) return null;
  const active = np.found !== false && np.paused === false && np.visible === true && !np.ended;
  if (active) maybeLearnWatchEngine(tabId, np);
  // Oynayan kart kararı Karar Merkezi'nde (bg/decide.js): kesin kimlik → kimlik belirteci.
  let card = active ? pickPlayingCard(tabId, np) : null;
  // v2.2 tube sites: the card is defined by what is PLAYING, not by what happened to be captured.
  if (active && isWatchEnginePage(tabId, np.pageUrl || (tabMetaByTab.get(tabId) || {}).url || (capturedByTab.get(tabId) && Array.from(capturedByTab.get(tabId).values()).map((c) => c.pageUrl).find(Boolean)) || '')) {
    const pageUrl = np.pageUrl || (tabMetaByTab.get(tabId) || {}).url || '';
    const activeSrc = np.src || np.currentSrc || '';
    const activeId = activeSrc ? (MV.streamIdentity({ url: activeSrc }) || ('iso:' + MV.normalizeMediaKey(activeSrc))) : null;
    const bucket = tubePendingByTab.get(tabId);
    // v2.8/v2.9 — blob/MSE oynatıcı: bekleyen akışlardan oynayan öğenin kimliğini EN GÜÇLÜ taşıyanlar
    // onundur (kart eşleşmesiyle aynı puanlama; kimlik akış adresinde yoksa sayfa kataloğundan gelir).
    const bucketItems = bucket ? bucket.items : [];
    const tokenScores = bucketItems.map((it) => {
      if (it.isManifest || !MV.idTokensOf) return 0;
      const ids = [it.cleanedUrl].concat((it.rawItem && it.rawItem.ownerIds) || [], catalogIdsForUrl(tabId, it.cleanedUrl));
      return playbackTokenScore(np, MV.idTokensOf(ids.filter(Boolean)));
    });
    const topTokenScore = Math.max(0, ...tokenScores);
    const held = bucketItems.filter((it, i) => {
      if (it.isManifest) return true; // manifests give the ladder for whatever plays in this tab
      return streamMatchesNowPlaying(np, it.cleanedUrl, it.streamId) || (topTokenScore > 0 && tokenScores[i] === topTokenScore);
    });
    const genericMatch = card; // v2.7: kept for LEARNED sites whose player is MSE-only (no URL to build from)
    card = null; // the tube card is rebuilt from what is playing, never left pointing at an old stream
    const picked = held.filter((it) => !it.isManifest)
      .sort((a, b) => (Number(b.rawItem.height) || 0) - (Number(a.rawItem.height) || 0))[0];
    const manifest = held.find((it) => it.isManifest && /\.m3u8(\?|#|$)/i.test(it.cleanedUrl));
    if (picked) {
      card = mergeIntoTubeCard(tabId, picked.rawItem, picked.cleanedUrl, picked.streamId, picked.streamRole, { fromPlayback: true }) || card;
    } else if (manifest) {
      card = mergeIntoTubeCard(tabId, Object.assign({}, manifest.rawItem, { url: manifest.cleanedUrl, kind: 'hls', container: 'mp4' }), manifest.cleanedUrl, manifest.streamId, 'progressive', { fromPlayback: true }) || card;
    } else if (activeSrc && !/\.m3u8(\?|#|$)/i.test(activeSrc)) {
      // keep the existing tube card
    } else if (activeSrc) {
      card = mergeIntoTubeCard(tabId, {
        url: activeSrc,
        pageUrl,
        kind: /mpegurl|\.m3u8/i.test(activeSrc) ? 'hls' : 'video',
        container: 'mp4',
        title: np.title || '',
        thumbnail: np.poster || null
      }, activeSrc, activeId, 'progressive', { fromPlayback: true }) || card;
    }
    if (!card && genericMatch && !(MV.isTubeSiteUrl && MV.isTubeSiteUrl(pageUrl))) card = genericMatch;
    // v2.8 — kart OYNAYAN kaynaktan kurulur: ağ yakalaması hiç eşleşmediyse (dosya adı önizleme
    // sanıldıysa, yönlendirme farklı adres verdiyse) oynatıcının canlı kaynağı kartın kendisidir.
    if (!card && activeSrc && /^https?:/i.test(activeSrc) && !Array.from(map.values()).some((c) => c.isTubeWatch)) {
      const std = snapVideoHeight(np.videoWidth, np.videoHeight, true);
      const h = std || (MV.renditionHeightFromUrl ? MV.renditionHeightFromUrl(activeSrc) : 0) || 0;
      card = mergeIntoTubeCard(tabId, {
        url: activeSrc, pageUrl,
        kind: /mpegurl|\.m3u8/i.test(activeSrc) ? 'hls' : 'video',
        container: 'mp4', height: h || undefined, resolution: h ? `${h}p` : undefined,
        title: np.title || '', thumbnail: np.poster || null
      }, activeSrc, activeId, 'progressive', { fromPlayback: true }) || null;
    }
    // v2.2 — the bucket used to be wiped on every now-playing update. The player fires timeupdate
    // constantly, so the HLS master (which arrives once) was gone before it could seed the ladder.
    if (bucket && bucket.items && bucket.items.length) {
      const keep = bucket.items.filter((it) => it.isManifest).slice(-3);
      if (keep.length) bucket.items = keep; else tubePendingByTab.delete(tabId);
    }
    // Master playlist -> full quality ladder on the SAME card (no extra cards). The manifest is the
    // ladder of whatever plays in this tab, so it is used even when the pinned stream is the
    // progressive fallback the player exposes next to it.
    // v2.2.2 — the ladder comes from every rendition the player fetched for THIS clip. Pornhub serves
    // one playlist per quality (720P_… , 1080P_…), so the master playlist alone can never list them.
    if (card && (card !== genericMatch || card.isTubeWatch)) {
      const currentPageId = pageIdentityOf(pageUrl);
      if (card && currentPageId && card.pageIdentity && currentPageId !== card.pageIdentity) {
        // SPA moved to another clip: the previous clip's renditions must go, and the newest manifest on
        // the page tells which clip is playing now.
        card.variants = (card.variants || []).filter((v) => !streamAssetOf(v.url));
        card.assetFromPlayback = false;
        card.pageIdentity = currentPageId;
        forgetEvidence(card); // önceki klibin ad/kapak kanıtı düşer
        noteTitle(card, 'page', bestTitleForTab(tabId, '', pageUrl));
        card.assetId = pickBucketAssetId(tabId) || null;
        tubeActiveAssetByTab.set(tabId, card.assetId);
      }
      const assetId = tubeActiveAssetByTab.get(tabId) || card.assetId || streamAssetOf(card.url) || pickBucketAssetId(tabId);
      if (assetId) card.assetId = assetId;
      let changed = rebuildTubeLadder(tabId, card, assetId);
      // Multi-variant masters (real HLS ladders) still add their entries on top.
      const manifestUrl = (manifest && manifest.cleanedUrl) || (/mpegurl|\.m3u8/i.test(card.url || '') ? card.url : '');
      if (manifestUrl) card.tubeMasterUrl = manifestUrl;
      if (manifestUrl && !card.tubeLadderTried && (card.tubeLadderAttempts || 0) < 3) {
        card.tubeLadderTried = true;
        resolveTubeHlsLadder(tabId, manifestUrl, card.pageUrl || pageUrl).then((ladder) => {
          if (!ladder) { card.tubeLadderTried = false; card.tubeLadderAttempts = (card.tubeLadderAttempts || 0) + 1; return; }
          if (ladder.drm) {
            MV.broadcast({ type: MV.MSG.TOAST, message: 'Bu akış DRM ile şifreli; indirilemiyor.', kind: 'error' });
            return;
          }
          // A single-variant answer is a MEDIA playlist (pornhub): keep the URL-derived ladder.
          if (ladder.tracks && (ladder.tracks.audio.length > 1 || ladder.tracks.subtitles.length)) {
            card.hlsAudioTracks = ladder.tracks.audio;
            card.hlsSubtitles = ladder.tracks.subtitles;
          }
          if (!ladder.variants.length || ladder.variants.length < 2) {
            if (!ladder.variants.length) { card.tubeLadderTried = false; card.tubeLadderAttempts = (card.tubeLadderAttempts || 0) + 1; }
            return;
          }
          card.tubeMasterRows = ladder.variants.map((v) => ({ url: v.url || v.uri, height: Number(v.height) || 0, name: v.name || '' }));
          if (ladder.tracks) {
            card.hlsAudioTracks = ladder.tracks.audio;
            card.hlsSubtitles = ladder.tracks.subtitles;
            // The plain master row (no height) is superseded by the per-height master rows.
            if (ladder.tracks.externalAudio) {
              card.variants = (card.variants || []).filter((v) => !(String(v.url).split('#')[0] === String(manifestUrl).split('#')[0] && !/#mv-h=/.test(String(v.url)) && !v.height));
            }
          }
          for (const v of ladder.variants) {
            const h = v.height || (MV.renditionHeightFromUrl ? MV.renditionHeightFromUrl(v.url) : 0);
            mergeIntoTubeCard(tabId, { url: v.url, kind: 'hls', container: 'mp4', assetId, height: h, pageUrl: card.pageUrl, title: card.title }, v.url, null, 'progressive', { fromPlayback: true });
          }
          rebuildTubeLadder(tabId, card, assetId);
          MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: card });
          persistCapturedSoon();
        }).catch(() => {});
      }
      if (changed) { MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: card }); persistCapturedSoon(); }
      // Late-arriving quality playlists for the clip we just pinned.
      scheduleTubeRebuild(tabId, assetId, 900);
      scheduleTubeRebuild(tabId, assetId, 2400);
      // v2.2.3 — authoritative source: the page's own quality table (pornhub/xhamster/xvideos).
      const cardKey = card.key;
      fetchTubePageSources(tabId, pageUrl).then(async (sources) => {
        if (!sources || !sources.streams.length) return null;
        return expandTubeRemoteSources(tabId, sources);
      }).then((sources) => {
        if (!sources || !sources.streams.length) return;
        const live = capturedByTab.get(tabId) && capturedByTab.get(tabId).get(cardKey);
        if (!live) return;
        if (applyTubePageSources(tabId, live, sources)) {
          MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: live });
          persistCapturedSoon();
        }
      }).catch(() => {});
    }
  }
  if (!card) { pinCard(tabId, null); nowPlayingByTab.delete(tabId); persistCapturedSoon(); return null; }
  pinCard(tabId, card, 'playing');
  card.nowPlayingAt = Date.now();
  card.activeStreamId = np.streamId || card.streamId || null;
  // KANIT: oynayan öğenin posteri / karesi.
  noteThumbs(card, 'poster', np.thumbnailCandidates, np.poster);
  const author = String(np.author || '').trim().slice(0, 80);
  // Öğenin erişilebilirlik etiketi ("Embedded video") medya adı değildir.
  const elemLabel = np.title && !isGenericMediaLabel(np.title) ? np.title : '';
  const description = String(np.description || elemLabel || '').replace(/\s+/g, ' ').trim().slice(0, 90);
  if (np.videoWidth && np.videoHeight) {
    const stdRes = snapVideoHeight(np.videoWidth, np.videoHeight);
    if (stdRes >= 240) {
      if (!card.resolution) card.resolution = `${stdRes}p`;
      if (!card.height) card.height = stdRes;
      if (Array.isArray(card.variants) && card.variants.length === 1 && !card.variants[0].height) {
        card.variants[0].height = stdRes;
        card.variants[0].resolution = `${stdRes}p`;
        card.variants[0].label = formatVariantLabel(card.variants[0]);
      }
    }
  }
  // KANIT: oynayan öğenin yazar/açıklaması. Kendi izleme motoru olan sosyal kart için bu motorun
  // kanıtıyla aynı sıradadır (en yeni kazanır); diğer kartlarda "öğe" sırasındadır.
  if (author || description) {
    if ((card.site === 'instagram' || card.site === 'facebook') && MV.social) {
      noteTitle(card, 'engine', MV.social.formatCleanSocialTitle({
        site: card.site,
        author: author || card.author,
        caption: description,
        title: card.title,
        shortcode: np.shortcode || card.shortcode,
        videoId: card.videoId
      }));
    } else {
      const cleanDesc = MV.social ? MV.social.stripIdentityBracketSuffix(description) : description;
      noteTitle(card, 'element', [author, cleanDesc].filter(Boolean).join(' · '));
    }
    if (author && !card.author) card.author = author;
  }
  applyCatalogToCard(tabId, card);
  decideCard(card);
  absorbSubtitleCards(tabId, card);
  // Store the PLAYBACK identity too: the tube gate needs the playing src/paused/visible state to know
  // which captured stream belongs to the video on screen (postKey alone is not enough).
  nowPlayingByTab.set(tabId, {
    postKey: card.key,
    streamId: card.streamId || null,
    at: Date.now(),
    reason: 'playing',
    found: true,
    paused: false,
    visible: true,
    idx: Number.isInteger(np.idx) ? np.idx : undefined,
    src: np.src || np.currentSrc || null,
    currentSrc: np.currentSrc || np.src || null,
    pageUrl: np.pageUrl || card.pageUrl || null,
    title: np.title || card.title || null,
    poster: np.poster || card.thumbnail || null
  });
  MV.broadcast({type:MV.MSG.MEDIA_FOUND,tabId,item:card});updateBadge(tabId);persistCapturedSoon();return card;
}

/** Sort captured cards so the pinned now-playing card is always first. */
function sortCapturedEntries(entries) {
  return entries.slice().sort((a, b) => {
    if (Boolean(a.nowPlaying) !== Boolean(b.nowPlaying)) return a.nowPlaying ? -1 : 1;
    return (b.seenAt || 0) - (a.seenAt || 0);
  });
}

function sortVariants(variants) {
  return variants.slice().sort((a, b) => {
    // Real downloadable streams always rank above live MSE fallback
    if ((a.kind === 'mse') !== (b.kind === 'mse')) return a.kind === 'mse' ? 1 : -1;
    if ((b.height || 0) !== (a.height || 0)) return (b.height || 0) - (a.height || 0);
    // Within one resolution prefer the representation that is GUARANTEED to carry sound:
    // DASH video + paired audio (auto-mux) beats a progressive fallback URL.
    const aReady = (a.hasPairedAudio || a.streamRole === 'progressive') ? 1 : 0;
    const bReady = (b.hasPairedAudio || b.streamRole === 'progressive') ? 1 : 0;
    if (bReady !== aReady) return bReady - aReady;
    const aPair = a.hasPairedAudio ? 1 : 0;
    const bPair = b.hasPairedAudio ? 1 : 0;
    if (bPair !== aPair) return bPair - aPair;
    const aFb = a.fallbackOnly ? 1 : 0;
    const bFb = b.fallbackOnly ? 1 : 0;
    if (aFb !== bFb) return aFb - bFb;
    return (b.bitrate || 0) - (a.bitrate || 0);
  });
}

/** Enrich a captured video card with page metadata (og:image, <video> poster, document.title) via CDM_GET_META. */
async function enrichTabMediaMeta(tabId, cardKey, videoId) {
  if (typeof tabId !== 'number' || tabId < 0 || !chrome.tabs || !chrome.tabs.sendMessage) return;
  const cacheKey = `${tabId}|${cardKey}`;
  const now = Date.now();
  const lastAt = metaFetchCache.get(cacheKey) || 0;
  if (now - lastAt < 3000) return;
  metaFetchCache.set(cacheKey, now);
  try {
    const res = await chrome.tabs.sendMessage(tabId, {
      type: MV.MSG.GET_META || 'CDM_GET_META',
      videoId: videoId || null
    }, { frameId: 0 });
    if (!res || !res.ok) return;
    const map = capturedByTab.get(tabId);
    const card = map && map.get(cardKey);
    if (!card) return;
    // Sayfa meta verisi yalnızca O videoya aitse kanıttır (Karar Merkezi: pageMetaBelongsTo).
    if (!pageMetaBelongsTo(tabId, card)) return;
    const mergedThumbs = MV.aggregator
      ? MV.aggregator.mergeThumbnailCandidates(res.thumbnailCandidates, res.poster, res.ogImage)
      : (Array.isArray(res.thumbnailCandidates) ? res.thumbnailCandidates.slice() : []);
    let changed = noteThumbs(card, 'pagemeta', mergedThumbs);
    if (res.title && !MV.isHashFilename(res.title)) {
      const cleanMetaTitle = MV.cleanPageTitle(res.title, card.pageUrl || '');
      if (cleanMetaTitle) {
        // Kimlik eki ("… [kod]") sayfa adıyla da korunur.
        const suffixMatch = !card.mediaSpecificTitle && card.title && card.title.match(/(\s\[[^\]]+\])$/);
        const nextTitle = suffixMatch && !cleanMetaTitle.endsWith(suffixMatch[1]) ? cleanMetaTitle + suffixMatch[1] : cleanMetaTitle;
        if (noteTitle(card, 'pagemeta', nextTitle)) changed = true;
      }
    }
    // Also persist enriched thumbnails onto matching raw captures so future groupCaptures() keeps them.
    const rawMap = rawCapturesByTab.get(tabId);
    if (rawMap && mergedThumbs.length) {
      const targetId = card.identity || card.streamId || null;
      for (const raw of rawMap.values()) {
        const rawId = MV.aggregator ? MV.aggregator.identityOf(raw) : (raw.streamId || null);
        if (targetId && rawId === targetId) {
          raw.thumbnailCandidates = mergedThumbs.slice();
          raw.thumbnail = mergedThumbs[0];
          if (res.title && !raw.title) raw.title = res.title;
        }
      }
    }
    if (changed) {
      persistCapturedSoon();
      MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: card });
    }
  } catch {
    // Tab may not have content script (e.g. chrome:// or navigating)
  }
}
