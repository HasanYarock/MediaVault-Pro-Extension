/* tube.js — MediaVault tube engine (v2.4.0). ONE module, used in BOTH worlds:
 *
 *   MAIN world  : reads the player's own quality table (page globals a content script cannot see).
 *   SW/offscreen: builds the ladder, decides what may be downloaded, and produces the exact request
 *                 headers the CDN demands (this is what fixes HTTP 404/410 on real sites).
 *
 * The rules below are the result of measuring the real sites (2026-12) and of how mature downloaders
 * (yt-dlp, mass-downloaders, hoard) solve the same problems:
 *
 *  1. A table describes ONE clip. Tables are never merged; clips are told apart by an ASSET ID parsed
 *     out of the media path — not by URL equality (signatures rotate on every page load).
 *  2. Sites obfuscate their URLs. xhamster publishes hex ciphertext that must be deciphered before a
 *     request is possible (without it every download is a 404). Deciphering is cheap, safe and lazy.
 *  3. CDNs demand the same headers a browser sends — but ONLY for their own site. Measured on pornhub:
 *     the SAME url answers 410 with no headers and 200/206 with `Referer: <video page>` (the root referer
 *     is still 410). Equally measured: xhamster's own CDN answers 403 once another site's cross-site
 *     header set is applied, so a header set is never sent to a foreign CDN (`sameSite`).
 *     The reference measurement is a browser-extension-context fetch: a plain curl request is refused
 *     with 410 even when the extension receives 200 + bytes for the same url.
 *  4. Only entries with a readable height are quality options. A one-rendition master (single MOV,
 *     #EXT-X-MAP) is one rendition, not a ladder.
 *  5. One row per height; a declared/exact height beats a normalised one. `nearestHeight` never invents
 *     a quality: it clamps to the closest declared one.
 *  6. A quality the panel offers must be resolvable to a URL. If it is not, it is not offered.
 */
