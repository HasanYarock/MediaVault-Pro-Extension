/* bg/router.js — Mesaj yönlendirici + gönderen politikası (güvenlik).
 * background.js tarafından importScripts ile sırayla yüklenir; hepsi aynı global kapsamı paylaşır. */
/* v2.7 — SENDER POLICY. Extension pages (popup, side panel, offscreen) may call every handler.
 * Content scripts run inside web pages, so they may only REPORT what they see on their own tab and
 * ask for their own tab's media; `tabId` is always forced to the sender's tab. */
const CONTENT_SCRIPT_MESSAGES = new Set([
  'GET_SETTINGS', 'PAGE_MEDIA', 'CAPTURE', 'CAPTURE_BATCH', 'YT_CTX', 'DRM_DETECTED', 'MSE_STATUS',
  'SOCIAL_ACTIVE', 'NOW_PLAYING', 'LIST_MEDIA', 'OPEN_SIDEPANEL', 'DOWNLOAD_MEDIA', 'INJECT_READY',
  'PAGE_CATALOG' // v2.9 — yalnızca veri; kendi sekmesine yazılır, boyutları sınırlı
].map((k) => MV.MSG[k]).concat(['MV_SOCIAL_ACTIVE']));
function isExtensionPageSender(sender) {
  try {
    return Boolean(sender && sender.id === chrome.runtime.id && typeof sender.url === 'string' &&
      sender.url.startsWith(chrome.runtime.getURL('')));
  } catch {
    return false;
  }
}
function applySenderPolicy(msg, sender) {
  if (isExtensionPageSender(sender)) return msg;
  if (!sender || sender.id !== chrome.runtime.id || !sender.tab || typeof sender.tab.id !== 'number') return null;
  if (!CONTENT_SCRIPT_MESSAGES.has(msg.type)) return null;
  return Object.assign({}, msg, { tabId: sender.tab.id });
}

