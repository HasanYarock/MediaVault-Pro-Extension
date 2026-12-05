/* hls-parse.js — complete m3u8 parser (master + media playlists).
 * Handles #EXT-X-STREAM-INF, #EXT-X-MEDIA (external audio/subtitles), #EXTINF,
 * #EXT-X-KEY (RFC 8216 AES-128 + explicit DRM detection for SAMPLE-AES/Widevine/FairPlay/PlayReady),
 * #EXT-X-MAP (fMP4 init), #EXT-X-BYTERANGE (explicit & consecutive), #EXT-X-DISCONTINUITY. */
(function (root) {
  const MV = (root.MV = root.MV || {});

  const DRM_METHOD_RE = /^SAMPLE-AES(-CTR|-CENC)?$/i;
  const DRM_KEYFORMAT_RE = /(streamingkeydelivery|edef8ba9-79d6-4ace-a3c8-27dcd51d21ed|9a04f079-9840-4286-ab92-e65be0885f95|playready|widevine|fairplay|wiseplay)/i;

  function abs(base, url) {
    if (!url) return url;
    try { return new URL(url, base).href; } catch { return url; }
  }

  function attrStr(line) {
    const o = {};
    const re = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/gi;
    let m;
    while ((m = re.exec(line))) {
      o[m[1].toUpperCase()] = m[3] !== undefined ? m[3] : m[4].trim();
    }
    return o;
  }

  function isKeyDrm(k) {
    if (!k || !k.method || k.method === 'NONE') return false;
    if (DRM_METHOD_RE.test(k.method)) return true;
    if (k.keyformat && DRM_KEYFORMAT_RE.test(k.keyformat)) return true;
    if (k.uri && /^skd:\/\//i.test(k.uri)) return true;
    if (k.method !== 'AES-128') return true;
    return false;
  }

  /** RFC 8216 §4.3.2.4: 128-bit big-endian IV from media sequence number when IV attribute is absent. */
  function sequenceToIvHex(seq) {
    const hi = Math.floor(seq / 0x100000000) >>> 0;
    const lo = (seq >>> 0);
    return '0x' + hi.toString(16).padStart(8, '0').padStart(24, '0') + lo.toString(16).padStart(8, '0');
  }

  function normalizeByteRange(raw, prevEndObj) {
    if (!raw) return null;
    const parts = String(raw).split('@');
    const len = parseInt(parts[0], 10);
    if (isNaN(len)) return null;
    const start = parts[1] != null ? parseInt(parts[1], 10) : (prevEndObj.end || 0);
    const end = start + len - 1;
    prevEndObj.end = end + 1;
    return `${start}-${end}`;
  }

  function parseMaster(text, base) {
    const variants = [];
    const medias = [];
    const iframes = [];
    let drm = false;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].trim();
      if (!l) continue;
      if (l.startsWith('#EXT-X-SESSION-KEY:')) {
        const a = attrStr(l.slice(19));
        if (isKeyDrm({ method: a.METHOD, uri: a.URI, keyformat: a.KEYFORMAT })) drm = true;
      } else if (l.startsWith('#EXT-X-STREAM-INF:')) {
        const a = attrStr(l.slice(17));
        let j = i + 1;
        while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith('#'))) j++;
        const uri = (lines[j] || '').trim();
        if (uri) {
          variants.push({
            uri: abs(base, uri),
            bandwidth: +(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH || 0),
            peakBandwidth: +(a.BANDWIDTH || 0),
            codecs: a.CODECS || '',
            resolution: a.RESOLUTION || '',
            width: a.RESOLUTION ? +a.RESOLUTION.split('x')[0] : 0,
            height: a.RESOLUTION ? +a.RESOLUTION.split('x')[1] : 0,
            frameRate: a['FRAME-RATE'] ? +a['FRAME-RATE'] : 0,
            audioGroup: a.AUDIO || null,
            videoGroup: a.VIDEO || null,
            subtitlesGroup: a.SUBTITLES || null,
            closedCaptions: a['CLOSED-CAPTIONS'] || null,
            hdcp: a['HDCP-LEVEL'] || null
          });
          i = j;
        }
      } else if (l.startsWith('#EXT-X-MEDIA:')) {
        const a = attrStr(l.slice(13));
        medias.push({
          type: a.TYPE,
          groupId: a['GROUP-ID'],
          name: a.NAME || a.LANGUAGE || 'Track',
          language: a.LANGUAGE || null,
          uri: a.URI ? abs(base, a.URI) : null,
          default: a.DEFAULT === 'YES',
          autoselect: a.AUTOSELECT === 'YES',
          forced: a.FORCED === 'YES',
          channels: a.CHANNELS || null,
          instreamId: a['INSTREAM-ID'] || null
        });
      } else if (l.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
        const a = attrStr(l.slice(26));
        iframes.push({
          uri: abs(base, a.URI),
          bandwidth: +a.BANDWIDTH || 0,
          codecs: a.CODECS || '',
          resolution: a.RESOLUTION || ''
        });
      }
    }
    return { type: 'master', variants, medias, iframes, drm };
  }

  function parseMedia(text, base) {
    const lines = text.split(/\r?\n/);
    const segments = [];
    const keys = [];
    const maps = [];
    let cur = null;
    let lastKey = null;
    let lastMap = null;
    let targetDuration = 0;
    let ended = false;
    let isLive = true;
    let version = 0;
    let mediaSeq = 0;
    let drm = false;
    let pendingByteRange = null;
    const mapRangeState = { end: 0 };
    const segRangeState = { end: 0 };

    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].trim();
      if (!l) continue;
      if (l.startsWith('#EXT-X-TARGETDURATION:')) targetDuration = +l.split(':')[1] || 0;
      else if (l.startsWith('#EXT-X-VERSION:')) version = +l.split(':')[1] || 0;
      else if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) mediaSeq = +l.split(':')[1] || 0;
      else if (l.startsWith('#EXT-X-ENDLIST')) { ended = true; isLive = false; }
      else if (l.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
        if (/VOD|EVENT/i.test(l)) isLive = false;
      } else if (l.startsWith('#EXT-X-KEY:')) {
        const a = attrStr(l.slice(11));
        if (!a.METHOD || a.METHOD === 'NONE') {
          lastKey = null;
        } else {
          lastKey = {
            method: a.METHOD,
            uri: a.URI ? abs(base, a.URI) : null,
            iv: a.IV || null,
            keyformat: a.KEYFORMAT || null
          };
          if (isKeyDrm(lastKey)) drm = true;
          keys.push(lastKey);
        }
      } else if (l.startsWith('#EXT-X-MAP:')) {
        const a = attrStr(l.slice(11));
        lastMap = {
          uri: abs(base, a.URI),
          byteRange: a.BYTERANGE || null,
          rangeHeader: a.BYTERANGE ? 'bytes=' + normalizeByteRange(a.BYTERANGE, mapRangeState) : null,
          key: lastKey
        };
        maps.push(lastMap);
      } else if (l.startsWith('#EXT-X-DISCONTINUITY')) {
        if (cur) cur.discontinuity = true;
      } else if (l.startsWith('#EXT-X-BYTERANGE:')) {
        const raw = l.slice(17).trim();
        pendingByteRange = raw;
        if (cur) {
          cur.byteRange = raw;
          cur.rangeNormalized = normalizeByteRange(raw, segRangeState);
        }
      } else if (l.startsWith('#EXTINF:')) {
        const dur = parseFloat(l.split(':')[1].split(',')[0]);
        const title = l.includes(',') ? l.slice(l.indexOf(',') + 1) : '';
        cur = {
          duration: isNaN(dur) ? 0 : dur,
          title: title.trim(),
          key: lastKey,
          map: lastMap,
          byteRange: pendingByteRange,
          rangeNormalized: pendingByteRange ? normalizeByteRange(pendingByteRange, segRangeState) : null,
          discontinuity: false
        };
        pendingByteRange = null;
      } else if (l.startsWith('#')) {
        continue;
      } else {
        if (!cur) {
          cur = {
            duration: targetDuration,
            key: lastKey,
            map: lastMap,
            byteRange: pendingByteRange,
            rangeNormalized: pendingByteRange ? normalizeByteRange(pendingByteRange, segRangeState) : null
          };
          pendingByteRange = null;
        }
        const seq = mediaSeq + segments.length;
        cur.sequence = seq;
        cur.uri = abs(base, l);
        if (cur.key && cur.key.method === 'AES-128') {
          cur.resolvedIv = cur.key.iv || sequenceToIvHex(seq);
        }
        segments.push(cur);
        cur = null;
      }
    }
    if (ended) isLive = false;
    const totalDuration = segments.reduce((acc, s) => acc + (s.duration || 0), 0);
    return {
      type: 'media',
      targetDuration,
      version,
      mediaSeq,
      ended,
      isLive,
      drm,
      keys,
      maps,
      segments,
      segmentCount: segments.length,
      totalDuration
    };
  }

  /** Pick best variant + matching external #EXT-X-MEDIA audio & subtitle playlists. */
  function selectMasterVariant(master, opts = {}) {
    if (!master || master.type !== 'master') return null;
    const targetH = opts.height || null;
    const audioLang = opts.audioLang || null;
    let sorted = (master.variants || []).slice().sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
    if (targetH) {
      const matching = sorted.filter((v) => v.height && v.height <= targetH);
      if (matching.length) sorted = matching;
    }
    const variant = sorted[0] || null;
    if (!variant) return { variant: null, audioTracks: [], primaryAudio: null, subtitleTracks: [] };

    // STRICT: only tracks of the variant's OWN #EXT-X-MEDIA group may be muxed into it.
    // Falling back to "any audio track" is exactly how a video ends up with another stream's sound.
    let audioTracks = (master.medias || []).filter(
      (m) => m.type === 'AUDIO' && m.uri && variant.audioGroup && m.groupId === variant.audioGroup
    );
    // A master playlist without EXT-X-MEDIA groups carries the audio inside the variant itself.
    if (!audioTracks.length && !variant.audioGroup) {
      audioTracks = (master.medias || []).filter((m) => m.type === 'AUDIO' && m.uri && !m.groupId);
    }
    let primaryAudio = null;
    if (audioTracks.length) {
      if (audioLang) {
        primaryAudio = audioTracks.find((a) => (a.language || '').toLowerCase().startsWith(audioLang.toLowerCase()));
      }
      if (!primaryAudio) primaryAudio = audioTracks.find((a) => a.default) || audioTracks.find((a) => a.autoselect) || audioTracks[0];
    }
    const subtitleTracks = (master.medias || []).filter(
      (m) => m.type === 'SUBTITLES' && m.uri && (!variant.subtitlesGroup || m.groupId === variant.subtitlesGroup)
    );

    return { variant, audioTracks, primaryAudio, subtitleTracks };
  }

  /**
   * v2.6.5 — API DOLAYLI MANİFEST (image-19).
   *
   * Sağlayıcılar manifesti JSON kapısının arkasına koyuyor:
   *   GET api-v2…/media/soundcloud:tracks:1/<uuid>/stream/hls?client_id=…&track_authorization=…
   *   → { "url": "https://playback…/aac_160k/<uuid>/playlist.m3u8?..." }
   * Bu gövde m3u8 değil; eskiden "HLS: geçerli bir m3u8 değil" deyip işi öldürüyorduk.
   * Burada gövdedeki **tek ve geçerli medya adresi** çıkarılır (site adı geçmez, biçim tanıma).
   *
   * Dönen: { url } ya da null.
   */
  function redirectUrlFromBody(text, baseUrl) {
    const raw = String(text || '').trim();
    if (!raw || /^#EXTM3U/i.test(raw)) return null;
    let obj = null;
    try { obj = JSON.parse(raw); } catch { return null; }
    const keys = ['url', 'redirect', 'location', 'stream_url', 'streamUrl', 'media_url', 'src'];
    const queue = [obj];
    let guard = 0;
    while (queue.length && guard++ < 40) {
      const cur = queue.shift();
      if (!cur || typeof cur !== 'object') continue;
      for (const k of keys) {
        const v = cur[k];
        if (typeof v === 'string' && /^https?:\/\//i.test(v)) {
          /* Yalnız medya/manifest adresi: JSON-LD/avatar vb. değil. */
          if (/\.(m3u8|mpd)(\?|#|$)/i.test(v) || /\/(playlist|manifest|master|hls|stream)\b/i.test(v)) {
            return { url: (() => { try { return new URL(v, baseUrl || undefined).href; } catch { return v; } })(), via: k };
          }
        }
      }
      for (const v of Object.values(cur)) if (v && typeof v === 'object') queue.push(v);
    }
    /* Son çare: gövdedeki ilk m3u8/mpd adresi (gömülü metin). */
    const m = raw.match(/https?:\/\/[^"'\s\\]+?\.(?:m3u8|mpd)(?:\?[^"'\s\\]*)?/i);
    if (m) return { url: m[0].replace(/\\\//g, '/'), via: 'regex' };
    return null;
  }

  /** Bu gövde bir hata mesajı mı? (JSON `{error:…}` / HTML) — teşhis için metni döndürür. */
  function bodyErrorHint(text) {
    const raw = String(text || '').trim();
    if (!raw) return '';
    if (/^<(!doctype|html)/i.test(raw)) return 'sunucu HTML sayfası döndürdü (oturum/başlık reddi olabilir)';
    try {
      const o = JSON.parse(raw);
      const e = o && (o.error || o.message || o.errors);
      if (e) return typeof e === 'string' ? e : JSON.stringify(e).slice(0, 160);
    } catch {}
    return raw.slice(0, 120);
  }

  function parse(text, baseUrl) {
    if (!text) return { type: 'unknown', raw: '' };
    if (/#EXT-X-STREAM-INF:|#EXT-X-MEDIA:TYPE=/i.test(text) && !/#EXTINF:/i.test(text)) return parseMaster(text, baseUrl);
    if (/#EXTINF:/i.test(text)) return parseMedia(text, baseUrl);
    if (/#EXT-X-STREAM-INF:/i.test(text)) return parseMaster(text, baseUrl);
    return { type: 'unknown', raw: String(text).slice(0, 200) };
  }

  MV.hlsParse = { parse, parseMaster, parseMedia, selectMasterVariant, sequenceToIvHex, isKeyDrm, redirectUrlFromBody, bodyErrorHint };
})(typeof self !== 'undefined' ? self : this);
