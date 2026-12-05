/* dash-parse.js — DASH (.mpd) XML parser (Period -> AdaptationSet -> Representation,
 * BaseURL child elements, SegmentTemplate + SegmentTimeline incl. r="-1", SegmentList,
 * SegmentBase, and ContentProtection DRM detection). */
(function (root) {
  const MV = (root.MV = root.MV || {});

  const DRM_SCHEME = /(edef8ba9-79d6-4ace-a3c8-27dcd51d21ed|9a04f079-9840-4286-ab92-e65be0885f95|94ce86fb-07ff-4f43-adb8-93d2fa968ca2|1077efec-c0b2-4d02-ace3-3c1e52e2fb4b|cenc|widevine|playready|fairplay|clearkey|marlin)/i;
  const MP4PROTECTION_SCHEME = /urn:mpeg:dash:mp4protection:2011/i;

  function tag(el, name) {
    if (!el || !el.children) return [];
    const n = name.toLowerCase();
    return Array.from(el.children).filter((c) => (c.localName || c.nodeName || '').split(':').pop().toLowerCase() === n);
  }

  function attr(el, name) {
    if (!el || !el.attributes) return null;
    const n = name.toLowerCase();
    for (const a of Array.from(el.attributes)) {
      const local = (a.localName || a.nodeName || '').split(':').pop().toLowerCase();
      if (local === n || (a.nodeName || '').toLowerCase() === n) return a.value;
    }
    return null;
  }

  function baseUrlText(el) {
    const b = tag(el, 'BaseURL')[0];
    return b && b.textContent ? b.textContent.trim() : null;
  }

  function resolveChain(parts) {
    let cur = '';
    for (const raw of parts) {
      if (!raw) continue;
      const p = String(raw).trim();
      if (!p) continue;
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) {
        cur = p;
      } else if (cur) {
        try { cur = new URL(p, cur).href; }
        catch { cur = cur.replace(/\/[^/]*$/, '/') + p.replace(/^\//, ''); }
      } else {
        cur = p;
      }
    }
    return cur;
  }

  function parseIsoDuration(s) {
    if (!s) return 0;
    const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?/i.exec(s);
    if (!m) return 0;
    return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0);
  }

  function fillTokens(tpl, id, bw, num, time) {
    return String(tpl || '')
      .replace(/\$\$/g, '\x00')
      .replace(/\$RepresentationID\$/g, id != null ? String(id) : '')
      .replace(/\$Bandwidth(?::%0(\d+)d)?\$/g, (_, w) => (w ? String(bw).padStart(+w, '0') : String(bw)))
      .replace(/\$Number(?:%0(\d+)d)?\$/g, (_, w) => (w ? String(num).padStart(+w, '0') : String(num)))
      .replace(/\$Time(?:%0(\d+)d)?\$/g, (_, w) => {
        const tv = time != null ? String(time) : '0';
        return w ? tv.padStart(+w, '0') : tv;
      })
      .replace(/\x00/g, '$');
  }

  function parseTimeline(template, periodDurSec) {
    const tl = tag(template, 'SegmentTimeline')[0];
    if (!tl) return [];
    const sNodes = tag(tl, 'S');
    if (!sNodes.length) return [];
    const segs = [];
    let number = +(attr(template, 'startNumber') || 1);
    const timescale = +(attr(template, 'timescale') || 1);
    const periodTicks = periodDurSec > 0 ? Math.round(periodDurSec * timescale) : 0;
    let t = +(attr(template, 'presentationTimeOffset') || 0);

    for (let idx = 0; idx < sNodes.length; idx++) {
      const s = sNodes[idx];
      const explicitT = attr(s, 't');
      if (explicitT != null) t = +explicitT;
      const d = +(attr(s, 'd') || 0);
      if (d <= 0) continue;
      let r = +(attr(s, 'r') || 0);
      if (r < 0) {
        const nextS = sNodes[idx + 1];
        const nextT = nextS && attr(nextS, 't') != null ? +attr(nextS, 't') : periodTicks;
        r = nextT > t ? Math.max(0, Math.ceil((nextT - t) / d) - 1) : 0;
      }
      const cap = Math.min(r, 20000);
      for (let i = 0; i <= cap; i++) {
        segs.push({ number, time: t, duration: d, durationSec: d / timescale });
        t += d;
        number++;
      }
    }
    return segs;
  }

  function mergeSegmentTemplate(asSt, repSt) {
    if (!asSt && !repSt) return null;
    if (!asSt) return repSt;
    if (!repSt) return asSt;
    // Clone / synthesize wrapper exposing repSt attributes falling back to asSt
    return {
      _merged: true,
      get children() {
        const repTl = tag(repSt, 'SegmentTimeline');
        return repTl.length ? Array.from(repSt.children) : Array.from(asSt.children);
      },
      get attributes() {
        const map = new Map();
        for (const a of Array.from(asSt.attributes || [])) map.set(a.nodeName, a);
        for (const a of Array.from(repSt.attributes || [])) map.set(a.nodeName, a);
        return Array.from(map.values());
      }
    };
  }

  function buildSegments(repEl, repId, repBw, periodDurSec) {
    const st = repEl._st;
    const sl = tag(repEl, 'SegmentList')[0] || repEl._sl;
    const sb = tag(repEl, 'SegmentBase')[0] || repEl._sb;

    if (st) {
      const initTpl = attr(st, 'initialization');
      const mediaTpl = attr(st, 'media');
      const timescale = +(attr(st, 'timescale') || 1);
      const initUrl = initTpl ? fillTokens(initTpl, repId, repBw, 0, 0) : null;
      const timeline = parseTimeline(st, periodDurSec);
      if (timeline.length && mediaTpl) {
        return {
          initUrl,
          segments: timeline.map((s) => ({
            url: fillTokens(mediaTpl, repId, repBw, s.number, s.time),
            number: s.number,
            time: s.time,
            durationSec: s.durationSec
          }))
        };
      }
      const dur = +(attr(st, 'duration') || 0);
      const startNumber = +(attr(st, 'startNumber') || 1);
      if (dur > 0 && periodDurSec > 0 && mediaTpl) {
        const segDurSec = dur / timescale;
        const count = Math.min(20000, Math.ceil(periodDurSec / segDurSec));
        const segments = [];
        for (let i = 0; i < count; i++) {
          segments.push({
            url: fillTokens(mediaTpl, repId, repBw, startNumber + i, Math.round(i * dur)),
            number: startNumber + i,
            durationSec: segDurSec
          });
        }
        return { initUrl, segments };
      }
      return { initUrl, segments: [] };
    }

    if (sl) {
      const init = tag(sl, 'Initialization')[0];
      const initUrl = init ? attr(init, 'sourceURL') : null;
      const initRange = init ? attr(init, 'range') : null;
      const segments = tag(sl, 'SegmentURL').map((seg, i) => ({
        url: attr(seg, 'media') || null,
        number: i + 1,
        range: attr(seg, 'mediaRange') || null
      }));
      return { initUrl, initRange, segments };
    }

    if (sb) {
      const init = tag(sb, 'Initialization')[0];
      const initRange = (init && attr(init, 'range')) || attr(sb, 'initRange') || null;
      const indexRange = attr(sb, 'indexRange') || null;
      // Single-file BaseURL representation: download full progressive file directly
      return { initUrl: null, initRange, indexRange, singleFile: true, segments: null };
    }

    return { initUrl: null, singleFile: true, segments: null };
  }

  function hasDrmProtection(cpNodes, codecs) {
    if (/^(encv|enca|encs)/i.test(codecs || '')) return true;
    for (const cp of cpNodes) {
      const scheme = attr(cp, 'schemeIdUri') || '';
      const val = attr(cp, 'value') || '';
      const defaultKid = attr(cp, 'default_KID') || '';
      if (DRM_SCHEME.test(scheme) || DRM_SCHEME.test(val)) return true;
      if (MP4PROTECTION_SCHEME.test(scheme) && (/cenc|cbcs|cbc1|cens/i.test(val) || defaultKid)) return true;
      if (tag(cp, 'pssh').length > 0) return true;
    }
    return false;
  }

  /**
   * A representation's BaseURL with an ASSET IDENTITY (used for strict A/V pairing).
   * Instagram / Facebook MPDs carry relative BaseURLs (`/v/t39.../1080p.mp4`) whose path is the
   * asset; additionally everything inside one MPD belongs to the same DASH manifest id.
   */
  function identityOf(repBase, mpdId, repId) {
    if (mpdId) return 'dash:' + mpdId;
    if (!repBase) return repId ? 'dashrep:' + repId : null;
    let key = null;
    try {
      const u = new URL(repBase);
      // Same asset id extraction as the isolated world (efg / numeric CDN object id)
      const path = u.pathname;
      const m = path.match(/\/(\d{8,})_\d+_[a-z]{1,2}\.(?:mp4|m4a|m4s)/i) || path.match(/\/(\d{10,})[\/_-]/);
      if (m) key = 'asset:' + m[1];
      else {
        // Fall back to the first stable path segment pair (e.g. /v/t39.25447-2/…)
        const segs = path.split('/').filter(Boolean);
        if (segs.length >= 2) key = 'dashpath:' + segs.slice(0, 2).join('/');
      }
    } catch {
      key = repBase ? 'dashpath:' + String(repBase).slice(0, 160) : null;
    }
    if (repId && key) return key + '#' + repId;
    return key;
  }

  function parse(mpdInput, baseUrl) {
    const doc = typeof mpdInput === 'string'
      ? (typeof DOMParser !== 'undefined' ? new DOMParser().parseFromString(mpdInput, 'application/xml') : null)
      : mpdInput;
    if (!doc) throw new Error('DOMParser unavailable for DASH parse');
    const rootEl = doc.documentElement || doc;
    const mpd = (rootEl.localName || rootEl.nodeName || '').toLowerCase().endsWith('mpd')
      ? rootEl
      : tag(rootEl, 'MPD')[0];
    if (!mpd) throw new Error('Geçersiz DASH MPD belgesi');

    const mpdType = (attr(mpd, 'type') || 'static').toLowerCase();
    const mpdDur = parseIsoDuration(attr(mpd, 'mediaPresentationDuration'));
    const mpdBase = resolveChain([baseUrl, baseUrlText(mpd)]);
    const mpdId = attr(mpd, 'id') || null;

    const periods = [];
    let anyUnencrypted = false;
    let anyDrm = false;

    for (const period of tag(mpd, 'Period')) {
      const pDur = parseIsoDuration(attr(period, 'duration')) || mpdDur;
      const pBase = resolveChain([mpdBase, baseUrlText(period)]);
      const adaptationSets = [];

      for (const as of tag(period, 'AdaptationSet')) {
        const asMime = attr(as, 'mimeType') || '';
        const contentType = (attr(as, 'contentType') || asMime.split('/')[0] || '').toLowerCase() || null;
        const lang = attr(as, 'lang') || null;
        const label = attr(as, 'label') || (tag(as, 'Label')[0] && tag(as, 'Label')[0].textContent.trim()) || null;
        const asBase = resolveChain([pBase, baseUrlText(as)]);
        const asSt = tag(as, 'SegmentTemplate')[0] || null;
        const asSl = tag(as, 'SegmentList')[0] || null;
        const asSb = tag(as, 'SegmentBase')[0] || null;
        const asCp = tag(as, 'ContentProtection');
        const asCodecs = attr(as, 'codecs') || '';

        const representations = [];
        let asDrm = false;

        for (const rep of tag(as, 'Representation')) {
          const id = attr(rep, 'id') || '';
          const bw = +(attr(rep, 'bandwidth') || 0);
          const codecs = attr(rep, 'codecs') || asCodecs;
          const mimeType = attr(rep, 'mimeType') || asMime;
          const width = +(attr(rep, 'width') || attr(as, 'width') || 0);
          const height = +(attr(rep, 'height') || attr(as, 'height') || 0);
          const frameRate = attr(rep, 'frameRate') || attr(as, 'frameRate') || null;
          const audioSamplingRate = +(attr(rep, 'audioSamplingRate') || attr(as, 'audioSamplingRate') || 0);
          const repBase = resolveChain([asBase, baseUrlText(rep)]);

          rep._st = mergeSegmentTemplate(asSt, tag(rep, 'SegmentTemplate')[0] || null);
          rep._sl = asSl;
          rep._sb = asSb;

          const cp = tag(rep, 'ContentProtection').concat(asCp);
          const repDrm = hasDrmProtection(cp, codecs);
          if (repDrm) { anyDrm = true; asDrm = true; }
          else anyUnencrypted = true;

          const built = buildSegments(rep, id, bw, pDur);
          const fullInit = built.initUrl ? resolveChain([repBase, built.initUrl]) : null;
          const segs = built.segments
            ? built.segments.map((s) => ({
                url: s.url ? resolveChain([repBase, s.url]) : repBase,
                number: s.number,
                durationSec: s.durationSec,
                range: s.range || null
              }))
            : [{ url: repBase, number: 1, singleFile: true }];

          representations.push({
            id,
            dashId: identityOf(repBase || mpdBase, mpdId, id),
            bandwidth: bw,
            codecs,
            mimeType,
            width,
            height,
            frameRate,
            audioSamplingRate,
            lang,
            label,
            baseUrl: repBase,
            initUrl: fullInit,
            initRange: built.initRange || null,
            singleFile: Boolean(built.singleFile),
            segments: segs,
            drm: repDrm
          });
        }

        const resolvedType = contentType
          || (representations[0] && (representations[0].mimeType || '').split('/')[0].toLowerCase())
          || (representations.some((r) => r.height > 0) ? 'video' : 'audio');

        adaptationSets.push({
          contentType: resolvedType,
          lang,
          label,
          mimeType: asMime,
          drm: asDrm,
          representations
        });
      }

      periods.push({ duration: pDur, baseUrl: pBase, adaptationSets });
    }

    return {
      type: mpdType,
      duration: mpdDur,
      isLive: mpdType === 'dynamic',
      drm: anyDrm && !anyUnencrypted,
      hasDrmTracks: anyDrm,
      periods
    };
  }

  /** Select best non-DRM video + external audio representations from an MPD. */
  function selectStreams(mpd, opts = {}) {
    if (!mpd || !mpd.periods || !mpd.periods.length) return { video: null, audio: null, allAudio: [], subtitles: [] };
    const period = mpd.periods[0];
    const targetH = opts.height || null;
    const audioLang = opts.audioLang || null;

    const videoAS = period.adaptationSets.filter((a) => a.contentType === 'video');
    const audioAS = period.adaptationSets.filter((a) => a.contentType === 'audio');
    const subAS = period.adaptationSets.filter((a) => a.contentType === 'text' || /vtt|ttml|mp4vtt/i.test(a.mimeType || ''));

    const allVideoReps = videoAS.flatMap((a) => a.representations.filter((r) => !r.drm));
    allVideoReps.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
    let video = allVideoReps[0] || null;
    if (targetH && allVideoReps.length) {
      const near = allVideoReps.filter((r) => r.height && r.height <= targetH);
      if (near.length) video = near[0];
    }

    const allAudio = audioAS.flatMap((a) =>
      a.representations.filter((r) => !r.drm).map((r) => Object.assign({}, r, { lang: r.lang || a.lang, label: r.label || a.label }))
    );
    allAudio.sort((a, b) => b.bandwidth - a.bandwidth);
    let audio = allAudio[0] || null;
    if (audioLang && allAudio.length) {
      const langMatch = allAudio.find((r) => (r.lang || '').toLowerCase().startsWith(audioLang.toLowerCase()));
      if (langMatch) audio = langMatch;
    }
    // STRICT A/V pairing: an audio representation may only be paired with a video representation
    // when BOTH carry the same, non-empty DASH manifest/asset identity. Different identity (or an
    // unknown one) => no audio is attached at all, so a video can never get another video's sound.
    const familyOf = (r) => String((r && r.dashId) || '').split('#')[0] || null;
    const vidFam = video ? familyOf(video) : null;
    if (video && allAudio.length) {
      const compatible = allAudio.filter((r) => {
        const a = familyOf(r);
        if (!a || !vidFam) return false;
        return a === vidFam;
      });
      if (compatible.length) {
        audio = compatible.find((r) => !audioLang && /mp4a/i.test(r.codecs || '')) || compatible[0];
        if (audioLang) {
          const langHit = compatible.find((r) => (r.lang || '').toLowerCase().startsWith(audioLang.toLowerCase()));
          if (langHit) audio = langHit;
        }
      } else {
        audio = null;
      }
    }
    // Prefer AAC (mp4a) when pairing with H.264 (avc1) for ultra-fast lossless MP4 remux
    if (video && audio && /avc1/i.test(video.codecs || '') && allAudio.length > 1 && !audioLang) {
      const aac = allAudio.find((r) => /mp4a/i.test(r.codecs || '') && familyOf(r) === vidFam);
      if (aac) audio = aac;
    }

    const subtitles = subAS.flatMap((a) => a.representations.filter((r) => !r.drm));
    return { video, audio, allAudio, subtitles };
  }

  MV.dashParse = { parse, selectStreams, parseIsoDuration, fillTokens };
})(typeof self !== 'undefined' ? self : this);
