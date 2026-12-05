/* bg/capture.js — Yakalama kapısı: her ağ/sayfa yakalaması buradan karta dönüşür (addCaptured).
 * background.js tarafından importScripts ile sırayla yüklenir; hepsi aynı global kapsamı paylaşır. */
function addCaptured(tabId, rawItem) {
  if (rawItem && isSuppressed(tabId, rawItem.pageUrl)) return null;
  // v5.4: late-arriving streams must upgrade the EXISTING watch card instead of waiting for the page
  // probe (Facebook only starts serving media after the player begins playing).
  try {
    const wk = socialCardKeyByTab.get(tabId);
    const wc = wk && capturedByTab.get(tabId) && capturedByTab.get(tabId).get(wk);
    const hasReal = wc && Array.isArray(wc.variants) && wc.variants.some((v) => v && /^https?:/i.test(v.url || '') && v.url !== wc.pageUrl);
    if (wc && !hasReal && enrichSocialCardFromStreams(tabId, wc) && wc.instantStream) {
      MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: wc });
    }
  } catch {}

  if (typeof tabId !== 'number' || tabId < 0 || !rawItem || !rawItem.url) return null;
  const cleanedUrl = MV.cleanMediaUrl ? MV.cleanMediaUrl(rawItem.url) : rawItem.url;
  if (MV.isNoiseUrl(cleanedUrl)) return null;
  // v2.2 — ad-exchange creatives and silent hover previews are never user media (tube sites embed
  // dozens of them). Dropping them here keeps the panel to the clip the user actually opened.
  if (MV.isAdHost && MV.isAdHost(cleanedUrl)) return null;
  // v2.8 — altyazı ayrı kart olmaz: oynayan kartın altyazı seçeneğidir. ".vtt" adlı her dosya eskiden
  // önizleme sayılıp atılıyordu; artık İÇERİĞE bakılır (küçük-resim haritası olan VTT atılır).
  if (routeSubtitleCapture(tabId, rawItem, cleanedUrl)) return null;
  const vettedSub = rawItem.subtitleVetted === true;
  // Only STREAMS get the preview filter: a gallery image under /thumb/… is real user media and used
  // to be thrown away with the tube hover previews.
  const isImageCapture = rawItem.category === 'image' || rawItem.kind === 'image' || /^image\//i.test(String(rawItem.contentType || ''));
  if (!isImageCapture && !vettedSub && MV.isPreviewStream && MV.isPreviewStream(cleanedUrl, rawItem.contentType)) return null;
  if (MV.isSegmentUrl(rawItem.url, rawItem.contentType) && rawItem.kind !== 'youtube' && rawItem.kind !== 'mse') return null;

  const meta = tabMetaByTab.get(tabId) || {};
  const effectivePageUrl = rawItem.pageUrl || meta.url || '';

  // v2.5 — ONE gate for "may this become a card?" (see src/lib/capture-rules.js). Chrome often reports
  // a manifest as text/plain; that used to classify to kind:'ignore' and silently delete the card
  // (SoundCloud's HLS). The gate re-decides the kind from the URL/content-type.
  if (MV.captureRules && !vettedSub) {
    const verdict = MV.captureRules.mayCard(Object.assign({}, rawItem, { url: cleanedUrl }), { pageUrl: effectivePageUrl });
    if (!verdict.ok) return null;
    if (verdict.kind && !rawItem.kind) rawItem = Object.assign({}, rawItem, { kind: verdict.kind });
    if (verdict.kind === 'hls' || verdict.kind === 'dash') {
      rawItem = Object.assign({}, rawItem, { kind: verdict.kind, container: verdict.kind === 'hls' ? 'hls' : 'dash' });
    }
  }

  // v2.5 — EXTRACT pages (SoundCloud): the page's own track is the ONLY card. Network captures are a
  // silent pool; nothing here may open a second card.
  if (pageModeOf(effectivePageUrl) === 'extract' && rawItem.kind !== 'image' && rawItem.category !== 'image') {
    const pageTrack = MV.captureRules ? MV.captureRules.trackIdOf(effectivePageUrl) : null;
    const capTrack = MV.captureRules ? MV.captureRules.trackIdOf(rawItem) : null;
    if (rawItem.category === 'audio' || rawItem.category === 'video' || rawItem.streamRole || /^video\/|^audio\//i.test(String(rawItem.contentType || ''))) {
      rememberPageStream(tabId, rawItem, cleanedUrl);
      // A stream that PROVES it belongs to this page's track (sndcdn id in the URL) can wake the card;
      // one that proves it belongs to ANOTHER track never can.
      if (pageTrack && capTrack && capTrack === pageTrack) {
        const has = capturedByTab.get(tabId) && Array.from(capturedByTab.get(tabId).values()).some((c) => c && c.key && String(c.key).startsWith('page:'));
        if (!has) ensurePageTrackCard(tabId, effectivePageUrl, meta.title).catch(() => {});
      }
      return null;
    }
  }

  const social = MV.inspectSocialStream ? MV.inspectSocialStream(rawItem.url, rawItem.contentType) : {};
  if (social.isSubVariant) return null;

  const streamRole = rawItem.streamRole || social.streamRole || null;
  const videoId = rawItem.videoId || social.videoId || (MV.aggregator ? MV.aggregator.extractVideoId(cleanedUrl) : null) || null;
  const vencodeTag = rawItem.vencodeTag || social.vencodeTag || (MV.aggregator ? MV.aggregator.extractVencodeTag(cleanedUrl) : null) || null;
  const mediaGroupId = rawItem.mediaGroupId || social.mediaGroupId || (videoId ? 'vid:' + videoId : null);
  const streamId = rawItem.streamId || MV.streamIdentity({
    url: cleanedUrl,
    videoId,
    dashId: rawItem.dashId || rawItem.dashManifestId || social.dashId,
    assetId: rawItem.assetId || social.assetId,
    mediaGroupId
  }) || ('iso:' + MV.normalizeMediaKey(cleanedUrl));
  const effectiveSite = MV.siteOf(effectivePageUrl || cleanedUrl);
  const isSocialVideoSite = SOCIAL_ENGINE_SITES.has(effectiveSite) || Boolean(videoId);

  let map = capturedByTab.get(tabId);
  if (!map) { map = new Map(); capturedByTab.set(tabId, map); }

  // Suppress duplicate MSE live-buffer card on YouTube whenever YOUTUBE ENGINE card exists
  if (rawItem.kind === 'mse' && effectiveSite === 'youtube' && Array.from(map.values()).some((c) => c.kind === 'youtube')) {
    return null;
  }

  // ---- v5 watch-only gate: on live instagram.com / facebook.com tabs only the media being watched
  // may exist as a card. Anything else (Meta's prefetch of neighbouring reels, feed items, init
  // probes, ABR chunk duplicates) is dropped exactly like YouTube drops googlevideo SABR noise.
  if ((effectiveSite === 'instagram' || effectiveSite === 'facebook') && isSocialWatchTab(tabId, effectivePageUrl)) {
    if (rawItem.kind === 'mse') return null;              // MSE buffers never become cards on IG/FB
    if (rawItem.category === 'image') { /* gallery images still flow through */ }
    else {
      if (rawItem.category === 'video' || rawItem.category === 'audio' || streamRole === 'audio') {
        rememberSocialStream(tabId, Object.assign({}, rawItem, { streamRole }), cleanedUrl);
        if (streamRole === 'audio' || rawItem.category === 'audio') {
          // v5.1: Facebook ships its audio track as a separate id-less `.mp4`/`.m4a` object.
          // It must be INDEXED for A/V pairing (never shown as its own card) or the download is mute.
          indexSocialAudio(tabId, cleanedUrl, videoId, mediaGroupId);
          return null;
        }
        // MAIN-world GraphQL/embedded-JSON captures of the page's own media objects carry an
        // activeHint; raw player traffic is accepted only when the catalog knows the identity.
        // v2.5 — no media identity on either side must NEVER open a second card: it goes to the silent
        // pool and the single watch card is (re)built from the page's own source.
        const belongs = rawItem.watchOnly
          ? true
          : socialStreamBelongsToActive(tabId, rawItem, cleanedUrl);
        if (!belongs) return null;
        // Audio identity is tracked for A/V pairing, never as its own card.
        if (streamRole === 'audio' || rawItem.category === 'audio') return null;
        const merged = mergeIntoSocialWatchCard(tabId, Object.assign({}, rawItem, { streamRole, videoId }));
        if (merged) {
          // The page just revealed more of its own media JSON: refresh the ladder + real metadata.
          const complete = Array.isArray(merged.variants) && merged.variants.length >= 2 &&
            merged.variants.some((v) => v.hasPairedAudio || v.streamRole === 'progressive') && merged.mediaSpecificTitle;
          if (!complete) probeSocialMedia(tabId, merged.key, 700).catch(() => {});
        }
        return merged || null;
      }
    }
  }

  // ---- v2.2 TUBE WATCH GATE --------------------------------------------------------------
  // On generic tube/player sites (pornhub, xhamster, xvideos, …) the page prefetches every hover
  // preview and autoplays ad creatives, so a naive capture list shows dozens of cards. Only the
  // stream belonging to the playing <video> becomes a card, and its sibling qualities are merged
  // into that ONE card's ladder (exactly like Instagram/Facebook watch-only).
  const tubeSite = isWatchEnginePage(tabId, effectivePageUrl || cleanedUrl);
  /* v2.7 — LEARNED player pages (any site) gate only real VIDEO streams. MSE recordings (the last
   * resort on complex sites), audio-only and subtitle tracks keep their normal path there. */
  const listedTube = Boolean(MV.isTubeSiteUrl && MV.isTubeSiteUrl(effectivePageUrl || cleanedUrl));
  const gateThis = listedTube
    ? rawItem.category !== 'image'
    : (rawItem.category === 'video' && rawItem.kind !== 'mse');
  if (tubeSite && gateThis) {
    if (rawItem.kind === 'mse') return null;
    const np = nowPlayingByTab.get(tabId);
    const activeSrc = (np && np.found && (np.src || np.currentSrc)) || '';
    const isManifest = /mpegurl|dash\+xml/i.test(String(rawItem.contentType || '')) || /\.(m3u8|mpd)(\?|#|$)/i.test(cleanedUrl);
    // A manifest on a tube page is ALWAYS the ladder of the video this tab is about to play. Its URL
    // never equals the <video src>, and it usually arrives BEFORE the first frame, so it is handled
    // outside the now-playing gate and merged into the single watch card.
    if (isManifest) {
        // The master usually arrives BEFORE the card exists, so it must survive in its own bucket
        // entry: the card is built from playback, the ladder is attached as soon as it is known.
        let bucket = tubePendingByTab.get(tabId);
        if (!bucket) { bucket = { at: Date.now(), items: [] }; tubePendingByTab.set(tabId, bucket); }
        if (!bucket.items.some((it) => it.isManifest && it.cleanedUrl === cleanedUrl)) {
          bucket.items.push({ rawItem, cleanedUrl, streamId, streamRole, isManifest: true });
        }
        const manifestAsset = streamAssetOf(cleanedUrl);
        if (manifestAsset) {
          const prevAsset = tubeActiveAssetByTab.get(tabId);
          tubeActiveAssetByTab.set(tabId, manifestAsset);
          const watch = Array.from(map.values()).find((c) => c.isTubeWatch);
          // A manifest for ANOTHER clip means the page moved on: the card must not keep the old ladder.
          // Did the user actually move to another clip? The viewkey in the URL is the page-level proof
          // (it lingers through SPA swaps, but the document title settles with it).
          const currentPageId = pageIdentityOf((nowPlayingByTab.get(tabId) || {}).pageUrl || (tabMetaByTab.get(tabId) || {}).url || '');
          const pageMoved = Boolean(currentPageId && watch && watch.pageIdentity && currentPageId !== watch.pageIdentity);
          if (watch && watch.assetFromPlayback && watch.assetId && watch.assetId !== manifestAsset && !pageMoved) {
            // Proven by playback and the page did not move: a late response from the previous page or a
            // preload — never a reason to switch clips.
            tubeActiveAssetByTab.set(tabId, watch.assetId);
          } else if (watch && watch.assetId === manifestAsset) {
            watch.assetFromPlayback = watch.assetFromPlayback || true;
          } else if (watch && watch.assetId && (prevAsset !== manifestAsset || pageMoved)) {
            watch.variants = (watch.variants || []).filter((v) => !streamAssetOf(v.url));
            watch.assetId = manifestAsset;
            watch.assetFromPlayback = false;
            if (currentPageId) watch.pageIdentity = currentPageId;
            rebuildTubeLadder(tabId, watch, manifestAsset);
            scheduleTubeRebuild(tabId, manifestAsset, 700);
            scheduleTubeRebuild(tabId, manifestAsset, 2000);
            if (watch.variants.length) {
              MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: watch });
              persistCapturedSoon();
            }
          }
        }
        const watchCard = Array.from(map.values()).find((c) => c.isTubeWatch);
        if (watchCard && watchCard.assetId && !streamAssetOf(cleanedUrl)) {
          // A bucket entry for the previous clip must not be used as a ladder for the current one.
        }
        return null;
    }
    if (np && np.found && (activeSrc || np.streamId)) {
      if (!streamMatchesNowPlaying(np, cleanedUrl, streamId)) return null;
      const card = mergeIntoTubeCard(tabId, rawItem, cleanedUrl, streamId, streamRole, { fromPlayback: true });
      if (card) MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: card });
      return card;
    }
    // Not playing yet: hold every capture in a per-tab bucket so the card is built the moment the
    // user presses play instead of showing the whole prefetch pile.
    let bucket = tubePendingByTab.get(tabId);
    if (!bucket) { bucket = { at: Date.now(), items: [] }; tubePendingByTab.set(tabId, bucket); }
    if (bucket.items.length < 40) bucket.items.push({ rawItem, cleanedUrl, streamId, streamRole, isManifest });
    return null;
  }

  // Keep socialAudioByTab index updated for audio streams
  if (streamRole === 'audio' && isSocialVideoSite) {
    let audioState = socialAudioByTab.get(tabId);
    if (!audioState) {
      audioState = { latestUrl: null, byGroup: new Map(), byIdentity: new Map() };
      socialAudioByTab.set(tabId, audioState);
    }
    if (!audioState.byIdentity) audioState.byIdentity = new Map();
    audioState.latestUrl = cleanedUrl;
    audioState.latestAt = Date.now();
    // Meta DASH audio often has NO media id at all: keep it addressable per known identity too,
    // and always as the tab's newest audio-only stream (used as the safe DASH fallback).
    for (const knownId of Array.from(map ? map.keys() : [])) {
      if (typeof knownId === 'string' && knownId.startsWith('vid:')) audioState.byIdentity.set(knownId, cleanedUrl);
    }
    if (mediaGroupId) audioState.byGroup.set(mediaGroupId, cleanedUrl);
    if (streamId) audioState.byIdentity.set(streamId, cleanedUrl);
  }

  let pairedAudioUrl = rawItem.pairedAudioUrl ? MV.cleanMediaUrl(rawItem.pairedAudioUrl) : null;
  // v5.1: A DASH video may only keep its audio track when the pair is provably compatible.
  // `pairCompatible` accepts Meta audio-only representations that carry no media id (Facebook CDN
  // sends `dash_audio_aac_*` with no `efg.video_id`) while still rejecting another video's audio.
  const pairCheck = MV.pairCompatible
    ? MV.pairCompatible({ url: cleanedUrl, videoId, dashId: rawItem.dashId, assetId: rawItem.assetId, mediaGroupId }, pairedAudioUrl)
    : MV.sameStreamIdentity({ url: cleanedUrl, videoId, dashId: rawItem.dashId, assetId: rawItem.assetId, mediaGroupId }, { url: pairedAudioUrl });
  if (pairedAudioUrl && !pairCheck) {
    pairedAudioUrl = null;
  }
  if (!pairedAudioUrl && streamRole === 'video_only' && isSocialVideoSite) {
    const audioState = socialAudioByTab.get(tabId);
    if (audioState && audioState.byIdentity && audioState.byIdentity.has(streamId)) {
      pairedAudioUrl = audioState.byIdentity.get(streamId) || null;
    }
  }

  const pageTitle = bestTitleForTab(tabId, rawItem.title, effectivePageUrl || cleanedUrl);
  const resolution = rawItem.resolution || social.resolution || null;

  const isGroupableVideo = rawItem.category === 'video' && rawItem.kind !== 'youtube' && !rawItem.drm && rawItem.kind !== 'drm';
  const isGroupableSocialAudio = streamRole === 'audio' && isSocialVideoSite && rawItem.kind !== 'youtube';

  // ---- Aggregator path (MV.aggregator.groupCaptures) ----
  if (MV.aggregator && (isGroupableVideo || isGroupableSocialAudio)) {
    let rawMap = rawCapturesByTab.get(tabId);
    if (!rawMap) { rawMap = new Map(); rawCapturesByTab.set(tabId, rawMap); }

    const incomingThumbs = MV.aggregator.mergeThumbnailCandidates(rawItem.thumbnailCandidates, rawItem.thumbnail);
    const rec = {
      url: cleanedUrl,
      kind: rawItem.kind || (isGroupableSocialAudio ? 'audio' : 'video'),
      container: rawItem.container || (isGroupableSocialAudio ? 'm4a' : 'mp4'),
      category: rawItem.category || (isGroupableSocialAudio ? 'audio' : 'video'),
      streamRole: streamRole || (isGroupableSocialAudio ? 'audio' : null),
      streamId,
      videoId,
      shortcode: rawItem.shortcode || null,
      author: rawItem.author || null,
      isActiveReel: Boolean(rawItem.isActiveReel),
      vencodeTag,
      dashId: rawItem.dashId || rawItem.dashManifestId || social.dashId || null,
      dashManifestId: rawItem.dashManifestId || rawItem.dashId || social.dashId || null,
      assetId: rawItem.assetId || social.assetId || null,
      mediaGroupId,
      postKey: rawItem.postKey || null,
      resolution,
      bitrate: rawItem.bitrate || 0,
      size: rawItem.size || null,
      pairedAudioUrl,
      hasPairedAudio: Boolean(pairedAudioUrl),
      mseSession: rawItem.mseSession || null,
      pageUrl: effectivePageUrl,
      site: effectiveSite,
      title: rawItem.title || pageTitle,
      titleSource: rawItem.titleSource || 'page',
      thumbnail: incomingThumbs[0] || null,
      thumbnailCandidates: incomingThumbs,
      seenAt: Date.now()
    };

    // Absorb pending MSE buffer if it matches this identity
    if (rawItem.kind !== 'mse' && isGroupableVideo) {
      const pendingMse = mseByTab.get(tabId);
      if (pendingMse && pendingMse.size >= 500 * 1024) {
        const identityNow = MV.aggregator.identityOf(rec);
        const belongsHere = rawItem.mseSession
          ? rawItem.mseSession === pendingMse.session
          : Boolean(pendingMse.postKey && (pendingMse.postKey === 'grp:' + identityNow || pendingMse.postKey === identityNow));
        if (belongsHere) {
          const mseRec = {
            url: pendingMse.pageUrl || effectivePageUrl,
            kind: 'mse',
            container: 'mp4',
            category: 'video',
            videoId,
            streamId,
            size: pendingMse.size,
            mseSession: pendingMse.session,
            pageUrl: effectivePageUrl,
            site: effectiveSite,
            seenAt: Date.now()
          };
          rawMap.set(identityNow + '::' + MV.aggregator.formatKeyOf(mseRec), mseRec);
          map.delete('mse:' + pendingMse.session);
        }
      }
    }

    const identity = MV.aggregator.identityOf(rec);
    const fmtKey = MV.aggregator.formatKeyOf(rec);
    const rawKey = `${identity}::${fmtKey}`;
    const prevRaw = rawMap.get(rawKey);
    if (prevRaw) {
      const mergedThumbs = MV.aggregator.mergeThumbnailCandidates(prevRaw.thumbnailCandidates, prevRaw.thumbnail, rec.thumbnailCandidates, rec.thumbnail);
      rawMap.set(rawKey, Object.assign({}, prevRaw, rec, {
        size: rec.size || prevRaw.size || null,
        bitrate: rec.bitrate || prevRaw.bitrate || 0,
        resolution: rec.resolution || prevRaw.resolution || null,
        pairedAudioUrl: rec.pairedAudioUrl || prevRaw.pairedAudioUrl || null,
        hasPairedAudio: Boolean(rec.pairedAudioUrl || prevRaw.pairedAudioUrl),
        title: (rec.titleSource === 'media' && rec.title && !MV.isHashFilename(rec.title)) ? rec.title : (prevRaw.title || rec.title),
        titleSource: (rec.titleSource === 'media' || prevRaw.titleSource === 'media') ? 'media' : 'page',
        thumbnail: mergedThumbs[0] || null,
        thumbnailCandidates: mergedThumbs
      }));
    } else {
      rawMap.set(rawKey, rec);
      // Cap raw captures per tab
      if (rawMap.size > 300) {
        const firstKey = rawMap.keys().next().value;
        if (firstKey) rawMap.delete(firstKey);
      }
    }

    // v3.0 hız: yalnız bu yakalamanın kimliği gruplanır (eskiden her yakalamada tüm sekme).
    const targetGroup = MV.aggregator.groupCapturesFor(Array.from(rawMap.values()), identity);
    if (!targetGroup) return null;

    // Suppress orphan audio-only card on social/efg streams until its matching video arrives
    if (isGroupableSocialAudio && targetGroup.category === 'audio' && (!targetGroup.variants || !targetGroup.variants.length)) {
      persistCapturedSoon();
      return null;
    }

    const cardKey = targetGroup.key;
    const prevCard = map.get(cardKey) || (rawItem.kind === 'mse' && rawItem.postKey ? map.get(rawItem.postKey) : null);

    const hasSpecificTitle = targetGroup.titleSource === 'media' && targetGroup.title && !MV.isHashFilename(targetGroup.title);
    const activePageSocial = MV.social ? MV.social.extractActivePageMediaId(effectivePageUrl) : null;
    const effectiveShortcode = targetGroup.shortcode || (prevCard && prevCard.shortcode) || null;
    const effectiveAuthor = targetGroup.author || (prevCard && prevCard.author) || null;
    // KANIT (ad): yakalamanın kendi başlığı "medya", yoksa sekme başlığı "sayfa". Önceki kartın daha güçlü
    // kanıtı kanıt deposuyla taşınır; karar bg/decide.js'te verilir.
    let titleEvidence = hasSpecificTitle ? MV.cleanPageTitle(targetGroup.title, effectivePageUrl) : pageTitle;
    if ((effectiveSite === 'instagram' || effectiveSite === 'facebook') && targetGroup.category === 'video' && MV.social) {
      titleEvidence = MV.social.formatCleanSocialTitle({
        site: effectiveSite,
        author: effectiveAuthor,
        caption: hasSpecificTitle ? targetGroup.title : '',
        title: pageTitle,
        shortcode: effectiveShortcode || (activePageSocial && activePageSocial.shortcode) || null,
        videoId: targetGroup.videoId || (activePageSocial && activePageSocial.videoId) || null
      });
    }

    const matchesActivePageReel = Boolean(
      targetGroup.isActiveReel ||
      (activePageSocial && activePageSocial.shortcode && effectiveShortcode && activePageSocial.shortcode === effectiveShortcode) ||
      (activePageSocial && activePageSocial.videoId && targetGroup.videoId && String(activePageSocial.videoId) === String(targetGroup.videoId))
    );
    const anyOtherPinned = Array.from(map.values()).some((c) => c.key !== cardKey && c.nowPlaying);
    const shouldPinNow = Boolean((prevCard && prevCard.nowPlaying) || (matchesActivePageReel && !anyOtherPinned));
    if (matchesActivePageReel && !prevCard?.nowPlaying) pinCard(tabId, null); // yeni sabit kart aşağıda kurulur

    const merged = Object.assign({}, prevCard || {}, targetGroup, {
      id: (prevCard && prevCard.id) || rawItem.id || ('m_' + Math.random().toString(36).slice(2, 10)),
      key: cardKey,
      pageUrl: effectivePageUrl || (prevCard && prevCard.pageUrl) || '',
      site: effectiveSite,
      shortcode: effectiveShortcode,
      author: effectiveAuthor,
      title: (prevCard && prevCard.title) || titleEvidence,
      nowPlaying: shouldPinNow || matchesActivePageReel,
      nowPlayingAt: (shouldPinNow || matchesActivePageReel) ? ((prevCard && prevCard.nowPlayingAt) || Date.now()) : undefined,
      nowPlayingReason: (shouldPinNow || matchesActivePageReel) ? ((prevCard && prevCard.nowPlayingReason) || 'active-reel') : undefined,
      activeStreamId: (prevCard && prevCard.activeStreamId) || targetGroup.streamId || null,
      seenAt: Date.now()
    });
    inheritEvidence(merged, prevCard);
    noteTitle(merged, hasSpecificTitle ? 'media' : 'page', titleEvidence);
    noteThumbs(merged, 'media', targetGroup.thumbnailCandidates, targetGroup.thumbnail);
    noteCaptureEvidence(merged, rawItem, cleanedUrl);
    applyCatalogToCard(tabId, merged); // sayfa kataloğu: kartın kendi adı, kapağı ve kimliği
    decideCard(merged);

    map.set(cardKey, merged);
    updateBadge(tabId);
    persistCapturedSoon();
    MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: merged });

    // Enrich with CDM_GET_META (og:image, <video> poster, document.title) when thumbnails/title are missing or new video arrived
    if (merged.category === 'video' && (!prevCard || !merged.thumbnailCandidates || !merged.thumbnailCandidates.length)) {
      enrichTabMediaMeta(tabId, cardKey, merged.videoId || null);
    }
    return merged;
  }

  // ---- Non-groupable path (YouTube, images, subtitles, DRM, standalone non-social audio) ----
  const key = rawItem.key || MV.normalizeMediaKey(cleanedUrl);
  const prev = map.get(key);
  const hasSpecificTitle = rawItem.titleSource === 'media' && rawItem.title && !MV.isHashFilename(rawItem.title);
  const titleEvidence = hasSpecificTitle ? MV.cleanPageTitle(rawItem.title, effectivePageUrl) : pageTitle;

  const merged = Object.assign({}, prev || {}, rawItem, {
    id: (prev && prev.id) || rawItem.id || ('m_' + Math.random().toString(36).slice(2, 10)),
    key,
    url: cleanedUrl,
    kind: rawItem.kind,
    container: rawItem.container,
    pageUrl: effectivePageUrl || (prev && prev.pageUrl) || '',
    site: effectiveSite,
    title: (prev && prev.title) || titleEvidence,
    resolution: resolution || (prev && prev.resolution) || null,
    size: rawItem.size || (prev && prev.size) || null,
    streamRole: streamRole || (prev && prev.streamRole) || null,
    mediaGroupId: mediaGroupId || (prev && prev.mediaGroupId) || null,
    streamId: (prev && prev.streamId) || streamId || null,
    videoId: videoId || (prev && prev.videoId) || null,
    pairedAudioUrl: pairedAudioUrl || (prev && prev.pairedAudioUrl) || null,
    hasPairedAudio: Boolean(pairedAudioUrl || (prev && prev.pairedAudioUrl)),
    thumbnail: (prev && prev.thumbnail) || rawItem.thumbnail || null,
    thumbnailCandidates: (prev && prev.thumbnailCandidates) || undefined,
    nowPlaying: Boolean(prev && prev.nowPlaying),
    seenAt: Date.now()
  });
  inheritEvidence(merged, prev);
  noteTitle(merged, hasSpecificTitle ? 'media' : 'page', titleEvidence);
  noteThumbs(merged, 'media', rawItem.thumbnailCandidates, rawItem.thumbnail);
  noteCaptureEvidence(merged, rawItem, cleanedUrl);
  applyCatalogToCard(tabId, merged); // sayfa kataloğu: kartın kendi adı, kapağı ve kimliği
  decideCard(merged);

  map.set(key, merged);
  updateBadge(tabId);
  persistCapturedSoon();
  MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: merged });
  return merged;
}
