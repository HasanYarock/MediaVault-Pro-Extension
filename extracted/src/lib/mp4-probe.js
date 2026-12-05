/* mp4-probe.js — Minimal MP4/ISOBMFF track inspector.
 *
 * Used by the v5.2 Instagram/Facebook engine to answer ONE question with bytes instead of
 * assumptions: does this downloaded/offered file actually contain an audio track?
 *
 * Facebook frequently exposes a progressive `playable_url`/`browser_native_hd_url` that is
 * VIDEO-ONLY for Reels, while the sound lives in a separate `dash_audio_aac_*` representation.
 * Guessing from the URL alone produced "single file captured, but no sound"; reading the `moov`
 * box handler types is deterministic (works for faststart files and for non-faststart files when
 * the whole header window is available).
 */
(function (root) {
  const MV = (root.MV = root.MV || {});

  function u8Of(input) {
    if (!input) return null;
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (input.buffer instanceof ArrayBuffer) return new Uint8Array(input.buffer, input.byteOffset || 0, input.byteLength);
    return null;
  }

  /** Iterate ISOBMFF boxes inside [start, end). Stops on malformed/oversized data. */
  function* boxes(view, start, end) {
    let pos = start;
    let guard = 0;
    while (pos + 8 <= end && guard++ < 512) {
      let size = view.getUint32(pos);
      const type = String.fromCharCode(view.getUint8(pos + 4), view.getUint8(pos + 5), view.getUint8(pos + 6), view.getUint8(pos + 7));
      let header = 8;
      if (size === 1) {
        if (pos + 16 > end) return;
        const hi = view.getUint32(pos + 8);
        const lo = view.getUint32(pos + 12);
        size = hi * 4294967296 + lo;
        header = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < header || pos + size > end + 8) {
        // Truncated tail (partial download window) — still yield what we can parse so far.
        if (pos + header > end) return;
      }
      yield { type, start: pos + header, end: Math.min(pos + size, end), truncated: pos + size > end };
      if (size <= 0) return;
      pos += size;
    }
  }

  function findBox(view, start, end, want, depthGuard) {
    for (const b of boxes(view, start, end)) {
      if (b.type === want) return b;
    }
    return null;
  }

  /**
   * @returns {{ hasAudio: boolean, hasVideo: boolean, complete: boolean, handlers: string[] }}
   */
  function scanMp4Tracks(input) {
    const bytes = u8Of(input);
    const result = { hasAudio: false, hasVideo: false, complete: false, handlers: [] };
    if (!bytes || bytes.byteLength < 16) return result;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let moov = null;
    let sawMoov = false;
    for (const b of boxes(view, 0, bytes.byteLength)) {
      if (b.type === 'moov') { moov = b; sawMoov = true; break; }
    }
    if (!moov) {
      // Maybe the buffer is a tail window (moov at end) — search for the literal box name.
      const key = 'moov';
      for (let i = 4; i + 4 <= bytes.byteLength; i++) {
        if (bytes[i] === 0x6d && bytes[i + 1] === 0x6f && bytes[i + 2] === 0x6f && bytes[i + 3] === 0x76) {
          const start = i - 4;
          const size = (bytes[start] << 24) | (bytes[start + 1] << 16) | (bytes[start + 2] << 8) | bytes[start + 3];
          if (size > 8 && start + size <= bytes.byteLength + 8) {
            moov = { type: key, start: start + 8, end: Math.min(bytes.byteLength, start + size) };
            sawMoov = true;
            break;
          }
        }
      }
    }
    if (!moov) return result;
    result.complete = !moov.truncated;
    const traks = [];
    for (const b of boxes(view, moov.start, moov.end)) {
      if (b.type === 'trak') traks.push(b);
    }
    for (const trak of traks) {
      const mdia = findBox(view, trak.start, trak.end, 'mdia');
      if (!mdia) continue;
      const hdlr = findBox(view, mdia.start, mdia.end, 'hdlr');
      if (!hdlr || hdlr.start + 12 > hdlr.end) continue;
      const raw = String.fromCharCode(
        view.getUint8(hdlr.start + 8), view.getUint8(hdlr.start + 9),
        view.getUint8(hdlr.start + 10), view.getUint8(hdlr.start + 11)
      );
      const handler = raw.replace(/[^a-z]/gi, '').toLowerCase();
      if (!handler) continue;
      result.handlers.push(handler);
      if (handler === 'soun') result.hasAudio = true;
      if (handler === 'vide') result.hasVideo = true;
    }
    return result;
  }

  MV.mp4Probe = { scanMp4Tracks };
})(typeof self !== 'undefined' ? self : this);