(function (root) {
  const MV = (root.MV = root.MV || {});

  const TUBE_HOSTS = [
    'pornhub', 'pornhubpremium', 'xhamster', 'xhamster2', 'xhamster3', 'xhamster4', 'xvideos', 'xvideos2',
    'xnxx', 'eporner', 'redtube', 'spankbang', 'youporn', 'txxx', 'beeg', 'tube8', 'hqporner', 'hclips',
    'tnaflix', 'drtuber', 'sunporno', 'porntrex', 'sexvid', 'anysex', 'motherless', 'sex.com', 'porn.com',
    'xhday', 'xhvid', 'thumbzilla'
  ];

  function hostOf(url) {
    const raw = String(url == null ? '' : url).trim();
    if (!raw) return '';
    // Accept both a URL and a bare hostname (profiles are looked up by host as well).
    if (!/[/:?#]/.test(raw)) return raw.toLowerCase().replace(/^www\./, '');
    try { return new URL(raw, 'https://x/').hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
  }

  function isTubePageUrl(url) {
    const h = hostOf(url);
    if (!h) return false;
    return TUBE_HOSTS.some((t) => h === t + '.com' || h.startsWith(t + '.') || new RegExp('^' + t + '\\d*\\.').test(h));
  }

  // ------------------------------------------------------------------ page profile
  /** Everything a site needs to be *requested* correctly, keyed by the page host family. */
  const PROFILES = [
    {
      key: 'pornhub',
      test: /^(pornhub|pornhubpremium|thumbzilla|redtube|youporn|tube8)\./i,
      // Measured: the CDN wants the VIDEO page as referer plus a cross-site fetch context.
      // The root referer is rejected (410) even with the exact same URL/cookies.
      headers: (pageUrl) => ({
        Referer: pageUrl || '',
        Origin: (() => { try { return new URL(pageUrl).origin; } catch { return ''; } })(),
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'no-cors',
        'Sec-Fetch-Dest': 'video',
        Accept: '*/*'
      }),
      refererMode: 'page',
      // Measured: the CDN wants this exact header set. DNR can supply it (incl. Sec-Fetch-Site), so no
      // page-side transport is needed; the page bridge stays as a last-resort transport.
      pageTransport: false,
      // Pages that may legitimately serve this CDN (a mirror/market domain is not a different clip).
      pages: [/^(www\.)?(pornhub|pornhubpremium|pornhubpremiumalt|thumbzilla)\.com$/i],
      cdns: [/phncdn\.com$/i, /pornhub\.com$/i],
      cipher: null
    },
    {
      key: 'xhamster',
      test: /^(xhamster\d*|xhday|xhvid|xhms)\./i,
      // Measured: xhcdn answers 200 without any referer; the site referer is harmless and matches
      // what the player sends when a mirror blocks hotlinking.
      headers: (pageUrl) => ({ Referer: pageUrl || '', Accept: '*/*' }),
      refererMode: 'page',
      pageTransport: false,  // measured: xhcdn answers 200/206 without a referer
      pages: [/^(.*\.)?xhamster(\d*|2|3|4)\.com$/i, /^(.*\.)?(xhday|xhvid|xhms)\.com$/i],
      cdns: [/xhcdn\.com$/i],
      cipher: 'hex-bytegen'
    },
    {
      key: 'xvideos',
      test: /^(xvideos\d*|xnxx)\./i,
      headers: (pageUrl) => ({ Referer: pageUrl || '', Accept: '*/*' }),
      refererMode: 'page',
      pageTransport: false,  // measured: xvideos-cdn allows cross-origin (ACAO: *)
      // Every xvideos market domain (xvideos.es/red/.com) plus its sister site serve the same CDN.
      pages: [/^(.*\.)?(xvideos(\d*|\.es|\.red|\.com)|xnxx)\.com$/i, /^(www\.)?xvideos\.es$/i],
      cdns: [/xvideos-cdn\.com$/i, /xvideos\.com$/i, /xnxx-cdn\w*\.com$/i],
      cipher: null
    }
  ];

  function profileFor(pageUrl) {
    const h = hostOf(pageUrl);
    for (const p of PROFILES) if (p.test.test(h)) return p;
    // Unknown tube site: a page referer is the safest default (never the bare origin).
    return { key: 'generic', headers: (u) => ({ Referer: u || '', Accept: '*/*' }), refererMode: 'page', pageTransport: false, cipher: null };
  }

  /**
   * Does `pageUrl` provably belong to the site behind `targetUrl`?
   * Used to decide whether our own header set may be sent: a site's header set (referer + Origin +
   * cross-site fetch context) is only valid for that site's OWN CDN. Measured: xhamster answered 403
   * to its own URLs once pornhub's cross-site set had been written to the shared xhcdn domain rule.
   */
  function sameSite(pageUrl, targetUrl) {
    const p = profileFor(pageUrl || '');
    if (!p || p.key === 'generic') return false;
    const host = hostOf(pageUrl || '');
    if (!(p.pages && p.pages.some((re) => re.test(host)))) return false;
    if (!targetUrl) return true;
    const tHost = hostOf(targetUrl);
    const t = profileFor(tHost);
    if (t && t.key !== 'generic' && t.key !== p.key) return false;
    return Boolean(p.cdns && p.cdns.some((re) => re.test(tHost)));
  }

  /** Headers needed to fetch `url` on behalf of `pageUrl`. */
  function requestHeaders(pageUrl, url) {
    const p = profileFor(pageUrl || url);
    // Own CDN → the site's measured header set. Foreign CDN → no headers at all (a foreign referer is
    // worse than none: it is what turns a working URL into 403).
    if (!sameSite(pageUrl || '', url || '')) {
      if (url && sameSite(url || '', pageUrl || '')) return profileFor(url).headers(url) || {};
      return {};
    }
    const h = p.headers(pageUrl) || {};
    const out = {};
    for (const k of Object.keys(h)) if (h[k]) out[k] = h[k];
    return out;
  }

  /**
   * Does this CDN refuse EXTENSION-origin requests (so the page itself must fetch)?
   * Measured: pornhub yes (410 with every header combination we could send as an extension),
   * xhamster/xvideos no. This is about the fetch ORIGIN, not the referer.
   */
  function requiresPageTransport(pageUrl) {
    return Boolean(profileFor(pageUrl).pageTransport);
  }

  // ------------------------------------------------------------------ xhamster cipher
  function i32(x) {
    const v = x | 0;
    return v;
  }

  /**
   * One step of the site's byte generator.
   * Returns `{ byte, state }` — the state that the NEXT step starts from is NOT always the value the
   * byte is taken from: algorithms 3/4/6/7 move their state before the final mixing, so the two must be
   * returned separately (this is why a naive `s = step(s)` reads garbage for those algorithms).
   */
  function byteGen(algo, s) {
    switch (algo) {
      case 1: { // LCG (a=1664525, c=1013904223)
        const x = i32(Math.imul(s, 1664525) + 1013904223);
        return { byte: x & 0xff, state: x };
      }
      case 2: { // xorshift32 — every shift is an unsigned 32-bit shift
        let x = i32(s ^ (s << 13));
        x = i32(x ^ (x >>> 17));
        x = i32(x ^ (x << 5));
        return { byte: x & 0xff, state: x };
      }
      case 3: { // Weyl + fmix32 — state moves after the Weyl add
        const st = i32(s + 0x9e3779b9);
        let x = i32(st ^ (st >>> 16));
        x = i32(Math.imul(x, 0x85ebca77 | 0));
        x = i32(x ^ (x >>> 13));
        x = i32(Math.imul(x, 0xc2b2ae3d | 0));
        x = i32(x ^ (x >>> 16));
        return { byte: x & 0xff, state: st };
      }
      case 4: { // rotate-left(7) variant — the state advances to the first add only
        const st = i32(s + 0x6d2b79f5);
        const r = i32((st << 7) | (st >>> 25));
        const st2 = i32(r + 0x9e3779b9);
        let x = i32(st2 ^ (st2 >>> 11));
        x = i32(Math.imul(x, 0x27d4eb2d));
        return { byte: x & 0xff, state: st };
      }
      case 5: { // xorshift + constant
        let x = i32(s ^ (s << 7));
        x = i32(x ^ (x >>> 9));
        x = i32(x ^ (x << 8));
        x = i32(x + 0xa5a5a5a5);
        return { byte: x & 0xff, state: x };
      }
      case 6: { // LCG(0x2c9277b5/0xac564b05) + variable shift — state moves to the LCG value
        const st = i32(Math.imul(s, 0x2c9277b5 | 0) + (0xac564b05 | 0));
        const s2 = i32(st ^ (st >>> 18));
        const shift = (st >>> 27) & 31;
        const x = i32(s2 >>> shift);
        return { byte: x & 0xff, state: st };
      }
      case 7: { // Weyl + multiply/xor/shift mixing — state moves after the Weyl add
        const st = i32(s + 0x9e3779b9);
        let e = i32(st ^ (st << 5));
        e = i32(Math.imul(e, 0x7feb352d));
        e = i32(e ^ (e >>> 15));
        e = i32(Math.imul(e, 0x846ca68b));
        return { byte: e & 0xff, state: st };
      }
      default:
        return null;
    }
  }

  function hexToBytes(hex) {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
  }

  /**
   * xhamster: `<algo><seed:int32 LE><payload>` → XOR the payload with the algorithm's byte stream.
   * Returns '' when the payload is not ciphertext we understand.
   *
   * Verified byte-for-byte against the reference implementation (yt-dlp `_ByteGenerator`) on real live
   * payloads for algorithms 2, 3, 4, 5 and 7: the generator state is int32 and every shift is an
   * UNSIGNED shift of the 32-bit value (`>>>` in JS, `(s & 0xFFFFFFFF) >> n` in the reference).
   */
  function decipherHex(hex) {
    if (!/^[0-9a-fA-F]{12,}$/i.test(hex || '') || hex.length % 2) return '';
    const bytes = hexToBytes(hex);
    const algo = bytes[0];
    const seed = (bytes[1] | (bytes[2] << 8) | (bytes[3] << 16) | (bytes[4] << 24)) | 0;
    let s = seed;
    let text = '';
    for (let i = 5; i < bytes.length; i += 1) {
      const step = byteGen(algo, s);
      if (!step) return '';
      s = step.state;
      text += String.fromCharCode(bytes[i] ^ step.byte);
    }
    return text;
  }

  /**
   * A format URL can be plain, a bare ciphertext, or a URL whose first path segment is ciphertext
   * (`/3f9c…/144p.h264.mp4`). Returns the usable URL, or '' when it cannot be deciphered.
   */
  function decipherFormatUrl(value, cipherKey) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return '';
    if (!cipherKey) return /^https?:\/\//i.test(raw) || raw.startsWith('//') || raw.startsWith('/') ? raw : '';
    if (/^\//.test(raw)) return raw; // already a path
    if (/^[0-9a-fA-F]{12,}$/.test(raw)) return decipherHex(raw);
    if (!/^https?:\/\//i.test(raw)) return '';
    // URL with a hex segment: path = /<hex>/<rest> — decipher just that segment.
    try {
      const u = new URL(raw);
      const m = u.pathname.match(/^\/([0-9a-fA-F]{12,})([/,].*)$/);
      if (!m) return raw; // ordinary URL (some mirrors serve plain URLs)
      const decoded = decipherHex(m[1]);
      if (!decoded) return '';
      u.pathname = '/' + decoded + m[2];
      return u.toString();
    } catch {
      return '';
    }
  }

  /** Decipher every string in a table in place (tables can nest url/fallback objects). */
  function decipherTable(table) {
    if (!table || !Array.isArray(table.streams)) return table;
    const cipherKey = table.cipher || '';
    for (const s of table.streams) {
      if (!s) continue;
      if (s.enc) {
        s.url = decipherFormatUrl(s.url, cipherKey);
        s.enc = false;
        if (!/^https?:\/\//i.test(s.url || '')) s.url = ''; // undecipherable → not an option
        else if (!s.quality) s.quality = heightOf(s.label, s.url);
      }
    }
    table.streams = table.streams.filter((s) => s && s.url);
    return table;
  }

  // ------------------------------------------------------------------ helpers
  function heightOf(quality, url) {
    const direct = Number(String(quality == null ? '' : quality).match(/\d{3,4}/)?.[0]);
    if (direct >= 144 && direct <= 4320) return direct;
    const fromUrl = String(url || '').split(/[?#]/)[0].match(/(?:^|[^0-9a-z])(\d{3,4})[pP](?:[^0-9a-z]|$)/);
    if (fromUrl) {
      const h = Number(fromUrl[1]);
      if (h >= 144 && h <= 4320) return h;
    }
    return 0;
  }

  const STANDARD = [144, 240, 360, 480, 720, 1080, 1440, 2160, 4320];

  /** Hosts that answer 403 to a browser fetch (hotlink-protected duplicates of the same quality). */
  const HOTLINK_HOSTS = [/^video-h\.xhcdn\.com$/i];

  /** Snap a declared height DOWN to the rung it represents (738x554 → 480, 554x416 → 360). */
  function nearestStandard(height) {
    const h = Math.round(Number(height) || 0);
    if (!h) return 0;
    if (STANDARD.includes(h)) return h;
    let rung = 0;
    for (const s of STANDARD) if (s <= h) rung = s;
    if (!rung) return h;
    return (h - rung) / rung <= 0.25 ? rung : h;
  }

  /** The declared quality closest to `wanted` — never a quality the player did not offer. */
  function nearestHeight(wanted, options) {
    const list = (options || []).map(Number).filter((h) => h > 0);
    if (!list.length) return 0;
    const w = Number(wanted) || 0;
    if (!w) return list[0];
    let best = list[0];
    for (const h of list) if (Math.abs(h - w) < Math.abs(best - w)) best = h;
    return best;
  }

  function sliceObject(text, start) {
    if (!text || text[start] !== '{') return '';
    let depth = 0;
    let quote = '';
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (quote) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '{' || ch === '[') depth += 1;
      else if (ch === '}' || ch === ']') { depth -= 1; if (depth === 0) return text.slice(start, i + 1); }
    }
    return '';
  }

  function parseLoose(json) {
    if (!json) return null;
    const quoteKeys = (t) => t.replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":').replace(/'/g, '"');
    for (const text of [json, json.replace(/,\s*([}\]])/g, '$1'), quoteKeys(json).replace(/,\s*([}\]])/g, '$1')]) {
      try { return JSON.parse(text); } catch { /* next */ }
    }
    return null;
  }

  function cleanUrl(raw) {
    if (!raw || typeof raw !== 'string') return '';
    let u = raw.trim().replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&').replace(/\\u0026/g, '&');
    if (!u) return '';
    if (/^\/\//.test(u)) return 'https:' + u;
    if (!/^https?:\/\//i.test(u)) {
      try { return new URL(u, (root.location && root.location.href) || 'https://x/').href; } catch { return ''; }
    }
    return u;
  }

  function stream(url, quality, format, single, extra) {
    // A ciphertext is not a URL: keep it verbatim so decipherTable() can turn it into one.
    const raw = String(url == null ? '' : url).trim();
    const isCipher = extra && extra.enc && /^[0-9a-fA-F]{12,}$/.test(raw);
    if (isCipher) {
      return Object.assign({
        url: raw,
        quality: heightOf(quality, ''),
        label: String(quality == null ? '' : quality),
        format: format || 'mp4',
        single: Boolean(single),
        enc: true
      }, extra, { enc: true });
    }
    const u = cleanUrl(raw);
    if (!u) return null;
    return Object.assign({
      url: u,
      quality: heightOf(quality, u),
      label: String(quality == null ? '' : quality),
      format: format || (/mpegurl|\.m3u8/i.test(u) ? 'hls' : 'mp4'),
      single: Boolean(single)
    }, extra || {});
  }

  // ------------------------------------------------------------------ page readers
  function inlineScripts(re) {
    let text = '';
    const doc = root.document;
    if (!doc) return text;
    for (const el of doc.querySelectorAll('script:not([src])')) {
      const t = el.textContent || '';
      if (t && re.test(t)) text += '\n' + t;
      if (text.length > 4 * 1024 * 1024) break;
    }
    return text;
  }

  function liveGlobals(re) {
    const out = [];
    try {
      for (const key of Object.keys(root)) {
        if (!re.test(key)) continue;
        try { if (root[key] && typeof root[key] === 'object') out.push(root[key]); } catch { /* ignore */ }
      }
    } catch { /* sandboxed */ }
    return out;
  }

  // pornhub family: flashvars_<id>.mediaDefinitions[]
  function readFlashvars() {
    const tables = [];
    for (const g of liveGlobals(/^flashvars/i)) tables.push(g);
    if (!tables.length) {
      const text = inlineScripts(/flashvars_/i);
      const re = /(?:var\s+|window\.|self\.)?(flashvars\w*)\s*=\s*/g;
      let m;
      while ((m = re.exec(text))) {
        const brace = text.indexOf('{', m.index + m[0].length);
        const obj = brace >= 0 ? parseLoose(sliceObject(text, brace)) : null;
        if (obj) tables.push(obj);
      }
    }
    const out = [];
    for (const fv of tables) {
      const defs = fv && (fv.mediaDefinitions || fv.media_definitions);
      if (!Array.isArray(defs) || !defs.length) continue;
      const streams = [];
      let remote = '';
      for (const d of defs) {
        if (!d || typeof d !== 'object') continue;
        if (d.remote === true || d.remote === 'true') { remote = cleanUrl(d.videoUrl || d.video_url || ''); continue; }
        // `height` is authoritative on pornhub; `quality` may be an empty string.
        const s = stream(d.videoUrl || d.video_url || d.url, d.height || d.quality, String(d.format || d.type || '').toLowerCase());
        if (s) streams.push(s);
      }
      if (streams.length) {
        out.push({
          id: fv.video_id || fv.videoId || fv.viewkey || '',
          title: fv.video_title || '',
          remote,
          cipher: '',
          streams
        });
      }
    }
    return out;
  }

  // xhamster family: window.initials.xplayerSettings.sources (+ optional videoModel.sources)
  function readInitials() {
    const out = [];
    let initials = null;
    try { initials = root.initials || null; } catch { initials = null; }
    if (!initials) {
      const text = inlineScripts(/window\.initials/i);
      const idx = text.indexOf('window.initials');
      if (idx >= 0) {
        const brace = text.indexOf('{', idx);
        initials = brace >= 0 ? parseLoose(sliceObject(text, brace)) : null;
      }
    }
    if (!initials) return out;
    const streams = [];
    // videoModel.sources carries per-quality entries on some mirrors.
    const modelSources = initials.videoModel && initials.videoModel.sources;
    if (modelSources && typeof modelSources === 'object') {
      for (const ident of Object.keys(modelSources)) {
        const group = modelSources[ident];
        if (!group || typeof group !== 'object') continue;
        for (const quality of Object.keys(group)) {
          const item = group[quality];
          const url = typeof item === 'string' ? item : item && (item.url || item.fallback);
          if (!url) continue;
          const s = stream(url, quality, undefined, false, { enc: true });
          if (s) streams.push(s);
        }
      }
    }
    const sources = (initials.xplayerSettings && initials.xplayerSettings.sources) || {};
    // hls: { h264: {url, fallback}, av1: {url} } — a master playlist is a ladder, not a quality.
    for (const codec of Object.keys(sources.hls || {})) {
      const v = sources.hls[codec];
      if (!v || typeof v !== 'object') continue;
      for (const key of ['url', 'fallback']) {
        if (!v[key]) continue;
        const s = stream(v[key], 0, 'hls', true, { codec, enc: true });
        if (s) streams.push(s);
      }
    }
    // standard: { h264: [ {url, fallback, quality, label} ], av1: [...] }
    // Measured: every quality row carries TWO ciphertexts — `url` (xhcdn) and `fallback` (video-h).
    // `fallback` is the hotlink-protected copy (403 from an extension origin), so only the primary
    // ciphertext becomes a row; a fallback is used only when the primary is missing.
    // `label: "auto"` is an adaptive placeholder, not a quality: it must never become a row.
    for (const ident of Object.keys(sources.standard || {})) {
      const list = sources.standard[ident];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const cipher = item.url || item.fallback;
        if (!cipher) continue;
        const q = item.quality || item.label || ident;
        const s = stream(cipher, q, undefined, false, { codec: ident, enc: true });
        if (s) streams.push(s);
      }
    }
    if (streams.length) {
      out.push({
        id: (initials.videoModel && (initials.videoModel.id || initials.videoModel.videoId)) || '',
        title: (initials.videoModel && initials.videoModel.title) || '',
        remote: '',
        cipher: profileFor('xhamster.com').cipher,
        streams
      });
    }
    return out;
  }

  // xvideos family: html5player.setVideoUrlLow/High/HLS + setVideoTitle (HLS master = real ladder)
  function readHtml5Player() {
    const text = inlineScripts(/html5player\.setVideo/i);
    if (!text) return [];
    const grab = (fn) => {
      const m = text.match(new RegExp('html5player\\.' + fn + "\\s*\\(\\s*'([^']+)'\\s*\\)"));
      return m ? m[1] : '';
    };
    const streams = [];
    const hls = stream(grab('setVideoHLS'), 0, 'hls', true);
    if (hls) streams.push(hls); // one MOV master → never a quality row; the master resolves the ladder
    const high = stream(grab('setVideoUrlHigh'), 0, 'mp4', true);
    const low = stream(grab('setVideoUrlLow'), 0, 'mp4', true);
    if (high) streams.push(Object.assign({}, high, { label: 'high', single: true }));
    if (low) streams.push(Object.assign({}, low, { label: 'low', single: true }));
    if (!streams.length) return [];
    const tm = text.match(/html5player\.setVideoTitle\(\s*'([^']*)'\s*\)/);
    return [{ id: '', title: tm ? tm[1] : '', remote: '', cipher: '', streams }];
  }

  // Anything else (Next/Nuxt/JSON-LD style): JSON blobs that carry video entries.
  function readEmbeddedJson() {
    const doc = root.document;
    if (!doc) return [];
    const out = [];
    const blobs = [];
    for (const el of doc.querySelectorAll('script[type="application/json"], script#__NEXT_DATA__, script[id*="data"]')) {
      const t = el.textContent || '';
      if (t && /(videoUrl|video_url|contentUrl|"quality"|"height"|m3u8)/i.test(t)) blobs.push(t);
    }
    for (const text of blobs.slice(0, 6)) {
      const parsed = parseLoose(text);
      if (!parsed) continue;
      const found = [];
      const walk = (node, depth) => {
        if (!node || depth > 8 || found.length > 80) return;
        if (Array.isArray(node)) { for (const it of node) walk(it, depth + 1); return; }
        if (typeof node !== 'object') return;
        const url = node.videoUrl || node.video_url || node.contentUrl || node.file || node.src || node.url;
        const q = node.quality || node.qualityLabel || node.height || node.resolution || node.label;
        if (typeof url === 'string' && /^https?:\/\/|^\//.test(url) && /(\.mp4|\.m3u8|video|media|stream)/i.test(url)) {
          const s = stream(url, q);
          if (s) found.push(s);
        }
        for (const k of Object.keys(node)) walk(node[k], depth + 1);
      };
      walk(parsed, 0);
      if (found.length) out.push({ id: '', title: '', remote: '', cipher: '', streams: found });
    }
    return out;
  }

  /* v2.8 — OYNATICI KÜTÜPHANESİNİN kendi kalite listesi (site değil, oynatıcı API'si). Sayfa hangi
   * siteden olursa olsun jwplayer / video.js / <source> listesi kullanıyorsa bütün kaliteleri buradan
   * okunur: oynatıcı en düşük kalitede başlasa bile kart tam merdiveni gösterir. */
  function readPlayerApi() {
    const out = [];
    const push = (list) => {
      const found = [];
      const seen = new Set();
      for (const it of list || []) {
        if (!it) continue;
        const url = it.file || it.src || it.url;
        if (typeof url !== 'string' || !/^https?:\/\/|^\//.test(url) || seen.has(url)) continue;
        if (/\.(vtt|srt|jpe?g|png|webp)(\?|#|$)/i.test(url)) continue;
        seen.add(url);
        const q = it.height || it.res || it.size || it.label || it.quality || it['data-res'] || null;
        const st = stream(url, q);
        if (st) found.push(st);
      }
      if (found.length >= 2 || (found.length === 1 && found[0].quality)) out.push({ id: '', title: '', remote: '', cipher: '', streams: found });
    };
    try {
      const jw = typeof root.jwplayer === 'function' ? root.jwplayer() : null;
      const item = jw && typeof jw.getPlaylistItem === 'function' ? jw.getPlaylistItem() : null;
      if (item && Array.isArray(item.sources)) push(item.sources);
      else if (item && Array.isArray(item.allSources)) push(item.allSources);
    } catch {}
    try {
      const vjs = root.videojs;
      const players = vjs && typeof vjs.getPlayers === 'function' ? Object.values(vjs.getPlayers() || {}) : [];
      for (const pl of players) {
        if (pl && typeof pl.currentSources === 'function') push(pl.currentSources());
      }
    } catch {}
    try {
      const doc = root.document;
      for (const v of doc ? doc.querySelectorAll('video') : []) {
        const srcs = Array.from(v.querySelectorAll('source')).map((el) => ({
          src: el.src || el.getAttribute('src'),
          label: el.getAttribute('label') || el.getAttribute('title') || el.getAttribute('data-quality'),
          size: el.getAttribute('size'),
          res: el.getAttribute('res') || el.getAttribute('data-res')
        }));
        if (srcs.length >= 2) push(srcs);
      }
    } catch {}
    return out;
  }

  const READERS = [
    { key: 'flashvars', re: /^(pornhub|redtube|youporn|tube8|thumbzilla)/i, fn: readFlashvars },
    { key: 'initials', re: /^(xhamster|xhday|xhvid)/i, fn: readInitials },
    { key: 'html5player', re: /^(xvideos|xnxx)/i, fn: readHtml5Player },
    { key: 'player-api', re: /./, fn: readPlayerApi },
    { key: 'embedded-json', re: /./, fn: readEmbeddedJson }
  ];

  /** All quality tables on the page, newest last, already deciphered. Never merged. */
  function readPageTables() {
    const host = hostOf((root.location && root.location.href) || '');
    const ordered = READERS.slice().sort((a, b) => (b.re.test(host) ? 1 : 0) - (a.re.test(host) ? 1 : 0));
    let tables = [];
    let via = 'no-sources';
    for (const reader of ordered) {
      let found = [];
      try { found = reader.fn() || []; } catch (err) { root.__MV_TUBE_ERR = String((err && err.stack) || err).slice(0, 300); found = []; }
      if (found.length) { tables = found; via = reader.key; break; }
    }
    const clean = tables
      .map((t) => decipherTable(Object.assign({}, t, { streams: (t.streams || []).filter((s) => s && (s.url || s.enc)) })))
      .filter((t) => t.streams.length);
    return { tables: clean, via };
  }

  function readPageSources() {
    const { tables, via } = readPageTables();
    const newest = tables[tables.length - 1] || { id: '', title: '', remote: '', cipher: '', streams: [] };
    return {
      ok: true,
      streams: newest.streams,
      title: newest.title,
      remote: newest.remote,
      clipId: newest.id || '',
      tables,
      via,
      pageUrl: (root.location && root.location.href) || '',
      docTitle: (root.document && root.document.title) || ''
    };
  }

  // ------------------------------------------------------------------ ladder
  /**
   * One row per height. A video usually offers the same quality in several codecs (and each codec in
   * two hosts): those are ONE option, not many. Picking is deterministic so the row that survives is
   * the one that actually plays from a browser context:
   *   height wins  >  readable host > h264 (ts/aac HLS, universal) > any other codec > exact height
   * Measured: xhamster's `video-h` copies answer 403 (hotlink protection) while the same quality on
   * `video-nss-h` answers 200; its AV1 renditions have no audio for the muxer.
   */
  function rowsFromStreams(streams) {
    const rows = new Map();
    const readable = (url) => !HOTLINK_HOSTS.some((re) => re.test(hostOf(url)));
    const codecRank = (codec) => (/^h\.?264$|^avc/i.test(codec || '') ? 3 : (codec ? 1 : 2));
    const score = (row) => (readable(row.url) ? 8 : 0) + codecRank(row.codec) + (row.exact ? 1 : 0) + (row.page ? 0.5 : 0);
    for (const s of streams || []) {
      if (!s || !s.url || s.single) continue;
      const raw = Number(s.quality) || heightOf(0, s.url);
      if (!raw) continue;
      const height = nearestStandard(raw);
      const candidate = {
        url: s.url,
        height,
        exact: height === raw,
        page: Boolean(s.page),
        kind: (s.format === 'hls' || /mpegurl|\.m3u8/i.test(s.url)) ? 'hls' : 'video',
        codec: s.codec || ''
      };
      const prev = rows.get(height);
      if (!prev) { rows.set(height, candidate); continue; }
      const [win, lose] = score(candidate) > score(prev) ? [candidate, prev] : [prev, candidate];
      // the loser stays attached as an ALTERNATE of the same quality (a refused copy falls back to it)
      win.alternates = (win.alternates || []).concat(lose.alternates || [], [lose.url]);
      rows.set(height, win);
    }
    return Array.from(rows.values()).sort((a, b) => b.height - a.height);
  }

  /**
   * The ladder for a card. Tiers by authority: page table > HLS master > network.
   * `masterOnlyWhenMissing` keeps a page table that is narrower than the master (a real site may publish
   * the high qualities only in the master) while still letting the master fill the gaps.
   */
  function ladder(input) {
    const opts = input || {};
    const pageRows = rowsFromStreams((opts.table && opts.table.streams || []).map((s) => Object.assign({ page: true }, s)));
    const masterRows = (opts.master || [])
      .filter((v) => v && (v.url || v.uri))
      .map((v) => {
        const named = Number(String(v.name || '').match(/(\d{3,4})/)?.[1]) || 0;
        const declared = Number(v.height) || Number(v.resolution && String(v.resolution).split('x')[1]) || 0;
        return {
          url: v.url || v.uri,
          height: nearestStandard(named >= 144 && named <= 4320 ? named : declared),
          exact: named >= 144 && named <= 4320 ? true : false,
          page: false,
          kind: 'hls'
        };
      })
      .filter((v) => v.height > 0);
    const networkRows = (opts.network || [])
      .filter((v) => v && v.url)
      .map((v) => ({ url: v.url, height: Number(v.height) || heightOf(0, v.url), exact: true, page: false, kind: /mpegurl|\.m3u8/i.test(v.url) ? 'hls' : 'video' }))
      .filter((v) => v.height > 0);

    const merged = new Map();
    // Highest authority last so it overwrites; `exact` breaks ties inside a tier.
    for (const tier of [networkRows, masterRows, pageRows]) {
      for (const row of tier) {
        const prev = merged.get(row.height);
        if (!prev) { merged.set(row.height, row); continue; }
        if (row.page && !prev.page) { merged.set(row.height, row); continue; }
        if (row.page === prev.page && row.exact && !prev.exact) merged.set(row.height, row);
      }
    }
    const rows = Array.from(merged.values()).sort((a, b) => b.height - a.height);
    return {
      rows,
      heights: rows.map((r) => r.height),
      best: rows[0] || null,
      title: (opts.table && opts.table.title) || '',
      clipId: (opts.table && opts.table.id) || (opts.clipId || ''),
      remote: (opts.table && opts.table.remote) || '',
      via: opts.via || (pageRows.length ? 'page' : masterRows.length ? 'master' : networkRows.length ? 'network' : 'none')
    };
  }

  // ------------------------------------------------------------------ identity & re-resolution
  /**
   * The clip a media URL belongs to. Signatures/tokens rotate on every page load, so they are ignored;
   * the numeric asset id in the path is what identifies a clip (pornhub/xvideos/xhamster all do this).
   */
  function assetIdOf(url) {
    if (!url || typeof url !== 'string') return null;
    if (MV.streamAssetId) {
      const id = MV.streamAssetId(url);
      if (id) return id;
    }
    let path = url;
    try { path = new URL(url).pathname; } catch { /* keep raw */ }
    const patterns = [
      // pornhub/xhamster: /hls/c6541/videos/202611/03/67811245/480P_2000K_67811245.mp4/master.m3u8
      /\/videos\/\d{4}\/\d{2}\/(\d{6,})\//i,
      /(\d{6,})[._-](\d{3,4})[pP]_/i,
      // xvideos/xnxx: /video.iitoehv0d6a/…, /video.olpfeap3d5f/… (the id is alphanumeric, not numeric)
      /\/video\.([a-z0-9]{6,})\//i,
      /\/(\d{6,})\/[^/]*\.(?:mp4|m3u8)/i,
      /\/(\d{6,})\//i
    ];
    for (const re of patterns) {
      const m = path.match(re);
      if (m) return m[1];
    }
    return null;
  }

  /**
   * The clip a media URL belongs to. A CDN url must never be mistaken for another clip, and an unknown
   * identity must never block a download (see sameClip).
   */
  function clipKeyOf(url) {
    const id = assetIdOf(url);
    if (id) return String(id);
    let host = '';
    try { host = new URL(url).hostname; } catch { return ''; }
    return host ? 'host:' + host : '';
  }

  function sameClip(a, b) {
    if (!a || !b) return true; // unknown identity is not a mismatch
    return a === b;
  }

  /**
   * Re-resolve a download against the page's CURRENT table.
   * Returns { ok, url, height, headers, rows, title, clipId } or { ok: false, reason, error }.
   *   reason: 'stale-clip' | 'no-page-table' | 'unresolvable'
   */
  function resolveDownload(input) {
    const opts = input || {};
    const pageUrl = opts.pageUrl || '';
    const wanted = Number(opts.wantedHeight) || 0;
    const table = opts.table || null;
    const cardAsset = opts.cardAssetId || clipKeyOf(opts.cardUrl) || null;
    if (!table || !Array.isArray(table.streams) || !table.streams.length) {
      return { ok: false, reason: 'no-page-table' };
    }
    const built = ladder({ table, master: opts.master, network: opts.network, via: opts.via });
    if (!built.rows.length) return { ok: false, reason: 'unresolvable' };
    // A CDN url without an id in it still identifies its clip (its host); only a real id change or a
    // real host change means the page moved on to another clip.
    const pageAsset = clipKeyOf(table.streams[0].url) || built.clipId || null;
    if (cardAsset && pageAsset && !sameClip(cardAsset, pageAsset)) {
      return { ok: false, reason: 'stale-clip', pageAsset, cardAsset };
    }
    const height = wanted ? nearestHeight(wanted, built.heights) : built.heights[0];
    const row = built.rows.find((r) => r.height === height) || built.rows[0];
    if (!row || !row.url) return { ok: false, reason: 'unresolvable' };
    return {
      ok: true,
      url: row.url,
      height: row.height,
      kind: row.kind,
      rows: built.rows,
      title: built.title,
      clipId: built.clipId || pageAsset || '',
      headers: requestHeaders(pageUrl, row.url),
      via: built.via
    };
  }

  MV.tube = {
    // identity / urls
    isTubePageUrl, hostOf, profileFor, requestHeaders, requiresPageTransport, requiresPageReferer: requiresPageTransport,
    sameSite, clipKeyOf,
    // cipher
    decipherHex, decipherFormatUrl, decipherTable,
    // helpers
    heightOf, nearestStandard, nearestHeight, sliceObject, parseLoose, cleanUrl, assetIdOf, sameClip,
    // page / ladder
    readPageTables, readPageSources, rowsFromStreams, ladder, resolveDownload,
    TUBE_HOSTS
  };
})(typeof self !== 'undefined' ? self : this);
