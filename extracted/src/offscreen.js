/* offscreen.js — OffscreenDocument Heavy Execution Engine.
 * Handles:
 *   1) YouTube Full Engine (6-client InnerTube + signatureCipher + poToken + 5MB Range + multi-audio mux)
 *   2) Universal HLS (.m3u8 incl. AES-128 + #EXT-X-MEDIA external audio Auto-Muxing)
 *   3) Universal DASH (.mpd incl. separate AdaptationSet audio+video Auto-Muxing)
 *   4) One-click Multi-Format Conversion (MP4, MKV, WebM, MP3 320/128, M4A/AAC, OPUS/OGG, WAV, VTT/SRT)
 *   5) Bulk Image / Media Streaming ZIP64 Bundler
 *   6) Strict OPFS disk streaming + Web Lock session protection + post-delivery cleanup */
(function () {
  const MV = (self.MV = self.MV || {});

  const activeAborts = new Map();     // jobId -> AbortController
  const activeWorkers = new Map();    // jobId -> Set<Worker>
  const pendingDeliveries = new Map(); // jobId -> { blobUrl, sessionId, releaseLock }

  // v3.1 — ilerleme mesajları saniyede ~4'e seyreltilir (her ağ parçası / her örnek için SW mesajı
  // ve arayüz yeniden çizimi CPU yakıyordu). Durum değişimi, %100 ve özel işaretler hemen gider.
  const progressGate = new Map(); // jobId -> { at, state }
  function postProgress(jobId, patch) {
    const now = Date.now();
    const g = progressGate.get(jobId) || { at: 0, state: null };
    const keys = Object.keys(patch || {});
    const onlyCounters = keys.every((k) => k === 'downloaded' || k === 'total' || k === 'fetchedBytes' || k === 'transmux' || k === 'state');
    const stateChanged = patch && patch.state != null && patch.state !== g.state;
    const final = patch && patch.transmux != null && (patch.transmux >= 1 || patch.transmux === 0);
    if (onlyCounters && !stateChanged && !final && now - g.at < 250) return;
    progressGate.set(jobId, { at: now, state: patch && patch.state != null ? patch.state : g.state });
    MV.sendBG(Object.assign({ type: MV.MSG.PROGRESS, jobId }, patch));
  }
  function postDone(jobId, info) {
    progressGate.delete(jobId);
    MV.sendBG(Object.assign({ type: MV.MSG.JOB_DONE, jobId }, info));
  }
  function postError(jobId, err) {
    progressGate.delete(jobId);
    MV.sendBG({ type: MV.MSG.JOB_ERROR, jobId, error: String((err && err.message) || err) });
  }

  function pageOrigin(pageUrl) {
    try { return new URL(pageUrl).origin; } catch { return ''; }
  }

  async function ensureDnrForUrls(urls, job) {
    const cleanUrls = (urls || []).filter(Boolean);
    const hosts = new Set();
    for (const u of cleanUrls) {
      const h = MV.hostOf(u);
      if (h) hosts.add(h);
    }
    if (Array.isArray(job.segHosts)) {
      for (const h of job.segHosts) if (h) hosts.add(h);
    }
    if (hosts.size > 0 && MV.dnr && MV.dnr.ensureMultipleHosts) {
      const sampleUrl = cleanUrls[0] || job.url || '';
      const hdrs = MV.dnr.canonicalHeadersForPage
        ? MV.dnr.canonicalHeadersForPage(job.pageUrl, sampleUrl)
        : { origin: pageOrigin(job.pageUrl) || pageOrigin(sampleUrl), referer: job.pageUrl || (pageOrigin(sampleUrl) + '/') };
      await MV.dnr.ensureMultipleHosts(Array.from(hosts), hdrs.referer, hdrs.origin, job.sessionId).catch(() => {});
    }
  }

  async function fetchText(url, job, signal) {
    await ensureDnrForUrls([url], job);
    const { res, ok, status } = await MV.fetchWithRetry(url, { credentials: 'include' }, { attempts: 5, signal });
    if (!ok) throw new Error(`Manifest indirilemedi (${status}): ${url}`);
    return res.text();
  }

  async function fetchBytes(url, job, rangeHeader, signal) {
    await ensureDnrForUrls([url], job);
    const headers = rangeHeader ? { Range: rangeHeader } : {};
    const { res, ok, status } = await MV.fetchWithRetry(url, { headers, credentials: 'omit' }, { attempts: 5, signal });
    if (!ok && status !== 206) throw new Error(`Başlangıç segmenti indirilemedi (${status})`);
    return new Uint8Array(await res.arrayBuffer());
  }

  function downloadSegmentsViaWorker(sessionId, items, prefix, job, signal, phaseLabel) {
    return new Promise((resolve, reject) => {
      if (!items || !items.length) { resolve([]); return; }
      const w = new Worker(chrome.runtime.getURL('src/workers/segment-worker.js'));
      if (!activeWorkers.has(job.id)) activeWorkers.set(job.id, new Set());
      activeWorkers.get(job.id).add(w);

      const cleanup = () => {
        const set = activeWorkers.get(job.id);
        if (set) set.delete(w);
        try { w.terminate(); } catch {}
      };

      if (signal) {
        signal.addEventListener('abort', () => {
          try { w.postMessage({ type: 'cancel' }); } catch {}
          cleanup();
          reject(new Error('Cancelled'));
        }, { once: true });
      }

      w.onmessage = (e) => {
        const m = e.data || {};
        if (m.type === 'progress') {
          postProgress(job.id, {
            state: phaseLabel || 'Segmentler indiriliyor…',
            downloaded: m.done,
            total: m.total,
            fetchedBytes: m.bytes || 0
          });
        } else if (m.type === 'done') {
          cleanup();
          resolve(m.files || []);
        } else if (m.type === 'fatal') {
          cleanup();
          reject(new Error(m.error || 'Segment indirme hatası'));
        } else if (m.type === 'cancelled') {
          cleanup();
          reject(new Error('Cancelled'));
        }
      };
      w.onerror = (err) => {
        cleanup();
        reject(new Error((err && err.message) || 'Segment worker çöktü'));
      };
      w.postMessage({
        type: 'download',
        sessionId,
        items,
        prefix,
        concurrency: job.concurrency || 6
      });
    });
  }

  // Run bounded decoding or packet copy in a dedicated worker; never fall back to
  // a whole-file ArrayBuffer/PCM decode for these explicit streaming paths.
  function runStreamWorker(job, signal, params) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(chrome.runtime.getURL('src/workers/stream-media-worker.js'));
      if (!activeWorkers.has(job.id)) activeWorkers.set(job.id, new Set());
      activeWorkers.get(job.id).add(worker);
      let settled = false;
      const abort = () => finish(new Error('Cancelled'));
      function finish(err, result) {
        if (settled) return; settled = true;
        signal?.removeEventListener('abort', abort);
        activeWorkers.get(job.id)?.delete(worker); worker.terminate();
        if (err) reject(err); else resolve(result);
      }
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort, {once:true});
      worker.onmessage = ({data}) => {
        if (data.type === 'progress') postProgress(job.id, {transmux:data.value});
        else if (data.type === 'done') finish(null, data.result);
        else if (data.type === 'error') finish(new Error(data.error));
      };
      worker.onerror = e => finish(new Error(e.message || 'Medya işçisi başarısız'));
      worker.postMessage(Object.assign({type:'run',sessionId:job.sessionId}, params));
    });
  }

  async function convertAudio(job, signal, opts) {
    const raw = String(opts.target?.container || '').toLowerCase();
    if (raw === 'wav' || /^mp3/.test(raw)) {
      if (raw === 'mp3-vbr' || opts.target?.vbr) throw new Error('Akış tabanlı VBR MP3 henüz desteklenmiyor; 320, 192 veya 128 kbps seçin');
      const bitrate = raw === 'mp3-128' ? 128 : raw === 'mp3-192' ? 192 : (opts.target?.bitrate || 320);
      return runStreamWorker(job,signal,{op:'audio',blob:opts.inputBlob,format:raw==='wav'?'wav':'mp3',bitrate,outName:opts.outName});
    }
    return MV.audioConvert.convertToOpfs(opts);
  }

  /** Assemble an HLS media playlist (fMP4, MPEG-TS, or raw ADTS/AAC) from OPFS segments into track files. */
  async function assembleHlsMediaPlaylist(sessionId, playlist, prefix, job, signal, phaseLabel) {
    if (playlist.drm) throw new Error('DRM korumalı içerik desteklenmiyor');
    if (!playlist.segments || !playlist.segments.length) throw new Error('HLS: segment listesi boş');

    const urlsToAllow = [playlist.segments[0].uri];
    for (const k of (playlist.keys || [])) if (k && k.uri) urlsToAllow.push(k.uri);
    for (const m of (playlist.maps || [])) if (m && m.uri) urlsToAllow.push(m.uri);
    await ensureDnrForUrls(urlsToAllow, job);

    const items = playlist.segments.map((s, idx) => ({
      id: idx,
      sequence: s.sequence != null ? s.sequence : (playlist.mediaSeq + idx),
      url: s.uri,
      key: s.key && s.key.method === 'AES-128' ? { uri: s.key.uri, iv: s.resolvedIv || s.key.iv } : null,
      range: s.rangeNormalized ? ('bytes=' + s.rangeNormalized) : (s.byteRange ? ('bytes=' + s.byteRange) : null)
    }));

    const segFiles = await downloadSegmentsViaWorker(sessionId, items, prefix, job, signal, phaseLabel);
    if (!segFiles.length) throw new Error('HLS: hiçbir segment indirilemedi');

    const firstBytes = await MV.opfs.readBytes(sessionId, segFiles[0].name);
    const hasMap = playlist.segments.some((s) => s.map && s.map.uri);
    const segFmt = hasMap ? 'fmp4' : MV.muxEngine.sniffSegmentFormat(firstBytes);

    let videoTrackFile = null;
    let audioTrackFile = null;

    if (segFmt === 'fmp4') {
      const mapEntry = (playlist.segments.find((s) => s.map && s.map.uri) || {}).map;
      let initBuf = mapEntry ? await fetchBytes(mapEntry.uri, job, mapEntry.rangeHeader, signal) : new Uint8Array(0);
      if (mapEntry && mapEntry.key && mapEntry.key.method === 'AES-128' && mapEntry.key.uri) {
        const keyBytes = await fetchBytes(mapEntry.key.uri, job, null, signal);
        const ivHex = mapEntry.key.iv || '0x00000000000000000000000000000000';
        const clean = ivHex.replace(/^0x/i, '').padStart(32, '0').slice(-32);
        const iv = new Uint8Array(16);
        for (let i = 0; i < 16; i++) iv[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
        const ck = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
        initBuf = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, ck, initBuf));
      }
      const flatName = `${prefix}_flat.mp4`;
      try {
        const sink = await MV.opfs.createAppendWriter(sessionId, flatName, { append: false });
        await MV.muxEngine.flattenOpfsTrack(sessionId, initBuf, segFiles, sink);
      } catch {
        // Fallback: raw concatenation of init + fMP4 fragments (Mediabunny & libav.js read fMP4 natively!)
        await MV.muxEngine.concatOpfsSegments(sessionId, initBuf, segFiles, flatName);
      }
      if (prefix === 'aud') audioTrackFile = flatName;
      else videoTrackFile = flatName;
    } else if (segFmt === 'ts') {
      postProgress(job.id, { state: 'TS akışı MP4 izlerine dönüştürülüyor…', transmux: 0 });
      try {
        const res = await MV.muxEngine.transmuxTsOpfsToTrackFiles(sessionId, segFiles, prefix, (p) => {
          postProgress(job.id, { transmux: p });
        });
        videoTrackFile = res.videoTrackFile;
        audioTrackFile = res.audioTrackFile;
      } catch {
        // Fallback: concatenate TS and remux via libav.js FFmpeg WASM!
        const rawTs = `${prefix}_raw.ts`;
        await MV.muxEngine.concatOpfsSegments(sessionId, null, segFiles, rawTs);
        const tsBlob = await MV.opfs.readBlob(sessionId, rawTs);
        const remuxName = `${prefix}_remux.mp4`;
        await MV.muxWorker.convertMediaToOpfs({
          sessionId,
          inputBlob: tsBlob,
          srcExt: 'ts',
          target: { container: 'mp4' },
          outName: remuxName
        });
        await MV.opfs.deleteFile(sessionId, rawTs);
        if (prefix === 'aud') audioTrackFile = remuxName;
        else videoTrackFile = remuxName;
      }
    } else {
      // Raw ADTS (.aac) or MP3 audio segments -> concatenate directly
      const rawName = `${prefix}_raw.aac`;
      await MV.muxEngine.concatOpfsSegments(sessionId, null, segFiles, rawName);
      audioTrackFile = rawName;
    }

    // Remove individual segment files immediately to keep OPFS lean
    for (const f of segFiles) await MV.opfs.deleteFile(sessionId, f.name);
    return { videoTrackFile, audioTrackFile };
  }

  // ---- 1. Universal HLS (.m3u8 + AES-128 + #EXT-X-MEDIA External Audio Auto-Muxing) ----
  async function runHls(job, signal) {
    const sessionId = job.sessionId;
    const rawTarget = (job.target && job.target.container) || 'mp4';
    // v2.7 — a subtitle rendition is an .m3u8 too: SRT/VTT targets always take the subtitle path.
    if (/^(srt|vtt)$/i.test(String(rawTarget))) return runSubtitle(job, signal);
    const wantAudioOnly = MV.muxEngine.isAudioOnlyFormat(rawTarget);
    const outExt = MV.muxEngine.normalizeTargetExt(rawTarget);

    const firstText = await fetchText(job.url, job, signal);
    const parsed = MV.hlsParse.parse(firstText, job.url);
    if (parsed.drm) throw new Error('DRM korumalı içerik desteklenmiyor');

    let videoMediaPlaylist = null;
    let externalAudioPlaylist = null;

    if (parsed.type === 'master') {
      // v2.7 — a quality row that points at the MASTER carries its height as `#mv-h=<h>`.
      const rowHeight = Number((String(job.url || '').match(/#mv-h=(\d+)/) || [])[1]) || 0;
      const sel = MV.hlsParse.selectMasterVariant(parsed, {
        height: rowHeight || (job.target && job.target.height),
        audioLang: job.target && job.target.audioLang && job.target.audioLang !== 'default' ? job.target.audioLang : null
      });
      if (!sel || !sel.variant) throw new Error('HLS: uygun kalite varyantı bulunamadı');
      if (sel.variant. resolution && job.media) job.media.resolution = sel.variant.height ? `${sel.variant.height}p` : sel.variant.resolution;

      if (!wantAudioOnly || !sel.primaryAudio) {
        const vTxt = await fetchText(sel.variant.uri, job, signal);
        videoMediaPlaylist = MV.hlsParse.parse(vTxt, sel.variant.uri);
      }
      if (sel.primaryAudio && sel.primaryAudio.uri && sel.primaryAudio.uri !== (sel.variant && sel.variant.uri)) {
        const aTxt = await fetchText(sel.primaryAudio.uri, job, signal);
        externalAudioPlaylist = MV.hlsParse.parse(aTxt, sel.primaryAudio.uri);
      }
    } else if (parsed.type === 'media') {
      videoMediaPlaylist = parsed;
    } else {
      throw new Error('HLS: geçerli bir m3u8 çalma listesi değil');
    }

    let vRes = { videoTrackFile: null, audioTrackFile: null };
    let aRes = { videoTrackFile: null, audioTrackFile: null };

    if (videoMediaPlaylist) {
      vRes = await assembleHlsMediaPlaylist(sessionId, videoMediaPlaylist, 'vid', job, signal, 'Video segmentleri indiriliyor…');
    }
    if (externalAudioPlaylist) {
      aRes = await assembleHlsMediaPlaylist(sessionId, externalAudioPlaylist, 'aud', job, signal, 'Harici ses segmentleri indiriliyor…');
    }

    const vFile = vRes.videoTrackFile;
    const aFile = aRes.audioTrackFile || vRes.audioTrackFile || aRes.videoTrackFile;

    // SoundCloud supplies audio-only HLS; preserve its encoded AAC packets for M4A/MP4.
    // A missing/incompatible track is an error, never an implicit transcode.
    const soundcloud = MV.siteOf(job.pageUrl || '') === 'soundcloud' || job.media?.site === 'soundcloud';
    if (soundcloud && (outExt === 'm4a' || outExt === 'mp4')) {
      const srcFile = aFile || vFile;
      if (!srcFile) throw new Error('SoundCloud: ses izi bulunamadı');
      const blob = await MV.opfs.readBlob(sessionId, srcFile);
      const outName = 'final.' + outExt;
      postProgress(job.id, { state:'Orijinal ses akışı yeniden kodlanmadan birleştiriliyor…', transmux:0 });
      await runStreamWorker(job, signal, {op:'mux', inputs:[{blob, audio:true}],container:outExt,outName,expectedAudioCodec:'aac'});
      return outName;
    }

    // Audio-only conversion requested on HLS card (MP3 320/128, M4A, OPUS, WAV)
    if (wantAudioOnly) {
      const srcFile = aFile || vFile;
      if (!srcFile) throw new Error('HLS: ses izi çıkarılamadı');
      const srcBlob = await MV.opfs.readBlob(sessionId, srcFile);
      const finalAudio = 'final.' + outExt;
      postProgress(job.id, { state: `${outExt.toUpperCase()} formatına dönüştürülüyor…`, transmux: 0 });
      await convertAudio(job, signal, {
        sessionId,
        inputBlob: srcBlob,
        srcExt: srcFile.split('.').pop(),
        target: job.target,
        outName: finalAudio,
        onProgress: (p) => postProgress(job.id, { transmux: p })
      });
      return finalAudio;
    }

    const finalName = 'final.' + outExt;
    if (vFile && aFile && vFile !== aFile) {
      postProgress(job.id, { state: 'Video ve harici ses otomatik birleştiriliyor (Auto-Mux)…', transmux: 0 });
      const vBlob = await MV.opfs.readBlob(sessionId, vFile);
      const aBlob = await MV.opfs.readBlob(sessionId, aFile);
      await MV.muxWorker.muxStreamsToOpfs({
        sessionId,
        videoBlob: vBlob,
        audioBlobs: [{ blob: aBlob, ext: aFile.split('.').pop() }],
        targetContainer: outExt,
        outName: finalName,
        onProgress: (p) => postProgress(job.id, { transmux: p })
      });
    } else {
      const singleFile = vFile || aFile;
      if (!singleFile) throw new Error('HLS: çıktı üretilemedi');
      if (outExt === 'mp4' && singleFile.endsWith('.mp4')) {
        return singleFile;
      }
      const singleBlob = await MV.opfs.readBlob(sessionId, singleFile);
      await MV.muxWorker.convertMediaToOpfs({
        sessionId,
        inputBlob: singleBlob,
        srcExt: singleFile.split('.').pop(),
        target: { container: outExt },
        outName: finalName,
        onProgress: (p) => postProgress(job.id, { transmux: p })
      });
    }
    return finalName;
  }

  // ---- 2. Universal DASH (.mpd + Separate AdaptationSet Video+Audio Auto-Muxing) ----
  async function downloadDashRepToOpfs(sessionId, rep, prefix, job, signal, phaseLabel) {
    if (!rep) return null;
    if (rep.drm) throw new Error('DRM korumalı içerik desteklenmiyor');

    const isWebm = /webm|vp0?9|opus|vorbis/i.test((rep.mimeType || '') + ' ' + (rep.codecs || ''));
    const ext = isWebm ? 'webm' : (prefix === 'aud' ? 'm4a' : 'mp4');
    const outFile = `${prefix}_dash.${ext}`;

    if (rep.singleFile && (!rep.segments || rep.segments.length <= 1)) {
      const url = (rep.segments && rep.segments[0] && rep.segments[0].url) || rep.baseUrl;
      await ensureDnrForUrls([url], job);
      const sink = await MV.opfs.createAppendWriter(sessionId, outFile, { append: false });
      await MV.chunkedRangeDownload(url, sink, {
        signal,
        onProgress: (loaded, total) => postProgress(job.id, { state: phaseLabel, downloaded: loaded, total: total || loaded, fetchedBytes: loaded })
      });
      await sink.close();
      return outFile;
    }

    const urls = [];
    if (rep.initUrl) urls.push(rep.initUrl);
    if (rep.segments && rep.segments[0]) urls.push(rep.segments[0].url);
    await ensureDnrForUrls(urls, job);

    const initBuf = rep.initUrl
      ? await fetchBytes(rep.initUrl, job, rep.initRange ? ('bytes=' + rep.initRange) : null, signal)
      : new Uint8Array(0);

    const items = (rep.segments || []).map((s, i) => ({
      id: i,
      url: s.url,
      range: s.range ? ('bytes=' + s.range) : null
    }));
    const segFiles = await downloadSegmentsViaWorker(sessionId, items, prefix, job, signal, phaseLabel);

    if (!isWebm && initBuf.byteLength > 0) {
      try {
        const sink = await MV.opfs.createAppendWriter(sessionId, outFile, { append: false });
        await MV.muxEngine.flattenOpfsTrack(sessionId, initBuf, segFiles, sink);
      } catch {
        await MV.muxEngine.concatOpfsSegments(sessionId, initBuf, segFiles, outFile);
      }
    } else {
      await MV.muxEngine.concatOpfsSegments(sessionId, initBuf, segFiles, outFile);
    }

    for (const f of segFiles) await MV.opfs.deleteFile(sessionId, f.name);
    return outFile;
  }

  async function runDash(job, signal) {
    const sessionId = job.sessionId;
    const rawTarget = (job.target && job.target.container) || 'mp4';
    const wantAudioOnly = MV.muxEngine.isAudioOnlyFormat(rawTarget);
    const outExt = MV.muxEngine.normalizeTargetExt(rawTarget);

    const mpdText = await fetchText(job.url, job, signal);
    const mpd = MV.dashParse.parse(mpdText, job.url);
    if (mpd.drm) throw new Error('DRM korumalı içerik desteklenmiyor');

    const { video, audio } = MV.dashParse.selectStreams(mpd, {
      height: job.target && job.target.height,
      audioLang: job.target && job.target.audioLang
    });
    if (video && video.height && job.media) job.media.resolution = `${video.height}p`;

    const vFile = !wantAudioOnly && video
      ? await downloadDashRepToOpfs(sessionId, video, 'vid', job, signal, 'DASH video indiriliyor…')
      : null;
    const aFile = audio
      ? await downloadDashRepToOpfs(sessionId, audio, 'aud', job, signal, 'DASH ses indiriliyor…')
      : (!vFile && video ? await downloadDashRepToOpfs(sessionId, video, 'vid', job, signal, 'DASH akış indiriliyor…') : null);

    if (wantAudioOnly) {
      const src = aFile || vFile;
      if (!src) throw new Error('DASH: ses akışı bulunamadı');
      const blob = await MV.opfs.readBlob(sessionId, src);
      const finalAudio = 'final.' + outExt;
      postProgress(job.id, { state: `${outExt.toUpperCase()} dönüştürülüyor…`, transmux: 0 });
      await convertAudio(job, signal, {
        sessionId,
        inputBlob: blob,
        srcExt: src.split('.').pop(),
        target: job.target,
        outName: finalAudio,
        onProgress: (p) => postProgress(job.id, { transmux: p })
      });
      return finalAudio;
    }

    const finalName = 'final.' + outExt;
    if (vFile && aFile) {
      postProgress(job.id, { state: 'DASH video + ses otomatik birleştiriliyor…', transmux: 0 });
      const vBlob = await MV.opfs.readBlob(sessionId, vFile);
      const aBlob = await MV.opfs.readBlob(sessionId, aFile);
      await MV.muxWorker.muxStreamsToOpfs({
        sessionId,
        videoBlob: vBlob,
        audioBlobs: [{ blob: aBlob, ext: aFile.split('.').pop(), language: audio && audio.lang }],
        targetContainer: outExt,
        outName: finalName,
        onProgress: (p) => postProgress(job.id, { transmux: p })
      });
      return finalName;
    }

    const single = vFile || aFile;
    if (!single) throw new Error('DASH: indirilebilir temsil bulunamadı');
    if (single.endsWith('.' + outExt)) return single;
    const blob = await MV.opfs.readBlob(sessionId, single);
    await MV.muxWorker.convertMediaToOpfs({
      sessionId,
      inputBlob: blob,
      srcExt: single.split('.').pop(),
      target: { container: outExt },
      outName: finalName,
      onProgress: (p) => postProgress(job.id, { transmux: p })
    });
    return finalName;
  }

  function base64ToUint8Array(b64) {
    const bin = atob(b64);
    const len = bin.length;
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // ---- 3. YouTube Full Engine (MAIN-World Page Proxy Fetch -> OPFS + 4K/Multi-Audio/MP3) ----
  /**
   * YouTube download through the ACTIVE tab's MAIN world ("page-proxy-fetch").
   * The player's own signed `googlevideo.com/videoplayback` URL (pot / n / ump / srfvp / c …) is
   * reused byte-for-byte, so the CDN never answers 403.
   *
   * Speed: windows are requested by a small concurrent pool (default 4) with adaptive window size
   * (2 MB → 16 MB) and are written to OPFS strictly in order. Latency per MV3 round-trip therefore
   * stops dominating, which is what made both downloads and the captured MSE buffer feel slow.
   */
  async function downloadYoutubeViaPageProxy(sink, streamObj, job, signal, label) {
    if (typeof job.tabId !== 'number' || job.tabId < 0) return false;
    const url = streamObj.resolvedUrl || streamObj.url;
    if (!url) return false;
    const MIN_WINDOW = 2 * 1024 * 1024;
    const MAX_WINDOW = 16 * 1024 * 1024;
    const POOL = Math.max(1, Math.min(8, Number(job.ytConcurrency) || 4));
    let windowSize = Math.min(MAX_WINDOW, Math.max(MIN_WINDOW, Number(job.ytChunkSize) || MIN_WINDOW));
    let totalSize = Number(streamObj.contentLength) || 0;
    if (!totalSize) {
      try { totalSize = Number(new URL(url).searchParams.get('clen')) || 0; } catch {}
    }
    let offset = 0;
    const decode = (b64) => {
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    };
    // Fetch bounded batches concurrently, then serialize writes in byte order. No unbounded
    // reorder buffer, no overlapping writes, and no advancing past an unlaunched window.
    while (!totalSize || offset < totalSize) {
      if (signal && signal.aborted) throw new Error('Cancelled');
      const count = (offset && totalSize) ? POOL : 1; // first response establishes the true size
      const requests = [];
      for (let i = 0; i < count; i++) {
        const start = offset + i * windowSize;
        if (totalSize && start >= totalSize) break;
        const end = totalSize ? Math.min(start + windowSize - 1, totalSize - 1) : start + windowSize - 1;
        requests.push({ start, end });
      }
      const responses = await Promise.all(requests.map(async (r) => {
        try {
          const res = await MV.sendBG({ type: MV.MSG.YT_PAGE_FETCH_CHUNK, tabId: job.tabId, url,
            start: r.start, end: r.end, totalHint: totalSize });
          return { ...r, res };
        } catch (e) { return { ...r, res: { ok: false, error: String(e && e.message || e) } }; }
      }));
      for (const { start, end, res } of responses) {
        if (signal && signal.aborted) throw new Error('Cancelled');
        if (!res || !res.ok || !res.b64) {
          if (start === 0 && offset === 0) return false;
          throw new Error((res && res.error) || `YouTube parçası indirilemedi (${start}-${end})`);
        }
        if (res.totalSize > 0) {
          if (offset > 0 && totalSize && totalSize !== res.totalSize) throw new Error('YouTube akış boyutu değişti; indirme durduruldu');
          totalSize = res.totalSize;
        }
        const bytes = decode(res.b64);
        const expected = totalSize ? Math.min(end + 1, totalSize) - start : end - start + 1;
        if (start !== offset || bytes.length > expected || (totalSize && bytes.length !== expected)) {
          throw new Error(`YouTube parçası eksik veya sırasız (${start}-${end}, ${bytes.length} bayt)`);
        }
        if (!bytes.length) throw new Error('YouTube akışı boş parça döndürdü');
        await sink.write(bytes);
        offset += bytes.length;
        postProgress(job.id, { state: label || 'YouTube (sayfa oturumu) indiriliyor…', downloaded: offset,
          total: totalSize || offset, fetchedBytes: offset });
        if (res.eof && !totalSize) return true;
      }
      windowSize = Math.min(MAX_WINDOW, Math.round(windowSize * 1.35));
    }
    return offset > 0 && (!totalSize || offset === totalSize);
  }

  async function downloadYoutubeStreamToOpfs(sessionId, name, streamObj, job, signal, label) {
    const sink = await MV.opfs.createAppendWriter(sessionId, name, { append: false });
    try {
      // Primary: Active YouTube tab MAIN-world `page-proxy-fetch` (uses tab's cookies, CHIPS & PO-Token -> zero 403!)
      const proxiedOk = await downloadYoutubeViaPageProxy(sink, streamObj, job, signal, label);
      if (!proxiedOk) {
        // Fallback when YouTube tab was closed or download started from external context
        await MV.chunkedRangeDownload(streamObj.resolvedUrl, sink, {
          knownSize: streamObj.contentLength || 0,
          chunkSize: 5 * 1024 * 1024,
          signal,
          onProgress: (loaded, total) => {
            postProgress(job.id, {
              state: label || 'YouTube CDN indiriliyor…',
              downloaded: loaded,
              total: total || streamObj.contentLength || loaded,
              fetchedBytes: loaded
            });
          }
        });
      }
      await sink.close();
    } catch (e) {
      await sink.abort();
      throw e;
    }
    return name;
  }

  async function runYoutube(job, signal) {
    const sessionId = job.sessionId;
    // A card-level YouTube download has no videoId of its own (it is the ID already on the page), so
    // take it from the page URL instead of throwing "Geçersiz YouTube video kimliği".
    const videoId = (job.media && job.media.videoId)
      || MV.youtube.extractVideoId(job.pageUrl || '')
      || MV.youtube.extractVideoId(job.url || '');
    if (!videoId) throw new Error('YouTube video kimliği bulunamadı');
    let ytCtx = {};
    try {
      ytCtx = (await MV.sendBG({ type: MV.MSG.GET_YT_CONTEXT, tabId: job.tabId, videoId })) || {};
    } catch {
      ytCtx = {};
    }
    // The content script answers flat ({ playerResponse, signedUrls, poToken… }); accept a wrapped
    // `ctx` too so both shapes work.
    if (ytCtx && ytCtx.ctx && !ytCtx.playerResponse) ytCtx = ytCtx.ctx;
    ytCtx.gateway = ytCtx.gateway || 'page-proxy';
    if (typeof job.tabId === 'number') {
      ytCtx.tabInnertubeFetch = (req) => MV.sendBG(Object.assign({ type: MV.MSG.YT_INNERTUBE, tabId: job.tabId }, req));
    }

    postProgress(job.id, { state: 'YouTube akışları çözümleniyor…' });
    // Route the `n` solver through the sandbox page when the SW delegates it (MV3 CSP).
    if (!ytCtx.nSandbox && MV.sendBG) {
      ytCtx.nSandbox = {
        build: (playerJsUrl, playerJs) => sandboxCall({ op: 'build', key: playerJsUrl || 'k', playerJsUrl, playerJs }),
        solve: (key, values) => sandboxCall({ op: 'solve', key: key || 'k', values })
      };
    }
    const streams = await MV.youtube.getStreams(videoId, ytCtx);
    const meta = streams.meta || {};
    if (meta.title && job.media && (!job.media.title || job.media.title === 'YouTube')) {
      job.media.title = meta.title;
      job.title = meta.title;
    }

    const rawTarget = (job.target && job.target.container) || 'mp4';
    const outExt = MV.muxEngine.normalizeTargetExt(rawTarget);

    // Subtitle download from YouTube
    if (outExt === 'vtt' || outExt === 'srt') {
      const subs = meta.subtitles || [];
      if (!subs.length) throw new Error('Bu YouTube videosunda altyazı bulunamadı');
      const prefLang = (job.target && job.target.subLang) || 'tr';
      const sub = subs.find((s) => s.language.startsWith(prefLang)) || subs.find((s) => s.language.startsWith('en')) || subs[0];
      const subUrl = outExt === 'vtt' ? sub.vttUrl : sub.vttUrl; // fetch VTT & convert cleanly if SRT needed
      const vttText = await fetchText(subUrl, job, signal);
      const finalSubText = MV.muxWorker.convertSubtitleText(vttText, outExt);
      const outName = `final.${outExt}`;
      await MV.opfs.writeBytes(sessionId, outName, new TextEncoder().encode(finalSubText));
      return outName;
    }

    // Live YouTube stream -> use HLS manifest fallback
    if (!streams.length && meta.hlsManifestUrl) {
      return runHls(Object.assign({}, job, { url: meta.hlsManifestUrl }), signal);
    }

    const wantAudioOnly = MV.muxEngine.isAudioOnlyFormat(rawTarget);
    const choice = MV.youtube.choose(streams, job.target || {});

    if (wantAudioOnly) {
      const aStream = choice.audio || choice.combined;
      if (!aStream) throw new Error('YouTube: ses akışı bulunamadı');
      const rawName = `yt_aud.${aStream.container || 'm4a'}`;
      await downloadYoutubeStreamToOpfs(sessionId, rawName, aStream, job, signal, 'YouTube ses kanalı indiriliyor…');
      if ((outExt === 'm4a' && aStream.container === 'm4a') || (outExt === 'opus' && aStream.container === 'webm' && false)) {
        return rawName;
      }
      const inBlob = await MV.opfs.readBlob(sessionId, rawName);
      const finalAudio = `final.${outExt}`;
      postProgress(job.id, { state: `${outExt.toUpperCase()} dönüştürülüyor…`, transmux: 0 });
      await convertAudio(job, signal, {
        sessionId,
        inputBlob: inBlob,
        srcExt: aStream.container || 'm4a',
        target: job.target,
        outName: finalAudio,
        onProgress: (p) => postProgress(job.id, { transmux: p })
      });
      return finalAudio;
    }

    if (choice.video && choice.video.height && job.media) {
      job.media.resolution = `${choice.video.height}p`;
    }

    if (choice.video && choice.audio) {
      const vFile = `yt_v.${choice.video.container}`;
      const aFile = `yt_a_0.${choice.audio.container}`;
      await downloadYoutubeStreamToOpfs(sessionId, vFile, choice.video, job, signal, `YouTube ${choice.video.height}p video indiriliyor…`);
      await downloadYoutubeStreamToOpfs(sessionId, aFile, choice.audio, job, signal, `YouTube ses (${choice.audio.audioDisplayName || 'Varsayılan'}) indiriliyor…`);

      const audioEntries = [{
        blob: await MV.opfs.readBlob(sessionId, aFile),
        ext: choice.audio.container,
        language: choice.audio.language,
        name: choice.audio.audioDisplayName
      }];

      for (let i = 0; i < (choice.extraAudios || []).length; i++) {
        const ea = choice.extraAudios[i];
        const eaFile = `yt_a_${i + 1}.${ea.container}`;
        await downloadYoutubeStreamToOpfs(sessionId, eaFile, ea, job, signal, `Ek ses izi (${ea.audioDisplayName}) indiriliyor…`);
        audioEntries.push({
          blob: await MV.opfs.readBlob(sessionId, eaFile),
          ext: ea.container,
          language: ea.language,
          name: ea.audioDisplayName
        });
      }

      const finalName = `final.${outExt}`;
      postProgress(job.id, { state: `${outExt.toUpperCase()} olarak birleştiriliyor…`, transmux: 0 });
      const vBlob = await MV.opfs.readBlob(sessionId, vFile);
      await runStreamWorker(job, signal, {
        op:'mux', container:outExt, outName:finalName,
        inputs:[{blob:vBlob,video:true}, ...audioEntries.map(a => ({blob:a.blob,audio:true,language:a.language,name:a.name}))]
      });
      return finalName;
    }

    const single = choice.combined || choice.video;
    if (!single) throw new Error('YouTube: uygun akış bulunamadı');
    const dlName = `yt_single.${single.container}`;
    await downloadYoutubeStreamToOpfs(sessionId, dlName, single, job, signal, 'YouTube medya indiriliyor…');
    if (single.container === outExt) return dlName;
    const finalName = `final.${outExt}`;
    const inBlob = await MV.opfs.readBlob(sessionId, dlName);
    await runStreamWorker(job, signal, {op:'mux', container:outExt, outName:finalName,
      inputs:[{blob:inBlob,video:Boolean(single.hasVideo),audio:Boolean(single.hasAudio)}]});
    return finalName;
  }

  // ---- 4. Progressive Video / Audio + Paired Social A/V Auto-Mux + Turbo Format Conversion ----
  async function downloadStreamCleanToOpfs(sessionId, outFile, targetUrl, job, signal, stateLabel, onBytes) {
    // v3.1 — onBytes verilirse ilerleme çağırana gider (paralel video+ses tek çubukta toplanır).
    const report = onBytes || ((loaded, total) => postProgress(job.id, { state: stateLabel, downloaded: loaded, total: total || loaded, fetchedBytes: loaded }));
    const cleaned = MV.cleanMediaUrl ? MV.cleanMediaUrl(targetUrl) : targetUrl;
    await ensureDnrForUrls([cleaned], job);
    const sink = await MV.opfs.createAppendWriter(sessionId, outFile, { append: false });
    const isGoogleVideo = /googlevideo\.com/i.test(cleaned);
    try {
      if (isGoogleVideo) {
        await MV.chunkedRangeDownload(cleaned, sink, {
          knownSize: (job.media && job.media.size) || 0,
          signal,
          onProgress: report
        });
      } else {
        // Use clean byte-0-to-EOF streaming download for social/progressive CDNs (Instagram/FB/X/SoundCloud)
        // so partial 206 Content-Length or synthetic Range headers never truncate the file!
        await MV.streamingDownload(cleaned, sink, {
          signal,
          onProgress: report
        });
      }
      await sink.close();
    } catch (e) {
      await sink.abort();
      throw e;
    }
    return outFile;
  }

  async function runProgressiveOrAudio(job, signal) {
    const sessionId = job.sessionId;
    const videoUrl = MV.cleanMediaUrl ? MV.cleanMediaUrl(job.url) : job.url;
    let pairedAudioUrl = (job.media && job.media.pairedAudioUrl)
      ? (MV.cleanMediaUrl ? MV.cleanMediaUrl(job.media.pairedAudioUrl) : job.media.pairedAudioUrl)
      : null;

    // LAST LINE OF DEFENCE against "wrong video + wrong audio": never mux two streams whose
    // DASH manifest / CDN asset / representation identity differ. Ambiguous -> download video only.
    if (pairedAudioUrl && MV.sameStreamIdentity) {
      const same = MV.sameStreamIdentity(
        { url: videoUrl, dashId: job.media && (job.media.dashId || job.media.dashManifestId), assetId: job.media && job.media.assetId, mediaGroupId: job.media && job.media.mediaGroupId },
        { url: pairedAudioUrl }
      );
      if (!same) {
        MV.sendBG({
          type: MV.MSG.PROGRESS,
          jobId: job.id,
          state: 'Ses akışı kimliği eşleşmedi → yalnızca video indiriliyor',
          pairRejected: true
        });
        pairedAudioUrl = null;
      }
    }

    const srcExt = (job.media && job.media.container && job.media.container !== 'unknown')
      ? job.media.container
      : MV.guessContainer(videoUrl);
    const rawTarget = (job.target && job.target.container) || srcExt || 'mp4';
    const outExt = MV.muxEngine.normalizeTargetExt(rawTarget);
    const wantAudioOnly = MV.muxEngine.isAudioOnlyFormat(rawTarget);

    // Fast path 1: Social video has a paired separate audio stream AND user wants audio-only (MP3/M4A/WAV/OPUS)!
    // Download ONLY the tiny audio stream (~0.5-2 MB) instead of the entire video!
    if (wantAudioOnly && pairedAudioUrl) {
      const audSrcExt = MV.guessContainer(pairedAudioUrl) !== 'unknown' ? MV.guessContainer(pairedAudioUrl) : 'm4a';
      const audRawFile = `paired_aud.${audSrcExt}`;
      await downloadStreamCleanToOpfs(sessionId, audRawFile, pairedAudioUrl, job, signal, 'Ses kanalı indiriliyor…');
      if (rawTarget !== 'mp3-128' && audSrcExt === outExt) return audRawFile;
      const audBlob = await MV.opfs.readBlob(sessionId, audRawFile);
      const finalAudio = `final.${outExt}`;
      postProgress(job.id, { state: `${outExt.toUpperCase()} formatına dönüştürülüyor…`, transmux: 0 });
      await convertAudio(job, signal, {
        sessionId,
        inputBlob: audBlob,
        srcExt: audSrcExt,
        target: job.target,
        outName: finalAudio,
        onProgress: (p) => postProgress(job.id, { transmux: p })
      });
      await MV.opfs.deleteFile(sessionId, audRawFile);
      return finalAudio;
    }

    // Fast path 2: Paired Video + Audio streams (Instagram Reels / Facebook DASH / Reddit / Bilibili) -> Auto-Mux!
    if (!wantAudioOnly && pairedAudioUrl && pairedAudioUrl !== videoUrl) {
      const vRaw = `paired_v.${srcExt || 'mp4'}`;
      const aExt = MV.guessContainer(pairedAudioUrl) !== 'unknown' ? MV.guessContainer(pairedAudioUrl) : 'm4a';
      const aRaw = `paired_a.${aExt}`;
      // v3.1 — video ve ses AYNI ANDA iner (önceden sırayla); ilerleme tek çubukta toplanır.
      const av = { v: [0, 0], a: [0, 0] };
      const avReport = (k) => (loaded, total) => {
        av[k] = [loaded, total || 0];
        const d = av.v[0] + av.a[0];
        const t = (av.v[1] && av.a[1]) ? av.v[1] + av.a[1] : 0;
        postProgress(job.id, { state: 'Video ve ses aynı anda indiriliyor…', downloaded: d, total: t || d, fetchedBytes: d });
      };
      await Promise.all([
        downloadStreamCleanToOpfs(sessionId, vRaw, videoUrl, job, signal, 'Video akışı indiriliyor…', avReport('v')),
        downloadStreamCleanToOpfs(sessionId, aRaw, pairedAudioUrl, job, signal, 'Ses akışı indiriliyor…', avReport('a'))
      ]);

      const finalMuxed = `final.${outExt}`;
      postProgress(job.id, { state: 'Video ve ses otomatik birleştiriliyor (Auto-Mux)…', transmux: 0 });
      const vBlob = await MV.opfs.readBlob(sessionId, vRaw);
      const aBlob = await MV.opfs.readBlob(sessionId, aRaw);
      await MV.muxWorker.muxStreamsToOpfs({
        sessionId,
        videoBlob: vBlob,
        audioBlobs: [{ blob: aBlob, ext: aExt }],
        targetContainer: outExt,
        outName: finalMuxed,
        onProgress: (p) => postProgress(job.id, { transmux: p })
      });
      await MV.opfs.deleteFile(sessionId, vRaw);
      await MV.opfs.deleteFile(sessionId, aRaw);
      return finalMuxed;
    }

    // Standard single-file progressive download
    const rawFile = `source.${srcExt || 'bin'}`;
    await downloadStreamCleanToOpfs(sessionId, rawFile, videoUrl, job, signal, 'İndiriliyor…');

    if (rawTarget !== 'mp3-128' && rawTarget !== 'mp3-vbr' && srcExt === outExt) {
      return rawFile;
    }

    const inBlob = await MV.opfs.readBlob(sessionId, rawFile);
    const finalName = `final.${outExt}`;
    postProgress(job.id, { state: `${outExt.toUpperCase()} formatına dönüştürülüyor…`, transmux: 0 });
    await MV.muxWorker.convertMediaToOpfs({
      sessionId,
      inputBlob: inBlob,
      srcExt: srcExt || 'mp4',
      target: job.target,
      outName: finalName,
      onProgress: (p) => postProgress(job.id, { transmux: p })
    });
    await MV.opfs.deleteFile(sessionId, rawFile);
    return finalName;
  }

  // ---- 5. Subtitles (.vtt / .srt) ----
  async function runSubtitle(job, signal) {
    const sessionId = job.sessionId;
    const outExt = (job.target && job.target.container) || 'srt';
    let txt = await fetchText(job.url, job, signal);
    // v2.7 — an HLS subtitle rendition is a PLAYLIST of WebVTT pieces: join them into one file.
    if (/^\s*#EXTM3U/.test(txt)) {
      const pl = MV.hlsParse.parse(txt, job.url);
      const segs = (pl && pl.segments) || [];
      if (!segs.length) throw new Error('Altyazı listesi boş');
      const parts = [];
      for (const sg of segs) {
        const piece = await fetchText(sg.uri || sg.url, job, signal);
        parts.push(parts.length ? piece.replace(/^\uFEFF?WEBVTT[^\n]*\n(?:[^\n]+\n)*\n?/, '') : piece);
      }
      txt = parts.join('\n');
    }
    const converted = MV.muxWorker.convertSubtitleText(txt, outExt);
    const finalName = `final.${outExt}`;
    await MV.opfs.writeBytes(sessionId, finalName, new TextEncoder().encode(converted));
    return finalName;
  }

  // ---- 6. Bulk Image / Media ZIP64 ----
  async function runZip(job, signal) {
    const sessionId = job.sessionId;
    const urls = (job.items && job.items.length) ? job.items : [{ url: job.url, name: job.title || 'image_001' }];
    await ensureDnrForUrls(urls.map((u) => (typeof u === 'string' ? u : u.url)), job);
    return MV.zipBundle.bundleUrlsToOpfs({
      sessionId,
      items: urls,
      outName: 'final.zip',
      signal,
      onProgress: (done, total) => postProgress(job.id, { state: `ZIP paketleniyor (${done}/${total})…`, downloaded: done, total })
    });
  }

  // ---- Delivery via Background chrome.downloads + Post-Transfer OPFS Cleanup ----
  async function deliver(job, sessionId, finalName, releaseLock) {
    const blob = await MV.opfs.readBlob(sessionId, finalName);
    const ext = finalName.split('.').pop();
    const isAudioOut = ['mp3', 'm4a', 'aac', 'opus', 'ogg', 'wav'].includes(String(ext || '').toLowerCase());
    const media = Object.assign(
      { site: MV.siteOf(job.pageUrl || job.url), title: job.title || 'media', category: 'video' },
      job.media || {}
    );
    if (isAudioOut) {
      media.category = 'audio';
      if (!media.resolution) {
        media.resolution = (job.target && job.target.vbr)
          ? 'vbr'
          : ((job.target && job.target.bitrate) ? `${job.target.bitrate}kbps` : 'audio');
      }
    }
    const filename = MV.buildPath(job.settings || {}, media, { ext });
    const blobUrl = URL.createObjectURL(blob);
    pendingDeliveries.set(job.id, { blobUrl, sessionId, releaseLock });

    const resp = await MV.sendBG({
      type: MV.MSG.DELIVER_BLOB,
      jobId: job.id,
      sessionId,
      blobUrl,
      filename,
      size: blob.size
    });
    if (!resp || !resp.ok) {
      cleanupDelivery(job.id);
      throw new Error((resp && resp.error) || 'Tarayıcı indirme başlatılamadı');
    }
    return filename;
  }

  async function cleanupDelivery(jobId) {
    const entry = pendingDeliveries.get(jobId);
    if (!entry) return;
    pendingDeliveries.delete(jobId);
    try { URL.revokeObjectURL(entry.blobUrl); } catch {}
    try { entry.releaseLock(); } catch {}
    try { await MV.opfs.deleteSession(entry.sessionId); } catch {}
  }

  async function runJob(job) {
    const sessionId = job.sessionId;
    const releaseLock = MV.opfs.holdSessionLock(sessionId);
    const abortCtrl = new AbortController();
    activeAborts.set(job.id, abortCtrl);

    try {
      // v3.1 — hızlandırılmış indirme bağlantı sayısı ayarlardan (1 = kapalı / düşük kaynak).
      if (MV.setSpeedConfig) MV.setSpeedConfig({ connections: job.concurrency || 4 });
      postProgress(job.id, { state: 'Hazırlanıyor…' });
      let finalName;
      if (job.kind === 'zip') finalName = await runZip(job, abortCtrl.signal);
      else if (job.kind === 'youtube') finalName = await runYoutube(job, abortCtrl.signal);
      else if (job.kind === 'hls') finalName = await runHls(job, abortCtrl.signal);
      else if (job.kind === 'dash') finalName = await runDash(job, abortCtrl.signal);
      else if (job.kind === 'subtitle') finalName = await runSubtitle(job, abortCtrl.signal);
      else finalName = await runProgressiveOrAudio(job, abortCtrl.signal);

      const savedAs = await deliver(job, sessionId, finalName, releaseLock);
      postDone(job.id, { filename: savedAs });
    } catch (err) {
      releaseLock();
      await MV.opfs.deleteSession(sessionId).catch(() => {});
      postError(job.id, err);
    } finally {
      activeAborts.delete(job.id);
    }
  }

  // ---- Sandboxed n-solver host -------------------------------------------------------------
  // The service worker cannot evaluate the player bundle (MV3 CSP) and cannot hold an iframe, so the
  // offscreen document embeds the sandboxed solver page and relays messages between both.
  let sandboxFrame = null;
  let sandboxReady = null;
  let sandboxSeq = 0;
  const sandboxPending = new Map();

  function ensureSandbox() {
    if (sandboxReady) return sandboxReady;
    sandboxReady = new Promise((resolve, reject) => {
      try {
        sandboxFrame = document.createElement('iframe');
        sandboxFrame.src = chrome.runtime.getURL('src/sandbox/sandbox.html');
        sandboxFrame.style.cssText = 'position:absolute;width:0;height:0;border:0;left:-9999px';
        sandboxFrame.addEventListener('load', () => resolve(true), { once: true });
        document.body.appendChild(sandboxFrame);
      } catch (e) {
        reject(e);
      }
    }).catch((e) => {
      sandboxReady = null;
      throw e;
    });
    return sandboxReady;
  }

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.__mvSandboxRes !== 1 || !d.reqId) return;
    const pending = sandboxPending.get(d.reqId);
    if (!pending) return;
    sandboxPending.delete(d.reqId);
    pending(d);
  });

  async function sandboxCall(payload, timeoutMs = 45000) {
    await ensureSandbox();
    const reqId = 'sb_' + (++sandboxSeq);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        sandboxPending.delete(reqId);
        resolve({ ok: false, error: 'sandbox zaman aşımı' });
      }, timeoutMs);
      sandboxPending.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      sandboxFrame.contentWindow.postMessage(Object.assign({ __mvSandbox: 1, reqId }, payload), '*');
    });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return false;
    if (msg.type === 'MV_SANDBOX_ENSURE') {
      ensureSandbox().then(() => sendResponse({ ok: true })).catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
      return true;
    }
    if (msg.type === 'MV_SANDBOX_REQ') {
      sandboxCall({ op: msg.op, key: msg.key, playerJs: msg.playerJs, values: msg.values })
        .then(sendResponse)
        .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
      return true;
    }
    if (msg.type === 'MV_OFFSCREEN_EXEC' && msg.job) {
      runJob(msg.job);
      sendResponse({ started: true });
      return false;
    }
    if (msg.type === 'MV_CLEANUP_DELIVERY' && msg.jobId) {
      cleanupDelivery(msg.jobId).then(() => sendResponse({ ok: true }));
      return true;
    }
    if (msg.type === MV.MSG.CANCEL_JOB && msg.jobId) {
      const ctrl = activeAborts.get(msg.jobId);
      if (ctrl) ctrl.abort();
      cleanupDelivery(msg.jobId);
      return false;
    }
    if (msg.type === 'MV_OFFSCREEN_OPFS_STATS') {
      MV.opfs.getStats().then((stats) => sendResponse(Object.assign({ ok: true }, stats)));
      return true;
    }
    if (msg.type === 'MV_OFFSCREEN_OPFS_CLEAR') {
      MV.opfs.clearCache(msg.activeSessions || []).then((stats) => sendResponse(Object.assign({ ok: true }, stats)));
      return true;
    }
    return false;
  });
})();
