/* job-queue.js — SW-durable concurrency-limited job store + speed tracker + history.
 * Active queue/status live in memory + chrome.storage.session (survives MV3 SW sleep);
 * completed history lives in chrome.storage.local (up to 1,000 items). */
(function (root) {
  const MV = (root.MV = root.MV || {});
  const STORE_KEY = 'mv_job_store_v2';
  const HISTORY_KEY = 'mv_download_history_v2';
  const MAX_HISTORY = 1000;

  /** Rolling speed calculator supporting both per-instance sample(bytes) -> bps and keyed update(id, bytes). */
  class SpeedTracker {
    constructor() {
      this._single = null;
      this.samples = new Map();
    }
    sample(totalBytes) {
      if (typeof totalBytes !== 'number' || totalBytes <= 0) return 0;
      const now = Date.now();
      if (!this._single) {
        this._single = { bytes: totalBytes, ts: now, rate: 0 };
        return 0;
      }
      const dt = (now - this._single.ts) / 1000;
      if (dt < 0.2) return Math.round(this._single.rate);
      const instant = Math.max(0, (totalBytes - this._single.bytes) / dt);
      const rate = this._single.rate > 0 ? (this._single.rate * 0.65 + instant * 0.35) : instant;
      this._single = { bytes: totalBytes, ts: now, rate };
      return Math.round(rate);
    }
    update(jobId, bytes) {
      if (!bytes || bytes <= 0) return '';
      const now = Date.now();
      const prev = this.samples.get(jobId);
      if (!prev) {
        this.samples.set(jobId, { bytes, ts: now, rate: 0 });
        return '';
      }
      const dt = (now - prev.ts) / 1000;
      if (dt < 0.25) return this.format(prev.rate);
      const instant = Math.max(0, (bytes - prev.bytes) / dt);
      const rate = prev.rate > 0 ? (prev.rate * 0.65 + instant * 0.35) : instant;
      this.samples.set(jobId, { bytes, ts: now, rate });
      return this.format(rate);
    }
    clear(jobId) { this.samples.delete(jobId); }
    format(bps) {
      if (!bps || bps <= 0) return '';
      if (bps >= 1048576) return (bps / 1048576).toFixed(1) + ' MB/s';
      return Math.round(bps / 1024) + ' KB/s';
    }
  }

  class JobStore {
    constructor(limit = 3) {
      this.limit = limit;
      this.runner = null;
      this.jobs = new Map(); // jobId -> job object
      this._running = new Set();
      this._pumping = false;
      this._loaded = false;
      this._dirty = false;
      this._flushTimer = null;
    }

    setRunner(fn) {
      this.runner = fn;
    }

    _serializeJob(j) {
      const copy = Object.assign({}, j);
      delete copy._resolve;
      delete copy._reject;
      return copy;
    }

    async _persist() {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
        const arr = Array.from(this.jobs.values()).slice(-200).map((j) => this._serializeJob(j));
        await chrome.storage.session.set({ [STORE_KEY]: arr }).catch(() => {});
      }
    }

    _broadcastSnapshot() {
      if (MV.broadcast && MV.MSG) {
        MV.broadcast({ type: MV.MSG.JOBS_SNAPSHOT, jobs: this.all() });
      }
    }

    async load() {
      if (this._loaded) return;
      this._loaded = true;
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
        try {
          const r = await chrome.storage.session.get(STORE_KEY);
          const arr = (r && r[STORE_KEY]) || [];
          for (const j of arr) {
            if (j && j.id && !this.jobs.has(j.id)) this.jobs.set(j.id, j);
          }
        } catch {}
      }
    }

    all() {
      return Array.from(this.jobs.values()).map((j) => this._serializeJob(j));
    }

    get(id) {
      return this.jobs.get(id) || null;
    }

    activeSessionIds() {
      const alive = [];
      for (const j of this.jobs.values()) {
        if (j && j.sessionId && (j.status === 'queued' || j.status === 'running')) {
          alive.push(String(j.sessionId));
        }
      }
      return alive;
    }

    /**
     * v2.6.1 — AYNI MEDYA İKİ KEZ İNDİRİLMEZ.
     * image-14'te aynı parça `…vbrmp3` ve `…_3cr.mp4` olarak iki kez indi. İmza parametreleri her
     * yüklemede değiştiği için düz URL karşılaştırması yetmez; `mediaResolver.sameDownload()`
     * (imza temizliği + süre) kullanılır. Var olan iş döner, yenisi açılmaz.
     */
    findDuplicate(spec) {
      const R = MV.mediaResolver;
      const a = { url: spec && spec.url, durationMs: spec && spec.durationMs };
      if (!a.url) return null;
      /* v2.6.5 — CDN imzalı adres HER yenilemede değişiyor (image-19: aynı parça 3 kez kuyruğa girdi).
       * İmza temizliği bunu yakalayamıyorsa açık MEDYA kimliği yakalar. */
      const trackA = String((spec && (spec.trackId || (spec.media && spec.media.trackId))) || '');
      for (const j of this.jobs.values()) {
        if (j.status !== 'queued' && j.status !== 'running') continue;
        const b = { url: j.url, durationMs: j.durationMs };
        const trackB = String((j && (j.trackId || (j.media && j.media.trackId))) || '');
        if (trackA && trackB && trackA === trackB) {
          const ta0 = String((spec && spec.container) || '');
          const tb0 = String((j && j.container) || '');
          if (!(ta0 && tb0 && ta0 !== tb0)) return j;
        }
        if (!b.url) continue;
        const same = R && R.sameDownload ? R.sameDownload(a, b) : (a.url === b.url);
        if (!same) continue;
        /* Aynı medya ama FARKLI hedef format (mp4 vs mp3) meşru iki istektir. */
        const ta = String((spec && spec.container) || '');
        const tb = String((j && j.container) || '');
        if (ta && tb && ta !== tb) continue;
        return j;
      }
      return null;
    }

    async enqueue(spec, opts) {
      await this.load();
      if (!(opts && opts.allowDuplicate)) {
        const dup = this.findDuplicate(spec);
        if (dup) return Object.assign(this._serializeJob(dup), { duplicate: true });
      }
      const now = Date.now();
      const rand = Math.random().toString(36).slice(2, 8);
      const job = Object.assign({
        id: 'job_' + now.toString(36) + '_' + rand,
        sessionId: 'sess_' + now.toString(36) + '_' + rand,
        status: 'queued',
        state: 'Sırada…',
        progress: 0,
        createdAt: now,
        updatedAt: now
      }, spec || {});
      this.jobs.set(job.id, job);
      await this._persist();
      this._broadcastSnapshot();
      void this._pump();
      return this._serializeJob(job);
    }

    async _pump() {
      if (this._pumping || !this.runner) return;
      this._pumping = true;
      try {
        while (this._running.size < this.limit) {
          let nextJob = null;
          for (const j of this.jobs.values()) {
            if (j.status === 'queued' && !this._running.has(j.id)) {
              nextJob = j;
              break;
            }
          }
          if (!nextJob) break;
          this._running.add(nextJob.id);
          nextJob.status = 'running';
          nextJob.state = 'Başlatılıyor…';
          nextJob.startedAt = Date.now();
          nextJob.updatedAt = Date.now();
          await this._persist();
          this._broadcastSnapshot();

          const current = nextJob;
          Promise.resolve()
            .then(() => this.runner(current))
            .catch(async (err) => {
              if (current.status !== 'cancelled' && current.status !== 'error') {
                await this.update(current.id, {
                  status: 'error',
                  state: 'Hata',
                  error: String((err && err.message) || err)
                });
              }
            })
            .finally(() => {
              this._running.delete(current.id);
              void this._pump();
            });
        }
      } finally {
        this._pumping = false;
      }
    }

    /**
     * v2.6.1 — ESKİ OTURUMUN HATALARINI BİR KEZ BOŞALT.
     *
     * `chrome.storage.session` tarayıcı kapanınca temizlenir; ama aynı tarayıcı oturumunda eklenti
     * yeniden yüklendiğinde eski kırmızı satırlar geri geliyordu ("panel açar açılmaz 401"). Bu
     * yöntem yalnız `marker` anahtarı değiştiğinde çalışır → her sürümde bir kez, kullanıcının yeni
     * indirmelerine dokunmadan.
     */
    async healOnce(marker) {
      await this.load();
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.session) return 0;
      const KEY = 'mv_jobs_healed';
      try {
        const cur = await chrome.storage.session.get(KEY);
        if (cur && cur[KEY] === marker) return 0;
        let removed = 0;
        for (const [id, j] of Array.from(this.jobs.entries())) {
          if (j && (j.status === 'error' || j.status === 'paused')) { this.jobs.delete(id); removed++; }
        }
        await chrome.storage.session.set({ [KEY]: marker });
        if (removed) await this._persist();
        return removed;
      } catch { return 0; }
    }

    /**
     * v2.6.1 — KULLANICI ONAYI OLMADAN YENİDEN DENEME YOK.
     *
     * Eski davranış: 3 dakikadan eski her "running" iş `queued` yapılıyordu. Kalıcı hatalar
     * (HTTP 401/403, ölü imzalı URL) her service-worker uyanışında yeniden denendiği için eklenti
     * paneli açılır açılmaz kırmızı "download failed" satırları üretiyordu — kullanıcı daha hiçbir
     * düğmeye basmadan. Artık:
     *   - son `maxAgeMs` içinde İLERLEMİŞ işler devam eder (gerçek yarıda kalmış indirme),
     *   - `error` durumundaki işler ASLA otomatik yeniden denenmez (kalıcı hata),
     *   - kalanlar `paused` olur; Kuyruk'tan tek tuşla sürdürülür.
     * Dönen değer: duraklatılan işlerin listesi.
     */
    async resumePending(opts) {
      await this.load();
      const maxAgeMs = Math.max(0, Number((opts && opts.maxAgeMs) || 180000));
      let changed = false;
      const paused = [];
      for (const j of this.jobs.values()) {
        if (j.status === 'running' && !this._running.has(j.id)) {
          if (Date.now() - (j.updatedAt || 0) > maxAgeMs) {
            j.status = 'paused';
            j.state = 'Duraklatıldı — sürdürmek için Kuyruk';
            paused.push(j);
            changed = true;
          } else {
            j.status = 'queued';
            j.state = 'Yeniden kuyruğa alındı…';
            changed = true;
          }
        } else if (j.status === 'error') {
          /* Kalıcı hata: otomatik yeniden deneme yok, ama kaybolmasın. */
          if (j.state !== 'Hata — sürdürmek için Kuyruk') {
            j.state = 'Hata — sürdürmek için Kuyruk';
            paused.push(j);
            changed = true;
          }
        }
      }
      if (changed) await this._persist();
      void this._pump();
      return paused.map((j) => ({ id: j.id, status: j.status, state: j.state }));
    }

    /**
     * v2.5 — SPEED. Every PROGRESS message used to re-serialise all 200 jobs into chrome.storage.session
     * and broadcast the whole list to every extension window. During a 90 MB download that is hundreds of
     * full writes per minute (disk + CPU) for a number that changes 30 times a second.
     * Progress is now coalesced (max 4 UI updates/s, one write/s); terminal states flush immediately.
     */
    async update(id, patch, opts) {
      const j = this.jobs.get(id);
      if (!j) return null;
      Object.assign(j, patch, { updatedAt: Date.now() });
      const terminal = patch && (patch.status === 'done' || patch.status === 'error' ||
        patch.status === 'cancelled' || patch.progress === 100);
      if (terminal || (opts && opts.immediate)) {
        this._flushPending();
        await this._persist();
        this._broadcastSnapshot();
        return j;
      }
      if (!this._dirty) this._scheduleFlush();
      return j;
    }

    _scheduleFlush() {
      this._dirty = true;
      if (this._flushTimer) return;
      this._flushTimer = setTimeout(() => { this._flushTimer = null; this._flushPending(); }, 250);
      if (typeof this._flushTimer === 'object' && this._flushTimer && this._flushTimer.unref) this._flushTimer.unref();
    }

    _flushPending() {
      if (this._flushTimer) { clearTimeout(this._flushTimer); this._flushTimer = null; }
      if (!this._dirty) return;
      this._dirty = false;
      this._broadcastSnapshot();
      this._persist().catch(() => {});
    }

    async cancel(id) {
      const j = this.jobs.get(id);
      if (!j) return null;
      this._running.delete(id);
      j.status = 'cancelled';
      j.state = 'İptal edildi';
      j.updatedAt = Date.now();
      if (j._reject) {
        try { j._reject(new Error('Cancelled')); } catch {}
      }
      await this._persist();
      this._broadcastSnapshot();
      void this._pump();
      return j;
    }

    async addHistory(entry) {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;
      try {
        const s = await chrome.storage.local.get(HISTORY_KEY);
        const list = Array.isArray(s && s[HISTORY_KEY]) ? s[HISTORY_KEY] : [];
        list.unshift(Object.assign({ completedAt: Date.now() }, entry));
        if (list.length > MAX_HISTORY) list.length = MAX_HISTORY;
        await chrome.storage.local.set({ [HISTORY_KEY]: list });
      } catch {}
    }

    async getHistory() {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return [];
      try {
        const s = await chrome.storage.local.get(HISTORY_KEY);
        return Array.isArray(s && s[HISTORY_KEY]) ? s[HISTORY_KEY] : [];
      } catch {
        return [];
      }
    }

    async clearHistory() {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        try { await chrome.storage.local.remove(HISTORY_KEY); } catch {}
      }
    }

    /** Remove completed/cancelled/errored jobs and clear history while leaving active jobs intact. */
    async clearCompleted() {
      await this.load();
      for (const [id, j] of Array.from(this.jobs.entries())) {
        if (j.status !== 'running' && j.status !== 'queued') {
          this.jobs.delete(id);
        }
      }
      await this._persist();
      await this.clearHistory();
      this._broadcastSnapshot();
      return this.all();
    }

    /** Cancel any active/queued jobs, clear all job entries, and clear history. */
    async clearAll() {
      await this.load();
      const cancelledActive = [];
      for (const j of Array.from(this.jobs.values())) {
        if (j.status === 'running' || j.status === 'queued') {
          cancelledActive.push({ id: j.id, sessionId: j.sessionId });
          if (j._reject) {
            try { j._reject(new Error('Cancelled')); } catch {}
          }
        }
      }
      this._running.clear();
      this.jobs.clear();
      await this._persist();
      await this.clearHistory();
      this._broadcastSnapshot();
      return cancelledActive;
    }
  }

  MV.JobQueue = JobStore;
  MV.SpeedTracker = SpeedTracker;
  MV.jobStore = new JobStore(3);
})(typeof self !== 'undefined' ? self : this);
