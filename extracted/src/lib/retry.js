/* retry.js — unified fetch-with-retry: exponential backoff, Retry-After aware,
 * Range-resume, 5 MB anti-throttle chunked Range downloader, and recoverable-error
 * classification (merged from avi12/youtube-downloader + website-media-downloader). */
(function (root) {
  const MV = (root.MV = root.MV || {});

  // `&range=` sorgu parametresiyle parça isteyen CDN (Range başlığı yerine).
  const isQueryRangeCdn = (u) => /googlevideo\.com\/videoplayback/i.test(String(u || ''));

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  const RECOVERABLE_TEXT = /(networkerror|failed to fetch|timeout|timed out|aborted|corrupt|unexpected end|econnreset|etimedout|socket hang up|load failed|network)/i;
  const RECOVERABLE_STATUS = (s) => (s >= 500 && s < 600) || s === 429 || s === 408 || s === 425;

  function classify(status, errMsg, phase) {
    if (status && RECOVERABLE_STATUS(status)) return 'retry';
    if (status && (status === 403 || status === 401 || status === 404 || status === 410)) return 'fail';
    if (errMsg && RECOVERABLE_TEXT.test(errMsg)) return 'retry';
    return phase === 'decode' ? 'fail' : 'retry';
  }

  function parseRetryAfter(res) {
    const h = res && res.headers && res.headers.get && res.headers.get('Retry-After');
    if (!h) return 0;
    const sec = parseInt(h, 10);
    if (!isNaN(sec)) return Math.min(sec, 60) * 1000;
    const d = Date.parse(h);
    if (!isNaN(d)) return Math.min(Math.max(d - Date.now(), 0), 60000);
    return 0;
  }

  /* v3.1 — Ortak bekleme penceresi: bir istek 429/503 ("yavaşla") alınca AYNI sunucuya giden
   * tüm paralel istekler birlikte bekler; işçiler ayrı ayrı yüklenip engeli büyütmez. */
  const hostCooldown = new Map(); // host -> epoch ms
  function hostOf(url) { try { return new URL(url).host; } catch { return ''; } }
  function noteCooldown(url, ms) {
    const h = hostOf(url);
    if (!h || !(ms > 0)) return;
    const until = Date.now() + Math.min(ms, 60000);
    if ((hostCooldown.get(h) || 0) < until) hostCooldown.set(h, until);
  }
  async function waitCooldown(url, signal) {
    const h = hostOf(url);
    if (!h || !hostCooldown.has(h)) return;
    for (;;) {
      const left = (hostCooldown.get(h) || 0) - Date.now();
      if (left <= 0) { hostCooldown.delete(h); return; }
      if (signal && signal.aborted) throw new Error('Cancelled');
      await sleep(Math.min(left, 250));
    }
  }
  function backoffMs(attempt, base, max) {
    return Math.min(max, base * 2 ** (attempt - 1)) + Math.random() * 500;
  }

  async function fetchWithRetry(url, opts = {}, cfg = {}) {
    const attempts = cfg.attempts || 6;
    const base = cfg.baseMs || 750;
    const max = cfg.maxMs || 15000;
    let attempt = 0;
    let lastErr;
    while (attempt < attempts) {
      if (cfg.signal && cfg.signal.aborted) throw new Error('Cancelled');
      attempt++;
      const o = Object.assign({}, opts);
      if (cfg.signal) o.signal = cfg.signal;
      if (cfg.offset != null && cfg.useRange && cfg.offset > 0) {
        o.headers = Object.assign({}, o.headers, { Range: `bytes=${cfg.offset}-` });
      }
      try {
        await waitCooldown(url, cfg.signal);
        const res = await fetch(url, Object.assign({ redirect: 'follow', mode: 'cors' }, o));
        if (res.status === 416) {
          return { res, status: 416, ok: false, ranged: false };
        }
        if (res.status === 429 || (res.status >= 500 && res.status < 600)) {
          const wait = parseRetryAfter(res) || backoffMs(attempt, base, max);
          if (cfg.onRetry) cfg.onRetry({ attempt, status: res.status, wait });
          try { if (res.body) res.body.cancel().catch(() => {}); } catch {}
          if (res.status === 429 || res.status === 503) noteCooldown(url, wait); // herkes bekler (döngü başında)
          else await sleep(wait);
          continue;
        }
        if (res.status === 403 || res.status === 401 || res.status === 404 || res.status === 410) {
          lastErr = new Error('HTTP ' + res.status);
          return { res, status: res.status, ok: false };
        }
        if (!res.ok) {
          lastErr = new Error('HTTP ' + res.status);
          if (attempt < attempts) {
            await sleep(Math.min(max, base * 2 ** (attempt - 1)));
            continue;
          }
          return { res, status: res.status, ok: false };
        }
        return { res, status: res.status, ok: true };
      } catch (e) {
        if (cfg.signal && cfg.signal.aborted) throw new Error('Cancelled');
        lastErr = e;
        if (attempt >= attempts) break;
        const wait = backoffMs(attempt, base, max);
        if (cfg.onRetry) cfg.onRetry({ attempt, error: e.message, wait });
        await sleep(wait);
      }
    }
    throw lastErr || new Error('fetchWithRetry: unknown failure');
  }

  /* ---- v3.1 Hızlandırılmış indirme: tek dosyada paralel Range bağlantıları ----
   * Büyük dosya parçalara bölünür, N bağlantıdan aynı anda indirilir ve her parça diskte KENDİ
   * konumuna yazılır (sink.writeAt) — RAM'de biriktirme yok. Her parça 206 + Content-Range ile
   * doğrulanır; sunucu desteklemezse / reddederse dosya sıfırlanır ve eski sıralı yola dönülür.
   * Bağlantı sayısı ayarlardan gelir (setSpeedConfig); 1 = kapalı. */
  const speed = { connections: 4, minParallelBytes: 8 * 1024 * 1024, partSize: 4 * 1024 * 1024, googleMax: 3 };
  function setSpeedConfig(p) {
    if (!p) return;
    if (p.connections != null) speed.connections = Math.max(1, Math.min(8, Number(p.connections) || 1));
  }
  function connectionsFor(url, cfg) {
    let n = cfg && cfg.connections != null ? Number(cfg.connections) : speed.connections;
    if (isQueryRangeCdn(url)) n = Math.min(n, speed.googleMax);
    return Math.max(1, Math.min(8, n | 0));
  }
  function hasRangeHeader(fetchOpts) {
    const h = fetchOpts && fetchOpts.headers;
    if (!h) return false;
    if (typeof h.has === 'function') return h.has('Range');
    return Object.keys(h).some((k) => k.toLowerCase() === 'range');
  }
  function canParallel(url, sink, totalSize, cfg) {
    return Boolean(cfg.parallel !== false && sink && typeof sink.writeAt === 'function'
      && totalSize >= (cfg.minParallelBytes || speed.minParallelBytes)
      && connectionsFor(url, cfg) > 1 && !hasRangeHeader(cfg.fetchOpts));
  }
  class RangeUnsupported extends Error {}

  async function parallelRangeDownload(url, sink, totalSize, cfg = {}, firstRes = null) {
    const isGoogleVideo = isQueryRangeCdn(url);
    const partSize = Math.max(1024 * 1024, cfg.partSize || cfg.chunkSize || speed.partSize);
    const parts = [];
    for (let s = 0; s < totalSize; s += partSize) parts.push([s, Math.min(s + partSize, totalSize) - 1]);
    const n = Math.min(connectionsFor(url, cfg), parts.length);
    const baseOpts = Object.assign({}, cfg.fetchOpts || {});
    const local = new AbortController();
    const onAbort = () => local.abort();
    if (cfg.signal) {
      if (cfg.signal.aborted) throw new Error('Cancelled');
      cfg.signal.addEventListener('abort', onAbort, { once: true });
    }
    let done = 0;
    let cursor = 0;
    const report = () => { if (cfg.onProgress) cfg.onProgress(done, totalSize); };

    // st.pos ilerledikçe güncellenir → bağlantı koparsa parça kaldığı yerden devam eder.
    async function readInto(res, st, end) {
      if (!res.body) {
        let buf = new Uint8Array(await res.arrayBuffer());
        if (buf.byteLength > end - st.pos + 1) buf = buf.subarray(0, end - st.pos + 1);
        if (buf.byteLength) { await sink.writeAt(st.pos, buf); st.pos += buf.byteLength; done += buf.byteLength; report(); }
        return;
      }
      const reader = res.body.getReader();
      try {
        while (st.pos <= end) {
          if (local.signal.aborted) throw new Error('Cancelled');
          const r = await reader.read();
          if (r.done) break;
          let chunk = r.value;
          if (!chunk || !chunk.byteLength) continue;
          const room = end - st.pos + 1;
          if (chunk.byteLength > room) chunk = chunk.subarray(0, room);
          await sink.writeAt(st.pos, chunk);
          st.pos += chunk.byteLength;
          done += chunk.byteLength;
          report();
        }
      } finally {
        try { reader.cancel().catch(() => {}); } catch {}
      }
    }

    async function fetchPart(start, end, preRes) {
      const st = { pos: start };
      let drops = 0;
      while (st.pos <= end) {
        if (local.signal.aborted) throw new Error('Cancelled');
        let res = preRes;
        preRes = null;
        if (!res) {
          let reqUrl = url;
          let opts = baseOpts;
          if (isGoogleVideo) {
            const u = new URL(url);
            u.searchParams.set('range', `${st.pos}-${end}`);
            reqUrl = u.toString();
          } else {
            opts = Object.assign({}, baseOpts, { headers: Object.assign({}, baseOpts.headers, { Range: `bytes=${st.pos}-${end}` }) });
          }
          const r = await fetchWithRetry(reqUrl, opts, { attempts: 6, baseMs: 800, maxMs: 15000, signal: local.signal });
          res = r.res;
          const accepted = isGoogleVideo ? r.ok : r.status === 206;
          let valid = accepted;
          if (accepted && !isGoogleVideo) {
            const cr = (res.headers && res.headers.get && res.headers.get('Content-Range')) || '';
            const m = cr.match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
            valid = Boolean(m) && Number(m[1]) === st.pos && (m[3] === '*' || Number(m[3]) === totalSize);
          }
          if (!valid) {
            try { if (res && res.body) res.body.cancel().catch(() => {}); } catch {}
            throw new RangeUnsupported(`Paralel parça reddedildi (HTTP ${r.status})`);
          }
        }
        const before = st.pos;
        try {
          await readInto(res, st, end);
        } catch (e) {
          if (local.signal.aborted) throw new Error('Cancelled');
          if (++drops > 5) throw e;
          await sleep(backoffMs(drops, 750, 8000));
          continue;
        }
        if (st.pos === before && ++drops > 5) throw new Error('Parça boş döndü');
      }
    }

    async function worker() {
      while (cursor < parts.length) {
        if (local.signal.aborted) return;
        const i = cursor++;
        await fetchPart(parts[i][0], parts[i][1], i === 0 ? firstRes : null);
      }
    }

    const errors = [];
    try {
      await Promise.all(Array.from({ length: n }, () => worker().catch((e) => { errors.push(e); local.abort(); })));
    } finally {
      if (cfg.signal) cfg.signal.removeEventListener('abort', onAbort);
    }
    if (cfg.signal && cfg.signal.aborted) throw new Error('Cancelled');
    if (errors.length) throw errors.find((e) => e && e.message !== 'Cancelled') || errors[0];
    if (done !== totalSize) throw new RangeUnsupported(`Paralel indirme boyutu uyuşmadı (${done}/${totalSize})`);
    return totalSize;
  }

  /** Paraleli dener; olmazsa dosyayı sıfırlayıp null döner (çağıran sıralı yola devam eder). */
  async function tryParallel(url, sink, totalSize, cfg, firstRes) {
    if (!canParallel(url, sink, totalSize, cfg) || typeof sink.truncate !== 'function') return null;
    try {
      return await parallelRangeDownload(url, sink, totalSize, cfg, firstRes);
    } catch (e) {
      if (cfg.signal && cfg.signal.aborted) throw new Error('Cancelled');
      try { if (firstRes && firstRes.body && !firstRes.body.locked) firstRes.body.cancel().catch(() => {}); } catch {}
      await sink.truncate(0);
      if (typeof sink.seek === 'function') await sink.seek(0);
      if (cfg.onProgress) cfg.onProgress(0, totalSize);
      if (cfg.onParallelFallback) cfg.onParallelFallback(e);
      return null;
    }
  }

  /** Stream a URL into an OPFS append sink with automatic mid-stream Range resume on drop. */
  async function streamingDownload(url, sink, cfg = {}) {
    const maxResumes = cfg.resumes != null ? cfg.resumes : 5;
    let offset = cfg.offset || 0;
    let totalExpected = 0;
    let resumeCount = 0;
    let parallelTried = false;

    while (true) {
      const useRange = offset > 0;
      const { res, ok, status } = await fetchWithRetry(
        url,
        cfg.fetchOpts || {},
        Object.assign({}, cfg, { offset, useRange })
      );
      if (status === 416 && offset > 0) return offset;
      if (!ok && status !== 206 && status !== 200) throw new Error('download failed: HTTP ' + status);

      // Server ignored Range and returned 200 from byte 0 -> rewind sink if supported
      if (offset > 0 && status === 200) {
        if (typeof sink.truncate === 'function') await sink.truncate(0);
        offset = 0;
      }

      const cl = +(res.headers && res.headers.get && res.headers.get('Content-Length') || 0);
      if (cl > 0 && !totalExpected) totalExpected = offset + cl;

      // v3.1: ilk yanıt 0. parça olarak kullanılır, kalan parçalar paralel Range ile gelir.
      if (!parallelTried && offset === 0 && status === 200 && res.body && cl > 0) {
        parallelTried = true;
        const enc = (res.headers.get('Content-Encoding') || '').toLowerCase();
        const ar = (res.headers.get('Accept-Ranges') || '').toLowerCase();
        if ((!enc || enc === 'identity') && ar !== 'none' && canParallel(url, sink, cl, cfg)
            && typeof sink.truncate === 'function') {
          const r = await tryParallel(url, sink, cl, cfg, res);
          if (r != null) return r;
          totalExpected = 0;
          continue; // paralel olmadı → dosya sıfırlandı, sıralı yoldan baştan
        }
      }

      if (!res.body) {
        const buf = new Uint8Array(await res.arrayBuffer());
        await sink.write(buf);
        offset += buf.byteLength;
        if (cfg.onProgress) cfg.onProgress(offset, totalExpected || offset);
        return offset;
      }

      const reader = res.body.getReader();
      try {
        while (true) {
          if (cfg.signal && cfg.signal.aborted) {
            try { await reader.cancel(); } catch {}
            throw new Error('Cancelled');
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength) {
            await sink.write(value);
            offset += value.byteLength;
            if (cfg.onProgress) cfg.onProgress(offset, totalExpected || 0);
          }
        }
        return offset;
      } catch (streamErr) {
        if (cfg.signal && cfg.signal.aborted) throw new Error('Cancelled');
        resumeCount++;
        if (resumeCount > maxResumes) throw streamErr;
        await sleep(Math.min(15000, 1000 * 2 ** (resumeCount - 1)));
      }
    }
  }

  /**
   * 5 MB chunked Range downloader (website-media-downloader youtube-mux.js Speed Boost):
   * Bypasses CDN per-request throttling on YouTube/googlevideo & large MP4s while writing
   * each chunk straight into OPFS (never holding the whole file in RAM).
   */
  async function chunkedRangeDownload(url, sink, cfg = {}) {
    const isGoogleVideo = isQueryRangeCdn(url);
    const chunkSize = cfg.chunkSize || (isGoogleVideo ? (2 * 1024 * 1024) : (5 * 1024 * 1024));
    const baseOpts = Object.assign({}, cfg.fetchOpts || {});
    let totalSize = cfg.knownSize || 0;

    if (!totalSize && isGoogleVideo) {
      try {
        const clen = new URL(url).searchParams.get('clen');
        if (clen && /^\d+$/.test(clen)) totalSize = parseInt(clen, 10);
      } catch {}
    }

    if (!totalSize && !isGoogleVideo) {
      try {
        const probeHeaders = Object.assign({}, baseOpts.headers, { Range: 'bytes=0-0' });
        const { res, status } = await fetchWithRetry(url, Object.assign({}, baseOpts, { headers: probeHeaders }), {
          attempts: 3,
          signal: cfg.signal
        });
        if (status === 206) {
          const cr = res.headers && res.headers.get && res.headers.get('Content-Range');
          const m = cr && cr.match(/\/(\d+)$/);
          if (m) totalSize = parseInt(m[1], 10);
        }
        try { if (res.body) await res.body.cancel(); } catch {}
      } catch {}
    }

    if (!totalSize) {
      return streamingDownload(url, sink, cfg);
    }

    const par = await tryParallel(url, sink, totalSize, cfg, null);
    if (par != null) return par;

    let written = 0;
    for (let start = 0; start < totalSize; start += chunkSize) {
      if (cfg.signal && cfg.signal.aborted) throw new Error('Cancelled');
      const end = Math.min(start + chunkSize - 1, totalSize - 1);
      // YouTube googlevideo CDN requires `&range=start-end` query param (HTTP Range headers get 403-throttled after ~20 MB!)
      let reqUrl = url;
      let reqOpts = baseOpts;
      if (isGoogleVideo) {
        const u = new URL(url);
        u.searchParams.set('range', `${start}-${end}`);
        reqUrl = u.toString();
      } else {
        const chunkHeaders = Object.assign({}, baseOpts.headers, { Range: `bytes=${start}-${end}` });
        reqOpts = Object.assign({}, baseOpts, { headers: chunkHeaders });
      }
      const { res, ok, status } = await fetchWithRetry(
        reqUrl,
        reqOpts,
        { attempts: 6, baseMs: 800, maxMs: 15000, signal: cfg.signal }
      );
      if (!ok && status !== 206) throw new Error(`Parça indirilemedi (${start}-${end}): HTTP ${status}`);
      // Server ignored Range and returned full resource -> stream remainder and stop loop
      if (!isGoogleVideo && status === 200 && start === 0) {
        if (res.body) {
          const reader = res.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              await sink.write(value);
              written += value.byteLength;
              if (cfg.onProgress) cfg.onProgress(written, totalSize);
            }
          }
          return written;
        }
      }
      if (res.body) {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength) {
            await sink.write(value);
            written += value.byteLength;
            if (cfg.onProgress) cfg.onProgress(written, totalSize);
          }
        }
      } else {
        const buf = new Uint8Array(await res.arrayBuffer());
        await sink.write(buf);
        written += buf.byteLength;
        if (cfg.onProgress) cfg.onProgress(written, totalSize);
      }
    }
    return written;
  }

  MV.sleep = sleep;
  MV.fetchWithRetry = fetchWithRetry;
  MV.streamingDownload = streamingDownload;
  MV.chunkedRangeDownload = chunkedRangeDownload;
  MV.parallelRangeDownload = parallelRangeDownload;
  MV.setSpeedConfig = setSpeedConfig;
  MV.speedConfig = speed;
  MV.classifyError = classify;
  MV.parseRetryAfter = parseRetryAfter;
})(typeof self !== 'undefined' ? self : this);
