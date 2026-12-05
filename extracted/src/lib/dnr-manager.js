/* dnr-manager.js — Dynamic session DNR rules for anti-403 (Origin + Referer injection).
 * Combines webLiang (registrable-domain + subdomain matching), VictorLoad (LRU session rules
 * scoped to TAB_ID_NONE), and avi12/youtube-downloader (googlevideo CDN Origin/Sec-Fetch rule). */
(function (root) {
  const MV = (root.MV = root.MV || {});
  const YT_CDN_RULE_ID = 1001;
  const YT_INNERTUBE_RULE_ID = 1002;
  const ID_BASE = 2000;
  const ID_MAX = 8999;
  const CAP = 250;
  const KEY = 'dnrRules'; // storage.session: { map: { domain: { id, referer, origin, ts, sessions: [] } }, _next: id }

  function hasDnrApi() {
    return typeof chrome !== 'undefined' && Boolean(chrome.declarativeNetRequest && chrome.declarativeNetRequest.updateSessionRules);
  }
  const TAB_NONE = (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.TAB_ID_NONE) || -1;

  function normalizeDomain(host) {
    if (!host) return '';
    const clean = String(host).toLowerCase().replace(/^\.+|\.+$/g, '').replace(/:\d+$/, '');
    if (!clean) return '';
    if (MV.registrableDomain) return MV.registrableDomain(clean) || clean;
    return clean;
  }

  async function load() {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.session) {
      return { map: {}, _next: ID_BASE };
    }
    const s = await chrome.storage.session.get(KEY);
    return (s && s[KEY]) || { map: {}, _next: ID_BASE };
  }

  async function save(state) {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
      await chrome.storage.session.set({ [KEY]: state });
    }
  }

  function buildDomainRule(id, hostOrDomain, referer, origin, extraHeaders) {
    const baseDomain = normalizeDomain(hostOrDomain);
    const exactHost = String(hostOrDomain || '').toLowerCase().replace(/:\d+$/, '');
    const domains = Array.from(new Set([baseDomain, exactHost].filter(Boolean)));
    const requestHeaders = [];
    if (referer) requestHeaders.push({ header: 'Referer', operation: 'set', value: referer });
    if (origin) requestHeaders.push({ header: 'Origin', operation: 'set', value: origin });
    if (Array.isArray(extraHeaders)) {
      for (const h of extraHeaders) {
        if (h && h.header && h.value) requestHeaders.push({ header: h.header, operation: 'set', value: h.value });
      }
    }
    return {
      id,
      priority: 10,
      action: { type: 'modifyHeaders', requestHeaders },
      condition: {
        requestDomains: domains,
        resourceTypes: ['xmlhttprequest', 'media', 'image', 'other'],
        tabIds: [TAB_NONE]
      }
    };
  }

  function buildYoutubeCdnRule() {
    return {
      id: YT_CDN_RULE_ID,
      priority: 20,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Origin', operation: 'set', value: 'https://www.youtube.com' },
          { header: 'Referer', operation: 'set', value: 'https://www.youtube.com/' },
          { header: 'Sec-Fetch-Site', operation: 'set', value: 'cross-site' },
          { header: 'Sec-Fetch-Storage-Access', operation: 'set', value: 'active' }
        ]
      },
      condition: {
        urlFilter: '||googlevideo.com/videoplayback*',
        resourceTypes: ['xmlhttprequest', 'media', 'other'],
        tabIds: [TAB_NONE]
      }
    };
  }

  function buildYoutubeInnertubeRule() {
    return {
      id: YT_INNERTUBE_RULE_ID,
      priority: 20,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Origin', operation: 'set', value: 'https://www.youtube.com' },
          { header: 'Referer', operation: 'set', value: 'https://www.youtube.com/' }
        ]
      },
      condition: {
        urlFilter: '||youtube.com/youtubei/v1/*',
        resourceTypes: ['xmlhttprequest', 'other'],
        tabIds: [TAB_NONE]
      }
    };
  }

  /**
   * Resolve exact Origin + Referer headers required by social/streaming CDNs
   * (Instagram/fbcdn, Facebook/fbcdn, X/twimg, Reddit/v.redd.it, Bilibili, TikTok, Vimeo).
   */
  function canonicalHeadersForPage(pageUrl, targetUrl) {
    const pHost = MV.hostOf ? MV.hostOf(pageUrl || '') : '';
    const tHost = MV.hostOf ? MV.hostOf(targetUrl || '') : '';
    // v2.4.0 — tube CDNs (measured): pornhub answers 410 unless the request carries the VIDEO page as
    // Referer plus a cross-site fetch context. The engine owns those rules, this is only the plumbing.
    if (MV.tube && MV.tube.sameSite) {
      // Own CDN only. Measured: writing xhamster's referer to the shared xhcdn rule before pornhub's
      // cross-site set turned xhamster's video-h 403s into 403s everywhere; a foreign header set must
      // never be written for a domain another site shares.
      const prof = MV.tube.profileFor(pageUrl || targetUrl || '');
      if (prof && prof.key !== 'generic' && MV.tube.sameSite(pageUrl || '', targetUrl || '')) {
        const h = MV.tube.requestHeaders(pageUrl, targetUrl) || {};
        return {
          origin: h.Origin || '',
          referer: h.Referer || '',
          extraHeaders: Object.keys(h)
            .filter((k) => !/^(referer|origin)$/i.test(k))
            .map((k) => ({ header: k, operation: 'set', value: h[k] }))
        };
      }
    }
    if (/instagram\.com|cdninstagram\.com/i.test(pHost) || /cdninstagram\.com/i.test(tHost)) {
      return { origin: 'https://www.instagram.com', referer: pageUrl || 'https://www.instagram.com/' };
    }
    if (/facebook\.com|fb\.watch/i.test(pHost) || (/fbcdn\.net/i.test(tHost) && !/instagram/i.test(pHost))) {
      return { origin: 'https://www.facebook.com', referer: pageUrl || 'https://www.facebook.com/' };
    }
    if (/(^|\.)(x|twitter)\.com$/i.test(pHost) || /twimg\.com$/i.test(tHost)) {
      return { origin: 'https://x.com', referer: pageUrl || 'https://x.com/' };
    }
    if (/reddit\.com/i.test(pHost) || /redd\.it$/i.test(tHost)) {
      return { origin: 'https://www.reddit.com', referer: pageUrl || 'https://www.reddit.com/' };
    }
    if (/bilibili\.com|bilivideo\.com/i.test(pHost + ' ' + tHost)) {
      return { origin: 'https://www.bilibili.com', referer: pageUrl || 'https://www.bilibili.com/' };
    }
    if (/tiktok\.com|tiktokcdn/i.test(pHost + ' ' + tHost)) {
      return { origin: 'https://www.tiktok.com', referer: pageUrl || 'https://www.tiktok.com/' };
    }
    if (/youtube\.com|youtu\.be|googlevideo\.com/i.test(pHost + ' ' + tHost)) {
      return { origin: 'https://www.youtube.com', referer: pageUrl || 'https://www.youtube.com/' };
    }
    try {
      const origin = pageUrl ? new URL(pageUrl).origin : (targetUrl ? new URL(targetUrl).origin : '');
      return { origin, referer: pageUrl || (origin ? origin + '/' : '') };
    } catch {
      return { origin: '', referer: pageUrl || '' };
    }
  }

  async function ensureYoutubeCdnRule() {
    if (!hasDnrApi()) {
      if (MV.sendBG && MV.MSG) await MV.sendBG({ type: MV.MSG.ENSURE_DNR, youtubeCdn: true });
      return YT_CDN_RULE_ID;
    }
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [YT_CDN_RULE_ID, YT_INNERTUBE_RULE_ID],
      addRules: [buildYoutubeCdnRule(), buildYoutubeInnertubeRule()]
    });
    return YT_CDN_RULE_ID;
  }

  async function restore() {
    if (!hasDnrApi()) return load();
    try {
      await ensureYoutubeCdnRule();
      const prev = await load();
      const rules = (await chrome.declarativeNetRequest.getSessionRules()) || [];
      const state = { map: {}, _next: ID_BASE };
      for (const r of rules) {
        if (r.id === YT_CDN_RULE_ID || r.id === YT_INNERTUBE_RULE_ID) continue;
        const dom = r.condition && r.condition.requestDomains && r.condition.requestDomains[0];
        if (dom) {
          const refH = (r.action?.requestHeaders || []).find((h) => /^referer$/i.test(h.header));
          const oriH = (r.action?.requestHeaders || []).find((h) => /^origin$/i.test(h.header));
          const prevEntry = prev.map && prev.map[dom];
          state.map[dom] = {
            id: r.id,
            referer: refH?.value || '',
            origin: oriH?.value || '',
            ts: Date.now(),
            sessions: (prevEntry && Array.isArray(prevEntry.sessions)) ? prevEntry.sessions : []
          };
        }
        if (r.id >= state._next && r.id < ID_MAX) state._next = r.id + 1;
      }
      await save(state);
      return state;
    } catch {
      return load();
    }
  }

  async function ensureRefererFor(host, referer, origin, extraHeaders, sessionId) {
    if (!host) return null;
    if (/googlevideo\.com$/i.test(host)) {
      return ensureYoutubeCdnRule();
    }
    if (!hasDnrApi()) {
      if (MV.sendBG && MV.MSG) {
        const resp = await MV.sendBG({
          type: MV.MSG.ENSURE_DNR,
          sessionId: sessionId || null,
          hosts: [host],
          referer: referer || '',
          origin: origin || '',
          extraHeaders: extraHeaders || null
        });
        return resp && resp.ruleId != null ? resp.ruleId : null;
      }
      return null;
    }

    if (!referer && !origin) return null;
    const key = normalizeDomain(host);
    if (!key) return null;

    const state = await load();
    const existing = state.map[key];
    if (existing && existing.referer === (referer || '') && existing.origin === (origin || '')) {
      existing.ts = Date.now();
      if (sessionId && (!existing.sessions || !existing.sessions.includes(String(sessionId)))) {
        existing.sessions = (existing.sessions || []).concat(String(sessionId));
      }
      await save(state);
      return existing.id;
    }

    const keys = Object.keys(state.map);
    if (!existing && keys.length >= CAP) {
      keys.sort((a, b) => (state.map[a].ts || 0) - (state.map[b].ts || 0));
      const victim = keys[0];
      await releaseRule(state.map[victim].id);
      delete state.map[victim];
    }

    const usedIds = new Set(Object.values(state.map).map((v) => v.id));
    let id = existing ? existing.id : state._next;
    while (!existing && id <= ID_MAX && usedIds.has(id)) id++;
    if (id > ID_MAX) {
      id = ID_BASE;
      while (id <= ID_MAX && usedIds.has(id)) id++;
    }

    const rule = buildDomainRule(id, host, referer, origin, extraHeaders);
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [id],
      addRules: [rule]
    });
    const prevSessions = (existing && Array.isArray(existing.sessions)) ? existing.sessions : [];
    const sessions = sessionId ? Array.from(new Set(prevSessions.concat(String(sessionId)))) : prevSessions;
    state.map[key] = { id, referer: referer || '', origin: origin || '', ts: Date.now(), sessions };
    if (!existing) state._next = (id + 1 > ID_MAX) ? ID_BASE : id + 1;
    await save(state);
    return id;
  }

  /** Session-scoped alias called by background.js: ensureReferer(sessionId, host, referer, origin) */
  async function ensureReferer(sessionId, host, referer, origin, extraHeaders) {
    return ensureRefererFor(host, referer, origin, extraHeaders, sessionId);
  }

  async function ensureMultipleHosts(hosts, referer, origin, sessionId, extraHeaders) {
    const unique = Array.from(new Set((hosts || []).filter(Boolean)));
    if (!unique.length) return [];
    if (!hasDnrApi() && MV.sendBG && MV.MSG) {
      await MV.sendBG({ type: MV.MSG.ENSURE_DNR, sessionId: sessionId || null, hosts: unique, referer: referer || '', origin: origin || '', extraHeaders: extraHeaders || null });
      return unique;
    }
    const ids = [];
    for (const h of unique) {
      const id = await ensureRefererFor(h, referer, origin, extraHeaders || null, sessionId);
      if (id != null) ids.push(id);
    }
    return ids;
  }

  async function releaseRule(ruleId) {
    if (!hasDnrApi() || ruleId == null || ruleId === YT_CDN_RULE_ID || ruleId === YT_INNERTUBE_RULE_ID) return;
    try { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId], addRules: [] }); } catch {}
  }

  async function release(sessionId) {
    if (!sessionId || !hasDnrApi()) return;
    const sid = String(sessionId);
    const state = await load();
    const toRemove = [];
    for (const [dom, entry] of Object.entries(state.map || {})) {
      if (Array.isArray(entry.sessions) && entry.sessions.includes(sid)) {
        entry.sessions = entry.sessions.filter((x) => x !== sid);
        if (entry.sessions.length === 0) {
          toRemove.push(entry.id);
          delete state.map[dom];
        }
      }
    }
    if (toRemove.length) {
      try { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: toRemove, addRules: [] }); } catch {}
    }
    await save(state);
  }

  async function cleanupOrphans(activeSessionIds) {
    if (!hasDnrApi()) return;
    const alive = new Set((activeSessionIds || []).map(String));
    const now = Date.now();
    const state = await load();
    const toRemove = [];
    for (const [dom, entry] of Object.entries(state.map || {})) {
      const remaining = (entry.sessions || []).filter((s) => alive.has(s));
      entry.sessions = remaining;
      // Remove session-less rules older than 15 minutes or orphaned session rules
      const staleUnscoped = (!entry.sessions || entry.sessions.length === 0) && (now - (entry.ts || 0) > 15 * 60 * 1000);
      if (staleUnscoped) {
        toRemove.push(entry.id);
        delete state.map[dom];
      }
    }
    if (toRemove.length) {
      try { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: toRemove, addRules: [] }); } catch {}
    }
    await save(state);
  }

  async function releaseHost(host) {
    if (!hasDnrApi()) return;
    const key = normalizeDomain(host);
    const state = await load();
    const entry = state.map[key];
    if (entry) {
      await releaseRule(entry.id);
      delete state.map[key];
      await save(state);
    }
  }

  async function clearAll() {
    if (hasDnrApi()) {
      try {
        const rules = (await chrome.declarativeNetRequest.getSessionRules()) || [];
        const ids = rules.map((r) => r.id).filter((id) => id !== YT_CDN_RULE_ID && id !== YT_INNERTUBE_RULE_ID);
        if (ids.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids, addRules: [] });
      } catch {}
    }
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
      await chrome.storage.session.remove(KEY);
    }
  }

  MV.dnr = {
    init: restore,
    restore,
    load,
    normalizeDomain,
    buildDomainRule,
    buildYoutubeCdnRule,
    buildYoutubeInnertubeRule,
    canonicalHeadersForPage,
    ensureYoutubeCdnRule,
    ensureReferer,
    ensureRefererFor,
    ensureMultipleHosts,
    release,
    releaseRule,
    releaseHost,
    cleanupOrphans,
    clearAll
  };
})(typeof self !== 'undefined' ? self : this);
