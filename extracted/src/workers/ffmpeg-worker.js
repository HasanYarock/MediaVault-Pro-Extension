/* ffmpeg-worker.js — Dedicated Web Worker hosting libav.js (FFmpeg 7.1 WASM) off the Offscreen thread.
 *
 * v3.1 performans düzeni:
 *  - Her iş yine temiz bir Worker'da çalışır (aynı Worker'da 2. iş libav'da asılı kalıyor — doğrulandı).
 *    Ama WASM yalnız İLK işte çözülüp DERLENİR; derlenmiş WebAssembly.Module ana sayfaya geri gönderilir ve
 *    sonraki Worker'lara verilir → her işte base64+gzip çözme ve derleme maliyeti (CPU tepesi) yok.
 *  - Girdi: Blob/File (OPFS diski) referansla gelir; ana iş parçacığı dosyayı HİÇ kopyalamaz, baytlar yalnız
 *    bu Worker'da okunur. (Not: `mkreadaheadfile` bu derlemede noworker kipinde dosya sonunda asılı kalıyor —
 *    gerçek Chromium'da doğrulandı — o yüzden kullanılmıyor.)
 *  - Çıktı: OPFS dosya tutamacı gelirse `mkfsfhfile` ile FFmpeg doğrudan diske yazar — çıktı RAM'de
 *    birikmez. Olmazsa bayt olarak döner (eski sözleşme).
 *  - İlerleme mesajları ~250 ms'de bire seyreltilir. */
/* global importScripts, getWasm6571 */
(function () {
  self.window = self;

  function ensureHolder() {
    if (!self.LibAV_h264) {
      const url = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL)
        ? chrome.runtime.getURL('vendor/libav.js')
        : '../../vendor/libav.js';
      importScripts(url);
    }
    const holder = self.LibAV_h264;
    if (!holder || !holder.LibAV) throw new Error('libav.js WASM motoru Worker içinde yüklenemedi');
    return holder;
  }

  let compiled = null; // Promise<WebAssembly.Module>
  let fromCache = false;
  function compiledModule(given) {
    if (given && !compiled) { compiled = Promise.resolve(given); fromCache = true; }
    if (!compiled) {
      compiled = (async () => {
        if (typeof getWasm6571 !== 'function') return null;
        return WebAssembly.compile(await getWasm6571());
      })().catch(() => null);
    }
    return compiled;
  }

  async function newInstance() {
    const holder = ensureHolder();
    const mod = await compiledModule();
    const opts = { noworker: true };
    if (mod) {
      opts.wasmBinary = new Uint8Array(0); // derlenmiş modül var → base64+gzip çözme atlanır
      opts.instantiateWasm = (imports, done) => {
        WebAssembly.instantiate(mod, imports).then((inst) => done(inst));
        return {};
      };
    }
    return holder.LibAV(opts);
  }

  let queue = Promise.resolve();

  async function runOnce(msg, useReadahead) {
    const { id, inputs, args, outName, outHandle } = msg;
    const libav = await newInstance();
    const readaheads = [];
    let direct = false;
    let totalIn = 0;
    let lastPost = 0;
    const seen = new Map(); // readahead name -> furthest position
    const post = (p) => {
      const now = Date.now();
      if (now - lastPost < 250 && p < 1) return;
      lastPost = now;
      self.postMessage({ type: 'progress', id, progress: Math.min(1, Math.max(0, p)) });
    };
    try {
      for (const inp of (inputs || [])) {
        if (useReadahead && inp.blob && typeof libav.mkreadaheadfile === 'function') {
          libav.mkreadaheadfile(inp.name, inp.blob);
          readaheads.push(inp.name);
          totalIn += inp.blob.size || 0;
        } else {
          const bytes = inp.bytes
            ? (inp.bytes instanceof Uint8Array ? inp.bytes : new Uint8Array(inp.bytes))
            : new Uint8Array(await inp.blob.arrayBuffer());
          await libav.writeFile(inp.name, bytes);
        }
      }
      if (readaheads.length && totalIn > 0) {
        const prev = libav.onblockread;
        libav.onblockread = function (name, pos, len) {
          if (seen.has(name)) {
            seen.set(name, Math.max(seen.get(name), pos + len));
            let sum = 0;
            for (const v of seen.values()) sum += v;
            post(sum / totalIn);
          }
          return prev.apply(this, arguments);
        };
        for (const n of readaheads) seen.set(n, 0);
      }
      if (outHandle && typeof libav.mkfsfhfile === 'function') {
        try { const sh = await outHandle.createSyncAccessHandle(); sh.truncate(0); sh.close(); } catch {}
        await libav.mkfsfhfile(outName, outHandle);
        direct = true;
      }
      const code = await libav.ffmpeg(['-nostdin', '-y', '-hide_banner', '-nostats', '-loglevel', 'error', ...args]);
      if (code !== 0 && readaheads.length) throw new Error('FFmpeg (disk akışlı okuma) çıkış kodu ' + code);
      if (direct) {
        await libav.unlinkfsfhfile(outName);
        direct = false;
        const f = await outHandle.getFile();
        if (!f.size) throw new Error(`FFmpeg çıktı üretemedi (${outName}), çıkış kodu: ${code}`);
        post(1);
        self.postMessage({ type: 'done', id, direct: true, size: f.size, code });
        return;
      }
      let rawOut;
      try {
        rawOut = await libav.readFile(outName);
      } catch {
        throw new Error(`FFmpeg çıktı üretemedi (${outName}), çıkış kodu: ${code}`);
      }
      let outBytes = rawOut instanceof Uint8Array ? rawOut : new Uint8Array(rawOut);
      // Yalnız başka bir tamponun görünümüyse kopyala; aksi halde doğrudan devret (fazla kopya yok).
      if (outBytes.byteOffset !== 0 || outBytes.byteLength !== outBytes.buffer.byteLength) outBytes = outBytes.slice();
      post(1);
      self.postMessage({ type: 'done', id, buffer: outBytes.buffer, code }, [outBytes.buffer]);
    } finally {
      try { if (direct) await libav.unlinkfsfhfile(outName); } catch {}
      for (const n of readaheads) { try { libav.unlinkreadaheadfile(n); } catch {} }
      for (const inp of (inputs || [])) { if (!readaheads.includes(inp.name)) { try { await libav.unlink(inp.name); } catch {} } }
      try { if (!outHandle) await libav.unlink(outName); } catch {}
      try { if (libav.terminate) libav.terminate(); } catch {}
    }
  }

  self.onmessage = (ev) => {
    const msg = ev.data;
    if (!msg) return;
    if (msg.type !== 'ffmpeg') return;
    queue = queue.then(async () => {
      try {
        const mod = await compiledModule(msg.wasmModule || null);
        if (mod && !fromCache) self.postMessage({ type: 'module', module: mod });
      } catch {}
      try {
        await runOnce(msg, false);
      } catch (err) {
        self.postMessage({ type: 'error', id: msg.id, error: String((err && err.message) || err) });
      }
    });
  };
})();
