/* messaging.js — Unified message-type constants + cross-context RPC helpers.
 * Model: MAIN <-> content(isolated) <-> background (SW) <-> offscreen & UI (popup/sidepanel). */
(function (root) {
  const MV = (root.MV = root.MV || {});

  MV.MSG = {
    // Full UI state sync (Popup & Side Panel initial boot + live updates)
    GET_STATE: 'getState',
    STATE: 'MV_STATE',

    // Captured media discovery & management
    LIST_MEDIA: 'MV_LIST_MEDIA',
    MEDIA_FOUND: 'MV_MEDIA_FOUND',
    PAGE_MEDIA: 'MV_PAGE_MEDIA',
    PAGE_CATALOG: 'MV_PAGE_CATALOG', // v2.9 — sayfa JSON kataloğu (akış yolu → kimlik/başlık/kapak)
    CAPTURE: 'MV_CAPTURE',
    CAPTURE_BATCH: 'MV_CAPTURE_BATCH',
    CLEAR_CAPTURED: 'MV_CLEAR_CAPTURED',
    RESCAN_TAB: 'MV_RESCAN_TAB',   // v2.6.3 — Temizle'nin susturmasını kaldır, yeniden yakala

    // YouTube, MSE & DRM bridges
    YT_CTX: 'MV_YT_CTX',
    GET_YT_CONTEXT: 'MV_GET_YT_CTX',
    YT_INNERTUBE: 'MV_YT_INNERTUBE',
    YT_PAGE_FETCH_CHUNK: 'MV_YT_PAGE_FETCH_CHUNK',
    PROBE_YOUTUBE: 'MV_PROBE_YOUTUBE',
    PROBE_SOCIAL: 'MV_PROBE_SOCIAL',
    PAGE_FETCH: 'MV_PAGE_FETCH',
    SOCIAL_ACTIVE: 'MV_SOCIAL_ACTIVE',
    DRM_DETECTED: 'MV_DRM_DETECTED',
    DRM: 'MV_DRM_DETECTED',
    MSE_STATUS: 'MV_MSE_STATUS',
    MSE_EXPORT: 'MV_MSE_EXPORT',

    // "Şu An Oynatılıyor" detection (visible / playing <video> pinning)
    NOW_PLAYING: 'MV_NOW_PLAYING',
    NOW_PLAYING_FOUND: 'MV_NOW_PLAYING_FOUND',

    // Metadata enrichment (og:image, video poster, document.title -> thumbnailCandidates)
    GET_META: 'CDM_GET_META',

    // Download, conversion, ZIP & Offscreen delivery
    DOWNLOAD_MEDIA: 'MV_DOWNLOAD_MEDIA',
    REQUEST_DOWNLOAD: 'MV_DOWNLOAD_MEDIA',
    DOWNLOAD_ZIP: 'MV_DOWNLOAD_ZIP',
    DELIVER_BLOB: 'MV_DELIVER_BLOB',
    PROGRESS: 'MV_PROGRESS',
    JOB_DONE: 'MV_JOB_DONE',
    JOB_ERROR: 'MV_JOB_ERROR',
    CANCEL_JOB: 'MV_CANCEL_JOB',
    RESUME_JOB: 'MV_RESUME_JOB',   // v2.6.1 — yalnız kullanıcı onayıyla yeniden deneme
    CLEAR_COMPLETED_JOBS: 'MV_CLEAR_COMPLETED_JOBS',
    CLEAR_ALL_JOBS: 'MV_CLEAR_ALL_JOBS',
    GET_JOBS: 'MV_GET_JOBS',
    JOBS_SNAPSHOT: 'MV_JOBS_SNAPSHOT',

    // DNR, Settings, OPFS Cache & Side Panel
    ENSURE_DNR: 'MV_ENSURE_DNR',
    GET_SETTINGS: 'MV_GET_SETTINGS',
    SAVE_SETTINGS: 'MV_SAVE_SETTINGS',
    SETTINGS_UPDATED: 'MV_SETTINGS_UPDATED',
    GET_OPFS_STATS: 'MV_GET_OPFS_STATS',
    CLEAR_OPFS_CACHE: 'MV_CLEAR_OPFS_CACHE',
    OPEN_SIDEPANEL: 'MV_OPEN_SIDEPANEL',
    OPEN_SIDE_PANEL: 'MV_OPEN_SIDEPANEL',
    TOAST: 'MV_TOAST',
    INJECT_READY: 'MV_INJ_READY',

    // v2.2.1 — on-demand diagnostics (title/quality mismatch investigation)
    DIAGNOSE: 'MV_DIAGNOSE',
    COLLECT_DIAG: 'MV_COLLECT_DIAG',
    // v2.2.3 — the page's own quality table (pornhub flashvars / xhamster initials / xvideos player)
    TUBE_SOURCES: 'MV_TUBE_SOURCES'
  };

  MV.sendBG = (msg) => {
    if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
      try {
        const res = chrome.runtime.sendMessage(msg);
        if (res && typeof res.catch === 'function') return res.catch(() => null);
        return Promise.resolve(res);
      } catch {
        return Promise.resolve(null);
      }
    }
    return Promise.resolve(null);
  };

  MV.broadcast = (msg) => {
    if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
      try {
        const res = chrome.runtime.sendMessage(Object.assign({ _from: 'bg' }, msg));
        if (res && typeof res.catch === 'function') res.catch(() => {});
      } catch {}
    }
  };

  MV.broadcastUI = MV.broadcast;
  MV.isOwnEcho = (msg) => Boolean(msg && msg._from === 'bg');
})(typeof self !== 'undefined' ? self : this);