async function onRuntimeMessage(msg, sender) {
  if (!msg || !msg.type) return false;
  if (MV.isOwnEcho && MV.isOwnEcho(msg)) return false;
  msg = applySenderPolicy(msg, sender);
  if (!msg) return { ok: false, error: 'forbidden' };

  switch (msg.type) {
      case M.GET_STATE:
      case 'MV_GET_STATE': {
        await MV.jobStore.load();
        const [tabData, history, settings] = await Promise.all([
          resolveTabMedia(msg.tabId),
          MV.jobStore.getHistory(),
          getSettings()
        ]);
        return {
          ok: true,
          tabId: tabData.tabId,
          tabUrl: tabData.tabUrl,
          tabTitle: tabData.tabTitle,
          items: tabData.items,
          jobs: MV.jobStore.all(),
          history,
          settings
        };
      }

      // v2.2.1 — diagnostics: one payload with everything needed to fix title/quality mismatches
      // (page identity + player state from the content script, capture list + ladder from here).
      case (M.DIAGNOSE || 'MV_DIAGNOSE'): {
        const tabId = msg.tabId != null ? msg.tabId : (sender && sender.tab && sender.tab.id);
        if (typeof tabId !== 'number') return { ok: false, error: 'Sekme bulunamadı.' };
        let page = null;
        let pageErr = null;
        try {
          page = await chrome.tabs.sendMessage(tabId, { type: M.COLLECT_DIAG || 'MV_COLLECT_DIAG' }, { frameId: 0 });
        } catch (err) {
          pageErr = String((err && err.message) || err);
        }
        const map = capturedByTab.get(tabId);
        const items = map ? Array.from(map.values()) : [];
        const np = nowPlayingByTab.get(tabId) || null;
        const bucket = tubePendingByTab.get(tabId);
        // Re-read the masters that were captured so the ladder evidence travels with the report.
        const masters = [];
        for (const it of (bucket ? bucket.items : []).filter((x) => x.isManifest).slice(0, 2)) {
          const text = await fetchTextViaPage(tabId, it.cleanedUrl, 40000).catch(() => null);
          const ladder = await resolveTubeHlsLadder(tabId, it.cleanedUrl, (tabMetaByTab.get(tabId) || {}).url || '').catch(() => null);
          masters.push({
            url: it.cleanedUrl,
            head: text ? text.split('\n').slice(0, 40).join('\n') : null,
            ladder: ladder && ladder.variants ? ladder.variants.map((v) => ({ h: v.height, url: v.url })) : null,
            drm: Boolean(ladder && ladder.drm)
          });
        }
        return {
          ok: true,
          report: {
            at: new Date().toISOString(),
            version: chrome.runtime.getManifest().version,
            tabId,
            tabMeta: tabMetaByTab.get(tabId) || null,
            page,
            pageErr,
            nowPlaying: np ? {
              src: String(np.src || np.currentSrc || '').slice(0, 300),
              streamId: np.streamId || null,
              found: np.found, paused: np.paused, visible: np.visible, idx: np.idx
            } : null,
            // v2.9 — sayfa kataloğu + son oynatma kimlikleri (sabitleme/ad/kapak teşhisi için)
            catalog: catalogSummary(tabId),
            lastPlay: (() => {
              const lp = lastPlayInfoByTab.get(tabId);
              if (!lp) return null;
              return { ageMs: Date.now() - lp.at, area: lp.np.area || 0, idTokens: lp.np.idTokens || [], pageTokens: lp.np.pageTokens || [], title: lp.np.title || null };
            })(),
            captured: items.map((c) => ({
              id: c.id, key: c.key, kind: c.kind, category: c.category, site: c.site,
              nowPlaying: Boolean(c.nowPlaying), orphan: Boolean(c.orphan),
              titleFrom: c.titleFrom || null, thumbFrom: c.thumbFrom || null, ownerIds: c.ownerIds || [],
              decision: decisionSummary(c), // Karar Merkezi: hangi kanıt kazandı
              title: c.title, url: String(c.url || '').slice(0, 300),
              height: c.height || null, isTubeWatch: Boolean(c.isTubeWatch),
              variants: (c.variants || []).map((v) => ({ h: v.height, url: String(v.url || '').slice(0, 200), kind: v.kind }))
            })),
            pending: (bucket ? bucket.items : []).map((i) => ({ url: i.cleanedUrl.slice(0, 200), isManifest: Boolean(i.isManifest) })),
            masters
          }
        };
      }

      case M.PAGE_MEDIA:
      case M.CAPTURE_BATCH: {
        const isExtSender = Boolean(sender && sender.url && sender.url.startsWith('chrome-extension://'));
        const tabId = (!isExtSender && sender && sender.tab && sender.tab.id != null) ? sender.tab.id : msg.tabId;
        if (typeof tabId === 'number') {
          if (msg.ogTitle || msg.pageUrl || (!isExtSender && sender && sender.tab && sender.tab.title)) {
            const prev = tabMetaByTab.get(tabId) || {};
            tabMetaByTab.set(tabId, {
              url: msg.pageUrl || (!isExtSender && sender && sender.tab && sender.tab.url) || prev.url || '',
              title: msg.title || (!isExtSender && sender && sender.tab && sender.tab.title) || prev.title || '',
              ogTitle: msg.ogTitle || prev.ogTitle || ''
            });
          }
          if (Array.isArray(msg.items)) {
            for (const it of msg.items) addCaptured(tabId, it);
          }
        }
        return { ok: true };
      }

      case M.PAGE_CATALOG: {
        if (typeof msg.tabId === 'number' && Array.isArray(msg.entries)) rememberPageCatalog(msg.tabId, msg.entries, msg.pageUrl);
        return { ok: true };
      }

      case M.CAPTURE: {
        const isExtSender = Boolean(sender && sender.url && sender.url.startsWith('chrome-extension://'));
        const tabId = (!isExtSender && sender && sender.tab && sender.tab.id != null) ? sender.tab.id : msg.tabId;
        if (typeof tabId === 'number' && msg.item) addCaptured(tabId, msg.item);
        return { ok: true };
      }

      case M.YT_CTX: {
        const isExtSender = Boolean(sender && sender.url && sender.url.startsWith('chrome-extension://'));
        const tabId = (!isExtSender && sender && sender.tab && sender.tab.id != null) ? sender.tab.id : msg.tabId;
        if (typeof tabId === 'number' && msg.ctx) {
          const prev = ytCtxByTab.get(tabId) || {};
          ytCtxByTab.set(tabId, Object.assign({}, prev, msg.ctx));
          persistCapturedSoon();
          if (msg.ctx.videoId) {
            synthesizeSiteMedia(tabId, msg.ctx.url || (!isExtSender && sender.tab && sender.tab.url), msg.ctx.title || (!isExtSender && sender.tab && sender.tab.title));
          }
        }
        return { ok: true };
      }

      case M.DRM_DETECTED: {
        const isExtSender = Boolean(sender && sender.url && sender.url.startsWith('chrome-extension://'));
        const tabId = (!isExtSender && sender && sender.tab && sender.tab.id != null) ? sender.tab.id : msg.tabId;
        // v2.1.2 — DRM cards must PROVE encryption. Sites such as SoundCloud probe
        // requestMediaKeySystemAccess('com.widevine.alpha' | playready | fps) on load even though every
        // track is a plain progressive MP3. With real Widevine present in the browser those probes
        // resolve, and the old "probe succeeded => DRM" rule produced a bogus protection card.
        // The MAIN-world hook now only reports a MediaKeys session or an encrypted MIME; everything
        // else that reaches this point is treated as a capability probe and ignored.
        const drmReason = String(msg.reason || '');
        const hasRealEvidence = drmReason === 'MediaKeys' || drmReason === 'encrypted-mime' || drmReason === 'mse-encrypted';
        if (!hasRealEvidence) return { ok: true, ignored: 'capability-probe' };
        // A real MediaKeys session only matters when there is no downloadable stream for the tab;
        // otherwise the user would see a protection card instead of the track they can grab.
        if (typeof tabId === 'number') {
          // v2.5 — SoundCloud's player probes Widevine while delivering plain AAC/MP3 HLS. A page card
          // (or any downloadable stream) means there is nothing to warn about.
          if (pageModeOf(msg.pageUrl || (tabMetaByTab.get(tabId) || {}).url || '') === 'extract') {
            return { ok: true, ignored: 'page-source-card' };
          }
          const existing = capturedByTab.get(tabId);
          const playable = existing
            ? Array.from(existing.values()).some((c) => c && c.url && !c.drm && (c.category === 'audio' || c.category === 'video'))
            : false;
          if (playable) return { ok: true, ignored: 'playable-stream-exists' };
        }
        if (typeof tabId === 'number') {
          addCaptured(tabId, {
            key: 'drm:' + (msg.pageUrl || tabId),
            url: msg.pageUrl || (!isExtSender && sender.tab && sender.tab.url) || 'drm://protected',
            kind: 'drm',
            container: 'drm',
            category: 'video',
            drm: true,
            keySystem: msg.keySystem || 'Widevine/EME',
            site: MV.siteOf(msg.pageUrl || ''),
            title: 'DRM korumalı içerik desteklenmiyor (' + (msg.keySystem || 'EME') + ')',
            drmReason
          });
        }
        return { ok: true };
      }

      case M.NOW_PLAYING: {
        const isExtSender = Boolean(sender && sender.url && sender.url.startsWith('chrome-extension://'));
        const tabId = (!isExtSender && sender && sender.tab && sender.tab.id != null) ? sender.tab.id : msg.tabId;
        if (typeof tabId !== 'number') return { ok: false };
        const pinned = setNowPlaying(tabId, Object.assign({ configured: true }, msg.info || {}));
        return { ok: Boolean(pinned), postKey: pinned ? pinned.key : null };
      }

      case M.MSE_STATUS: {
        const isExtSender = Boolean(sender && sender.url && sender.url.startsWith('chrome-extension://'));
        const tabId = (!isExtSender && sender && sender.tab && sender.tab.id != null) ? sender.tab.id : msg.tabId;
        // v5: live IG/FB tabs are watch-only — MSE buffers never become cards (YouTube parity).
        if (typeof tabId === 'number' && isSocialWatchTab(tabId, msg.pageUrl)) return { ok: true };
        // v2.5 — same rule for every one-card page (SoundCloud showed an "MSE Canlı Tampon" card).
        if (typeof tabId === 'number' && pageModeOf(msg.pageUrl || (tabMetaByTab.get(tabId) || {}).url || '') === 'extract') return { ok: true };
        // Hide small < 500 KB MSE fragments and merge >= 500 KB MSE buffers into the unified post card!
        if (typeof tabId === 'number' && msg.totalBytes >= 500 * 1024) {
          const pageUrl = msg.pageUrl || (!isExtSender && sender && sender.tab && sender.tab.url) || '';
          const session = msg.session || 'live';
          // An MSE buffer always belongs to ONE asset: keep the identity it was captured with so
          // it can never be attached to a different pre-buffered feed video's card.
          const mseStreamId = msg.streamId || MV.streamIdentity({ url: msg.sourceUrl || '', dashId: msg.dashId || null, assetId: msg.assetId || null }) || null;
          const msePostKey = mseStreamId ? `grp:${mseStreamId}` : (msg.postKey || null);
          mseByTab.set(tabId, { session, tracks: msg.tracks, size: msg.totalBytes, pageUrl, postKey: msePostKey, streamId: mseStreamId });
          addCaptured(tabId, {
            key: 'mse:' + session,
            url: pageUrl || ('mse://' + session),
            pageUrl,
            kind: 'mse',
            mseSession: session,
            streamId: mseStreamId,
            postKey: msePostKey,
            tracks: msg.tracks,
            size: msg.totalBytes,
            container: 'mp4',
            category: 'video',
            site: MV.siteOf(pageUrl),
            title: bestTitleForTab(tabId, (!isExtSender && sender && sender.tab && sender.tab.title) || '', pageUrl)
          });
        }
        return { ok: true };
      }

      case M.YT_PAGE_FETCH_CHUNK: {
        if (typeof msg.tabId === 'number' && chrome.tabs && chrome.tabs.sendMessage) {
          try {
            // Always send to frameId: 0 (top-level YouTube document) so Origin is https://www.youtube.com!
            const res = await chrome.tabs.sendMessage(msg.tabId, {
              type: M.YT_PAGE_FETCH_CHUNK,
              url: msg.url,
              start: msg.start,
              end: msg.end,
              totalHint: msg.totalHint || 0
            }, { frameId: 0 });
            return res || { ok: false, status: 0, error: 'Sekme yanıt vermedi' };
          } catch (e) {
            return { ok: false, status: 0, error: String((e && e.message) || e) };
          }
        }
        return { ok: false, status: 0, error: 'Geçersiz YouTube sekmesi' };
      }

      case 'MV_SOCIAL_PAGE_FETCH_CHUNK':
      case 'MV_PAGE_FETCH_CHUNK': {
        // Offscreen downloader -> background -> content -> MAIN world proxy fetch for Meta CDNs.
        // Replaying the signed fbcdn / cdninstagram URL inside the page keeps cookies + Referer
        // correct, which is what stops HTTP 403 on Range requests.
        if (typeof msg.tabId !== 'number' || !chrome.tabs || !chrome.tabs.sendMessage) {
          return { ok: false, status: 0, error: 'Geçersiz sekme' };
        }
        try {
          return await chrome.tabs.sendMessage(msg.tabId, {
            type: 'MV_SOCIAL_PAGE_FETCH_CHUNK',
            url: msg.url,
            start: msg.start,
            end: msg.end
          }, { frameId: 0 });
        } catch (e) {
          return { ok: false, status: 0, error: String((e && e.message) || e) };
        }
      }

      case M.GET_YT_CONTEXT: {
        const ctx = await buildLiveYtContext(msg.tabId, msg.videoId);
        // Strip function handle before serializing over chrome.runtime.onMessage
        const serializable = Object.assign({}, ctx);
        delete serializable.tabInnertubeFetch;
        return serializable;
      }

      case M.YT_INNERTUBE: {
        if (typeof msg.tabId === 'number' && chrome.tabs && chrome.tabs.sendMessage) {
          try {
            return await chrome.tabs.sendMessage(msg.tabId, {
              type: M.YT_INNERTUBE,
              endpoint: msg.endpoint,
              headers: msg.headers,
              body: msg.body
            }, { frameId: 0 });
          } catch {}
        }
        return { ok: false, status: 0 };
      }

      case M.PROBE_YOUTUBE: {
        const vid = msg.videoId || MV.youtube.extractVideoId(msg.url);
        const ctx = await buildLiveYtContext(msg.tabId, vid);
        const streams = await MV.youtube.getStreams(vid || msg.url, ctx);
        return {
          ok: true,
          meta: streams.meta || {},
          streams: streams.map((s) => ({
            itag: s.itag,
            container: s.container,
            hasVideo: s.hasVideo,
            hasAudio: s.hasAudio,
            height: s.height,
            fps: s.fps,
            bitrate: s.bitrate,
            contentLength: s.contentLength,
            language: s.language,
            audioDisplayName: s.audioDisplayName,
            isDefaultAudio: s.isDefaultAudio
          }))
        };
      }

      case M.SOCIAL_ACTIVE:
      case 'MV_SOCIAL_ACTIVE': {
        const isExtSender = Boolean(sender && sender.url && sender.url.startsWith('chrome-extension://'));
        const tabId = (!isExtSender && sender && sender.tab && sender.tab.id != null) ? sender.tab.id : msg.tabId;
        if (typeof tabId !== 'number') return { ok: false };
        const info = Object.assign({}, msg.info || {});
        if (sender && sender.tab && sender.tab.url && !tabMetaByTab.get(tabId)) {
          tabMetaByTab.set(tabId, { url: sender.tab.url, title: sender.tab.title || '', ogTitle: '' });
        }
        const card = handleSocialActive(tabId, info);
        return { ok: true, cardKey: card ? card.key : null };
      }

      case M.PROBE_SOCIAL: {
        const tabId = msg.tabId;
        if (typeof tabId !== 'number' || !chrome.tabs || !chrome.tabs.sendMessage) {
          return { ok: false, error: 'Geçersiz sekme' };
        }
        try {
          const res = await chrome.tabs.sendMessage(tabId, {
            type: M.PROBE_SOCIAL,
            shortcode: msg.shortcode || null,
            videoId: msg.videoId || null,
            mediaPk: msg.mediaPk || null,
            site: msg.site || null,
            mediaKind: msg.mediaKind || null,
            storyId: msg.storyId || null,
            isolate: Boolean(msg.isolate)
          }, { frameId: 0 });
          // ---- v5 watch-only path: MAIN world returned the resolved catalog for the watched media.
          // No `webRequest`/aggregator round-trip is needed; hand the clean variants to the card.
          if (res && res.ok && (Array.isArray(res.variants) || res.poster || res.author || res.caption)) {
            const pageActive = MV.social ? MV.social.extractActivePageMediaId((tabMetaByTab.get(tabId) || {}).url || '') : null;
            const watchKey = socialCardKeyByTab.get(tabId) || (pageActive && pageActive.cardKey);
            const watchCard = watchKey && capturedByTab.get(tabId) && capturedByTab.get(tabId).get(watchKey);
            if (watchCard) {
              applySocialProbeResult(tabId, watchCard, res);
              capturedByTab.get(tabId).set(watchKey, watchCard);
              persistCapturedSoon();
              MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: watchCard });
              const tabData = await resolveTabMedia(tabId);
              return { ok: true, item: watchCard, items: tabData.items || [] };
            }
          }
          // Give newly emitted MAIN-world captures a brief tick to settle into capturedByTab
          await new Promise((r) => setTimeout(r, 300));
          const map = capturedByTab.get(tabId);
          let targetCard = null;
          if (map) {
            const cards = Array.from(map.values());
            targetCard = (msg.cardId && cards.find((c) => c.id === msg.cardId))
              || (res && res.streamId && cards.find((c) => c.streamId === res.streamId || c.identity === res.streamId))
              || (res && res.videoId && cards.find((c) => c.videoId === String(res.videoId)))
              || cards.find((c) => c.nowPlaying)
              || null;
            if (targetCard && res) {
              if ((res.author || res.caption) && MV.social) {
                const cleanT = MV.social.formatCleanSocialTitle({
                  site: targetCard.site,
                  author: res.author || targetCard.author,
                  caption: res.caption || '',
                  title: targetCard.title,
                  shortcode: res.shortcode || targetCard.shortcode,
                  videoId: targetCard.videoId
                });
                noteTitle(targetCard, 'engine', cleanT); // KANIT; karar bg/decide.js
                if (res.author) targetCard.author = res.author;
              }
              if (res.videoWidth && res.videoHeight && !targetCard.resolution) {
                const std = snapVideoHeight(res.videoWidth, res.videoHeight);
                if (std >= 240) {
                  targetCard.resolution = `${std}p`;
                  targetCard.height = std;
                }
              }
              if (res.poster) noteThumbs(targetCard, 'poster', res.poster);
              persistCapturedSoon();
              MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: targetCard });
            }
          }
          const tabData = await resolveTabMedia(tabId);
          return { ok: true, item: targetCard, items: tabData.items || [] };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        }
      }

      case 'MV_TUBE_PAGE_FETCH': {
        // The offscreen document cannot talk to content scripts; it asks the service worker to do it.
        return fetchBytesViaPage(msg.tabId, msg.url, msg.headers || null,
          msg.start == null ? null : msg.start, msg.end == null ? null : msg.end);
      }

      case M.ENSURE_DNR: {
        if (msg.youtubeCdn) {
          return { ok: true, ruleId: await MV.dnr.ensureYoutubeCdnRule() };
        }
        if (Array.isArray(msg.hosts)) {
          const ids = await MV.dnr.ensureMultipleHosts(msg.hosts, msg.referer, msg.origin, msg.sessionId, msg.extraHeaders || null);
          return { ok: true, ruleId: ids[0] || null, ruleIds: ids };
        }
        return { ok: true, ruleId: await MV.dnr.ensureReferer(msg.sessionId, msg.targetHost, msg.referer, msg.origin) };
      }

      case M.LIST_MEDIA: {
        const tabData = await resolveTabMedia(msg.tabId);
        return Object.assign({ ok: true }, tabData);
      }

      case M.CLEAR_CAPTURED: {
        if (typeof msg.tabId === 'number') {
          capturedByTab.delete(msg.tabId);
          rawCapturesByTab.delete(msg.tabId);
          socialAudioByTab.delete(msg.tabId);
          mseByTab.delete(msg.tabId);
          clearSocialEngineState(msg.tabId);
          /* v2.6.3 — sessiz havuzlar da boşaltılmalı; yoksa kart "kaynağından" yeniden kuruluyor. */
          try { pageStreamPool.delete(msg.tabId); } catch {}
          try { pageSourceCache.delete(msg.tabId); } catch {}
          try { if (typeof clientIdByTab.delete === 'function') clientIdByTab.delete(msg.tabId); } catch {}
          /* ve SAYFA SUSTURULUR: yenileme/sayfa gezinmesi kartı geri getiremez. */
          const meta = tabMetaByTab.get(msg.tabId) || {};
          suppressTab(msg.tabId, msg.pageUrl || meta.url || '');
          updateBadge(msg.tabId);
          persistCapturedSoon();
        }
        return { ok: true };
      }

      /* v2.6.3 — "Tara" bilinçli bir yeniden yakalama isteğidir: susturmayı kaldırır. */
      case M.RESCAN_TAB: {
        if (typeof msg.tabId === 'number') {
          unsuppressTab(msg.tabId);
          await restoreSessionState().catch(() => {});
          const meta = tabMetaByTab.get(msg.tabId) || {};
          const u = msg.pageUrl || meta.url || '';
          if (u) {
            try { await synthesizeSiteMedia(msg.tabId, u, meta.title); } catch {}
            if (pageModeOf(u) === 'extract') { try { await ensurePageTrackCard(msg.tabId, u, meta.title); } catch {} }
          }
        }
        return { ok: true };
      }

      case 'MV_TEST_TUBE_GATE': {
        // Test-only relay: the SW cannot message itself, and the harness must exercise the real gate.
        const rt = await refreshTubeForDownload(msg.tabId, msg.item || {}, msg.variantHeight || null).catch(() => null);
        if (!rt) return { ok: false, error: 'gate failed' };
        if (rt.blocked) return { ok: false, error: rt.error };
        return { ok: true, item: rt.item };
      }

      case M.DOWNLOAD_MEDIA: {
        let item = msg.item || {};
        // v2.3.0 — TUBE DOWNLOAD GATE. Tube renditions and HLS signatures expire (~1h), so a card that
        // sat in the panel downloads a 404, and a clip the page already left downloads the OLD video.
        // The page's own table is re-read right before the job and the choice is re-resolved against
        // the clip that is loaded NOW: always a fresh URL, always a quality the player really offers.
        if (item.isTubeWatch && MV.tube && typeof msg.tabId === 'number') {
          const rt = await refreshTubeForDownload(msg.tabId, item, msg.variantHeight || null).catch(() => null);
          if (rt && rt.blocked) return { ok: false, error: rt.error };
          if (rt && rt.item) item = rt.item;
        }
        if (item.drm || item.kind === 'drm') {
          return { ok: false, error: 'DRM korumalı içerik desteklenmiyor' };
        }
        /* v2.6.5 — kart kurulurken manifest çözülemediyse indirmeyi boşuna başlatmayalım:
         * kullanıcıya NE olduğunu söyle. (image-19: "HLS: geçerli bir m3u8 değil" yerine sebep.) */
        const chosenVarEarly = Array.isArray(item.variants)
          ? (item.variants.find((v) => v && v.url === item.url) || null)
          : null;
        if (chosenVarEarly && chosenVarEarly.resolveError && !/[?&]client_id=/.test(String(item.url || ''))) {
          const live = Array.isArray(item.variants) ? item.variants.find((v) => v && v.url && !v.resolveError) : null;
          if (live) {
            item = Object.assign({}, item, { url: live.url, kind: live.kind || item.kind, container: live.container || item.container });
          } else {
            return {
              ok: false,
              error: 'Akış adresi çözülemedi (' + chosenVarEarly.resolveError + '). Sayfayı yenileyip bir kez oynatın; ' +
                'eklenti imzayı yakalayınca indirme çalışır.'
            };
          }
        }
        // v2.5 — PAGE-SOURCE GATE (SoundCloud): the signed CDN URLs live ~1 h, so the page's own
        // catalogue is re-read right before the job (same rule as the tube gate above). This is what
        // makes "İndir" work even when the card sat in the panel for a long time.
        if ((item.singleCard || item.trackId) && typeof msg.tabId === 'number' && MV.cardCore) {
          try {
            pageSourceCache.delete(msg.tabId);
            const refreshed = await ensurePageTrackCard(msg.tabId, item.pageUrl || msg.pageUrl || '', item.title || '');
            const live = refreshed && Array.isArray(refreshed.variants) ? refreshed : null;
            if (live && live.variants.length) {
              /* v2.6.1 — son bir kez `client_id` ile tazele: kart panelde 1 saat durduysa URL ölmüştür. */
              if (live.needsClientId) {
                const cid = clientIdFor(msg.tabId, '');
                for (const v of live.variants) {
                  try {
                    const r = await MV.cardCore.refreshStreamUrl(v.url, { clientId: cid });
                    if (r && r.ok && r.url) v.url = r.url;
                  } catch {}
                }
                if (!cid) {
                  return {
                    ok: false,
                    error: 'Bu sitenin akışı imzalı (HTTP 401). Sayfayı yenileyip bir kez oynatın; ' +
                      'eklenti imzayı yakalayınca indirme çalışır.'
                  };
                }
              }
              const wantUrl = item.url;
              const same = live.variants.find((v) => v.url === wantUrl);
              const chosen = same || (msg.explicitVariant ? live.variants.find((v) => v.url === wantUrl) : live.variants[0]) || live.variants[0];
              item = Object.assign({}, item, {
                url: chosen.url,
                kind: chosen.kind || item.kind,
                container: chosen.container || item.container,
                key: live.key,
                variants: live.variants,
                trackId: live.trackId || item.trackId
              });
            }
          } catch {}
        }
        if (!item.videoId && msg.videoId) item.videoId = msg.videoId;
        if (!item.mediaGroupId && item.videoId) item.mediaGroupId = 'vid:' + String(item.videoId).split('_')[0];
        // v5: a watch card download always resolves to the best quality that is guaranteed to carry
        // sound (DASH representation + paired audio), never to a bare ABR chunk.
        if (item.watchOnly && Array.isArray(item.variants) && item.variants.length && !msg.explicitVariant) {
          const pairedTop = item.variants.filter((v) => v.hasPairedAudio && v.url).sort((a, b) => (b.height || 0) - (a.height || 0))[0];
          const chosen = pairedTop || item.variants.find((v) => v.url);
          if (chosen) {
            item = Object.assign({}, item, {
              url: chosen.url,
              kind: chosen.kind || 'video',
              container: chosen.container || 'mp4',
              resolution: chosen.resolution || item.resolution,
              height: chosen.height || item.height,
              streamRole: chosen.streamRole || null,
              streamId: chosen.streamId || MV.streamIdentity({ url: chosen.url, videoId: item.videoId }) || null,
              mediaGroupId: item.videoId ? 'vid:' + String(item.videoId).split('_')[0] : item.mediaGroupId,
              identity: item.videoId ? 'vid:' + String(item.videoId).split('_')[0] : undefined,
              pairedAudioUrl: chosen.pairedAudioUrl || null,
              hasPairedAudio: Boolean(chosen.pairedAudioUrl),
              fallbackUrl: chosen.fallbackUrl || null
            });
          }
        }
        // A user-selected card must never be silently replaced by the currently playing video.
        // MSE buffer export runs inside the tab's MAIN world -> content script -> downloads
        if (item.kind === 'mse' && typeof msg.tabId === 'number') {
          const res = await chrome.tabs.sendMessage(msg.tabId, {
            type: M.MSE_EXPORT,
            mseSession: item.mseSession || null,
            title: item.title || 'mse_stream'
          });
          return res || { ok: true };
        }
        // v5.4 — MEDIA-URL GATE: a social card that has no quality yet used to be queueable, and the
        // job then downloaded the PAGE itself (`https://www.instagram.com/reel/...` -> HTTP 404 / an
        // HTML error page). That produced exactly the reported symptom: an EMPTY row in "Kuyruk".
        // Never enqueue without a real media URL; refresh the ladder from the page first.
        if (item.site === 'instagram' || item.site === 'facebook') {
          const pageUrl0 = item.pageUrl || msg.pageUrl || '';
          const looksLikeMedia = (u) => typeof u === 'string' && /^https?:/i.test(u) && u !== pageUrl0 &&
            !/^https?:\/\/(www\.)?(instagram|facebook)\.com\/(reel|reels|p|tv|watch|videos?|stories)\//i.test(u);
          if (!looksLikeMedia(item.url)) {
            const keys = [];
            const m0 = capturedByTab.get(msg.tabId);
            if (m0) for (const [k, c] of m0.entries()) if (c && (c.site === 'instagram' || c.site === 'facebook')) keys.push(k);
            for (const k of keys) {
              await probeSocialMedia(msg.tabId, k, 0).catch(() => {});
              const fresh = capturedByTab.get(msg.tabId) && capturedByTab.get(msg.tabId).get(k);
              const best = fresh && Array.isArray(fresh.variants) ? fresh.variants.find((v) => v && looksLikeMedia(v.url)) : null;
              if (best) {
                item = Object.assign({}, item, {
                  url: best.url,
                  kind: best.kind || 'video',
                  container: best.container || 'mp4',
                  resolution: best.resolution || item.resolution,
                  height: best.height || item.height,
                  streamRole: best.streamRole || null,
                  pairedAudioUrl: best.pairedAudioUrl || null,
                  hasPairedAudio: Boolean(best.pairedAudioUrl),
                  videoId: fresh.videoId || item.videoId,
                  mediaGroupId: fresh.mediaGroupId || item.mediaGroupId
                });
                break;
              }
            }
            if (!looksLikeMedia(item.url)) {
              return { ok: false, error: 'Bu video için henüz indirilebilir akış bulunamadı. Sayfayı yenileyip videoyu bir kez oynatın; buton akış hazır olunca etkinleşir.' };
            }
          }
        }
        // v5.3 — IDENTITY GATE: never deliver a different video than the card promises.
        // Facebook mixes several media ids in one payload and preloads the queue, so a variant can
        // end up pointing at a neighbour. Byte/URL identity is checked here, right before download:
        // a provable mismatch is repaired from the media's OWN streams, and refused if impossible.
        if ((item.site === 'instagram' || item.site === 'facebook') && item.videoId) {
          const gate = verifySocialVariantIdentity(msg.tabId, item);
          if (!gate.ok) {
            if (gate.repaired) {
              MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId: msg.tabId, item });
            } else {
              const msg = 'Bu videonun akışı sayfada bulunamadı (başka bir videoya ait akış teslim edilmedi). Sayfayı yenileyip videoyu bir kez oynatın.';
              MV.broadcast({ type: MV.MSG.TOAST, message: msg, kind: 'error' });
              return { ok: false, error: msg };
            }
          }
        }
        // v5.4 — STALE URL GATE. Facebook media URLs carry an expiry and the CDN answers an expired
        // one with an HTML error page, which is what produced "Kaynak sunucu medya yerine hata
        // yanıtı döndürdü (in_v.mp4)". Read the first bytes through the page session first; if they
        // are not media, ask the page for a fresh URL and use that instead of failing.
        if ((item.site === 'instagram' || item.site === 'facebook') && typeof msg.tabId === 'number') {
          try {
            const head = await fetchMediaHeaderBytes(msg.tabId, item.url, 64 * 1024, 0);
            const looksHtml = (bytes) => {
              if (!bytes || bytes.length < 8) return false;
              const s0 = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 256)).trimStart().toLowerCase();
              return s0.startsWith('<!doctype html') || s0.startsWith('<html') || s0.startsWith('<head') || s0.startsWith('{"error') || s0.startsWith('<?xml');
            };
            if (head && head.bytes && looksHtml(head.bytes)) {
              const key = socialCardKeyByTab.get(msg.tabId);
              socialProbeAtByTab.delete(msg.tabId + '|' + ((MV.social && MV.social.extractActivePageMediaId(item.pageUrl || '') || {}).videoId || item.videoId || key || ''));
              await probeSocialMedia(msg.tabId, key, 0).catch(() => {});
              const fresh = capturedByTab.get(msg.tabId) && capturedByTab.get(msg.tabId).get(key);
              const best = fresh && Array.isArray(fresh.variants) ? fresh.variants.find((v) => v && v.url && /^https?:/i.test(v.url)) : null;
              if (best && best.url !== item.url) {
                item = Object.assign({}, item, {
                  url: best.url,
                  streamRole: best.streamRole || item.streamRole,
                  pairedAudioUrl: best.pairedAudioUrl || item.pairedAudioUrl,
                  hasPairedAudio: Boolean(best.pairedAudioUrl || item.pairedAudioUrl)
                });
              } else {
                return { ok: false, error: 'Medya adresi süresi dolmuş görünüyor (CDN hata sayfası döndürdü). Sayfayı yenileyip videoyu tekrar oynatın, sonra indirin.' };
              }
            }
          } catch {}
        }
        // v5.2: prove the chosen file really has a sound track BEFORE queueing it. Facebook's
        // progressive URL is often video-only; the media's own audio representation is then attached
        // so the untouched Auto-Mux path in the offscreen engine produces ONE audible MP4 (instead of
        // a silent file).
        if (item.site === 'instagram' || item.site === 'facebook') {
          try {
            const check = await ensureSocialDownloadHasAudio(typeof msg.tabId === 'number' ? msg.tabId : undefined, item);
            if (check && check.verified) {
              MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId: msg.tabId, item });
            }
          } catch {}
        }
        // v2.1.1 — YOUTUBE RESOLVE GATE: a YouTube card starts life with NO variants and NO URL
        // (the engine resolves streams on demand). The popup gate used to treat that as "social, needs
        // probing", sent PROBE_SOCIAL on a YouTube tab and silently reset the button: the click looked
        // dead. Resolve the streams here and either queue a real URL or explain exactly why not.
        if (item.kind === 'youtube' || MV.youtube.isYouTubeUrl(item.url || item.pageUrl || '') ||
            (item.site === 'youtube' && !item.url)) {
          const ytVid = item.videoId || MV.youtube.extractVideoId(item.url || item.pageUrl || '') || null;
          const looksMedia = (u) => typeof u === 'string' && /^https?:/i.test(u) && /(^|\.)googlevideo\.com$/i.test((() => { try { return new URL(u).hostname; } catch { return ''; } })());
          let resolved = null;
          if (looksMedia(item.url)) resolved = item;
          if (!resolved && ytVid) {
            try {
              const ctx = await buildLiveYtContext(msg.tabId, ytVid);
              if (ctx && ctx.playerResponse && ctx.playerResponse.streamingData) {
                const streams = await MV.youtube.getStreams(ytVid, ctx);
                const wantAudioOnly = String((msg.target && msg.target.container) || '').match(/^(mp3|m4a|opus|wav)/);
                const heightWanted = Number(msg.target && msg.target.height) || 2160;
                const vid = streams.filter((x) => x.hasVideo).sort((a, b) => (b.height || 0) - (a.height || 0))
                  .find((x) => (x.height || 0) <= heightWanted) || streams.find((x) => x.hasVideo);
                const aud = streams.filter((x) => x.hasAudio && !x.hasVideo).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] || null;
                if (wantAudioOnly && aud) {
                  resolved = Object.assign({}, item, { url: aud.url, kind: 'audio', category: 'audio', container: 'm4a', pairedAudioUrl: null, hasPairedAudio: false });
                } else if (vid) {
                  resolved = Object.assign({}, item, {
                    url: vid.url,
                    kind: 'youtube',
                    container: vid.container || 'mp4',
                    resolution: vid.height ? vid.height + 'p' : item.resolution,
                    height: vid.height || item.height,
                    hasPairedAudio: Boolean(aud && !vid.hasAudio),
                    pairedAudioUrl: (aud && !vid.hasAudio) ? aud.url : null
                  });
                }
                if (resolved) {
                  item = resolved;
                  capturedByTab.get(msg.tabId) && capturedByTab.get(msg.tabId).set(item.key || ('yt:' + ytVid), item);
                  MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId: msg.tabId, item });
                }
              }
            } catch { /* fall through to the explicit refusal below */ }
          }
          if (!resolved) {
            const reason = 'YouTube bu sayfa için akış bilgisi vermedi (bot/oturum doğrulaması). '
              + 'Tarayıcıda YouTube\'a giriş yapıp videoyu bir kez oynatın, popup\'ı yeniden açın; '
              + 'buton akış hazır olunca "İndir & Dönüştür" olarak etkinleşir.';
            MV.broadcast({ type: MV.MSG.TOAST, message: reason, kind: 'error' });
            return { ok: false, error: reason };
          }
        }
        /* v2.6.4 — MANİFEST KAPISI (image-18). Sağlayıcılar manifesti uzantısız servis ediyor
         * (`…/media/…:tracks:1/<uuid>/stream/hls`). `item.kind` 'audio' kaldığı için iş progressive
         * sanılıp playlist'in KENDİSİ indiriliyordu → 1 KB'lık, oynatılamayan "m4a". Kapı burada:
         * URL manifest ise iş HLS/DASH motoruna gider. (`offscreen.js` kırmızı çizgi — dokunulmaz.) */
        if (MV.mediaResolver && MV.mediaResolver.looksLikeManifestUrl(item.url)) {
          const isDash = /\.mpd(\?|#|$)/i.test(String(item.url || ''));
          const isAudioCard = item.category === 'audio' || item.kind === 'audio' ||
            Boolean(item.singleCard || item.trackId) || /^audio\//i.test(String(item.contentType || ''));
          item = Object.assign({}, item, { kind: isDash ? 'dash' : 'hls', manifestDetected: true });
          /* Ses kartında video hedefi anlamsız: dönüştürme motoruna ses kabı ver. */
          if (isAudioCard && msg.target && ['mp4', 'mkv', 'webm', 'mov'].includes(String(msg.target.container || '').toLowerCase())) {
            msg = Object.assign({}, msg, { target: Object.assign({}, msg.target, { container: 'm4a' }) });
          }
        }
        const job = await MV.jobStore.enqueue({
          url: item.url,
          pageUrl: item.pageUrl || msg.pageUrl || '',
          tabId: msg.tabId,
          title: item.title || 'media',
          kind: item.kind || 'video',
          trackId: item.trackId || null,          // v2.6.5 — dönen imzalı URL'lere karşı tekilleştirme
          container: (msg.target && msg.target.container) || null,
          segHosts: item.segHosts || [],
          target: msg.target || { container: 'mp4', height: 2160 },
          media: item
        });
        // IG/FB: verify the signed URL is readable from the page (extension-origin fetches are 403).
        if ((item.site === 'instagram' || item.site === 'facebook') && typeof msg.tabId === 'number' && item.url) {
          probeSocialMediaAccess(msg.tabId, item.url).then(async (probe) => {
            job.media = Object.assign({}, job.media || {}, { socialPageProxy: Boolean(probe && probe.ok), socialAccess: probe });
            if (probe && probe.ok && probe.totalSize) job.media.size = probe.totalSize;
            // job is persisted by the store on its next update

          }).catch(() => {});
        }
        return { ok: true, job };
      }

      case M.DOWNLOAD_ZIP: {
        const items = msg.items || [];
        if (!items.length) return { ok: false, error: 'ZIP için görsel seçilmedi' };
        const job = await MV.jobStore.enqueue({
          url: items[0].url,
          items,
          pageUrl: msg.pageUrl || '',
          tabId: msg.tabId,
          title: msg.title || 'images_bundle',
          kind: 'zip',
          target: { container: 'zip' },
          media: { title: msg.title || 'images_bundle', site: MV.siteOf(msg.pageUrl || items[0].url), category: 'archive', container: 'zip' }
        });
        return { ok: true, job };
      }

      case M.DELIVER_BLOB: {
        return startBrowserDownload(msg.blobUrl, msg.filename, msg.jobId);
      }

      case M.PROGRESS: {
        const tracker = speedTrackers.get(msg.jobId);
        const speedBps = (tracker && typeof msg.fetchedBytes === 'number') ? tracker.sample(msg.fetchedBytes) : undefined;
        let pct = msg.progress;
        if (pct == null && msg.total > 0 && typeof msg.downloaded === 'number') {
          pct = Math.min(99, Math.round((msg.downloaded / msg.total) * 100));
        } else if (pct == null && typeof msg.transmux === 'number') {
          pct = Math.min(99, Math.round(msg.transmux * 100));
        }
        const patch = Object.assign({}, msg);
        delete patch.type;
        delete patch.jobId;
        if (speedBps !== undefined) patch.speedBps = speedBps;
        if (pct !== undefined) patch.progress = pct;
        // v2.5 — progress is coalesced inside the store (4 snapshots/s, terminal states immediate).
        await MV.jobStore.update(msg.jobId, patch);
        return { ok: true };
      }

      case M.JOB_DONE: {
        const j = MV.jobStore.get(msg.jobId);
        speedTrackers.delete(msg.jobId);
        await MV.jobStore.update(msg.jobId, { status: 'done', progress: 100, state: 'Tamamlandı', filename: msg.filename });
        await MV.dnr.release(j && j.sessionId).catch(() => {});
        if (j) await MV.jobStore.addHistory({ id: j.id, title: j.title, filename: msg.filename, kind: j.kind, url: j.url });
        if (j && j._resolve) j._resolve();
        return { ok: true };
      }

      case M.JOB_ERROR: {
        const j = MV.jobStore.get(msg.jobId);
        speedTrackers.delete(msg.jobId);
        await MV.jobStore.update(msg.jobId, { status: 'error', state: 'Hata', error: msg.error });
        await MV.dnr.release(j && j.sessionId).catch(() => {});
        if (j && j._reject) j._reject(new Error(msg.error || 'Job failed'));
        return { ok: true };
      }

      case M.RESUME_JOB: {
        /* v2.6.1 — duraklatılmış ya da hatalı işi SADECE kullanıcı isteğiyle yeniden kuyruğa al.
         * Güncel ayarlar tazelenir (imzalı URL'ler kısa ömürlü); duraklatma sebebi temizlenir. */
        const jr = MV.jobStore.get(msg.jobId);
        if (!jr) return { ok: false, error: 'İş bulunamadı' };
        await MV.jobStore.update(msg.jobId, {
          status: 'queued',
          state: 'Sürdürülüyor…',
          error: null,
          progress: Math.max(0, Math.min(100, Number(jr.progress) || 0))
        }, { immediate: true });
        return { ok: true };
      }

      case M.CANCEL_JOB: {
        chrome.runtime.sendMessage({ type: M.CANCEL_JOB, jobId: msg.jobId }).catch(() => {});
        const j = await MV.jobStore.cancel(msg.jobId);
        if (j) await MV.dnr.release(j.sessionId).catch(() => {});
        return { ok: true };
      }

      case M.CLEAR_COMPLETED_JOBS: {
        const jobs = await MV.jobStore.clearCompleted();
        return { ok: true, jobs, history: [] };
      }

      case M.CLEAR_ALL_JOBS: {
        const cancelled = await MV.jobStore.clearAll();
        for (const c of cancelled) {
          speedTrackers.delete(c.id);
          chrome.runtime.sendMessage({ type: M.CANCEL_JOB, jobId: c.id }).catch(() => {});
          if (c.sessionId) await MV.dnr.release(c.sessionId).catch(() => {});
        }
        await MV.opfs.cleanupOrphans([]).catch(() => {});
        return { ok: true, jobs: [], history: [] };
      }

      case M.GET_JOBS: {
        const history = await MV.jobStore.getHistory();
        return { ok: true, jobs: MV.jobStore.all(), history };
      }

      case M.GET_SETTINGS:
        return { ok: true, settings: await getSettings() };

      case M.SAVE_SETTINGS:
        return { ok: true, settings: await saveSettings(msg.settings) };

      case M.GET_OPFS_STATS: {
        try {
          await ensureOffscreen();
          const st = await chrome.runtime.sendMessage({ type: 'MV_OFFSCREEN_OPFS_STATS' });
          if (st && st.ok) return st;
        } catch {}
        const localSt = await MV.opfs.getStats();
        return Object.assign({ ok: true }, localSt);
      }

      case M.CLEAR_OPFS_CACHE: {
        const activeSessions = MV.jobStore.activeSessionIds();
        try {
          await ensureOffscreen();
          const st = await chrome.runtime.sendMessage({ type: 'MV_OFFSCREEN_OPFS_CLEAR', activeSessions });
          if (st && st.ok) return st;
        } catch {}
        const localSt = await MV.opfs.clearCache(activeSessions);
        return Object.assign({ ok: true }, localSt);
      }

      case M.OPEN_SIDEPANEL: {
        if (chrome.sidePanel && msg.tabId != null) {
          await chrome.sidePanel.open({ tabId: msg.tabId }).catch(() => {});
        }
        return { ok: true };
      }

      default:
        return { ok: false, error: 'unknown_message' };
    }
}

const M = MV.MSG;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  Promise.resolve()
    .then(() => onRuntimeMessage(msg, sender))
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
  return true;
});

