/* bg/youtube-bridge.js — Açılış (boot), YouTube n-sandbox köprüsü, sekme medya çözümü.
 * background.js tarafından importScripts ile sırayla yüklenir; hepsi aynı global kapsamı paylaşır. */
// ---- Lifecycle Boot ----
async function boot() {
  await getSettings().catch(() => {});
  await MV.dnr.init().catch(() => {});
  await MV.dnr.ensureYoutubeCdnRule().catch(() => {});
  await restoreSessionState();
  await MV.jobStore.load();
  /* v2.6.1 — eski sürümün kırmızı satırlarını sürüm başına BİR kez temizle.
   * `chrome.storage.session` aynı tarayıcı oturumunda yaşadığı için v2.6.0'ın 401 hataları panelde
   * duruyordu ve "eklenti açılır açılmaz indirme başlatıyor" gibi görünüyordu. */
  try { await MV.jobStore.healOnce('v2.6.3'); } catch {}
  await restoreSuppressed().catch(() => {});
  /* v2.6.1 — KULLANICI ONAYI OLMADAN İNDİRME YOK.
   * `resumePending()` 3 dakikadan eski her "running" işi yeniden kuyruğa alıyordu; kalıcı hatalar
   * (401/403) her service-worker uyanışında yeniden denendiği için panel açılır açılmaz kırmızı hata
   * satırları beliriyordu. Artık yalnız SON 3 DAKİKADA ilerlemiş işler devam eder; kalanlar
   * 'paused' olur ve Kuyruk sekmesinden tek tuşla sürdürülür. */
  let resumed = [];
  try { resumed = await MV.jobStore.resumePending({ maxAgeMs: 180000 }); } catch { await MV.jobStore.resumePending(); }
  const stale = (Array.isArray(resumed) ? resumed : []).filter((j) => j && j.status === 'paused');
  if (stale.length) {
    /* Sessizce yeniden denemek yerine TEK bir bilgi mesajı: kullanıcı Kuyruk'tan sürdürür. */
    MV.broadcast({
      type: MV.MSG.TOAST,
      message: stale.length + ' indirme duraklatıldı (onay bekliyor) — Kuyruk sekmesinden sürdürebilirsiniz.',
      kind: 'info'
    });
  }
  const activeSessions = MV.jobStore.activeSessionIds();
  await MV.dnr.cleanupOrphans(activeSessions).catch(() => {});
}

// ---- Sandboxed n-solver (MV3 CSP forbids eval inside the service worker) ----
let nSandboxFramePromise = null;
function nSandboxTargetOrigin() {
  try { return new URL(chrome.runtime.getURL('src/sandbox/sandbox.html')).origin; } catch { return '*'; }
}
function ensureNSandbox() {
  if (nSandboxFramePromise) return nSandboxFramePromise;
  nSandboxFramePromise = (async () => {
    await ensureOffscreen();
    const st = await chrome.runtime.sendMessage({ type: 'MV_SANDBOX_ENSURE' });
    if (!st || !st.ok) throw new Error((st && st.error) || 'sandbox yok');
    return true;
  })().catch((e) => {
    nSandboxFramePromise = null;
    throw e;
  });
  return nSandboxFramePromise;
}
async function nSandboxRequest(payload) {
  await ensureNSandbox();
  const res = await chrome.runtime.sendMessage(Object.assign({ type: 'MV_SANDBOX_REQ' }, payload));
  return res;
}
const nSandboxBridge = {
  build: (playerJsUrl, playerJs) => nSandboxRequest({ op: 'build', key: playerJsUrl || 'k', playerJsUrl, playerJs }),
  solve: (key, values) => nSandboxRequest({ op: 'solve', key: key || 'k', values })
};

// Test-only external message bridge omitted.


async function buildLiveYtContext(tabId, videoId) {
  const tabCtx = (typeof tabId === 'number' && ytCtxByTab.get(tabId)) || {};
  let liveCtx = {};
  if (typeof tabId === 'number' && chrome.tabs && chrome.tabs.sendMessage) {
    try {
      // Target frameId: 0 so embedded subframes (e.g. accounts.google.com on YouTube) never race the main page!
      liveCtx = (await chrome.tabs.sendMessage(tabId, { type: MV.MSG.GET_YT_CONTEXT, videoId: videoId || null }, { frameId: 0 })) || {};
    } catch {}
  }
  const merged = Object.assign({ poToken: globalPoToken }, tabCtx, liveCtx, {
    poToken: liveCtx.poToken || tabCtx.poToken || globalPoToken || null
  });
  if (typeof tabId === 'number' && chrome.tabs && chrome.tabs.sendMessage) {
    merged.tabInnertubeFetch = (req) => chrome.tabs.sendMessage(tabId, Object.assign({ type: MV.MSG.YT_INNERTUBE }, req), { frameId: 0 });
  }
  return merged;
}
const scanNowAtByTab = new Map();
async function resolveTabMedia(requestedTabId) {
  let tabId = requestedTabId;
  let tab = null;
  if (typeof tabId !== 'number') {
    const activeTabs = (await chrome.tabs.query({ active: true, currentWindow: true })) || [];
    const candidate = activeTabs[0];
    if (candidate && candidate.url && /^https?:/i.test(candidate.url)) {
      tab = candidate;
      tabId = candidate.id;
    } else {
      const allTabs = (await chrome.tabs.query({ currentWindow: true })) || [];
      const webTab = allTabs.slice().reverse().find((t) => t && t.url && /^https?:/i.test(t.url));
      if (webTab) {
        tab = webTab;
        tabId = webTab.id;
      } else if (candidate) {
        tab = candidate;
        tabId = candidate.id;
      }
    }
  } else {
    try { tab = await chrome.tabs.get(tabId); } catch {}
  }
  if (tab && tab.url) {
    const prevMeta = tabMetaByTab.get(tabId) || {};
    tabMetaByTab.set(tabId, { url: tab.url, title: tab.title || prevMeta.title || '', ogTitle: prevMeta.ogTitle || '' });
    await synthesizeSiteMedia(tabId, tab.url, tab.title);
  }
  if (typeof tabId === 'number' && chrome.tabs && chrome.tabs.sendMessage) {
    try {
      // Ask the page for the currently playing <video> so the pinned card is always fresh.
      const np = await chrome.tabs.sendMessage(tabId, { type: 'MV_NOW_PLAYING' }, { frameId: 0 }).catch(() => null);
      if (np && np.ok && np.info) setNowPlaying(tabId, np.info);
      // v3.0 hız: panel her yenilemede sayfanın DOM'unu baştan taratıyordu (yakalama → yenile → tara
      // döngüsü). Aynı sekme için en çok 1,5 sn'de bir.
      const lastScan = scanNowAtByTab.get(tabId) || 0;
      if (Date.now() - lastScan > 1500) {
        scanNowAtByTab.set(tabId, Date.now());
        const p = chrome.tabs.sendMessage(tabId, { type: 'MV_SCAN_NOW' });
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    } catch {}
  }
  const map = capturedByTab.get(tabId);
  if (map) applyTabSubtitles(tabId);
  // Panelin listesi Karar Merkezi'nden geçer (ad/kapak kararı + sahipsiz işareti + sabit kart başta).
  const items = map ? decideTab(tabId, sortCapturedEntries(Array.from(map.values()))) : [];
  return { tabId, tabUrl: (tab && tab.url) || '', tabTitle: (tab && tab.title) || '', items };
}
