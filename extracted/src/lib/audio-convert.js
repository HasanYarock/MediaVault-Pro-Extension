/* audio-convert.js — High-level audio extraction & conversion orchestrator.
 * Supports one-click MP3 (320/128 kbps), M4A/AAC (lossless copy or encode), OPUS/OGG, and WAV,
 * streaming directly into OPFS via MV.muxWorker (Mediabunny + libav.js WASM + WebAudio + lamejs). */
(function (root) {
  const MV = (root.MV = root.MV || {});

  async function convertToOpfs({ sessionId, inputBlob, srcExt, target, outName, onProgress }) {
    const raw = ((target && target.container) || 'mp3').toLowerCase();
    const ext = (raw === 'mp3-128' || raw === 'mp3-192' || raw === 'mp3-320' || raw === 'mp3-vbr') ? 'mp3' : raw;
    const realOut = outName || ('audio.' + ext);
    const nextTarget = Object.assign({}, target, { container: raw });
    if (raw === 'mp3-128') nextTarget.bitrate = 128;
    else if (raw === 'mp3-192') nextTarget.bitrate = 192;
    else if (raw === 'mp3-320') nextTarget.bitrate = 320;
    else if (raw === 'mp3-vbr') nextTarget.vbr = true;
    await MV.muxWorker.convertMediaToOpfs({
      sessionId,
      inputBlob,
      srcExt: srcExt || 'mp4',
      target: nextTarget,
      outName: realOut,
      onProgress
    });
    return { ok: true, container: ext, outName: realOut };
  }

  // In-memory Blob helper (used by unit tests or small files)
  async function convert(inputBlob, target, onProgress) {
    const sessionId = 'aud_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    try {
      const res = await convertToOpfs({ sessionId, inputBlob, srcExt: target && target.srcExt, target, onProgress });
      const blob = await MV.opfs.readBlob(sessionId, res.outName);
      const copy = new Blob([await blob.arrayBuffer()], { type: blob.type || 'application/octet-stream' });
      return { ok: true, container: res.container, blob: copy };
    } catch (e) {
      return { ok: false, reason: 'convert-error', message: String((e && e.message) || e) };
    } finally {
      try { await MV.opfs.deleteSession(sessionId); } catch {}
    }
  }

  MV.audioConvert = { convert, convertToOpfs };
})(typeof self !== 'undefined' ? self : this);
