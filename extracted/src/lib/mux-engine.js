/* mux-engine.js — MPEG-TS -> fMP4 streaming transmuxer + format conversion planner.
 * Uses mux.js (vendor/mux-mp4.min.js) + mp4-flat.js + OPFS segment-by-segment streaming. */
(function (root) {
  const MV = (root.MV = root.MV || {});

  class MemSink {
    constructor() { this.chunks = []; this.size = 0; }
    async write(c) {
      const u = c instanceof Uint8Array ? c : new Uint8Array(c);
      this.chunks.push(u);
      this.size += u.byteLength;
    }
    async close() {}
    get buffer() {
      const out = new Uint8Array(this.size);
      let o = 0;
      for (const c of this.chunks) { out.set(c, o); o += c.byteLength; }
      return out;
    }
  }

  function isAudioOnlyFormat(container) {
    return ['mp3', 'mp3-vbr', 'mp3-320', 'mp3-192', 'mp3-128', 'm4a', 'aac', 'opus', 'ogg', 'wav'].includes(String(container || '').toLowerCase());
  }

  function normalizeTargetExt(container) {
    const c = String(container || 'mp4').toLowerCase();
    if (c === 'mp3-128' || c === 'mp3-192' || c === 'mp3-320' || c === 'mp3-vbr') return 'mp3';
    return c;
  }

  function plan(media, target) {
    const raw = (target && target.container) || media.container || 'mp4';
    const container = normalizeTargetExt(raw);
    const audioOnly = isAudioOnlyFormat(raw);
    const isTs = media.isTs === true;
    const separateTracks = Boolean((media.videoInit && media.audioInit) || (media.audioTracks && media.videoTracks));
    let engine = 'copy';
    if (container === 'mkv' || container === 'webm') engine = 'mediabunny';
    if (audioOnly) engine = 'convert';
    return { container, raw, audioOnly, engine, transmuxTs: isTs, separateTracks };
  }

  /** Detect format of first segment bytes: 'fmp4' | 'ts' | 'adts' | 'webm' | 'raw' */
  function sniffSegmentFormat(bytes) {
    if (!bytes || bytes.byteLength < 8) return 'raw';
    // MPEG-TS sync byte 0x47 every 188 bytes (optionally preceded by ID3 tag)
    let off = 0;
    if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33 && bytes.byteLength >= 10) {
      const id3Size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
      off = 10 + id3Size;
    }
    if (off < bytes.byteLength && bytes[off] === 0x47 && (off + 188 >= bytes.byteLength || bytes[off + 188] === 0x47)) {
      return 'ts';
    }
    if (off + 1 < bytes.byteLength && bytes[off] === 0xff && (bytes[off + 1] & 0xf0) === 0xf0) {
      return 'adts';
    }
    const box = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (['ftyp', 'styp', 'moof', 'moov', 'sidx', 'emsg'].includes(box)) {
      return 'fmp4';
    }
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
      return 'webm';
    }
    return 'raw';
  }

  function getTransmuxer() {
    const muxjs = root.muxjs || (typeof window !== 'undefined' && window.muxjs);
    return (muxjs && ((muxjs.mp4 && muxjs.mp4.Transmuxer) || muxjs.Transmuxer)) || null;
  }

  /** Transmux an array of TS Uint8Arrays into fMP4 init + segments. */
  async function transmuxTs(tsBuffers, onProgress) {
    const Transmuxer = getTransmuxer();
    if (!Transmuxer) {
      throw new Error('mux.js (vendor/mux-mp4.min.js) yüklenemedi');
    }
    const video = { init: null, segments: [] };
    const audio = { init: null, segments: [] };
    const combined = { init: null, segments: [] };

    const tm = new Transmuxer({ keepOriginalTimestamps: false, remux: false });
    tm.on('data', (data) => {
      const bucket = data.type === 'audio' ? audio : (data.type === 'video' ? video : combined);
      if (data.initSegment && data.initSegment.byteLength && !bucket.init) {
        bucket.init = new Uint8Array(data.initSegment);
      }
      if (data.data && data.data.byteLength) {
        bucket.segments.push({ buf: new Uint8Array(data.data), id: bucket.segments.length });
      }
    });

    const total = tsBuffers.length || 1;
    for (let i = 0; i < tsBuffers.length; i++) {
      tm.push(tsBuffers[i]);
      tm.flush();
      if (onProgress) onProgress((i + 1) / total);
    }
    return { video, audio, combined };
  }

  /**
   * RAM-safe OPFS TS transmuxer: reads one TS segment at a time from OPFS, transmuxes to fMP4
   * fragments stored in OPFS (vfrag_<i>.bin / afrag_<i>.bin), then flattens into progressive MP4/M4A!
   */
  async function transmuxTsOpfsToTrackFiles(sessionId, segFiles, prefix, onProgress) {
    const Transmuxer = getTransmuxer();
    if (!Transmuxer) {
      throw new Error('mux.js (vendor/mux-mp4.min.js) yüklenemedi');
    }
    let vInit = null;
    let aInit = null;
    const vFrags = [];
    const aFrags = [];
    const pendingWrites = [];

    const tm = new Transmuxer({ keepOriginalTimestamps: false, remux: false });
    tm.on('data', (data) => {
      const isAud = data.type === 'audio';
      if (data.initSegment && data.initSegment.byteLength) {
        if (isAud && !aInit) aInit = new Uint8Array(data.initSegment);
        else if (!isAud && !vInit) vInit = new Uint8Array(data.initSegment);
      }
      if (data.data && data.data.byteLength) {
        const copy = new Uint8Array(data.data);
        if (isAud) {
          const id = aFrags.length;
          const name = `${prefix}_af_${id}.bin`;
          aFrags.push({ id, name });
          pendingWrites.push(MV.opfs.writeBytes(sessionId, name, copy));
        } else {
          const id = vFrags.length;
          const name = `${prefix}_vf_${id}.bin`;
          vFrags.push({ id, name });
          pendingWrites.push(MV.opfs.writeBytes(sessionId, name, copy));
        }
      }
    });

    const total = segFiles.length || 1;
    for (let i = 0; i < segFiles.length; i++) {
      const bytes = await MV.opfs.readBytes(sessionId, segFiles[i].name);
      tm.push(bytes);
      tm.flush();
      if (pendingWrites.length >= 8) {
        await Promise.all(pendingWrites.splice(0, pendingWrites.length));
      }
      if (onProgress) onProgress((i + 1) / total);
    }
    if (pendingWrites.length) await Promise.all(pendingWrites);

    let videoTrackFile = null;
    let audioTrackFile = null;
    if (vInit && vFrags.length) {
      videoTrackFile = `${prefix}_video.mp4`;
      const vSink = await MV.opfs.createAppendWriter(sessionId, videoTrackFile, { append: false });
      await flattenOpfsTrack(sessionId, vInit, vFrags, vSink);
    }
    if (aInit && aFrags.length) {
      audioTrackFile = `${prefix}_audio.m4a`;
      const aSink = await MV.opfs.createAppendWriter(sessionId, audioTrackFile, { append: false });
      await flattenOpfsTrack(sessionId, aInit, aFrags, aSink);
    }
    // Clean intermediate fMP4 fragment files immediately
    for (const f of vFrags) await MV.opfs.deleteFile(sessionId, f.name);
    for (const f of aFrags) await MV.opfs.deleteFile(sessionId, f.name);

    return { videoTrackFile, audioTrackFile };
  }

  /** Concatenate raw segment files (e.g. ADTS .aac or raw MPEG-TS) sequentially into a single OPFS file. */
  async function concatOpfsSegments(sessionId, initBytes, segFiles, outName) {
    const writer = await MV.opfs.createAppendWriter(sessionId, outName, { append: false });
    if (initBytes && initBytes.byteLength) await writer.write(initBytes);
    for (const f of segFiles) {
      const chunk = await MV.opfs.readBytes(sessionId, f.name);
      await writer.write(chunk);
    }
    await writer.close();
    return outName;
  }

  async function flattenTrack(initBuf, segIterFactory, sink) {
    return MV.mp4Flat.flatten(initBuf, segIterFactory, sink);
  }

  async function flattenOpfsTrack(sessionId, initBuf, segFiles, sink) {
    const iterFactory = () => {
      let i = 0;
      return {
        next: async () => {
          if (i >= segFiles.length) return { done: true };
          const f = segFiles[i++];
          return { done: false, value: { id: f.id, buf: await MV.opfs.readBytes(sessionId, f.name) } };
        }
      };
    };
    return MV.mp4Flat.flatten(initBuf, iterFactory, sink);
  }

  MV.muxEngine = {
    MemSink,
    isAudioOnlyFormat,
    normalizeTargetExt,
    plan,
    sniffSegmentFormat,
    transmuxTs,
    transmuxTsOpfsToTrackFiles,
    concatOpfsSegments,
    flattenTrack,
    flattenOpfsTrack
  };
})(typeof self !== 'undefined' ? self : this);
