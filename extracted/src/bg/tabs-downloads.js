/* bg/tabs-downloads.js — Sekme olayları, tarayıcı indirmesi, iş kuyruğu çalıştırıcı, menüler, alarm.
 * background.js tarafından importScripts ile sırayla yüklenir; hepsi aynı global kapsamı paylaşır. */
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const prevMeta = tabMetaByTab.get(tabId) || {};
  const nextUrl = changeInfo.url || (tab && tab.url) || prevMeta.url || '';
  const nextTitle = changeInfo.title || (tab && tab.title) || prevMeta.title || '';
  if (nextUrl || nextTitle) {
    tabMetaByTab.set(tabId, {
      url: nextUrl,
      title: nextTitle,
      ogTitle: changeInfo.url && changeInfo.url !== prevMeta.url ? '' : (prevMeta.ogTitle || '')
    });
  }
  if (changeInfo.title && changeInfo.title !== prevMeta.title && isWatchEnginePage(tabId, nextUrl || prevMeta.url || '')) {
    // The clip changed: the cached og:title belongs to the previous video.
    tabMetaByTab.set(tabId, Object.assign({}, tabMetaByTab.get(tabId) || {}, { ogTitle: '' }));
    // v2.2.3 — the player just loaded another clip: re-read its own quality table (with retries, the
    // table is emitted a moment after the title flips).
    const tubeMap = capturedByTab.get(tabId);
    const tubeCard = tubeMap ? Array.from(tubeMap.values()).find((c) => c.isTubeWatch) : null;
    if (tubeCard) scheduleTubeSourceRefresh(tabId, tubeCard.key, nextUrl || prevMeta.url || '');
  }
  if (changeInfo.title) {
    // Refresh hash-based captured item titles once the tab title finishes loading!
    const map = capturedByTab.get(tabId);
    if (map) {
      for (const it of map.values()) {
        const genericTitle = !it.title || MV.isHashFilename(it.title) || /^(Instagram|Facebook|X|Media)_/i.test(it.title);
        // v2.2.2 — tube cards used to keep the previous clip's title forever, because a *plausible*
        // (but stale) title was never refreshed. On tube sites the page title IS the clip name, so it
        // is refreshed whenever the document title settles after navigation.
        const isTube = Boolean(it.isTubeWatch) || isWatchEnginePage(tabId, it.pageUrl || nextUrl || '');
        if (genericTitle || isTube) {
          const fresh = bestTitleForTab(tabId, '', nextUrl || it.pageUrl);
          if (fresh && noteTitle(it, 'page', fresh)) it.titleRefreshedAt = Date.now(); // KANIT: yeni sekme başlığı
        }
      }
      persistCapturedSoon();
      MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: null });
    }
  }
  if (changeInfo.url && MV.social && MV.social.isSocialSiteUrl(changeInfo.url)) {
    // ---- v5: SPA navigation between reels/posts/videos on instagram.com / facebook.com.
    // The URL is authoritative: drop every card of the previous media and synthesize exactly ONE
    // clean watch card for the new one (YouTube's `watch?v=` behaviour), then resolve qualities.
    const activeSocial = MV.social.extractActivePageMediaId(changeInfo.url);
    if (activeSocial) {
      if (prevMeta.url !== changeInfo.url) {
        capturedByTab.delete(tabId);
        rawCapturesByTab.delete(tabId);
        mseByTab.delete(tabId);
        socialAudioByTab.delete(tabId);
        clearSocialEngineState(tabId);
        ensureSocialWatchCard(tabId, activeSocial, changeInfo.url, tab && tab.title);
      }
    } else if (!activeSocial && prevMeta.url !== changeInfo.url) {
      // Left the media page (e.g. back to the feed/home): no watch card may survive.
      capturedByTab.delete(tabId);
      rawCapturesByTab.delete(tabId);
      mseByTab.delete(tabId);
      clearSocialEngineState(tabId);
      updateBadge(tabId);
      persistCapturedSoon();
    }
  }
  if (changeInfo.status === 'loading' && changeInfo.url && prevMeta.url !== changeInfo.url) {
    // Only clear captures belonging to a PREVIOUS page; preserve early webRequest/content
    // captures that already raced in for `changeInfo.url` (including origin-only `details.initiator`).
    let newOrigin = '';
    try { newOrigin = new URL(changeInfo.url).origin; } catch {}
    const belongsToNewPage = (it) => {
      if (!it || !it.pageUrl) return false;
      if (it.pageUrl === changeInfo.url) return true;
      if (newOrigin && it.pageUrl === newOrigin && (!prevMeta.url || !prevMeta.url.startsWith(newOrigin))) return true;
      return false;
    };
    const capMap = capturedByTab.get(tabId);
    if (capMap) {
      for (const [k, it] of capMap.entries()) {
        if (!belongsToNewPage(it)) capMap.delete(k);
      }
      if (!capMap.size) capturedByTab.delete(tabId);
    }
    const rawMap = rawCapturesByTab.get(tabId);
    if (rawMap) {
      for (const [k, it] of rawMap.entries()) {
        if (!belongsToNewPage(it)) rawMap.delete(k);
      }
      if (!rawMap.size) rawCapturesByTab.delete(tabId);
    }
    if (!capturedByTab.has(tabId)) {
      socialAudioByTab.delete(tabId);
      mseByTab.delete(tabId);
    }
    domSrcsByTab.delete(tabId); // eski sayfanın DOM kaynakları geçersiz; içerik betiği yenisini bildirir
    tabSubtitlesByTab.delete(tabId); // altyazılar önceki klibe aitti
    lastPlayInfoByTab.delete(tabId); // sayfa kataloğu KALIR: tek sayfa uygulamasında liste verisi gezinmeden önce gelir
    updateBadge(tabId);
    synthesizeSiteMedia(tabId, changeInfo.url, tab && tab.title);
  } else if (changeInfo.status === 'complete' && tab && tab.url) {
    synthesizeSiteMedia(tabId, tab.url, tab.title);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  forgetFocusState(tabId);
  forgetPageCatalog(tabId);
  watchEngineTabs.delete(tabId);
  suppressedTabs.delete(tabId);
  capturedByTab.delete(tabId);
  rawCapturesByTab.delete(tabId);
  tabMetaByTab.delete(tabId);
  socialAudioByTab.delete(tabId);
  mseByTab.delete(tabId);
  ytCtxByTab.delete(tabId);
  clearSocialEngineState(tabId);
  scanNowAtByTab.delete(tabId);
  persistCapturedSoon();
});

