/* mux-worker.js — Unified Multi-Engine Muxer, Pure-JS Audio Demuxer & Dedicated-Worker Transcoder.
 * Engines bundled offline in extension/vendor/:
 *   1) Pure-JS ISO-BMFF (MP4/fMP4 -> ADTS AAC) + Mediabunny Audio-Only Demuxer (skips 100% of video frames!)
 *   2) Dedicated Web Worker (`ffmpeg-worker.js`) running warm libav.js v6.5.7.1 (FFmpeg 7.1 WASM)
 *   3) Mediabunny OPFS StreamTarget muxer (MP4, MKV, WebM, OGG/OPUS, WAV, MP3, ADTS/AAC)
 *   4) lame.min.js (pure-JS CBR MP3 encoder) + streaming 16-bit PCM WAV writer + VTT<->SRT converter */
(function (root) {
  const MV = (root.MV = root.MV || {});

  let libavLoadPromise = null;
  let warmInlineLibav = null;
  let warmInlineQueue = Promise.resolve();

  // Dedicated FFmpeg Web Worker state
  let ffWorker = null;
  let ffWorkerFailed = false;
  let ffReqSeq = 0;
  const ffPending = new Map(); // id -> { resolve, reject, onProgress }

  function resolveVendorUrl(file) {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {
      return chrome.runtime.getURL('vendor/' + file);
    }
    return '../vendor/' + file;
  }

  function resolveWorkerUrl(file) {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {
      return chrome.runtime.getURL('src/workers/' + file);
    }
    return './workers/' + file;
  }

  async function loadScriptCrossEnv(url) {
    if (typeof importScripts === 'function' && typeof document === 'undefined') {
      root.window = root;
      importScripts(url);
      return;
    }
    if (typeof document !== 'undefined') {
      await new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = url;
        s.onload = () => resolve();
        s.onerror = () => reject(new Error('Script yüklenemedi: ' + url));
        (document.head || document.documentElement).appendChild(s);
      });
    }
  }

  async function ensureLibAV() {
    if (root.LibAV_h264 && root.LibAV_h264.LibAV) return root.LibAV_h264;
    if (typeof window !== 'undefined' && window.LibAV_h264 && window.LibAV_h264.LibAV) return window.LibAV_h264;
    if (!libavLoadPromise) {
      libavLoadPromise = loadScriptCrossEnv(resolveVendorUrl('libav.js')).then(() => {
        return (root.LibAV_h264 || (typeof window !== 'undefined' && window.LibAV_h264)) || null;
      });
    }
    return libavLoadPromise;
  }

  function getOptimalThreads() {
    // Only request >1 threads when SharedArrayBuffer + crossOriginIsolated are available; otherwise 1 avoids pthread stall
    if (typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined') {
      const hc = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
      return Math.max(1, Math.min(8, hc));
    }
    return 1;
  }

  // ---- Input Container Magic-Byte Validator (prevents opaque FFmpeg -1094995529 AVERROR_INVALIDDATA) ----
  function validateContainerBytes(bytes, label) {
    if (!bytes || bytes.byteLength < 16) {
      throw new Error(`İndirilen medya verisi boş veya çok kısa (${label || 'input'}: ${bytes ? bytes.byteLength : 0} bayt)`);
    }
    // Check if CDN returned an HTML/XML/JSON error page (e.g. 403 / login wall) with HTTP 200
    const headStr = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, Math.min(256, bytes.byteLength))).trimStart();
    if (/^(<!doctype\s+html|<html|<head|<\?xml[^>]*>\s*<Error|\{"error")/i.test(headStr)) {
      throw new Error(`Kaynak sunucu medya yerine hata yanıtı döndürdü (${label || 'CDN erişim engeli'})`);
    }
    // Check for headless MP4 byte-range slice (`moof` or `sidx` or `emsg` at offset 0 without `ftyp` or `moov`)
    const boxType = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (boxType === 'moof' || boxType === 'sidx' || boxType === 'styp') {
      // Scan first 512 KB for `moov` initialization header
      let hasMoov = false;
      const limit = Math.min(bytes.byteLength - 8, 524288);
      for (let i = 0; i < limit; i++) {
        if (bytes[i + 4] === 0x6d && bytes[i + 5] === 0x6f && bytes[i + 6] === 0x6f && bytes[i + 7] === 0x76) {
          hasMoov = true;
          break;
        }
      }
      if (!hasMoov) {
        throw new Error('Parçalı MP4 başlık bilgisi (ftyp/moov) eksik — lütfen tam akış kartını seçin');
      }
    }
  }

  // ---- Pure-JS ISO-BMFF (MP4 / fMP4) AAC Audio Track Demuxer -> Raw ADTS `.aac` ----
  // Extracts compressed AAC frames straight out of an MP4/M4V/MOV buffer in ~5-20ms without touching video frames!
  function readFourCC(u8, off) {
    return String.fromCharCode(u8[off], u8[off + 1], u8[off + 2], u8[off + 3]);
  }

  function findChildBoxes(u8, start, end) {
    const out = [];
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let pos = start;
    while (pos + 8 <= end) {
      let size = dv.getUint32(pos, false);
      const type = readFourCC(u8, pos + 4);
      let hdr = 8;
      if (size === 1) {
        if (pos + 16 > end) break;
        const hi = dv.getUint32(pos + 8, false);
        const lo = dv.getUint32(pos + 12, false);
        size = hi * 4294967296 + lo;
        hdr = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < hdr || pos + size > end) break;
      out.push({ type, start: pos, dataStart: pos + hdr, end: pos + size });
      pos += size;
    }
    return out;
  }

  function parseAudioSpecificConfigInEsds(u8, start, end) {
    // Scan inside stsd -> mp4a -> esds for DecoderSpecificInfo tag (0x05)
    for (let i = start; i + 4 < end; i++) {
      if (u8[i] === 0x05) {
        let len = u8[i + 1];
        let off = i + 2;
        if (len & 0x80) {
          // expandable descriptor length (up to 4 bytes)
          len = 0;
          off = i + 1;
          for (let k = 0; k < 4 && off < end; k++) {
            const b = u8[off++];
            len = (len << 7) | (b & 0x7f);
            if (!(b & 0x80)) break;
          }
        }
        if (len >= 2 && off + 2 <= end) {
          const b0 = u8[off];
          const b1 = u8[off + 1];
          let audioObjectType = (b0 >> 3) & 0x1f;
          const freqIdx = ((b0 & 0x07) << 1) | ((b1 >> 7) & 0x01);
          const chanCfg = (b1 >> 3) & 0x0f;
          if (freqIdx >= 0 && freqIdx <= 12 && chanCfg >= 1 && chanCfg <= 7) {
            if (audioObjectType === 5 || audioObjectType === 29) audioObjectType = 2; // SBR/PS -> AAC-LC base profile in ADTS
            const profile = Math.max(0, Math.min(3, audioObjectType - 1));
            return { profile, freqIdx, chanCfg };
          }
        }
      }
    }
    return null;
  }

  function makeAdtsHeader(frameLen, asc) {
    const fullLen = frameLen + 7;
    const h = new Uint8Array(7);
    h[0] = 0xff;
    h[1] = 0xf1; // MPEG-4, Layer 0, no CRC
    h[2] = ((asc.profile & 0x03) << 6) | ((asc.freqIdx & 0x0f) << 2) | ((asc.chanCfg >> 2) & 0x01);
    h[3] = ((asc.chanCfg & 0x03) << 6) | ((fullLen >> 11) & 0x03);
    h[4] = (fullLen >> 3) & 0xff;
    h[5] = ((fullLen & 0x07) << 5) | 0x1f;
    h[6] = 0xfc;
    return h;
  }

  /**
   * Pure-JS MP4 & Fragmented-MP4 (DASH/Reels) AAC demuxer -> raw ADTS `.aac` Uint8Array.
   * Returns null if container is not MP4 or audio codec is not unencrypted AAC.
   */
  function demuxMp4AudioPureJs(u8) {
    try {
      if (!u8 || u8.byteLength < 64) return null;
      const top = findChildBoxes(u8, 0, u8.byteLength);
      const moov = top.find((b) => b.type === 'moov');
      if (!moov) return null;

      const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      const moovKids = findChildBoxes(u8, moov.dataStart, moov.end);

      let audioTrackId = null;
      let asc = null;
      let stblBox = null;
      let hasVideoTrack = false;

      for (const trak of moovKids.filter((b) => b.type === 'trak')) {
        const tkKids = findChildBoxes(u8, trak.dataStart, trak.end);
        const tkhd = tkKids.find((b) => b.type === 'tkhd');
        let trackId = null;
        if (tkhd) {
          const ver = u8[tkhd.dataStart];
          trackId = dv.getUint32(tkhd.dataStart + (ver === 1 ? 20 : 12), false);
        }
        const mdia = tkKids.find((b) => b.type === 'mdia');
        if (!mdia) continue;
        const mdKids = findChildBoxes(u8, mdia.dataStart, mdia.end);
        const hdlr = mdKids.find((b) => b.type === 'hdlr');
        if (!hdlr || hdlr.dataStart + 12 > hdlr.end) continue;
        const handlerType = readFourCC(u8, hdlr.dataStart + 8);
        if (handlerType === 'vide') {
          hasVideoTrack = true;
          continue;
        }
        if (handlerType !== 'soun' || audioTrackId != null) continue;

        const minf = mdKids.find((b) => b.type === 'minf');
        if (!minf) continue;
        const stbl = findChildBoxes(u8, minf.dataStart, minf.end).find((b) => b.type === 'stbl');
        if (!stbl) continue;
        const stsd = findChildBoxes(u8, stbl.dataStart, stbl.end).find((b) => b.type === 'stsd');
        if (!stsd || stsd.dataStart + 16 > stsd.end) continue;

        const entryType = readFourCC(u8, stsd.dataStart + 12);
        if (entryType !== 'mp4a') return null; // Encrypted `enca` or non-AAC -> let Mediabunny/FFmpeg handle
        asc = parseAudioSpecificConfigInEsds(u8, stsd.dataStart + 16, stsd.end);
        if (!asc) {
          // Fallback from mp4a sampleRate field
          const sr = dv.getUint16(stsd.dataStart + 8 + 32, false);
          const srTable = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
          const fIdx = srTable.indexOf(sr);
          asc = { profile: 1, freqIdx: fIdx >= 0 ? fIdx : 4, chanCfg: 2 };
        }
        audioTrackId = trackId;
        stblBox = stbl;
      }

      if (!stblBox || !asc || !hasVideoTrack) return null; // If already audio-only M4A, no need to strip video!

      const frames = [];
      let totalAdtsBytes = 0;

      // Case A: Non-fragmented MP4 sample tables (`stsz` + `stsc` + `stco`/`co64`)
      const stblKids = findChildBoxes(u8, stblBox.dataStart, stblBox.end);
      const stsz = stblKids.find((b) => b.type === 'stsz');
      const stsc = stblKids.find((b) => b.type === 'stsc');
      const stco = stblKids.find((b) => b.type === 'stco');
      const co64 = stblKids.find((b) => b.type === 'co64');

      if (stsz && stsc && (stco || co64)) {
        const fixedSize = dv.getUint32(stsz.dataStart + 4, false);
        const sampleCount = dv.getUint32(stsz.dataStart + 8, false);
        if (sampleCount > 0) {
          const chunkCount = stco
            ? dv.getUint32(stco.dataStart + 4, false)
            : dv.getUint32(co64.dataStart + 4, false);
          const stscCount = dv.getUint32(stsc.dataStart + 4, false);
          const stscEntries = [];
          for (let i = 0; i < stscCount; i++) {
            const base = stsc.dataStart + 8 + i * 12;
            stscEntries.push({
              firstChunk: dv.getUint32(base, false),
              samplesPerChunk: dv.getUint32(base + 4, false)
            });
          }

          let sampleIdx = 0;
          let stscIdx = 0;
          for (let chunkIdx = 1; chunkIdx <= chunkCount && sampleIdx < sampleCount; chunkIdx++) {
            while (stscIdx + 1 < stscEntries.length && chunkIdx >= stscEntries[stscIdx + 1].firstChunk) {
              stscIdx++;
            }
            const spc = stscEntries[stscIdx] ? stscEntries[stscIdx].samplesPerChunk : 0;
            let offset = stco
              ? dv.getUint32(stco.dataStart + 8 + (chunkIdx - 1) * 4, false)
              : (dv.getUint32(co64.dataStart + 8 + (chunkIdx - 1) * 8, false) * 4294967296 + dv.getUint32(co64.dataStart + 12 + (chunkIdx - 1) * 8, false));

            for (let s = 0; s < spc && sampleIdx < sampleCount; s++, sampleIdx++) {
              const sz = fixedSize || dv.getUint32(stsz.dataStart + 12 + sampleIdx * 4, false);
              if (sz > 0 && offset + sz <= u8.byteLength) {
                frames.push({ offset, sz });
                totalAdtsBytes += sz + 7;
              }
              offset += sz;
            }
          }
        }
      }

      // Case B: Fragmented MP4 (`moof` -> `traf` -> `tfhd` + `trun`)
      if (frames.length === 0 && audioTrackId != null) {
        // Default sample size from mvex -> trex if present
        let defaultSampleSize = 0;
        const mvex = moovKids.find((b) => b.type === 'mvex');
        if (mvex) {
          for (const trex of findChildBoxes(u8, mvex.dataStart, mvex.end).filter((b) => b.type === 'trex')) {
            if (dv.getUint32(trex.dataStart + 4, false) === audioTrackId) {
              defaultSampleSize = dv.getUint32(trex.dataStart + 16, false);
            }
          }
        }

        for (let bi = 0; bi < top.length; bi++) {
          const b = top[bi];
          if (b.type !== 'moof') continue;
          const nextMdat = top.slice(bi + 1).find((x) => x.type === 'mdat');
          for (const traf of findChildBoxes(u8, b.dataStart, b.end).filter((x) => x.type === 'traf')) {
            const trafKids = findChildBoxes(u8, traf.dataStart, traf.end);
            const tfhd = trafKids.find((x) => x.type === 'tfhd');
            if (!tfhd) continue;
            const tfFlags = (u8[tfhd.dataStart + 1] << 16) | (u8[tfhd.dataStart + 2] << 8) | u8[tfhd.dataStart + 3];
            const tid = dv.getUint32(tfhd.dataStart + 4, false);
            if (tid !== audioTrackId) continue;
            let pos = tfhd.dataStart + 8;
            let baseDataOffset = b.start;
            if (tfFlags & 0x000001) {
              baseDataOffset = dv.getUint32(pos, false) * 4294967296 + dv.getUint32(pos + 4, false);
              pos += 8;
            }
            if (tfFlags & 0x000002) pos += 4;
            if (tfFlags & 0x000008) pos += 4;
            const trafDefSize = (tfFlags & 0x000010) ? dv.getUint32(pos, false) : defaultSampleSize;

            for (const trun of trafKids.filter((x) => x.type === 'trun')) {
              const trFlags = (u8[trun.dataStart + 1] << 16) | (u8[trun.dataStart + 2] << 8) | u8[trun.dataStart + 3];
              const count = dv.getUint32(trun.dataStart + 4, false);
              let tpos = trun.dataStart + 8;
              let dataOffset = (tfFlags & 0x000001) ? baseDataOffset : (nextMdat ? nextMdat.dataStart : b.end);
              if (trFlags & 0x000001) {
                dataOffset = baseDataOffset + dv.getInt32(tpos, false);
                tpos += 4;
              }
              if (trFlags & 0x000004) tpos += 4;
              let curByte = dataOffset;
              for (let s = 0; s < count; s++) {
                if (trFlags & 0x000100) tpos += 4; // duration
                const sz = (trFlags & 0x000200) ? dv.getUint32(tpos, false) : trafDefSize;
                if (trFlags & 0x000200) tpos += 4;
                if (trFlags & 0x000400) tpos += 4; // flags
                if (trFlags & 0x000800) tpos += 4; // cts
                if (sz > 0 && curByte >= 0 && curByte + sz <= u8.byteLength) {
                  frames.push({ offset: curByte, sz });
                  totalAdtsBytes += sz + 7;
                }
                curByte += sz;
              }
            }
          }
        }
      }

      if (!frames.length || totalAdtsBytes < 32) return null;
      const out = new Uint8Array(totalAdtsBytes);
      let writePos = 0;
      for (const f of frames) {
        out.set(makeAdtsHeader(f.sz, asc), writePos);
        writePos += 7;
        out.set(u8.subarray(f.offset, f.offset + f.sz), writePos);
        writePos += f.sz;
      }
      return out;
    } catch {
      return null;
    }
  }

  /**
   * Demux ONLY the compressed audio stream from a video container (MP4/MOV/MKV/WebM) in pure JS
   * BEFORE FFmpeg runs, avoiding reading/copying/decoding hundreds of MBs of video frames!
   */
  async function extractCompressedAudioFast(inputBlob, srcExt) {
    const ext = String(srcExt || '').toLowerCase();
    const mime = String((inputBlob && inputBlob.type) || '').toLowerCase();
    const isAlreadyAudio = /^(mp3|m4a|aac|ogg|opus|wav|flac)$/.test(ext) || mime.startsWith('audio/');
    if (isAlreadyAudio) return null;

    // 1. Try Mediabunny zero-full-copy BlobSource -> BufferTarget (handles MP4, MOV, MKV, WebM!)
    const MB = getMediabunny();
    if (MB && MB.BufferTarget) {
      let mbInput = null;
      try {
        mbInput = new MB.Input({ source: new MB.BlobSource(inputBlob), formats: MB.ALL_FORMATS });
        const audioTrack = await mbInput.getPrimaryAudioTrack();
        if (audioTrack) {
          const codec = String(audioTrack.codec || '').toLowerCase();
          let outFmt = null;
          let demuxExt = 'm4a';
          if (codec.includes('aac') || codec.includes('mp4a')) {
            outFmt = new MB.AdtsOutputFormat();
            demuxExt = 'aac';
          } else if (codec.includes('mp3')) {
            outFmt = new MB.Mp3OutputFormat();
            demuxExt = 'mp3';
          } else if (codec.includes('opus') || codec.includes('vorbis')) {
            outFmt = new MB.OggOutputFormat();
            demuxExt = 'ogg';
          } else {
            outFmt = new MB.Mp4OutputFormat();
            demuxExt = 'm4a';
          }
          const target = new MB.BufferTarget();
          const output = new MB.Output({ format: outFmt, target });
          const conv = await MB.Conversion.init({
            input: mbInput,
            output,
            video: { discard: true },
            audio: {},
            showWarnings: false
          });
          if (conv.utilizedTracks.length > 0) {
            await conv.execute();
            if (target.buffer && target.buffer.byteLength > 32) {
              return { bytes: new Uint8Array(target.buffer), ext: demuxExt };
            }
          }
        }
      } catch {} finally {
        try { if (mbInput) mbInput.dispose(); } catch {}
      }
    }

    // 2. Pure-JS ISO-BMFF MP4/fMP4 -> ADTS `.aac` demuxer (works everywhere, including Node tests without WebCodecs!)
    if (ext === 'mp4' || ext === 'mov' || ext === 'm4v' || !ext || mime.includes('mp4')) {
      const rawBytes = new Uint8Array(await inputBlob.arrayBuffer());
      const adts = demuxMp4AudioPureJs(rawBytes);
      if (adts && adts.byteLength > 32) {
        return { bytes: adts, ext: 'aac' };
      }
    }
    return null;
  }

  // ---- v3.1 FFmpeg Worker: her iş temiz Worker (kararlı), derlenmiş WASM modülü önbellekte ----
  let ffWasmModule = null; // ilk Worker derler ve geri gönderir; sonrakiler hazır alır
  let ffActive = 0;
  const ffWaiters = [];
  // Aynı anda en çok 1 FFmpeg (zayıf cihazda) / 2 (güçlü cihazda) → CPU ve RAM tepesi sınırlı.
  function ffMaxParallel() {
    const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
    const mem = (typeof navigator !== 'undefined' && navigator.deviceMemory) || 8;
    return (cores >= 8 && mem >= 8) ? 2 : 1;
  }
  async function ffAcquire() {
    if (ffActive < ffMaxParallel()) { ffActive++; return; }
    await new Promise((r) => ffWaiters.push(r));
    ffActive++;
  }
  function ffRelease() {
    ffActive = Math.max(0, ffActive - 1);
    const next = ffWaiters.shift();
    if (next) next();
  }

  function ffSpawnJob(payload, transferList, onProgress) {
    return new Promise((resolve, reject) => {
      let w;
      try {
        w = new Worker(resolveWorkerUrl('ffmpeg-worker.js'));
      } catch (err) {
        ffWorkerFailed = true;
        reject(err);
        return;
      }
      let started = false;
      const finish = (fn, v) => { try { w.terminate(); } catch {} fn(v); };
      w.onmessage = (ev) => {
        const m = ev.data;
        if (!m) return;
        started = true;
        if (m.type === 'module') { if (m.module) ffWasmModule = m.module; return; }
        if (m.id !== payload.id) return;
        if (m.type === 'progress') { if (onProgress) { try { onProgress(m.progress); } catch {} } }
        else if (m.type === 'done') finish(resolve, m.direct ? { direct: true, size: m.size } : new Uint8Array(m.buffer));
        else if (m.type === 'error') finish(reject, new Error(m.error || 'FFmpeg Worker hatası'));
      };
      w.onerror = (err) => {
        if (!started) ffWorkerFailed = true;
        finish(reject, new Error((err && err.message) || 'FFmpeg Worker başlatılamadı'));
      };
      try {
        w.postMessage(Object.assign({}, payload, { wasmModule: ffWasmModule }), transferList);
      } catch (err) {
        // Modül aktarılamazsa (ortam desteklemiyorsa) modülsüz gönder; Worker kendisi derler.
        ffWasmModule = null;
        try { w.postMessage(payload, transferList); } catch (e2) { finish(reject, e2); }
      }
    });
  }

  /** Girdiler Blob olarak (kopyasız, diskten okunur), çıktı isteğe bağlı OPFS tutamacına doğrudan gider. */
  function runFfmpegViaDedicatedWorker({ inputs, args, outName, onProgress, outHandle }) {
    if (ffWorkerFailed || typeof Worker === 'undefined') return null;

    return (async () => {
      const prepared = [];
      const transferList = [];
      for (const inp of (inputs || [])) {
        if (inp.data instanceof Uint8Array) {
          validateContainerBytes(inp.data, inp.name);
          const owned = inp.data.slice(); // çağıran tamponu kullanmaya devam edebilir
          prepared.push({ name: inp.name, bytes: owned });
          transferList.push(owned.buffer);
        } else {
          // Yalnızca başlık okunur; dosyanın tamamı ana iş parçacığına HİÇ kopyalanmaz.
          const head = new Uint8Array(await inp.blob.slice(0, 524288).arrayBuffer());
          if ((inp.blob.size || 0) < 16) validateContainerBytes(new Uint8Array(0), inp.name);
          validateContainerBytes(head, inp.name);
          prepared.push({ name: inp.name, blob: inp.blob });
        }
      }

      const id = 'ff_' + (++ffReqSeq);
      await ffAcquire();
      try {
        return await ffSpawnJob({ type: 'ffmpeg', id, inputs: prepared, args, outName, outHandle: outHandle || null }, transferList, onProgress);
      } finally {
        ffRelease();
      }
    })();
  }

  /** FFmpeg çıktısını OPFS'e yazar: önce doğrudan (RAM'siz) dener, olmazsa bayt yoluna döner.
   * `accept(bytes)` verilirse bayt sonucu reddedebilir (ör. çok küçük çıktı) → false döner. */
  async function runFfmpegToOpfs({ sessionId, outName, inputs, args, ffOut, onProgress, minBytes }) {
    let handle = null;
    if (MV.opfs && MV.opfs.fileHandle && !ffWorkerFailed && typeof Worker !== 'undefined') {
      try { handle = await MV.opfs.fileHandle(sessionId, outName, { create: true }); } catch { handle = null; }
    }
    const res = await runFfmpeg({ inputs, args, outName: ffOut, onProgress, outHandle: handle });
    if (res && res.direct) {
      if (minBytes && res.size < minBytes) return false;
      return true;
    }
    const bytes = res;
    if (!bytes || (minBytes && bytes.length < minBytes)) return false;
    await MV.opfs.writeBytes(sessionId, outName, bytes);
    return true;
  }

  /** Run FFmpeg CLI arguments via Dedicated Web Worker first, falling back to warm cached LibAV WASM. */
  async function runFfmpeg({ inputs, args, outName, onProgress, outHandle }) {
    const workerAttempt = runFfmpegViaDedicatedWorker({ inputs, args, outName, onProgress, outHandle });
    if (workerAttempt) {
      try {
        return await workerAttempt;
      } catch (e) {
        // If worker startup failed (e.g. environment without Worker URL access), fall through to inline warm WASM;
        // if FFmpeg itself rejected corrupted media, propagate the real error immediately!
        if (!ffWorkerFailed) throw e;
      }
    }

    // Inline LibAV instance fallback (used in Node VM tests & environments without Worker)
    let resultPromise;
    warmInlineQueue = warmInlineQueue.then(async () => {
      const holder = await ensureLibAV();
      if (!holder || !holder.LibAV) throw new Error('libav.js WASM motoru yüklenemedi');
      const libav = await holder.LibAV({ noworker: true });
      let durSec = 0;
      libav.onwrite = onProgress ? (_name, _pos, data) => {
        try {
          const s = new TextDecoder().decode(data);
          const dm = s.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
          if (dm) durSec = (+dm[1]) * 3600 + (+dm[2]) * 60 + parseFloat(dm[3]);
          const tm = s.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
          if (tm && durSec > 0) {
            const cur = (+tm[1]) * 3600 + (+tm[2]) * 60 + parseFloat(tm[3]);
            onProgress(Math.min(1, cur / durSec));
          }
        } catch {}
      } : null;

      try {
        for (const inp of (inputs || [])) {
          const bytes = inp.data instanceof Uint8Array
            ? inp.data
            : new Uint8Array(await inp.blob.arrayBuffer());
          validateContainerBytes(bytes, inp.name);
          await libav.writeFile(inp.name, bytes);
        }
        const code = await libav.ffmpeg(['-nostdin', '-y', ...args]);
        let outBytes;
        try {
          outBytes = await libav.readFile(outName);
        } catch {
          throw new Error(`FFmpeg çıktı üretemedi (${outName}), çıkış kodu: ${code}`);
        }
        return outBytes instanceof Uint8Array ? outBytes.slice() : new Uint8Array(outBytes);
      } catch (err) {
        warmInlineLibav = null;
        throw err;
      } finally {
        libav.onwrite = null;
        if (warmInlineLibav) {
          for (const inp of (inputs || [])) {
            try { await warmInlineLibav.unlink(inp.name); } catch {}
          }
          try { await warmInlineLibav.unlink(outName); } catch {}
        }
      }
    });
    resultPromise = warmInlineQueue;
    // Prevent failed job from poisoning future inline jobs
    warmInlineQueue = warmInlineQueue.catch(() => {});
    return resultPromise;
  }

  function available() {
    return true;
  }

  // Backward-compatible MV.muxWorker.run({ input, args, outName, onProgress })
  async function run({ input, extraInputs, args, outName, onProgress }) {
    const inName = (input && input.name) || 'in.bin';
    const inputs = [{ name: inName, data: input.data, blob: input.blob }].concat(extraInputs || []);
    const realArgs = args.map((a) => (a === 'in.bin' ? inName : (a === 'out.bin' ? outName : a)));
    const bytes = await runFfmpeg({ inputs, args: realArgs, outName, onProgress });
    return new Blob([bytes], { type: 'application/octet-stream' });
  }

  /** v3.1 — stream-media-worker.js 'audio' işlemi (WAV/CBR MP3, akış tabanlı, ana iş parçacığı dışında). */
  function runStreamAudioWorker({ blob, format, bitrate, sessionId, outName, onProgress }) {
    if (typeof Worker === 'undefined') return Promise.reject(new Error('Worker yok'));
    return new Promise((resolve, reject) => {
      let w;
      try { w = new Worker(resolveWorkerUrl('stream-media-worker.js')); } catch (e) { reject(e); return; }
      const end = (fn, v) => { try { w.terminate(); } catch {} fn(v); };
      w.onmessage = ({ data }) => {
        if (!data) return;
        if (data.type === 'progress') { if (onProgress) onProgress(data.value); }
        else if (data.type === 'done') end(resolve, data.result);
        else if (data.type === 'error') end(reject, new Error(data.error || 'Akış dönüştürme hatası'));
      };
      w.onerror = (e) => end(reject, new Error((e && e.message) || 'Akış Worker çöktü'));
      w.postMessage({ type: 'run', op: 'audio', format, bitrate, blob, sessionId, outName });
    });
  }

  /* v3.1 — Mediabunny çıktısı 4 MB'lık parçalarla diske gider (önce her paket ayrı yazımdı:
   * 180 sn MKV'de 1510 yazım → 11; süre ~2.5 kat kısaldı). */
  const OPFS_CHUNK = 4 * 1024 * 1024;
  function opfsStreamTarget(MB, writable) {
    return new MB.StreamTarget(writable, { chunked: true, chunkSize: OPFS_CHUNK });
  }

  function getMediabunny() {
    return root.Mediabunny || (typeof Mediabunny !== 'undefined' ? Mediabunny : null);
  }

  function pickOutputFormat(MB, container) {
    switch ((container || 'mp4').toLowerCase()) {
      case 'mkv': return new MB.MkvOutputFormat();
      case 'webm': return new MB.WebMOutputFormat();
      case 'ogg':
      case 'opus': return new MB.OggOutputFormat();
      case 'wav': return new MB.WavOutputFormat();
      case 'mp3': return new MB.Mp3OutputFormat();
      case 'aac': return new MB.AdtsOutputFormat();
      case 'flac': return new MB.FlacOutputFormat();
      case 'm4a':
      case 'mp4':
      default: return new MB.Mp4OutputFormat();
    }
  }

  /**
   * Stream-mux separate video + audio (+ optional VTT subtitles) directly into OPFS!
   * Uses Mediabunny StreamTarget (zero full-file RAM buffer) first, falling back to libav.js WASM.
   */
  async function muxStreamsToOpfs({ sessionId, videoBlob, audioBlobs, subtitles, targetContainer, outName, onProgress }) {
    const container = (targetContainer || 'mp4').toLowerCase();
    const audios = (audioBlobs || []).filter(Boolean);
    const subs = (subtitles || []).filter((s) => s && s.text);
    const MB = getMediabunny();

    if (MB && audios.length <= 1) {
      let writable = null;
      const inputs = [];
      try {
        writable = await MV.opfs.createSafeWritable(sessionId, outName);
        const output = new MB.Output({
          format: pickOutputFormat(MB, container),
          target: opfsStreamTarget(MB, writable)
        });
        const conversions = [];
        if (videoBlob) {
          const vIn = new MB.Input({ source: new MB.BlobSource(videoBlob), formats: MB.ALL_FORMATS });
          inputs.push(vIn);
          conversions.push(await MB.Conversion.init({
            input: vIn,
            output,
            video: {},
            audio: audios.length ? { discard: true } : {},
            composable: true,
            showWarnings: false
          }));
        }
        if (audios[0]) {
          const aBlob = audios[0].blob || audios[0];
          const aIn = new MB.Input({ source: new MB.BlobSource(aBlob), formats: MB.ALL_FORMATS });
          inputs.push(aIn);
          conversions.push(await MB.Conversion.init({
            input: aIn,
            output,
            video: { discard: true },
            audio: {},
            composable: true,
            showWarnings: false
          }));
        }
        if (!conversions.length || conversions.some((c) => c.utilizedTracks.length === 0)) {
          throw new Error('Mediabunny track uyumsuzluğu — FFmpeg WASM yedek katmanına geçiliyor');
        }
        const subSources = [];
        for (let i = 0; i < subs.length; i++) {
          const src = new MB.TextSubtitleSource('webvtt');
          output.addSubtitleTrack(src, { name: subs[i].displayName || subs[i].language || `Track ${i + 1}` });
          subSources.push(src);
        }
        for (const c of conversions) {
          c.onProgress = (p) => { if (onProgress) onProgress(p); };
        }
        await output.start();
        await Promise.all([
          ...conversions.map((c) => c.execute()),
          ...subSources.map((src, i) => src.add(subs[i].text))
        ]);
        await output.finalize();
        return outName;
      } catch (mbErr) {
        try { if (writable) await (writable.abortFile ? writable.abortFile() : writable.abort()); } catch {}
        if (mbErr && mbErr.diskFull) throw mbErr; // disk doluysa yedek yollar da dolacak → hemen hata
      } finally {
        for (const i of inputs) { try { i.dispose(); } catch {} }
      }
    }

    // libav.js WASM fallback & multi-audio muxer (supports mp4 and matroska/mkv)
    const inputs = [];
    const args = [];
    if (videoBlob) {
      const vExt = /webm/i.test(videoBlob.type || '') ? 'webm' : 'mp4';
      const vName = 'in_v.' + vExt;
      inputs.push({ name: vName, blob: videoBlob });
      args.push('-i', vName);
    }
    for (let i = 0; i < audios.length; i++) {
      const item = audios[i];
      const b = item.blob || item;
      const aExt = (item.ext) || (/webm|opus/i.test(b.type || '') ? 'webm' : 'm4a');
      const aName = `in_a_${i}.${aExt}`;
      inputs.push({ name: aName, blob: b });
      args.push('-i', aName);
    }

    let mapIdx = 0;
    if (videoBlob) { args.push('-map', `${mapIdx}:v:0`); mapIdx++; }
    for (let i = 0; i < audios.length; i++) {
      args.push('-map', `${mapIdx + i}:a:0`);
    }

    const useMkv = container === 'mkv' || container === 'webm';
    const ffOut = useMkv ? 'out.mkv' : 'out.mp4';
    args.push('-c:v', 'copy', '-c:a', 'copy');
    for (let i = 0; i < audios.length; i++) {
      const item = audios[i];
      if (item && item.language) args.push(`-metadata:s:a:${i}`, `language=${String(item.language).slice(0, 3)}`);
      if (item && item.name) args.push(`-metadata:s:a:${i}`, `title=${item.name}`);
    }
    if (useMkv) args.push('-f', 'matroska');
    args.push(ffOut);

    const ok = await runFfmpegToOpfs({ sessionId, outName, inputs, args, ffOut, onProgress, minBytes: 1 });
    if (!ok) throw new Error('FFmpeg birleştirme çıktısı boş');
    return outName;
  }

  // ---- Audio Decoding (WebAudio OfflineAudioContext — zero OS audio device lock!) ----
  async function decodeToAudioBuffer(blob) {
    const ab = await blob.arrayBuffer();
    const OffCtx = root.OfflineAudioContext || root.webkitOfflineAudioContext ||
      (typeof window !== 'undefined' && (window.OfflineAudioContext || window.webkitOfflineAudioContext));
    if (OffCtx) {
      const off = new OffCtx(2, 1, 44100);
      return await off.decodeAudioData(ab);
    }
    const Ctx = root.AudioContext || root.webkitAudioContext || (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext));
    if (!Ctx) throw new Error('AudioContext kullanılamıyor');
    const ctx = new Ctx();
    try {
      return await ctx.decodeAudioData(ab);
    } finally {
      try { await ctx.close(); } catch {}
    }
  }

  async function encodeAudioBufferToWavOpfs(audioBuffer, sessionId, outName, onProgress) {
    const numCh = Math.min(2, audioBuffer.numberOfChannels || 1);
    const sampleRate = audioBuffer.sampleRate || 44100;
    const totalSamples = audioBuffer.length;
    const channels = [];
    for (let c = 0; c < numCh; c++) channels.push(audioBuffer.getChannelData(c));

    const dataSize = totalSamples * numCh * 2;
    const hdr = new ArrayBuffer(44);
    const dv = new DataView(hdr);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF');
    dv.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);
    dv.setUint16(22, numCh, true);
    dv.setUint32(24, sampleRate, true);
    dv.setUint32(28, sampleRate * numCh * 2, true);
    dv.setUint16(32, numCh * 2, true);
    dv.setUint16(34, 16, true);
    writeStr(36, 'data');
    dv.setUint32(40, dataSize, true);

    const writer = await MV.opfs.createAppendWriter(sessionId, outName, { append: false });
    await writer.write(new Uint8Array(hdr));

    const BATCH = 32768;
    for (let offset = 0; offset < totalSamples; offset += BATCH) {
      const count = Math.min(BATCH, totalSamples - offset);
      const pcm = new Int16Array(count * numCh);
      let p = 0;
      for (let i = 0; i < count; i++) {
        for (let c = 0; c < numCh; c++) {
          const s = Math.max(-1, Math.min(1, channels[c][offset + i]));
          pcm[p++] = s < 0 ? (s * 0x8000) : (s * 0x7fff);
        }
      }
      await writer.write(new Uint8Array(pcm.buffer));
      if (onProgress) onProgress((offset + count) / totalSamples);
    }
    await writer.close();
    return outName;
  }

  async function encodeAudioBufferToMp3Opfs(audioBuffer, bitrateKbps, sessionId, outName, onProgress) {
    const lame = root.lamejs || (typeof lamejs !== 'undefined' ? lamejs : null);
    if (!lame || !lame.Mp3Encoder) throw new Error('lamejs MP3 motoru bulunamadı');
    const numCh = Math.min(2, audioBuffer.numberOfChannels || 1);
    const sampleRate = audioBuffer.sampleRate || 44100;
    const totalSamples = audioBuffer.length;
    const ch0 = audioBuffer.getChannelData(0);
    const ch1 = numCh > 1 ? audioBuffer.getChannelData(1) : null;

    const encoder = new lame.Mp3Encoder(numCh, sampleRate, bitrateKbps || 320);
    const writer = await MV.opfs.createAppendWriter(sessionId, outName, { append: false });

    const BLOCK = 1152 * 16;
    const left = new Int16Array(BLOCK);
    const right = numCh > 1 ? new Int16Array(BLOCK) : null;

    for (let offset = 0; offset < totalSamples; offset += BLOCK) {
      const len = Math.min(BLOCK, totalSamples - offset);
      for (let i = 0; i < len; i++) {
        const s0 = Math.max(-1, Math.min(1, ch0[offset + i]));
        left[i] = s0 < 0 ? (s0 * 0x8000) : (s0 * 0x7fff);
        if (right && ch1) {
          const s1 = Math.max(-1, Math.min(1, ch1[offset + i]));
          right[i] = s1 < 0 ? (s1 * 0x8000) : (s1 * 0x7fff);
        }
      }
      const lSub = len === BLOCK ? left : left.subarray(0, len);
      const mp3Chunk = numCh > 1
        ? encoder.encodeBuffer(lSub, len === BLOCK ? right : right.subarray(0, len))
        : encoder.encodeBuffer(lSub);
      if (mp3Chunk && mp3Chunk.length > 0) {
        await writer.write(new Uint8Array(mp3Chunk));
      }
      if (onProgress) onProgress((offset + len) / totalSamples);
    }
    const tail = encoder.flush();
    if (tail && tail.length > 0) await writer.write(new Uint8Array(tail));
    await writer.close();
    return outName;
  }

  /**
   * Convert any media Blob/OPFS File into requested target format (mp4, mkv, webm, mp3, mp3-vbr, mp3-128, m4a, aac, opus, ogg, wav)
   * and write result into OPFS (sessionId, outName).
   *
   * Turbo MP3 Architecture:
   *   Step 1: Pure-JS demux extracts ONLY the tiny compressed AAC/Opus/MP3 audio stream out of MP4/MKV/WebM
   *           (zero video frame read or decode!).
   *   Step 2: Dedicated Web Worker (`ffmpeg-worker.js`) runs `-vn -sn -dn -acodec libmp3lame -compression_level 7`
   *           with `-q:a 4` (fast VBR) or `-b:a <kbps>k` (fast CBR).
   */
  /** Dönüştürme atlanan işlerin kaydı (teşhis + test). */
  const convertFallbacks = [];

  /**
   * v2.6.2 — DÖNÜŞTÜRME PATLARSA İNDİRME KAYBOLMAZ (image-16).
   *
   * Kullanıcı ses kaynağı için `out.mp4` istendiğinde ffmpeg "çıktı üretemedi" deyip işi 0%'da
   * öldürüyordu; oysa ses **zaten indirilmişti**. Artık dönüştürme başarısız olursa kaynak blob
   * olduğu gibi yazılır ve iş "dönüştürme atlandı" notuyla tamamlanır — kullanıcı eli boş kalmaz.
   * Kaynak biçim gerçekten indirilebilir bir şeyse (m4a/mp3/aac/opus/wav/webm/mp4/mkv).
   */
  async function convertMediaToOpfs(opts) {
    try {
      return await convertMediaToOpfsInner(opts);
    } catch (err) {
      const o = opts || {};
      const ext = String(o.srcExt || '').toLowerCase();
      const PASSTHROUGH = ['mp3', 'm4a', 'mp4', 'aac', 'opus', 'ogg', 'wav', 'webm', 'mkv'];
      const inputBlob = o.inputBlob;
      const usable = inputBlob && inputBlob.size > 1024 && PASSTHROUGH.includes(ext);
      if (!usable) throw err;
      const note = (err && err.message) || String(err);
      if (o.onProgress) o.onProgress(1);
      try {
        const bytes = new Uint8Array(await inputBlob.arrayBuffer());
        await MV.opfs.writeBytes(o.sessionId, o.outName, bytes);
        convertFallbacks.push({ outName: o.outName, srcExt: ext, reason: note });
        return o.outName;
      } catch {
        throw err;
      }
    }
  }

  /** Ham ses baytlarını (ADTS/AAC) MediaBunny ile M4A'ya sarar. Olmazsa null. */
  async function remuxToM4a(inputBlob, demuxed) {
    try {
      const MB = getMediabunny();
      if (!MB || !MB.BufferTarget) return null;
      const src = demuxed && demuxed.bytes
        ? new Blob([demuxed.bytes], { type: 'audio/aac' })
        : inputBlob;
      const mbInput = new MB.Input({ source: new MB.BlobSource(src), formats: MB.ALL_FORMATS });
      const audioTrack = await mbInput.getPrimaryAudioTrack();
      if (!audioTrack) return null;
      const target = new MB.BufferTarget();
      const output = new MB.Output({ format: new MB.Mp4OutputFormat(), target });
      const conv = await MB.Conversion.init({ input: mbInput, output, video: { discard: true }, showWarnings: false });
      await conv.execute();
      const bytes = target.buffer;
      if (!bytes || bytes.byteLength < 2048) return null;
      return new Blob([bytes], { type: 'audio/mp4' });
    } catch { return null; }
  }

  async function convertMediaToOpfsInner({ sessionId, inputBlob, srcExt, target, outName, onProgress }) {
    const _selfOpts = { sessionId, inputBlob, srcExt, target, outName, onProgress };
    const rawFmt = ((target && target.container) || 'mp4').toLowerCase();
    const isVbrMp3 = rawFmt === 'mp3-vbr' || Boolean(target && (target.vbr || target.q != null));
    const bitrateKbps = rawFmt === 'mp3-128' ? 128 : (rawFmt === 'mp3-192' ? 192 : ((target && target.bitrate) || 320));
    const fmt = (rawFmt === 'mp3-128' || rawFmt === 'mp3-192' || rawFmt === 'mp3-320' || rawFmt === 'mp3-vbr') ? 'mp3' : rawFmt;

    // 1. WAV: Demux compressed audio first if input is a large video -> native C++ AudioContext decode -> streaming WAV
    if (fmt === 'wav') {
      // v3.1 — önce akış tabanlı (Worker'da, WebCodecs ile parça parça çöz → diske yaz). Önceki yol tüm
      // sesi tek seferde PCM'e açıyordu (1 saat ≈ 1,2 GB RAM, ana iş parçacığında).
      try {
        await runStreamAudioWorker({ blob: inputBlob, format: 'wav', sessionId, outName, onProgress });
        return outName;
      } catch (e) {
        if (e && /Disk alanı/.test(String(e.message))) throw e;
      }
      const demuxed = await extractCompressedAudioFast(inputBlob, srcExt);
      const audioOnlyBlob = demuxed
        ? new Blob([demuxed.bytes], { type: demuxed.ext === 'ogg' ? 'audio/ogg' : 'audio/aac' })
        : inputBlob;
      const ab = await decodeToAudioBuffer(audioOnlyBlob);
      return encodeAudioBufferToWavOpfs(ab, sessionId, outName, onProgress);
    }

    // 2. MP3 (Turbo 2-stage: Pure-JS Audio Demux -> Dedicated Worker FFmpeg `-vn -sn -dn -acodec libmp3lame -q:a 4` / fast CBR)
    if (fmt === 'mp3') {
      if (onProgress) onProgress(0.05);
      const demuxed = await extractCompressedAudioFast(inputBlob, srcExt);

      // Instant lossless shortcut if video already carried an MP3 stream and user didn't force 128k downconvert!
      if (demuxed && demuxed.ext === 'mp3' && rawFmt !== 'mp3-128') {
        await MV.opfs.writeBytes(sessionId, outName, demuxed.bytes);
        if (onProgress) onProgress(1);
        return outName;
      }

      const effectiveExt = demuxed ? demuxed.ext : (srcExt || 'mp4');
      /* v2.6.3 — HAM ADTS (`.aac`) libmp3lame'e doğrudan verilince ffmpeg "Invalid data found when
       * processing input" ya da çöp çıktı üretiyor; sonra AudioContext "Unable to decode audio data"
       * diyerek işi öldürüyordu (image-17). ADTS'i ffmpeg'in ADTS demuxer'ıyla açıkça besle, o da
       * olmazsa MediaBunny ile M4A'ya sar (her tarayıcının çözebildiği kap). */
      const isAdts = effectiveExt === 'aac';
      const canLibavDecode = !isAdts && !/webm|opus|ogg|vorbis/i.test(effectiveExt + ' ' + (demuxed ? '' : (inputBlob.type || '')));
      if (isAdts && demuxed && demuxed.bytes && demuxed.bytes.length > 1024) {
        try {
          const inAdts = 'in_audio.aac';
          const qualityArgs0 = isVbrMp3
            ? ['-q:a', String((target && target.q != null) ? target.q : 4)]
            : (target && target.bitrate ? ['-b:a', `${bitrateKbps}k`] : ['-q:a', '4']);
          const ok = await runFfmpegToOpfs({
            sessionId, outName,
            inputs: [{ name: inAdts, data: demuxed.bytes }],
            args: ['-f', 'aac', '-i', inAdts, '-vn', '-sn', '-dn', '-acodec', 'libmp3lame',
              '-compression_level', '7', ...qualityArgs0, 'out.mp3'],
            ffOut: 'out.mp3',
            minBytes: 2049,
            onProgress: onProgress ? (p) => onProgress(0.1 + p * 0.9) : null
          });
          if (ok) return outName;
        } catch {}
        /* ADTS yolu olmadı: MediaBunny ile M4A'ya sar, sonra normal dönüştür. */
        const rewrapped = await remuxToM4a(inputBlob, demuxed);
        if (rewrapped) {
          return convertMediaToOpfsInner(Object.assign({}, _selfOpts, { inputBlob: rewrapped, srcExt: 'm4a' }));
        }
      }

      if (canLibavDecode) {
        try {
          const inName = 'in_audio.' + effectiveExt;
          const inpObj = demuxed
            ? { name: inName, data: demuxed.bytes }
            : { name: inName, blob: inputBlob };
          const threads = getOptimalThreads();
          const qualityArgs = isVbrMp3
            ? ['-q:a', String((target && target.q != null) ? target.q : 4)]
            : (target && target.bitrate ? ['-b:a', `${bitrateKbps}k`] : ['-q:a', '4']);
          const ffArgs = [
            '-threads', String(threads),
            '-i', inName,
            '-vn', '-sn', '-dn',
            '-acodec', 'libmp3lame',
            '-compression_level', '7',
            ...qualityArgs,
            'out.mp3'
          ];
          const ok = await runFfmpegToOpfs({
            sessionId, outName,
            inputs: [inpObj],
            args: ffArgs,
            ffOut: 'out.mp3',
            minBytes: 1,
            onProgress: onProgress ? (p) => onProgress(0.1 + p * 0.9) : null
          });
          if (!ok) throw new Error('FFmpeg MP3 çıktısı boş');
          return outName;
        } catch (ffErr) {
          // If input was invalid/corrupted container header, fail fast with clear diagnostic unless AudioContext can decode it
          if (/hata yanıtı|eksik|boş/i.test(String(ffErr && ffErr.message))) throw ffErr;
        }
      }

      // Fallback for Opus / Vorbis / WebM audio: decode ONLY the tiny demuxed `.ogg` via native C++ AudioContext + lamejs
      const audioBlobForDecode = demuxed
        ? new Blob([demuxed.bytes], { type: demuxed.ext === 'ogg' ? 'audio/ogg' : 'audio/aac' })
        : inputBlob;
      let ab;
      try {
        ab = await decodeToAudioBuffer(audioBlobForDecode);
      } catch (decErr) {
        /* v2.6.3 — "Unable to decode audio data" tek başına hiçbir şey söylemiyordu. Hangi biçim,
         * kaç bayt, hangi yol denendi → teşhis edilebilir hata. */
        const size = audioBlobForDecode && audioBlobForDecode.size;
        throw new Error(
          'Ses çözülemedi (' + (demuxed ? demuxed.ext : (srcExt || 'bilinmeyen')) + ', ' +
          (size ? Math.round(size / 1024) + ' KB' : 'boyut yok') + '): ' +
          ((decErr && decErr.message) || decErr) + ' — bu biçim tarayıcıda çözülemiyor; ' +
          'M4A veya WAV çıktısı deneyin.'
        );
      }
      return encodeAudioBufferToMp3Opfs(ab, bitrateKbps, sessionId, outName, onProgress);
    }

    // 3. M4A / AAC / OPUS / OGG / MKV / WebM / MP4 via Mediabunny StreamTarget -> OPFS
    const MB = getMediabunny();
    if (MB) {
      let writable = null;
      let mbInput = null;
      try {
        const isAudioOnly = ['m4a', 'aac', 'opus', 'ogg'].includes(fmt);
        writable = await MV.opfs.createSafeWritable(sessionId, outName);
        mbInput = new MB.Input({ source: new MB.BlobSource(inputBlob), formats: MB.ALL_FORMATS });
        const output = new MB.Output({
          format: pickOutputFormat(MB, fmt),
          target: opfsStreamTarget(MB, writable)
        });
        const conv = await MB.Conversion.init({
          input: mbInput,
          output,
          video: isAudioOnly ? { discard: true } : {},
          audio: (fmt === 'opus' || fmt === 'ogg') ? { bitrate: 160000 } : {},
          showWarnings: false
        });
        if (!conv.utilizedTracks.length) throw new Error('Mediabunny uygun iz bulamadı');
        conv.onProgress = (p) => { if (onProgress) onProgress(p); };
        await conv.execute();
        return outName;
      } catch (mbErr) {
        try { if (writable) await (writable.abortFile ? writable.abortFile() : writable.abort()); } catch {}
        if (mbErr && mbErr.diskFull) throw mbErr; // disk doluysa yedek yollar da dolacak → hemen hata
      } finally {
        try { if (mbInput) mbInput.dispose(); } catch {}
      }
    }

    // 4. Pure-JS / libav.js WASM fallback for M4A / AAC / MKV / MP4
    if (fmt === 'aac') {
      const demuxed = await extractCompressedAudioFast(inputBlob, srcExt);
      if (demuxed && demuxed.ext === 'aac') {
        await MV.opfs.writeBytes(sessionId, outName, demuxed.bytes);
        return outName;
      }
    }

    const inName = 'in.' + (srcExt || 'mp4');
    if (fmt === 'm4a' || fmt === 'aac') {
      const ffOut = 'out.mp4';
      const ok = await runFfmpegToOpfs({
        sessionId, outName,
        inputs: [{ name: inName, blob: inputBlob }],
        args: ['-i', inName, '-vn', '-sn', '-dn', '-c:a', 'copy', '-f', 'mp4', ffOut],
        ffOut, minBytes: 1, onProgress
      });
      if (!ok) throw new Error('FFmpeg M4A çıktısı boş');
      return outName;
    }

    if (fmt === 'mkv' || fmt === 'mp4') {
      const ffOut = fmt === 'mkv' ? 'out.mkv' : 'out.mp4';
      const ok = await runFfmpegToOpfs({
        sessionId, outName,
        inputs: [{ name: inName, blob: inputBlob }],
        args: ['-i', inName, '-c', 'copy', ...(fmt === 'mkv' ? ['-f', 'matroska'] : []), ffOut],
        ffOut, minBytes: 1, onProgress
      });
      if (!ok) throw new Error('FFmpeg remux çıktısı boş');
      return outName;
    }

    await MV.opfs.writeBytes(sessionId, outName, new Uint8Array(await inputBlob.arrayBuffer()));
    return outName;
  }

  // ---- VTT <-> SRT Subtitle Converter (subsrt.bundle.js + clean pure-JS fallback) ----
  function convertSubtitleText(text, targetFmt) {
    const raw = String(text || '').replace(/^\uFEFF/, '');
    const fmt = (targetFmt || 'srt').toLowerCase();
    const isInputVtt = /^WEBVTT/i.test(raw.trim());

    if (fmt === 'vtt' && isInputVtt) return raw;
    if (fmt === 'srt' && !isInputVtt && /\d{2}:\d{2}:\d{2},\d{3}\s*-->/.test(raw)) return raw;

    const subsrtLib = root.subsrt || (typeof window !== 'undefined' && window.subsrt);
    if (subsrtLib && typeof subsrtLib.convert === 'function') {
      try {
        const res = subsrtLib.convert(raw, { format: fmt });
        if (res && res.trim()) return res;
      } catch {}
    }

    if (fmt === 'srt') {
      const body = raw
        .replace(/^WEBVTT[^\n]*\n+/i, '')
        .replace(/^(NOTE|STYLE|REGION)[\s\S]*?\n\n/gm, '')
        .trim();
      const blocks = body.split(/\r?\n\r?\n+/).filter(Boolean);
      const out = [];
      let idx = 1;
      for (const blk of blocks) {
        const lines = blk.split(/\r?\n/).filter((l) => l.trim() !== '');
        const tLineIdx = lines.findIndex((l) => l.includes('-->'));
        if (tLineIdx === -1) continue;
        const timing = lines[tLineIdx]
          .replace(/(^|\s)(\d{2}:\d{2}\.\d{3})/g, '$100:$2')
          .replace(/(\d{2}:\d{2}:\d{2})\.(\d{3})/g, '$1,$2')
          .replace(/\s+(align|position|line|size):[^\s]+/g, '');
        const textLines = lines.slice(tLineIdx + 1).map((l) => l.replace(/<[^>]+>/g, '')).join('\n');
        if (!textLines.trim()) continue;
        out.push(`${idx++}\n${timing}\n${textLines}`);
      }
      return out.join('\n\n') + '\n';
    } else {
      const srtBody = raw
        .replace(/\r\n/g, '\n')
        .replace(/^\d+\n(?=\d{2}:\d{2}:\d{2},\d{3})/gm, '')
        .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
      return 'WEBVTT\n\n' + srtBody.trim() + '\n';
    }
  }

  MV.muxWorker = {
    available,
    ensureLibAV,
    runFfmpeg,
    runFfmpegToOpfs,
    run,
    muxStreamsToOpfs,
    convertMediaToOpfs,
    convertFallbacks,
    convertSubtitleText,
    demuxMp4AudioPureJs,
    extractCompressedAudioFast,
    validateContainerBytes
  };
})(typeof self !== 'undefined' ? self : this);
