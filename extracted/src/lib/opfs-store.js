/* opfs-store.js — Origin Private File System session manager.
 * All large transfers stream through OPFS disk cache; nothing large is buffered in RAM.
 * Includes VictorLoad-style Web Lock liveness protection ('mv-session-<id>') so active
 * downloads are never deleted by background orphan cleanup. */
(function (root) {
  const MV = (root.MV = root.MV || {});
  const ROOT_DIR = 'mediavault';
  const LOCK_PREFIX = 'mv-session-';

  async function rootDir() {
    if (typeof navigator === 'undefined' || !navigator.storage || !navigator.storage.getDirectory) {
      throw new Error('OPFS bu çalışma bağlamında kullanılamıyor');
    }
    return navigator.storage.getDirectory();
  }

  async function mkdirp(handle, parts) {
    let h = handle;
    for (const p of parts) h = await h.getDirectoryHandle(p, { create: true });
    return h;
  }

  async function sessionDir(sessionId) {
    const r = await rootDir();
    return mkdirp(r, [ROOT_DIR, String(sessionId)]);
  }

  /** Hold an exclusive Web Lock while a session is active so orphan cleanup never touches it. */
  function holdSessionLock(sessionId) {
    let releaseFn = () => {};
    if (typeof navigator !== 'undefined' && navigator.locks && navigator.locks.request) {
      const held = new Promise((resolve) => { releaseFn = resolve; });
      navigator.locks.request(LOCK_PREFIX + String(sessionId), () => held).catch(() => {});
    }
    return () => { try { releaseFn(); } catch {} };
  }

  async function writeBytes(sessionId, name, data) {
    const dir = await sessionDir(sessionId);
    const f = await dir.getFileHandle(name, { create: true });
    const w = await f.createWritable({ keepExistingData: false });
    await w.write(data);
    await w.close();
  }

  /** Native FileSystemWritableFileStream for Mediabunny StreamTarget or ReadableStream.pipeTo(). */
  async function createWritableStream(sessionId, name) {
    const dir = await sessionDir(sessionId);
    const f = await dir.getFileHandle(name, { create: true });
    return f.createWritable({ keepExistingData: false });
  }

  /** v3.1 — OPFS dosya tutamacı (FFmpeg Worker'ı çıktıyı doğrudan buraya yazar; RAM'de birikmez). */
  async function fileHandle(sessionId, name, opts = {}) {
    const dir = await sessionDir(sessionId);
    return dir.getFileHandle(name, { create: Boolean(opts.create) });
  }

  /** v3.1 — Disk dolu / yazma hatası tek tip, anlaşılır hataya çevrilir (diskFull=true). */
  function friendlyWriteError(e) {
    const msg = String((e && e.message) || e || '');
    if ((e && e.name === 'QuotaExceededError') || /quota|no space|disk full/i.test(msg)) {
      const err = new Error('Disk alanı yetersiz: tarayıcı depolama kotası doldu. Eski/yarım indirmeleri temizleyip (Ayarlar → Önbelleği temizle) tekrar deneyin.');
      err.diskFull = true;
      return err;
    }
    return e instanceof Error ? e : new Error(msg || 'Diske yazılamadı');
  }

  /** v3.1 — Mediabunny StreamTarget için güvenli yazıcı: ilk yazma hatasında HEMEN hata verir
   * (önce kota dolunca iş sonsuza dek asılı kalabiliyordu). `abortFile()` yarım dosyayı atar. */
  async function createSafeWritable(sessionId, name) {
    const w = await createWritableStream(sessionId, name);
    let failed = null;
    let done = false;
    const ws = new WritableStream({
      async write(chunk) {
        if (failed) throw failed;
        try { await w.write(chunk); } catch (e) { failed = friendlyWriteError(e); throw failed; }
      },
      async close() {
        if (failed) throw failed;
        try { await w.close(); done = true; } catch (e) { failed = friendlyWriteError(e); throw failed; }
      },
      async abort() { if (!done) { done = true; try { await w.abort(); } catch {} } }
    });
    ws.abortFile = async () => { if (!done) { done = true; try { await w.abort(); } catch {} } };
    return ws;
  }

  /** Sequential append/stream writer: streams chunks straight to OPFS disk without RAM buildup. */
  async function createAppendWriter(sessionId, name, opts = {}) {
    const append = Boolean(opts && opts.append);
    const dir = await sessionDir(sessionId);
    const f = await dir.getFileHandle(name, { create: true });
    let size = 0;
    if (append) {
      try { size = (await f.getFile()).size; } catch { size = 0; }
    }
    const w = await f.createWritable({ keepExistingData: append });
    if (append && size > 0 && typeof w.seek === 'function') {
      await w.seek(size);
    }
    let closed = false;
    return {
      async write(chunk) {
        if (closed || !chunk) return;
        const len = chunk.byteLength != null ? chunk.byteLength : (chunk.size != null ? chunk.size : chunk.length || 0);
        if (!len) return;
        await w.write(chunk);
        size += len;
      },
      /** v3.1 — konuma yazma (paralel Range parçaları kendi yerlerine yazılır, RAM'de birikmez). */
      async writeAt(pos, chunk) {
        if (closed || !chunk) return;
        const len = chunk.byteLength != null ? chunk.byteLength : (chunk.size != null ? chunk.size : chunk.length || 0);
        if (!len) return;
        await w.write({ type: 'write', position: pos, data: chunk });
        if (pos + len > size) size = pos + len;
      },
      async seek(pos) {
        if (typeof w.seek === 'function') await w.seek(pos);
      },
      async truncate(n) {
        await w.truncate(n);
        size = n;
      },
      async close() {
        if (closed) return;
        closed = true;
        await w.close();
      },
      async abort() {
        if (closed) return;
        closed = true;
        try { await w.abort(); } catch {}
      },
      get size() { return size; },
      raw: w
    };
  }

  /** Returns a lazy disk-backed File (Blob subclass) — does NOT copy bytes into RAM! */
  async function readBlob(sessionId, name) {
    const dir = await sessionDir(sessionId);
    const f = await dir.getFileHandle(name);
    return f.getFile();
  }

  async function readBytes(sessionId, name) {
    const b = await readBlob(sessionId, name);
    return new Uint8Array(await b.arrayBuffer());
  }

  async function fileExists(sessionId, name) {
    try {
      const dir = await sessionDir(sessionId);
      await dir.getFileHandle(name);
      return true;
    } catch {
      return false;
    }
  }

  async function deleteFile(sessionId, name) {
    try {
      const dir = await sessionDir(sessionId);
      await dir.removeEntry(name);
    } catch {}
  }

  async function deleteSession(sessionId) {
    try {
      const r = await rootDir();
      const d = await r.getDirectoryHandle(ROOT_DIR);
      await d.removeEntry(String(sessionId), { recursive: true });
    } catch {}
  }

  /** Safely deletes only sessions that are NOT in sessionIdsAlive AND NOT holding a Web Lock. */
  async function cleanupOrphans(sessionIdsAlive) {
    try {
      const r = await rootDir();
      const d = await r.getDirectoryHandle(ROOT_DIR);
      const alive = new Set((sessionIdsAlive || []).map(String));
      if (typeof navigator !== 'undefined' && navigator.locks && navigator.locks.query) {
        try {
          const q = await navigator.locks.query();
          for (const l of [].concat(q.held || [], q.pending || [])) {
            if (l && l.name && l.name.startsWith(LOCK_PREFIX)) {
              alive.add(l.name.slice(LOCK_PREFIX.length));
            }
          }
        } catch {}
      }
      for await (const [name] of d.entries()) {
        if (!alive.has(name)) {
          try { await d.removeEntry(name, { recursive: true }); } catch {}
        }
      }
    } catch {}
  }

  async function lockedCleanup(sessionId, alive) {
    if (sessionId != null) await deleteSession(sessionId);
    if (typeof navigator !== 'undefined' && navigator.locks && navigator.locks.request) {
      await new Promise((res) => navigator.locks.request('mv-cleanup', () => cleanupOrphans(alive)).then(res, res));
    } else {
      await cleanupOrphans(alive);
    }
  }

  async function getStats() {
    try {
      const r = await rootDir();
      let d;
      try { d = await r.getDirectoryHandle(ROOT_DIR); } catch { return { sessions: 0, files: 0, bytes: 0 }; }
      let sessions = 0;
      let files = 0;
      let bytes = 0;
      for await (const [, entry] of d.entries()) {
        if (entry.kind === 'directory') {
          sessions++;
          for await (const [, sub] of entry.entries()) {
            if (sub.kind === 'file') {
              files++;
              try { bytes += (await sub.getFile()).size; } catch {}
            }
          }
        } else if (entry.kind === 'file') {
          files++;
          try { bytes += (await entry.getFile()).size; } catch {}
        }
      }
      return { sessions, files, bytes };
    } catch {
      return { sessions: 0, files: 0, bytes: 0 };
    }
  }

  async function clearCache(activeSessionIds = []) {
    await cleanupOrphans(activeSessionIds);
    return getStats();
  }

  MV.opfs = {
    root: rootDir,
    sessionDir,
    holdSessionLock,
    writeBytes,
    createWritableStream,
    createAppendWriter,
    createSafeWritable,
    fileHandle,
    friendlyWriteError,
    readBlob,
    readBytes,
    fileExists,
    deleteFile,
    deleteSession,
    cleanupOrphans,
    lockedCleanup,
    getStats,
    clearCache
  };
})(typeof self !== 'undefined' ? self : this);