// ---- Safe chrome.downloads delivery + Post-Completion OPFS Cleanup ----
function fallbackFilename(filename, level) {
  const slash = Math.max(filename.lastIndexOf('/'), filename.lastIndexOf('\\'));
  const dir = slash >= 0 ? filename.slice(0, slash + 1) : '';
  const base = slash >= 0 ? filename.slice(slash + 1) : filename;
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot) : '.mp4';
  if (level === 1) {
    const clean = (dot > 0 ? base.slice(0, dot) : base).replace(/[^a-zA-Z0-9 _.-]/g, '').trim();
    if (clean) return dir + clean + ext;
  }
  return 'MediaVault/media_' + Date.now().toString(36) + ext;
}

async function startBrowserDownload(blobUrl, filename, jobId) {
  let candidate = filename;
  for (let level = 0; level <= 2; level++) {
    try {
      const dlId = await chrome.downloads.download({
        url: blobUrl,
        filename: candidate,
        conflictAction: 'uniquify',
        saveAs: false
      });
      if (typeof dlId === 'number') downloadToJob.set(dlId, jobId);
      return { ok: true, downloadId: dlId, filename: candidate };
    } catch (e) {
      if (level >= 2) return { ok: false, error: String((e && e.message) || e) };
      candidate = fallbackFilename(filename, level + 1);
    }
  }
  return { ok: false, error: 'İndirme başlatılamadı' };
}

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta || !delta.state) return;
  const st = delta.state.current;
  if (st !== 'complete' && st !== 'interrupted') return;
  const jobId = downloadToJob.get(delta.id);
  if (!jobId) return;
  downloadToJob.delete(delta.id);
  chrome.runtime.sendMessage({ type: 'MV_CLEANUP_DELIVERY', jobId }).catch(() => {});
});

