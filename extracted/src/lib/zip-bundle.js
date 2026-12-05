/* zip-bundle.js — Streaming ZIP64 bundler for bulk images & multi-item downloads.
 * Uses vendor/client-zip.js (downloadZip) piped straight to OPFS so RAM stays flat. */
(function (root) {
  const MV = (root.MV = root.MV || {});

  function getDownloadZip() {
    const fn = root.downloadZip || (typeof window !== 'undefined' && window.downloadZip) || (typeof downloadZip !== 'undefined' ? downloadZip : null);
    if (!fn) throw new Error('client-zip.js (vendor/client-zip.js) yüklenemedi');
    return fn;
  }

  function extFromUrlOrMime(url, mime) {
    if (mime) {
      const m = mime.split(';')[0].trim().toLowerCase();
      const map = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif', 'video/mp4': 'mp4', 'audio/mpeg': 'mp3' };
      if (map[m]) return map[m];
    }
    try {
      const p = new URL(url).pathname.split('/').pop() || '';
      if (p.includes('.')) {
        const ext = p.split('.').pop().toLowerCase().replace(/[^a-z0-9]/g, '');
        if (ext && ext.length <= 5) return ext;
      }
    } catch {}
    return 'jpg';
  }

  function uniqueEntryName(rawName, usedSet) {
    let base = (MV.sanitize ? MV.sanitize(rawName, 120) : String(rawName || 'file').replace(/[\\/:*?"<>|]+/g, '_'));
    if (!base) base = 'file';
    if (!usedSet.has(base.toLowerCase())) {
      usedSet.add(base.toLowerCase());
      return base;
    }
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : '';
    let n = 2;
    while (usedSet.has(`${stem}_${n}${ext}`.toLowerCase())) n++;
    const finalName = `${stem}_${n}${ext}`;
    usedSet.add(finalName.toLowerCase());
    return finalName;
  }

  /** Create a streaming Response from [{ name, input }] entries using client-zip.js. */
  function createZipResponse(entries) {
    const dz = getDownloadZip();
    return dz(entries);
  }

  /**
   * Download a list of URLs [{ url, name }] into OPFS temp files and stream-pack them
   * into a single ZIP64 archive in OPFS (sessionId, outName).
   */
  async function bundleUrlsToOpfs({ sessionId, items, outName = 'images.zip', signal, onProgress }) {
    const dz = getDownloadZip();
    const total = (items || []).length;
    if (!total) throw new Error('ZIP için seçili görsel/dosya yok');

    const usedNames = new Set();
    const tempFiles = [];
    let done = 0;

    async function* entryGenerator() {
      for (let i = 0; i < items.length; i++) {
        if (signal && signal.aborted) throw new Error('Cancelled');
        const it = items[i];
        const url = typeof it === 'string' ? it : it.url;
        try {
          const { res, ok } = await MV.fetchWithRetry(url, { credentials: 'omit' }, { attempts: 4, signal });
          if (!ok) { done++; if (onProgress) onProgress(done, total); continue; }
          const ct = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
          const ext = extFromUrlOrMime(url, ct);
          const rawTitle = (it && it.name) || `image_${String(i + 1).padStart(3, '0')}.${ext}`;
          const entryName = uniqueEntryName(/\.\w+$/.test(rawTitle) ? rawTitle : `${rawTitle}.${ext}`, usedNames);

          // Stage each item to OPFS so large batches never sit in JS heap
          const tmpName = `zip_in_${i}.bin`;
          const writer = await MV.opfs.createAppendWriter(sessionId, tmpName, { append: false });
          if (res.body) {
            const reader = res.body.getReader();
            while (true) {
              const { done: rDone, value } = await reader.read();
              if (rDone) break;
              if (value) await writer.write(value);
            }
          } else {
            await writer.write(new Uint8Array(await res.arrayBuffer()));
          }
          await writer.close();
          tempFiles.push(tmpName);

          const fileBlob = await MV.opfs.readBlob(sessionId, tmpName);
          done++;
          if (onProgress) onProgress(done, total);
          yield { name: entryName, lastModified: new Date(), input: fileBlob };
        } catch (err) {
          if (signal && signal.aborted) throw err;
          done++;
          if (onProgress) onProgress(done, total);
        }
      }
    }

    const zipResponse = dz(entryGenerator());
    const writable = await MV.opfs.createWritableStream(sessionId, outName);
    try {
      await zipResponse.body.pipeTo(writable);
    } finally {
      for (const tf of tempFiles) {
        await MV.opfs.deleteFile(sessionId, tf);
      }
    }
    return outName;
  }

  MV.zipBundle = { createZipResponse, bundleUrlsToOpfs, uniqueEntryName };
})(typeof self !== 'undefined' ? self : this);
