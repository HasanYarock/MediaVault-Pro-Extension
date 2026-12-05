/* segment-worker.js — Parallel HLS/DASH segment downloader + RFC 8216 AES-128 decryptor.
 * Streams every segment into its own OPFS file (seg_<id>.bin) so RAM stays flat (< 1 segment). */
importScripts('../lib/opfs-store.js', '../lib/retry.js');

const keyCache = new Map();
let activeAbort = null;

function hexToBytes16(hex) {
  const clean = String(hex || '').replace(/^0x/i, '').replace(/[^0-9a-f]/gi, '').padStart(32, '0').slice(-32);
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function seqToIvBytes(seq) {
  const out = new Uint8Array(16);
  const dv = new DataView(out.buffer);
  dv.setUint32(8, Math.floor(seq / 0x100000000) >>> 0, false);
  dv.setUint32(12, seq >>> 0, false);
  return out;
}

async function fetchKey(url, signal) {
  if (keyCache.has(url)) return keyCache.get(url);
  const p = (async () => {
    const { res, ok, status } = await MV.fetchWithRetry(url, { credentials: 'include' }, { attempts: 5, signal });
    if (!ok) throw new Error('HLS AES-128 anahtarı indirilemedi: HTTP ' + status);
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength !== 16) throw new Error('Geçersiz AES-128 anahtar uzunluğu: ' + buf.byteLength);
    return buf;
  })();
  keyCache.set(url, p);
  try {
    return await p;
  } catch (e) {
    keyCache.delete(url);
    throw e;
  }
}

async function decryptAes128(data, keyBytes, ivBytes) {
  const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
  const dec = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivBytes }, cryptoKey, data);
  return new Uint8Array(dec);
}

async function downloadOne(item, sessionId, prefix, signal) {
  const name = `${prefix || 'seg'}_${String(item.id).padStart(6, '0')}.bin`;
  const headers = {};
  if (item.range) headers.Range = item.range;

  const writer = await MV.opfs.createAppendWriter(sessionId, name, { append: false });
  let bytes = 0;
  try {
    bytes = await MV.streamingDownload(item.url, writer, {
      fetchOpts: { headers, credentials: item.credentials || 'omit' },
      attempts: 6,
      baseMs: 750,
      maxMs: 15000,
      parallel: false, // segmentler zaten eşzamanlı iniyor; iç içe bağlantı çoğaltma yok
      signal
    });
    await writer.close();
  } catch (err) {
    await writer.abort();
    throw err;
  }

  if (item.key && item.key.uri) {
    const keyBytes = await fetchKey(item.key.uri, signal);
    const ivBytes = item.key.iv ? hexToBytes16(item.key.iv) : seqToIvBytes(item.sequence != null ? item.sequence : item.id);
    const enc = await MV.opfs.readBytes(sessionId, name);
    const dec = await decryptAes128(enc, keyBytes, ivBytes);
    await MV.opfs.writeBytes(sessionId, name, dec);
    bytes = dec.byteLength;
  }
  return { id: item.id, name, bytes };
}

self.onmessage = async (e) => {
  const msg = e.data || {};
  if (msg.type === 'cancel') {
    if (activeAbort) activeAbort.abort();
    return;
  }
  if (msg.type === 'download') {
    const { sessionId, items, prefix = 'seg', concurrency = 6 } = msg;
    activeAbort = new AbortController();
    const signal = activeAbort.signal;
    const total = items.length;
    let done = 0;
    let totalBytes = 0;
    const files = [];
    const errors = [];
    let cursor = 0;

    async function worker() {
      while (cursor < total && !signal.aborted) {
        const item = items[cursor++];
        try {
          const entry = await downloadOne(item, sessionId, prefix, signal);
          files.push(entry);
          totalBytes += entry.bytes || 0;
        } catch (err) {
          if (signal.aborted) return;
          errors.push({ id: item.id, error: String((err && err.message) || err) });
        } finally {
          done++;
          self.postMessage({ type: 'progress', done, total, bytes: totalBytes });
        }
      }
    }

    const workers = [];
    for (let i = 0; i < Math.min(Math.max(1, concurrency), Math.max(1, total)); i++) {
      workers.push(worker());
    }
    await Promise.all(workers);

    if (signal.aborted) {
      self.postMessage({ type: 'cancelled', sessionId });
      return;
    }

    // Critical: sort strictly by segment id so parallel completion order never scrambles media!
    files.sort((a, b) => a.id - b.id);
    if (!files.length && errors.length) {
      self.postMessage({ type: 'fatal', error: errors[0].error });
      return;
    }
    self.postMessage({ type: 'done', sessionId, files, errors, totalBytes });
  }
};
