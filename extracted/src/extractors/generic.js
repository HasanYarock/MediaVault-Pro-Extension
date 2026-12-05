/* generic.js — Universal page metadata + deep embedded player media extractor.
 * Combines JSON-LD (VideoObject/AudioObject), OpenGraph/Twitter meta tags, and
 * webLiang-style embedded script/player config scanning (.m3u8 / .mpd / .mp4 URLs). */
(function (root) {
  const MV = (root.MV = root.MV || {});

  function meta(prop, doc) {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    if (!d || !d.querySelector) return null;
    const el = d.querySelector(`meta[property="${prop}"], meta[name="${prop}"]`);
    return el ? el.getAttribute('content') : null;
  }

  function cleanTitle(raw) {
    if (!raw) return 'media';
    return String(raw)
      .replace(/\s*[|\-–—·]\s*(YouTube|Bilibili|Vimeo|X|Twitter|Twitch|Dailymotion|TikTok).*$/i, '')
      .trim() || 'media';
  }

  function jsonLdObjects(doc) {
    const out = [];
    const d = doc || (typeof document !== 'undefined' ? document : null);
    if (!d || !d.querySelectorAll) return out;
    const nodes = Array.from(d.querySelectorAll('script[type="application/ld+json"]'));
    for (const n of nodes) {
      try {
        const parsed = JSON.parse(n.textContent || '');
        const stack = Array.isArray(parsed) ? parsed.slice() : [parsed];
        while (stack.length) {
          const item = stack.shift();
          if (!item || typeof item !== 'object') continue;
          out.push(item);
          if (Array.isArray(item['@graph'])) stack.push(...item['@graph']);
          if (item.video) stack.push(item.video);
        }
      } catch {}
    }
    return out;
  }

  function title(doc) {
    for (const obj of jsonLdObjects(doc)) {
      if (obj['@type'] === 'VideoObject' || obj['@type'] === 'AudioObject') {
        if (obj.name || obj.headline) return cleanTitle(obj.name || obj.headline);
      }
    }
    const m = meta('og:title', doc) || meta('twitter:title', doc);
    if (m) return cleanTitle(m);
    const d = doc || (typeof document !== 'undefined' ? document : null);
    if (d && d.title) return cleanTitle(d.title);
    return 'media';
  }

  /** Extract direct media URLs declared in JSON-LD, OpenGraph, and inline player JSON configs. */
  function extractPageMedia(doc, baseUrl) {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    if (!d || !d.querySelectorAll) return [];
    const found = [];
    const seen = new Set();
    const pageTitle = title(d);

    function pushUrl(u, hintType, quality) {
      if (!u || typeof u !== 'string') return;
      let clean = u.replace(/\\u0026/g, '&').replace(/\\\//g, '/').trim();
      if (baseUrl && !/^https?:\/\//i.test(clean) && !/^blob:|^data:/i.test(clean)) {
        try { clean = new URL(clean, baseUrl).href; } catch {}
      }
      if (!/^https?:\/\//i.test(clean) || seen.has(clean)) return;
      if (/\.(js|css|json|html|php|svg|ico)(\?|$)/i.test(clean)) return;
      const cls = MV.classify ? MV.classify({ url: clean, contentType: hintType || '' }) : null;
      if (!cls) return;
      seen.add(clean);
      found.push({
        url: clean,
        kind: cls.kind,
        container: cls.container,
        category: cls.category,
        contentType: hintType || '',
        title: pageTitle,
        resolution: quality || cls.resolution || null
      });
    }

    for (const obj of jsonLdObjects(d)) {
      if (obj['@type'] === 'VideoObject' || obj['@type'] === 'AudioObject') {
        pushUrl(obj.contentUrl, obj.encodingFormat || 'video/mp4');
      }
    }

    for (const p of ['og:video:secure_url', 'og:video:url', 'og:video', 'twitter:player:stream']) {
      const v = meta(p, d);
      if (v && /\.(mp4|webm|m3u8|mpd|m4a|mp3)(\?|$)/i.test(v)) pushUrl(v, '');
    }

    const urlRe = /https?:\\?\/\\?\/[^\s"'<>\\]+?\.(?:m3u8|mpd|mp4)(?:\?[^\s"'<>\\]*)?/gi;
    const scripts = Array.from(d.querySelectorAll('script:not([src])')).slice(0, 40);
    for (const s of scripts) {
      const txt = s.textContent || '';
      if (txt.length > 500000 || !/(m3u8|mpd|\.mp4|mediaDefinitions|videoUrl|hlsUrl)/i.test(txt)) continue;
      let m;
      while ((m = urlRe.exec(txt))) {
        pushUrl(m[0], '');
      }
    }

    return found;
  }

  MV.generic = { title, meta, jsonLdObjects, extractPageMedia };
})(typeof self !== 'undefined' ? self : this);
