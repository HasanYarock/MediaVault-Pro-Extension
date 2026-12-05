/* registry.js — webLiang dynamic domain/subdomain extractor registry + VictorLoad Bilibili API.
 * Matches exact hostnames, registrable apex domains, all subdomains (*.domain.tld), and
 * mirror-TLD patterns (e.g. pornhub.*, xhamster*.*, xvideos*.*). */
(function (root) {
  const MV = (root.MV = root.MV || {});
  const MAP = new Map();
  const PATTERN_RULES = [];

  function normHost(hostnameOrUrl) {
    if (!hostnameOrUrl) return '';
    let h = String(hostnameOrUrl).toLowerCase().trim();
    if (/^https?:\/\//i.test(h)) {
      try { h = new URL(h).hostname.toLowerCase(); } catch {}
    }
    return h.replace(/^\.+|\.+$/g, '').replace(/:\d+$/, '');
  }

  function registrable(hostname) {
    const h = normHost(hostname);
    return MV.registrableDomain ? MV.registrableDomain(h) : h.split('.').slice(-2).join('.');
  }

  function register(domainOrPattern, extractorKey) {
    if (domainOrPattern instanceof RegExp) {
      PATTERN_RULES.push({ re: domainOrPattern, key: extractorKey });
    } else {
      MAP.set(normHost(domainOrPattern), extractorKey);
    }
  }

  function get(hostnameOrUrl) {
    const h = normHost(hostnameOrUrl);
    if (!h) return 'generic';
    if (MAP.has(h)) return MAP.get(h);
    const reg = registrable(h);
    if (MAP.has(reg)) return MAP.get(reg);
    // Check suffix match against all registered domains (handles multi-level subdomains)
    for (const [dom, key] of MAP.entries()) {
      if (dom !== 'generic' && h.endsWith('.' + dom)) return key;
    }
    for (const rule of PATTERN_RULES) {
      if (rule.re.test(h)) return rule.key;
    }
    return 'generic';
  }

  // ---- VictorLoad Bilibili direct API extractor ----
  const BILI_HEIGHTS = { 127: 4320, 126: 2160, 125: 2160, 120: 2160, 116: 1080, 112: 1080, 80: 1080, 74: 720, 64: 720, 32: 480, 16: 360 };
  async function extractBilibili(pageUrl) {
    const u = new URL(pageUrl);
    const m = u.pathname.match(/\/video\/(BV\w+|av\d+)/i);
    if (!m) return [];
    const id = m[1];
    const idParam = /^av/i.test(id) ? 'aid=' + id.slice(2) : 'bvid=' + id;
    const infoRes = await fetch('https://api.bilibili.com/x/web-interface/view?' + idParam, { credentials: 'include' });
    const info = await infoRes.json();
    if (!info || info.code !== 0 || !info.data) return [];
    const d = info.data;
    const p = parseInt(u.searchParams.get('p') || '1', 10) || 1;
    const page = (d.pages && (d.pages[p - 1] || d.pages[0])) || { cid: d.cid };
    const title = d.title + (d.pages && d.pages.length > 1 ? ` P${p} ${page.part || ''}` : '');
    const playRes = await fetch(
      `https://api.bilibili.com/x/player/playurl?bvid=${d.bvid}&cid=${page.cid}&qn=120&fnval=16&fnver=0&fourk=1`,
      { credentials: 'include' }
    );
    const play = await playRes.json();
    if (!play || play.code !== 0 || !play.data) return [];
    const out = [];
    if (play.data.durl && play.data.durl[0]) {
      out.push({
        url: play.data.durl[0].url,
        title,
        container: 'mp4',
        category: 'video',
        resolution: (BILI_HEIGHTS[play.data.quality] || 720) + 'p',
        size: play.data.durl[0].size || null
      });
    }
    return out;
  }

  // Seed core domains + mirror-domain regexes (webLiang + VictorLoad)
  for (const d of ['youtube.com', 'youtu.be', 'youtube-nocookie.com']) register(d, 'youtube');
  for (const d of ['bilibili.com', 'b23.tv']) register(d, 'bilibili');
  for (const d of ['x.com', 'twitter.com']) register(d, 'twitter');
  for (const d of ['vimeo.com', 'dailymotion.com', 'twitch.tv', 'tiktok.com', 'reddit.com']) register(d, d.split('.')[0]);
  register(/(^|\.)pornhub(premium)?\.[a-z.]+$/i, 'flashvars');
  register(/(^|\.)(xvideos\d*|xnxx)\.[a-z.]+$/i, 'html5player');
  register(/(^|\.)xhamster\d*\.[a-z.]+$/i, 'xhamster');
  register(/(^|\.)redtube\.[a-z.]+$/i, 'redtube');
  register('generic', 'generic');

  function matchSite(urlOrHost) {
    const name = get(urlOrHost);
    return { name, host: /^[a-z]+:\/\//i.test(urlOrHost || '') ? (MV.hostOf ? MV.hostOf(urlOrHost) : '') : (urlOrHost || '') };
  }

  MV.bilibili = { extractBilibili };
  MV.extractors = { register, get, matchSite, extractBilibili, registrable, MAP, PATTERN_RULES };
  MV.registry = MV.extractors;
})(typeof self !== 'undefined' ? self : this);
