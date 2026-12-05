/* youtube.js — Full YouTube / Shorts / Music / Live Extractor (Zero-403 Architecture).
 * Priority order:
 *   0. Active Page MAIN-world `playerResponse` (`#movie_player.getPlayerResponse()` / `ytInitialPlayerResponse`)
 *      with active session cookies, `poToken`, `visitorData`, and `player.js` sig+n decipher.
 *   1. ANDROID_VR (id: 28, Quest 3) — unsigned direct adaptive 4K/2K/1080p + multi-language audio tracks
 *   2. IOS (id: 5, iPhone16,2) — unsigned H.264/AAC + HLS master manifest
 *   3. WEB_EMBEDDED_PLAYER (id: 56) — cookie-enabled embedded fallback (`credentials: 'include'`)
 *   4. WEB (id: 1) — cookie-enabled authenticated fallback (`credentials: 'include'`, `poToken` + `sts`) */
(function (root) {
  const MV = (root.MV = root.MV || {});

  const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;

  const CLIENTS = [
    { key: 'VISIONOS', id: '101', credentials: 'omit',
      ctx: { clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', osName: 'visionOS', osVersion: '26.5.23O471', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15' }
    },
    {
      key: 'ANDROID_VR',
      id: '28',
      credentials: 'omit',
      ua: 'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
      ctx: {
        clientName: 'ANDROID_VR',
        clientVersion: '1.65.10',
        androidSdkVersion: 32,
        osName: 'Android',
        osVersion: '12L',
        deviceMake: 'Oculus',
        deviceModel: 'Quest 3'
      }
    },
    {
      key: 'IOS',
      id: '5',
      credentials: 'omit',
      ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
      ctx: {
        clientName: 'IOS',
        clientVersion: '20.10.4',
        deviceMake: 'Apple',
        deviceModel: 'iPhone16,2',
        osName: 'iPhone',
        osVersion: '18.3.2.22D82'
      }
    },
    {
      key: 'WEB_EMBEDDED_PLAYER',
      id: '56',
      credentials: 'include',
      needsCipher: true,
      embedUrl: 'https://www.youtube.com/',
      ctx: {
        clientName: 'WEB_EMBEDDED_PLAYER',
        clientVersion: '1.20260708.01.00'
      }
    },
    {
      key: 'WEB',
      id: '1',
      credentials: 'include',
      needsCipher: true,
      ctx: {
        clientName: 'WEB',
        clientVersion: '2.20260708.00.00',
        platform: 'DESKTOP'
      }
    }
  ];

  const ITAG_QUALITY = {
    18: '360p', 22: '720p', 37: '1080p',
    133: '240p', 134: '360p', 135: '480p', 136: '720p', 137: '1080p', 264: '1440p', 266: '2160p',
    298: '720p60', 299: '1080p60', 304: '1440p60', 305: '2160p60',
    242: '240p', 243: '360p', 244: '480p', 247: '720p', 248: '1080p', 271: '1440p', 313: '2160p',
    302: '720p60', 303: '1080p60', 308: '1440p60', 315: '2160p60',
    394: '144p', 395: '240p', 396: '360p', 397: '480p', 398: '720p', 399: '1080p', 400: '1440p', 401: '2160p',
    139: '48kbps', 140: '128kbps', 141: '256kbps',
    249: '50kbps', 250: '70kbps', 251: '160kbps'
  };

  function isYouTubeUrl(url) {
    if (!url) return false;
    try {
      const h = new URL(url).hostname.replace(/^(www\.|m\.)/, '').toLowerCase();
      return h === 'youtube.com' || h === 'music.youtube.com' || h === 'youtu.be' || h === 'youtube-nocookie.com';
    } catch {
      return false;
    }
  }

  function parseVideoId(input) {
    if (!input) return null;
    if (YT_ID_RE.test(input)) return input;
    try {
      const u = new URL(input);
      const host = u.hostname.replace(/^(www\.|m\.|music\.)/, '');
      if (host === 'youtu.be') {
        const id = u.pathname.slice(1).split('/')[0];
        return YT_ID_RE.test(id) ? id : null;
      }
      if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
        const v = u.searchParams.get('v');
        if (v && YT_ID_RE.test(v)) return v;
        const m = u.pathname.match(/\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/);
        if (m) return m[1];
      }
    } catch {}
    return null;
  }

  // ---- SignatureCipher & n-parameter solver cache (CSP-safe AST/regex operation extractor) ----
  const solverCache = new Map();

  function findAndExtractOperations(playerJs) {
    if (!playerJs || typeof playerJs !== 'string') return [];
    // Locate the split("") ... join("") decipher function body
    const bodyMatch = playerJs.match(/function\s*\(\s*([a-zA-Z0-9$]+)\s*\)\s*\{\s*\1\s*=\s*\1\.split\(\s*""\s*\)\s*;([\s\S]{10,600}?)\s*return\s+\1\.join\(\s*""\s*\)\s*;?\s*\}/);
    if (!bodyMatch) return [];
    const body = bodyMatch[2];
    const helperMatch = body.match(/([a-zA-Z0-9$]+)\.[a-zA-Z0-9$]+\s*\(/);
    if (!helperMatch) return [];
    const objName = helperMatch[1].replace(/\$/g, '\\$');
    const objMatch = playerJs.match(new RegExp(`(?:var|const|let)\\s+${objName}\\s*=\\s*\\{([\\s\\S]*?)\\}\\s*;`));
    if (!objMatch) return [];
    const objSrc = objMatch[1];

    const methods = {};
    const methodRe = /([a-zA-Z0-9$]+)\s*:\s*function\s*\(([^)]*)\)\s*\{([^}]*)\}/g;
    let m;
    while ((m = methodRe.exec(objSrc)) !== null) {
      const mBody = m[3];
      if (mBody.includes('reverse')) methods[m[1]] = 'reverse';
      else if (mBody.includes('splice')) methods[m[1]] = 'splice';
      else methods[m[1]] = 'swap';
    }

    const ops = [];
    const callRe = new RegExp(`${objName}\\.([a-zA-Z0-9$]+)\\s*\\(\\s*[a-zA-Z0-9$]+(?:\\s*,\\s*(\\d+))?\\s*\\)`, 'g');
    let st;
    while ((st = callRe.exec(body)) !== null) {
      const type = methods[st[1]];
      if (!type) continue;
      if (type === 'reverse') ops.push({ type: 'reverse' });
      else ops.push({ type, argument: st[2] ? parseInt(st[2], 10) : 0 });
    }
    return ops;
  }

  function applyTransforms(sig, ops) {
    const a = String(sig || '').split('');
    for (const s of (ops || [])) {
      const kind = s.type || s.kind;
      const arg = s.argument != null ? s.argument : (s.arg || 0);
      if (kind === 'reverse') a.reverse();
      else if (kind === 'splice') a.splice(0, arg);
      else if (kind === 'swap' && a.length > 0) {
        const idx = ((arg % a.length) + a.length) % a.length;
        const tmp = a[0]; a[0] = a[idx]; a[idx] = tmp;
      }
    }
    return a.join('');
  }

  function parseSigTransform(playerJs) {
    const ops = findAndExtractOperations(playerJs);
    if (!ops.length) return null;
    return (sig) => applyTransforms(sig, ops);
  }

  async function getPlayerSolver(playerJsUrl, fetchFn) {
    if (!playerJsUrl) return null;
    if (solverCache.has(playerJsUrl)) return solverCache.get(playerJsUrl);
    try {
      const res = await (fetchFn || fetch)(playerJsUrl, { credentials: 'omit' });
      if (!res.ok) return null;
      const js = await res.text();
      const stsMatch = js.match(/signatureTimestamp\s*:\s*(\d{5,})/);
      const solver = {
        sts: stsMatch ? parseInt(stsMatch[1], 10) : null,
        decipherSig: parseSigTransform(js)
      };
      solverCache.set(playerJsUrl, solver);
      return solver;
    } catch {
      return null;
    }
  }

  function resolveFormatUrl(fmt, solver, poToken) {
    let url = fmt.url || '';
    if (!url && (fmt.signatureCipher || fmt.cipher)) {
      const params = new URLSearchParams(fmt.signatureCipher || fmt.cipher);
      url = params.get('url') || '';
      const s = params.get('s');
      const sp = params.get('sp') || 'sig';
      if (url && s) {
        if (!solver || !solver.decipherSig) return null;
        const decoded = solver.decipherSig(s);
        const u = new URL(url);
        u.searchParams.set(sp, decoded);
        url = u.toString();
      }
    }
    if (!url) return null;
    if (poToken) {
      try {
        const u = new URL(url);
        if (!u.searchParams.has('pot')) u.searchParams.set('pot', poToken);
        url = u.toString();
      } catch {}
    }
    return url;
  }

  async function callInnertube(videoId, client, ctx = {}, fetchFn) {
    // Ensure DNR Origin/Referer rule is active for `||youtube.com/youtubei/v1/*`
    if (MV.dnr && MV.dnr.ensureYoutubeCdnRule) {
      try { await MV.dnr.ensureYoutubeCdnRule(); } catch {}
    }

    const clientCtx = Object.assign({}, client.ctx, {
      hl: ctx.hl || 'en',
      gl: ctx.gl || 'US'
    });
    if (client.key === 'WEB' && ctx.clientVersion) {
      clientCtx.clientVersion = ctx.clientVersion;
    }
    if (ctx.visitorData) clientCtx.visitorData = ctx.visitorData;

    const contextObj = { client: clientCtx };
    if (client.embedUrl) {
      contextObj.thirdParty = { embedUrl: client.embedUrl };
    }

    const body = {
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
      context: contextObj
    };
    if (ctx.sts) {
      body.playbackContext = { contentPlaybackContext: { signatureTimestamp: Number(ctx.sts) } };
    }
    if (ctx.poToken && client.key !== 'VISIONOS') {
      body.serviceIntegrityDimensions = { poToken: ctx.poToken };
    }

    const headers = {
      'Content-Type': 'application/json',
      'X-YouTube-Client-Name': client.id,
      'X-YouTube-Client-Version': clientCtx.clientVersion
    };
    if (ctx.visitorData) headers['X-Goog-Visitor-Id'] = ctx.visitorData;
    if (client.ua) headers['User-Agent'] = client.ua;

    const apiKeyParam = ctx.apiKey ? `&key=${encodeURIComponent(ctx.apiKey)}` : '';
    const endpoint = `https://www.youtube.com/youtubei/v1/player?prettyPrint=false${apiKeyParam}`;

    // For cookie-authenticated WEB / WEB_EMBEDDED_PLAYER clients, prefer same-origin MAIN-world fetch when on the YouTube tab
    if (client.credentials === 'include' && typeof ctx.tabInnertubeFetch === 'function') {
      try {
        const tabRes = await ctx.tabInnertubeFetch({
          endpoint: `/youtubei/v1/player?prettyPrint=false${apiKeyParam}`,
          headers,
          body
        });
        if (tabRes && tabRes.ok && tabRes.data) return tabRes.data;
      } catch {}
    }

    const res = await (fetchFn || fetch)(endpoint, {
      method: 'POST',
      credentials: client.credentials,
      headers,
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error(`${client.key} HTTP ${res.status}`);
    return res.json();
  }

  function normalizeFormats(playerJson, clientKey, solver, poToken) {
    const sd = playerJson && playerJson.streamingData;
    if (!sd) return { video: [], audio: [], muxed: [], hlsManifestUrl: null, dashManifestUrl: null };
    const allRaw = [].concat(sd.formats || [], sd.adaptiveFormats || []);
    const isMuxedSet = new Set(sd.formats || []);

    const video = [];
    const audio = [];
    const muxed = [];

    for (const f of allRaw) {
      const url = resolveFormatUrl(f, solver, poToken);
      if (!url) continue;
      const mime = f.mimeType || '';
      const codecMatch = mime.match(/codecs="([^"]+)"/);
      const codecs = codecMatch ? codecMatch[1] : '';
      const container = mime.includes('webm') ? 'webm' : (mime.includes('mp4') ? 'mp4' : 'mp4');
      const isAudio = mime.startsWith('audio/');
      const isMux = isMuxedSet.has(f) || (!isAudio && codecs.includes(','));

      const height = f.height || null;
      const fps = f.fps || null;
      const bitrate = f.averageBitrate || f.bitrate || 0;
      const contentLength = f.contentLength ? parseInt(f.contentLength, 10) : null;
      const audioTrack = f.audioTrack ? {
        id: f.audioTrack.id || 'default',
        displayName: f.audioTrack.displayName || 'Default',
        isDefault: Boolean(f.audioTrack.audioIsDefault)
      } : null;

      const entry = {
        itag: f.itag,
        url,
        // Stable identity so a fallback client's duplicate can never replace a signed page URL
        authoritativeIdentityKey: `${f.itag}_${(f.audioTrack && f.audioTrack.id) || 'main'}_${codecs}_${height || 0}_${f.audioSampleRate || ''}`,
        client: clientKey,
        mimeType: mime,
        container: isAudio && container === 'mp4' ? 'm4a' : container,
        codecs,
        videoCodec: !isAudio ? codecs.split(',')[0].trim() : null,
        audioCodec: isAudio ? codecs.trim() : (isMux ? (codecs.split(',')[1] || '').trim() : null),
        width: f.width || null,
        height,
        fps,
        bitrate,
        audioSampleRate: f.audioSampleRate ? parseInt(f.audioSampleRate, 10) : null,
        audioChannels: f.audioChannels || null,
        audioQuality: f.audioQuality || null,
        audioTrack,
        qualityLabel: f.qualityLabel || ITAG_QUALITY[f.itag] || (height ? `${height}p` : `${Math.round(bitrate / 1000)}kbps`),
        contentLength,
        approxDurationMs: f.approxDurationMs ? parseInt(f.approxDurationMs, 10) : null,
        isDRC: Boolean(f.isDrc)
      };

      if (isAudio) audio.push(entry);
      else if (isMux) muxed.push(entry);
      else video.push(entry);
    }

    video.sort((a, b) => ((b.height || 0) - (a.height || 0)) || ((b.fps || 0) - (a.fps || 0)) || (b.bitrate - a.bitrate));
    muxed.sort((a, b) => ((b.height || 0) - (a.height || 0)) || (b.bitrate - a.bitrate));
    audio.sort((a, b) => {
      if (a.isDRC !== b.isDRC) return a.isDRC ? 1 : -1;
      const aDef = a.audioTrack ? (a.audioTrack.isDefault ? 1 : 0) : 1;
      const bDef = b.audioTrack ? (b.audioTrack.isDefault ? 1 : 0) : 1;
      if (aDef !== bDef) return bDef - aDef;
      return b.bitrate - a.bitrate;
    });

    return {
      video,
      audio,
      muxed,
      hlsManifestUrl: sd.hlsManifestUrl || null,
      dashManifestUrl: sd.dashManifestUrl || null
    };
  }

  function extractCaptions(playerJson) {
    const tracks =
      playerJson?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    return tracks.map((t) => {
      const name = t.name?.simpleText || (t.name?.runs ? t.name.runs.map((r) => r.text).join('') : t.languageCode);
      const base = t.baseUrl || '';
      const vttUrl = base ? (base.includes('fmt=') ? base.replace(/fmt=[^&]+/, 'fmt=vtt') : `${base}&fmt=vtt`) : '';
      return {
        languageCode: t.languageCode || 'und',
        vssId: t.vssId || '',
        name: name || t.languageCode,
        isAuto: t.kind === 'asr',
        baseUrl: base,
        vttUrl
      };
    }).filter((t) => t.vttUrl);
  }

  function extractChapters(playerJson) {
    const desc = playerJson?.videoDetails?.shortDescription || '';
    const chapters = [];
    const lineRe = /^(?:[-*•]\s*)?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\s*[-–—|:]?\s*(.+)$/gm;
    let m;
    while ((m = lineRe.exec(desc)) !== null) {
      const h = m[1] ? parseInt(m[1], 10) : 0;
      const min = parseInt(m[2], 10);
      const s = parseInt(m[3], 10);
      chapters.push({ startSec: h * 3600 + min * 60 + s, title: m[4].trim() });
    }
    return chapters;
  }

  // ---- Signed `n` throttle-parameter resolution (server-side URL signature of the player) ----
  // googlevideo rejects requests whose `n` is not transformed by the player's own JS function with
  // HTTP 403. The function lives in `/s/player/<id>/player_js` (the very same bundle the active tab
  // already loaded), so we decode it here instead of shipping an extra network client.
  const nSolverCache = new Map(); // playerJsUrl -> { deps, body, fn, sig }

  function findNTransformBody(playerJs) {
    if (!playerJs || typeof playerJs !== 'string') return null;
    // Locate the transform function: `X=function(a){...a=a.split("");...return a.join("")}` and its
    // name is used as the value of the `n` parameter somewhere in the bundle.
    const fnRe = /([A-Za-z0-9_$]{2,})\s*=\s*function\s*\(\s*([A-Za-z0-9_$]+)\s*\)\s*\{([\s\S]{30,4000}?)\}\s*;/g;
    let m;
    while ((m = fnRe.exec(playerJs)) !== null) {
      const name = m[1];
      const arg = m[2];
      const body = m[3];
      if (!/\.split\(\s*""\s*\)/.test(body)) continue;
      if (!/\.join\(\s*""\s*\)/.test(body)) continue;
      // Must be referenced as the `n` enhancer (either `.set("n", name(` or `n:name(`)
      const used =
        new RegExp(`set\\(\\s*["']n["']\\s*,\\s*${name.replace(/\$/g, '\\$')}\\(`).test(playerJs) ||
        new RegExp(`["']n["']\\s*[:=]\\s*[^;]{0,40}${name.replace(/\$/g, '\\$')}\\(`).test(playerJs) ||
        new RegExp(`\\b${name.replace(/\$/g, '\\$')}\\(\\s*[A-Za-z0-9_$]+\\s*\\)`).test(playerJs);
      if (!used) continue;
      return { name, arg, body };
    }
    return null;
  }

  /** Collect helper functions/objects the transform body depends on (e.g. `var yt=(function(){...})()`). */
  function collectDependencies(playerJs, body) {
    const deps = [];
    const seen = new Set();
    const idRe = /\b([A-Za-z0-9_$]{2,})\b/g;
    let m;
    const queue = [];
    while ((m = idRe.exec(body)) !== null) queue.push(m[1]);
    let guard = 0;
    while (queue.length && guard++ < 200) {
      const id = queue.shift();
      if (seen.has(id) || id.length < 2) continue;
      seen.add(id);
      const esc = id.replace(/\$/g, '\\$');
      // `var NAME=...;` / `function NAME(...){...}`
      const declRe = new RegExp(
        `(?:var|let|const)\\s+${esc}\\s*=\\s*([\\s\\S]{0,4000}?);(?=[\\s]*(?:var|let|const|function|return|$))`,
        'm'
      );
      const fnRe = new RegExp(`function\\s+${esc}\\s*\\(`);
      let found = null;
      const dm = declRe.exec(playerJs);
      if (dm) found = `var ${id}=${dm[1]};`;
      else if (fnRe.test(playerJs)) {
        const fm = new RegExp(`function\\s+${esc}\\s*\\([^)]*\\)\\s*\\{`).exec(playerJs);
        if (fm) {
          let depth = 1;
          let i = fm.index + fm[0].length;
          const start = fm.index;
          while (i < playerJs.length && depth > 0) {
            const ch = playerJs[i];
            if (ch === '{') depth++;
            else if (ch === '}') depth--;
            i++;
          }
          found = playerJs.slice(start, i);
        }
      }
      if (found && !deps.includes(found)) {
        deps.push(found);
        const sub = found.match(/\b([A-Za-z0-9_$]{2,})\b/g) || [];
        for (const sid of sub) if (!seen.has(sid)) queue.push(sid);
      }
    }
    return deps;
  }

  /**
   * Build a callable solver for the `n` parameter. Runs inside the extension's own sandbox
   * (no eval of remote strings into the page), with the player bundle's own helpers in scope.
   */
  /** All `function(a){…split("")…join("")…}` bodies that could be the `n` transform. */
  function findNTransformCandidates(playerJs) {
    if (!playerJs || typeof playerJs !== 'string') return [];
    const fnRe = /([A-Za-z0-9_$]{2,})\s*=\s*function\s*\(\s*([A-Za-z0-9_$]+)\s*\)\s*\{([\s\S]{30,4000}?)\}\s*;/g;
    const out = [];
    let m;
    while ((m = fnRe.exec(playerJs)) !== null) {
      const name = m[1];
      const arg = m[2];
      const body = m[3];
      if (!/\.split\(\s*""\s*\)/.test(body)) continue;
      if (!/\.join\(\s*""\s*\)/.test(body)) continue;
      const esc = name.replace(/\$/g, '\\$');
      const used =
        new RegExp(`set\\(\\s*["']n["']\\s*,\\s*${esc}\\(`).test(playerJs) ||
        new RegExp(`["']n["']\\s*[:=]\\s*[^;]{0,40}${esc}\\(`).test(playerJs) ||
        new RegExp(`\\b${esc}\\(\\s*[A-Za-z0-9_$]+\\s*\\)`).test(playerJs);
      if (!used) continue;
      out.push({ name, arg, body });
    }
    return out;
  }

  /**
   * Optional bridge to the extension's sandboxed n-solver page. MV3 CSP forbids `new Function` in
   * the service worker, so when a sandbox bridge is supplied the transform is compiled there.
   */
  async function buildNTransformViaSandbox(playerJsUrl, playerJs, bridge) {
    if (!bridge || !playerJs) return null;
    try {
      const built = await bridge.build(playerJsUrl, playerJs);
      if (!built || !built.ok) return null;
      const key = playerJsUrl || 'k';
      const solver = {
        name: built.name,
        probe: built.probe,
        sandboxed: true,
        // Synchronous form is impossible in an MV3 SW; expose the async entry point instead.
        fn: (n) => n,
        solve: (values) => bridge.solve(key, values),
        sig: `${playerJsUrl}|${built.name}|sandbox`
      };
      nSolverCache.set(playerJsUrl, solver);
      return solver;
    } catch {
      return null;
    }
  }

  /**
   * MV3 CSP ('script-src self') blocks `new Function` in BOTH the service worker and the offscreen
   * document, so the player bundle may only be compiled outside extension contexts. Inside the
   * extension the sandboxed page (manifest.sandbox) does the compilation instead.
   */
  function canEvalInContext() {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) return false;
    } catch { /* no chrome API -> plain page/worker context */ }
    return true;
  }

  function buildNTransform(playerJsUrl, playerJs) {
    if (!playerJs) return null;
    if (!canEvalInContext()) return null;
    const candidates = findNTransformCandidates(playerJs);
    if (!candidates.length) return null;
    for (const target of candidates) {
      let src;
      try {
        const deps = collectDependencies(playerJs, target.body);
        src = `"use strict";\n${deps.join('\n')}\nreturn function(${target.arg}){${target.body}};`;
      } catch {
        continue;
      }
      let fn = null;
      try {
        // eslint-disable-next-line no-new-func
        fn = new Function(src)();
      } catch {
        continue;   // bundle needs a real module scope -> try the next candidate
      }
      if (typeof fn !== 'function') continue;
      // A working `n` transform ALWAYS changes its input; otherwise we picked the wrong helper.
      let probe;
      try { probe = fn('MV_PROBE_n_0'); } catch { continue; }
      if (!probe || typeof probe !== 'string' || probe === 'MV_PROBE_n_0') continue;
      const solver = { fn, name: target.name, sig: `${playerJsUrl}|${target.name}`, probe };
      nSolverCache.set(playerJsUrl, solver);
      return solver;
    }
    return null;
  }

  async function getNTransform(playerJsUrl, fetchFn, sandboxBridge) {
    if (!playerJsUrl) return null;
    if (nSolverCache.has(playerJsUrl)) return nSolverCache.get(playerJsUrl);
    try {
      const res = await (fetchFn || fetch)(playerJsUrl, { credentials: 'omit' });
      if (!res || !res.ok) return null;
      const js = await res.text();
      // Extension contexts (SW) cannot eval -> use the sandbox page; plain pages can build directly.
      const direct = buildNTransform(playerJsUrl, js);
      if (direct) return direct;
      return await buildNTransformViaSandbox(playerJsUrl, js, sandboxBridge);
    } catch {
      return null;
    }
  }

  /**
   * Resolve `n` for every URL in the player response. Sandbox solvers are asynchronous, so this is
   * the async-capable variant used by the PAGE_MAIN path.
   */
  async function reSignPlayerResponseAsync(playerResponse, solver) {
    if (!playerResponse || !solver || !playerResponse.streamingData) return 0;
    const buckets = [playerResponse.streamingData.formats, playerResponse.streamingData.adaptiveFormats];
    const urls = [];
    for (const bucket of buckets) {
      for (const f of (bucket || [])) {
        if (!f || !f.url) continue;
        try {
          const n = new URL(f.url).searchParams.get('n');
          if (n) urls.push({ field: f, n });
        } catch {}
      }
    }
    if (!urls.length) return 0;
    let solved = [];
    if (solver.sandboxed) {
      try { solved = (await solver.solve(urls.map((u) => u.n))) || []; } catch { solved = []; }
    } else {
      solved = urls.map((u) => { try { return solver.fn(u.n); } catch { return null; } });
    }
    let fixed = 0;
    urls.forEach((u, i) => {
      const next = solved[i];
      if (!next || next === u.n) return;
      try {
        const parsed = new URL(u.field.url);
        parsed.searchParams.set('n', next);
        u.field.url = parsed.toString();
        fixed++;
      } catch {}
    });
    return fixed;
  }

  /** Resolve every `n=` throttle parameter present in a signed googlevideo URL. */
  function resolveNParam(url, solver) {
    if (!url || !solver || typeof solver.fn !== 'function') return url;
    try {
      const u = new URL(url);
      const n = u.searchParams.get('n');
      if (!n) return url;
      const out = solver.fn(n);
      if (!out || typeof out !== 'string' || out === n) return url;
      u.searchParams.set('n', out);
      return u.toString();
    } catch {
      return url;
    }
  }

  /** Attach the solver's resolved `n` to every format URL of an already signed player response. */
  function reSignPlayerResponse(playerResponse, solver) {
    if (!playerResponse || !solver || !playerResponse.streamingData) return 0;
    let fixed = 0;
    const sd = playerResponse.streamingData;
    for (const bucket of [sd.formats, sd.adaptiveFormats]) {
      for (const f of (bucket || [])) {
        if (!f || !f.url) continue;
        const next = resolveNParam(f.url, solver);
        if (next !== f.url) { f.url = next; fixed++; }
      }
    }
    return fixed;
  }

  function normalizeCodec(codec) {
    return String(codec || '').toLowerCase().split(',')[0].trim();
  }

  /**
   * Merge a MAIN-world signed `playerResponse` (active tab, pot/n already applied) with any
   * InnerTube fallback result, so ALL adaptive formats (1080p/720p/480p/360p + best m4a/opus)
   * survive instead of being truncated to the 360p progressive itag=18.
   */
  function mergeStreamSets(primary, secondary) {
    if (!secondary) return primary;
    if (!primary) return secondary;
    const out = {
      video: (primary.video || []).slice(),
      audio: (primary.audio || []).slice(),
      muxed: (primary.muxed || []).slice(),
      hlsManifestUrl: primary.hlsManifestUrl || secondary.hlsManifestUrl || null,
      dashManifestUrl: primary.dashManifestUrl || secondary.dashManifestUrl || null
    };
    const hasKey = (arr, f) => arr.some((x) => x.authoritativeIdentityKey === f.authoritativeIdentityKey && x.authoritativeIdentityKey);
    const seen = new Set(out.video.concat(out.audio, out.muxed).map((x) => x.authoritativeIdentityKey || `${x.itag}_${x.url}`));
    for (const group of ['video', 'audio', 'muxed']) {
      for (const f of (secondary[group] || [])) {
        const k = f.authoritativeIdentityKey || `${f.itag}_${f.url}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out[group].push(f);
      }
    }
    out.video.sort((a, b) => ((b.height || 0) - (a.height || 0)) || ((b.fps || 0) - (a.fps || 0)) || (b.bitrate - a.bitrate));
    out.muxed.sort((a, b) => ((b.height || 0) - (a.height || 0)) || (b.bitrate - a.bitrate));
    out.audio.sort((a, b) => {
      if (a.isDRC !== b.isDRC) return a.isDRC ? 1 : -1;
      const aDef = a.audioTrack ? (a.audioTrack.isDefault ? 1 : 0) : 1;
      const bDef = b.audioTrack ? (b.audioTrack.isDefault ? 1 : 0) : 1;
      if (aDef !== bDef) return bDef - aDef;
      return b.bitrate - a.bitrate;
    });
    return out;
  }

  /**
   * Resolve the URL the ACTIVE tab is really using for a given itag — captured from the player's
   * own network requests (already carries `pot`, `n`, `ump`, `srfvp`, `c` …).
   */
  function findActiveSignedUrl(signedUrls, itag) {
    if (!signedUrls || !itag) return null;
    const hit = signedUrls[String(itag)] || signedUrls[Number(itag)];
    if (!hit) return null;
    return typeof hit === 'string' ? hit : (hit.url || null);
  }

  function groupAudioTracks(audioFormats) {
    const byTrack = new Map();
    for (const a of audioFormats) {
      if (a.isDRC) continue;
      const id = (a.audioTrack && a.audioTrack.id) || 'default';
      const prev = byTrack.get(id);
      if (!prev || a.bitrate > prev.bitrate) {
        byTrack.set(id, {
          id,
          language: id.split('.')[0] || 'und',
          name: (a.audioTrack && a.audioTrack.displayName) || 'Original',
          isDefault: a.audioTrack ? a.audioTrack.isDefault : true,
          format: a
        });
      }
    }
    if (!byTrack.size && audioFormats.length) {
      const best = audioFormats[0];
      byTrack.set('default', { id: 'default', language: 'und', name: 'Original', isDefault: true, format: best });
    }
    return Array.from(byTrack.values());
  }

  /**
   * Probe YouTube video using:
   *   Step 0: Active page MAIN-world `playerResponse` (instant, zero 403, active session cookies & PO-token)
   *   Step 1..4: `ANDROID_VR` -> `IOS` -> `WEB_EMBEDDED_PLAYER` -> `WEB`
   */
  async function extractYouTube(urlOrId, opts = {}) {
    const videoId = parseVideoId(urlOrId);
    if (!videoId) throw new Error('Geçersiz YouTube video kimliği');
    const fetchFn = opts.fetchFn || fetch;
    const errors = [];
    let bestData = null;
    let chosenClient = null;
    let mergedStreams = { video: [], audio: [], muxed: [], hlsManifestUrl: null, dashManifestUrl: null };
    let captions = [];

    let solver = null;
    const ensureSolver = async () => {
      if (!solver && opts.playerJsUrl) {
        solver = await getPlayerSolver(opts.playerJsUrl, fetchFn);
      }
      return solver;
    };

    // Step 0: ACTIVE PAGE MAIN-world `playerResponse` (highest priority, zero extra clients).
    // It is read via `document.getElementById('movie_player')?.getPlayerResponse()` inside the
    // tab's MAIN world, so every URL already carries the session `pot` and the signed `n`.
    const pagePr = opts.playerResponse;
    if (pagePr && pagePr.streamingData && (!pagePr.videoDetails?.videoId || pagePr.videoDetails.videoId === videoId)) {
      const rawAll = [].concat(pagePr.streamingData.formats || [], pagePr.streamingData.adaptiveFormats || []);
      const needsCipher = rawAll.some((f) => !f.url && (f.signatureCipher || f.cipher));
      const slv = needsCipher ? await ensureSolver() : null;
      // Resolve yet-unsigned `n` parameters with the active tab's own player bundle.
      let nFixed = 0;
      try {
        const nSolver = await getNTransform(opts.playerJsUrl, fetchFn, opts.nSandbox);
        if (nSolver) nFixed = await reSignPlayerResponseAsync(pagePr, nSolver);
      } catch {}
      const norm = normalizeFormats(pagePr, 'PAGE_MAIN', slv, opts.poToken);
      // Prefer the EXACT URL the player is streaming right now (same pot/n/ump/srfvp/c params).
      let matched = 0;
      for (const group of ['video', 'audio', 'muxed']) {
        for (const f of (norm[group] || [])) {
          const live = findActiveSignedUrl(opts.signedUrls, f.itag);
          if (live) { f.url = live; f.fromActiveRequest = true; matched++; }
        }
      }
      opts._pageMainDiagnostics = {
        source: 'playerResponse', itags: rawAll.length, nFixed, matched, client: 'PAGE_MAIN'
      };
      const cap = extractCaptions(pagePr);
      if (cap.length) captions = cap;
      if (norm.video.length || norm.audio.length || norm.muxed.length || norm.hlsManifestUrl) {
        bestData = pagePr;
        chosenClient = 'PAGE_MAIN';
        mergedStreams = norm;
      }
    }

    // Step 1..4: Fallback / multi-audio enrichment via ANDROID_VR -> IOS -> WEB_EMBEDDED_PLAYER -> WEB.
    // Keep PAGE_MAIN streams as primary whenever PAGE_MAIN already yielded playable URLs (same session/cookies/PO-Token as active tab!).
    const pageHasPlayable = mergedStreams.video.length > 0;

    if (!pageHasPlayable) {
      for (const client of CLIENTS) {
        try {
          let slv = null;
          let sts = opts.sts || null;
          if (client.needsCipher) {
            slv = await ensureSolver();
            if (slv && slv.sts) sts = slv.sts;
          }
          const data = await callInnertube(videoId, client, Object.assign({}, opts, { sts }), fetchFn);
          const status = data?.playabilityStatus?.status;
          if (status && status !== 'OK' && status !== 'LIVE_STREAM_OFFLINE') {
            errors.push(`${client.key}: ${status} (${data?.playabilityStatus?.reason || 'unavailable'})`);
            continue;
          }
          const norm = normalizeFormats(data, client.key, slv, client.key === 'VISIONOS' ? null : opts.poToken);
          const hasPlayable = norm.video.length || norm.audio.length || norm.muxed.length || norm.hlsManifestUrl;
          if (!hasPlayable) {
            errors.push(`${client.key}: akış URL'si boş`);
            continue;
          }
          if (!bestData) {
            bestData = data;
            chosenClient = client.key;
            mergedStreams = norm;
          } else {
            // UNION merge (never truncate): keeps the page's signed adaptive formats AND any
            // extra itags / language tracks the fallback client exposes.
            mergedStreams = mergeStreamSets(mergedStreams, norm);
          }
          const cap = extractCaptions(data);
          if (cap.length > captions.length) captions = cap;
          const hasM4aAudio = mergedStreams.audio.some((a) => a.container === 'm4a');
          const heights = new Set(mergedStreams.video.map((v) => v.height).filter(Boolean));
          // Stop early only when we already have a full ladder + m4a audio.
          if (hasM4aAudio && heights.size >= 3) break;
        } catch (e) {
          errors.push(`${client.key}: ${e.message || e}`);
        }
      }
    }

    if (!bestData) {
      throw new Error(`YouTube akışı çözümlenemedi (${errors.join('; ')})`);
    }

    const vd = bestData.videoDetails || {};
    const thumbs = vd.thumbnail?.thumbnails || [];
    const bestThumb = thumbs.length ? thumbs[thumbs.length - 1].url : `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;

    return {
      site: 'youtube',
      videoId,
      client: chosenClient,
      title: vd.title || `youtube_${videoId}`,
      author: vd.author || '',
      channelId: vd.channelId || '',
      durationSec: vd.lengthSeconds ? parseInt(vd.lengthSeconds, 10) : 0,
      isLive: Boolean(vd.isLiveContent && vd.isLive),
      isUpcoming: Boolean(vd.isUpcoming),
      viewCount: vd.viewCount ? parseInt(vd.viewCount, 10) : null,
      thumbnail: bestThumb,
      chapters: extractChapters(bestData),
      captions,
      audioTracks: groupAudioTracks(mergedStreams.audio),
      streams: mergedStreams
    };
  }

  function selectBestPair(ytInfo, prefs = {}) {
    const maxHeight = prefs.maxHeight || 2160;
    const preferContainer = prefs.container || 'mp4';
    const audioOnly = Boolean(prefs.audioOnly);

    const audios = ytInfo.streams.audio || [];
    const bestAudio =
      audios.find((a) => !a.isDRC && (preferContainer === 'webm' ? a.container === 'webm' : a.container === 'm4a')) ||
      audios[0] ||
      null;

    if (audioOnly) {
      return { mode: 'audio', video: null, audio: bestAudio };
    }

    const videos = (ytInfo.streams.video || []).filter((v) => !v.height || v.height <= maxHeight);
    let bestVideo = null;
    if (preferContainer === 'mp4') {
      const maxAvail = videos[0]?.height || 0;
      bestVideo =
        videos.find((v) => v.height === maxAvail && v.container === 'mp4' && /^avc1/i.test(v.videoCodec || '')) ||
        videos.find((v) => v.height === maxAvail) ||
        videos[0];
    } else {
      bestVideo = videos[0] || null;
    }

    if (bestVideo && bestAudio) {
      return { mode: 'dash-mux', video: bestVideo, audio: bestAudio };
    }
    if (ytInfo.streams.muxed && ytInfo.streams.muxed.length) {
      return { mode: 'progressive', video: ytInfo.streams.muxed[0], audio: null };
    }
    if (ytInfo.streams.hlsManifestUrl) {
      return { mode: 'hls', hlsUrl: ytInfo.streams.hlsManifestUrl, video: null, audio: null };
    }
    throw new Error('Uygun YouTube video/ses izi bulunamadı');
  }

  function readVarint(u8, pos, end) {
    let val = 0;
    let shift = 0;
    while (pos < end && shift < 35) {
      const b = u8[pos++];
      val += (b & 0x7f) * (2 ** shift);
      if (!(b & 0x80)) return { val, pos };
      shift += 7;
    }
    return null;
  }

  function toBase64Url(u8) {
    let bin = '';
    for (let i = 0; i < u8.byteLength; i++) bin += String.fromCharCode(u8[i]);
    const b64 = typeof btoa === 'function' ? btoa(bin) : Buffer.from(u8).toString('base64');
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  /**
   * Decode YouTube SABR `googlevideo.com/videoplayback` POST Protobuf body:
   * Outer field 19 (wire type 2) -> inner field 2 (wire type 2) -> base64url `poToken`.
   */
  function extractPoTokenFromBody(rawBytes) {
    try {
      if (!rawBytes) return null;
      const u8 = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
      let pos = 0;
      const end = u8.byteLength;
      while (pos < end) {
        const tagV = readVarint(u8, pos, end);
        if (!tagV) break;
        pos = tagV.pos;
        const fieldNo = Math.floor(tagV.val / 8);
        const wireType = tagV.val & 0x07;
        if (wireType === 0) {
          const v = readVarint(u8, pos, end);
          if (!v) break;
          pos = v.pos;
        } else if (wireType === 1) {
          pos += 8;
        } else if (wireType === 5) {
          pos += 4;
        } else if (wireType === 2) {
          const lenV = readVarint(u8, pos, end);
          if (!lenV || pos + lenV.val > end) break;
          const start = lenV.pos;
          const subEnd = start + lenV.val;
          if (fieldNo === 19) {
            let ipos = start;
            while (ipos < subEnd) {
              const itag = readVarint(u8, ipos, subEnd);
              if (!itag) break;
              ipos = itag.pos;
              const iField = Math.floor(itag.val / 8);
              const iWire = itag.val & 0x07;
              if (iWire === 2) {
                const ilen = readVarint(u8, ipos, subEnd);
                if (!ilen || ilen.pos + ilen.val > subEnd) break;
                if (iField === 2 && ilen.val >= 16) {
                  return toBase64Url(u8.subarray(ilen.pos, ilen.pos + ilen.val));
                }
                ipos = ilen.pos + ilen.val;
              } else if (iWire === 0) {
                const iv = readVarint(u8, ipos, subEnd);
                if (!iv) break;
                ipos = iv.pos;
              } else {
                break;
              }
            }
          }
          pos = subEnd;
        } else {
          break;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * High-level stream table adapter used by `background.js` (`PROBE_YOUTUBE`) and `offscreen.js` (`runYoutube`).
   */
  async function getStreams(urlOrId, ctx = {}) {
    const info = await extractYouTube(urlOrId, ctx);
    const list = [];

    for (const v of (info.streams.video || [])) {
      list.push({
        itag: v.itag,
        resolvedUrl: v.url,
        url: v.url,
        container: v.container || 'mp4',
        hasVideo: true,
        hasAudio: false,
        height: v.height,
        width: v.width,
        fps: v.fps,
        bitrate: v.bitrate,
        videoCodec: v.videoCodec,
        contentLength: v.contentLength,
        language: null,
        audioDisplayName: null,
        isDefaultAudio: false
      });
    }

    for (const a of (info.streams.audio || [])) {
      const lang = a.audioTrack ? (a.audioTrack.id.split('.')[0] || 'default') : 'default';
      list.push({
        itag: a.itag,
        resolvedUrl: a.url,
        url: a.url,
        container: a.container || 'm4a',
        hasVideo: false,
        hasAudio: true,
        height: null,
        fps: null,
        bitrate: a.bitrate,
        audioCodec: a.audioCodec,
        contentLength: a.contentLength,
        language: lang,
        audioDisplayName: (a.audioTrack && a.audioTrack.displayName) || 'Original',
        isDefaultAudio: a.audioTrack ? Boolean(a.audioTrack.isDefault) : true,
        isDRC: Boolean(a.isDRC)
      });
    }

    for (const m of (info.streams.muxed || [])) {
      list.push({
        itag: m.itag,
        resolvedUrl: m.url,
        url: m.url,
        container: m.container || 'mp4',
        hasVideo: true,
        hasAudio: true,
        height: m.height,
        fps: m.fps,
        bitrate: m.bitrate,
        videoCodec: m.videoCodec,
        audioCodec: m.audioCodec,
        contentLength: m.contentLength,
        language: 'default',
        audioDisplayName: 'Original',
        isDefaultAudio: true
      });
    }

    list.meta = {
      videoId: info.videoId,
      client: info.client,
      title: info.title,
      author: info.author,
      durationSec: info.durationSec,
      isLive: info.isLive,
      thumbnail: info.thumbnail,
      chapters: info.chapters,
      hlsManifestUrl: info.streams.hlsManifestUrl,
      dashManifestUrl: info.streams.dashManifestUrl,
      subtitles: (info.captions || []).map((c) => ({
        language: c.languageCode,
        name: c.name,
        vttUrl: c.vttUrl,
        isAuto: c.isAuto
      }))
    };
    return list;
  }

  function choose(streams, target = {}) {
    const maxH = Number(target.height) || 2160;
    const container = String(target.container || 'mp4').toLowerCase();
    const audioLang = target.audioLang || 'default';

    const vids = (streams || []).filter((s) => s.hasVideo && !s.hasAudio && (!s.height || s.height <= maxH));
    const auds = (streams || []).filter((s) => s.hasAudio && !s.hasVideo && !s.isDRC);
    const allAuds = auds.length ? auds : (streams || []).filter((s) => s.hasAudio && !s.hasVideo);
    const muxed = (streams || []).filter((s) => s.hasVideo && s.hasAudio && (!s.height || s.height <= maxH));

    let bestVideo = null;
    if (vids.length) {
      const topH = vids[0].height || 0;
      if (container === 'mp4') {
        bestVideo =
          vids.find((v) => v.height === topH && v.container === 'mp4' && /^avc1/i.test(v.videoCodec || '')) ||
          vids.find((v) => v.height === topH && v.container === 'mp4') ||
          vids.find((v) => v.height === topH) ||
          vids[0];
      } else if (container === 'webm') {
        bestVideo = vids.find((v) => v.height === topH && v.container === 'webm') || vids[0];
      } else {
        bestVideo = vids[0];
      }
    }

    // Group distinct audio languages (highest bitrate per language)
    const byLang = new Map();
    for (const a of allAuds) {
      const k = a.language || 'default';
      const prev = byLang.get(k);
      const preferM4a = container === 'mp4' && a.container === 'm4a';
      if (!prev || (preferM4a && prev.container !== 'm4a') || (a.container === prev.container && (a.bitrate || 0) > (prev.bitrate || 0))) {
        byLang.set(k, a);
      }
    }

    let bestAudio = null;
    const extraAudios = [];
    if (audioLang === 'all' && byLang.size > 0) {
      const arr = Array.from(byLang.values());
      arr.sort((a, b) => (b.isDefaultAudio ? 1 : 0) - (a.isDefaultAudio ? 1 : 0));
      bestAudio = arr[0];
      for (let i = 1; i < arr.length; i++) extraAudios.push(arr[i]);
    } else if (audioLang && audioLang !== 'default' && byLang.has(audioLang)) {
      bestAudio = byLang.get(audioLang);
    } else {
      bestAudio =
        allAuds.find((a) => a.isDefaultAudio && (container === 'webm' ? a.container === 'webm' : a.container === 'm4a')) ||
        allAuds.find((a) => container === 'webm' ? a.container === 'webm' : a.container === 'm4a') ||
        allAuds[0] ||
        null;
    }

    return {
      video: bestVideo,
      audio: bestAudio,
      extraAudios,
      combined: muxed[0] || null
    };
  }

  MV.youtube = {
    isYouTubeUrl,
    parseVideoId,
    extractVideoId: parseVideoId,
    extractPoTokenFromBody,
    findAndExtractOperations,
    applyTransforms,
    extractYouTube,
    getStreams,
    choose,
    selectBestPair,
    getPlayerSolver,
    parseSigTransform,
    getNTransform,
    buildNTransformViaSandbox,
    canEvalInContext,
    reSignPlayerResponseAsync,
    buildNTransform,
    findNTransformBody,
    resolveNParam,
    reSignPlayerResponse,
    mergeStreamSets,
    findActiveSignedUrl,
    CLIENTS
  };
})(typeof self !== 'undefined' ? self : this);