// ---- Job Queue Pump -> Offscreen Execution ----
MV.jobStore.setRunner(async (job) => {
  await ensureOffscreen();
  const settings = await getSettings();
  job.settings = settings;
  // v3.1 — aynı sayı hem HLS/DASH segment hem tek dosya paralel Range bağlantısıdır; düşük kaynakta ≤2.
  job.concurrency = settings.lowResource ? Math.min(2, settings.concurrency || 6) : (settings.concurrency || 6);

  // Register DNR Referer/Origin headers for YouTube and Social CDNs (including pairedAudioUrl!)
  if (job.kind === 'youtube') {
    await MV.dnr.ensureYoutubeCdnRule().catch(() => {});
  } else {
    const urlsToAuthorize = [job.url];
    if (job.media && job.media.pairedAudioUrl) urlsToAuthorize.push(job.media.pairedAudioUrl);
    for (const u of urlsToAuthorize) {
      const host = MV.hostOf(u);
      if (!host) continue;
      try {
        const hdrs = MV.dnr.canonicalHeadersForPage
          ? MV.dnr.canonicalHeadersForPage(job.pageUrl, u)
          : { origin: job.pageUrl ? new URL(job.pageUrl).origin : '', referer: job.pageUrl || '' };
        await MV.dnr.ensureReferer(job.sessionId, host, hdrs.referer, hdrs.origin);
      } catch {}
    }
  }

  speedTrackers.set(job.id, new MV.SpeedTracker());

  // v5: IG/FB signed CDN URLs must be read through the page (extension-origin fetches are 403).
  // Verify access right before the job starts so the offscreen engine never writes a tiny error
  // page into the OPFS buffer (which used to surface as a "video without sound / broken file").
  if ((job.media && (job.media.site === 'instagram' || job.media.site === 'facebook')) ||
      (job.pageUrl && MV.social && MV.social.isSocialSiteUrl(job.pageUrl))) {
    if (typeof job.tabId === 'number' && job.url) {
      try {
        const probe = await probeSocialMediaAccess(job.tabId, job.url);
        job.media = Object.assign({}, job.media || {}, {
          socialPageProxy: Boolean(probe && probe.ok),
          socialAccess: probe,
          site: (job.media && job.media.site) || (MV.social ? (MV.social.isInstagramUrl(job.pageUrl) ? 'instagram' : 'facebook') : null)
        });
        if (probe && probe.ok && probe.totalSize) job.media.size = probe.totalSize;
      } catch {}
    }
  }

  return new Promise((resolve, reject) => {
    job._resolve = resolve;
    job._reject = reject;
    chrome.runtime.sendMessage({ type: 'MV_OFFSCREEN_EXEC', job }).catch(reject);
  });
});

// ---- Context Menus & Side Panel ----
function setupMenus() {
  if (!chrome.contextMenus) return;
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'mv-download-page',
      title: 'MediaVault Pro ile bu sayfadaki medyayı indir',
      contexts: ['page', 'video', 'audio']
    });
    chrome.contextMenus.create({
      id: 'mv-open-sidepanel',
      title: 'MediaVault Pro Yan Panelini Aç',
      contexts: ['all']
    });
  });
}

if (chrome.contextMenus && chrome.contextMenus.onClicked) {
  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (!tab || typeof tab.id !== 'number') return;
    if (info.menuItemId === 'mv-open-sidepanel' && chrome.sidePanel) {
      chrome.sidePanel.open({ tabId: tab.id }).catch(() => {});
      return;
    }
    if (info.menuItemId === 'mv-download-page') {
      const url = info.srcUrl || tab.url;
      const cls = MV.classify({ url }) || { kind: 'video', container: 'mp4', category: 'video' };
      await MV.jobStore.enqueue({
        url,
        pageUrl: tab.url,
        tabId: tab.id,
        title: tab.title || 'media',
        kind: MV.youtube.isYouTubeUrl(url) ? 'youtube' : cls.kind,
        target: { container: 'mp4', height: 2160 },
        media: { title: tab.title || 'media', site: MV.siteOf(tab.url), category: cls.category, container: cls.container }
      });
    }
  });
}

// ---- Periodic Heartbeat & Safe Orphan Cleanup ----
chrome.alarms.create('mv-heartbeat', { periodInMinutes: 5 });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'mv-heartbeat') return;
  const activeSessions = MV.jobStore.activeSessionIds();
  await MV.dnr.cleanupOrphans(activeSessions).catch(() => {});
  await MV.opfs.cleanupOrphans(activeSessions).catch(() => {});
});
