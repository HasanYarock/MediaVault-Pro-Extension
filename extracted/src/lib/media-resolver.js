/* media-resolver.js — KAYNAK ÇÖZÜCÜ (v2.6, Faz 1)
 *
 * Neden var: "tek medya = tek kart" kuralı bugüne kadar her çağıranda ayrı ayrı ve site adıyla
 * yazılıydı. SoundCloud tek parça için 4 farklı yol ürettiği için `pageCardKey` 4 anahtar verdi →
 * 5 kart. Aynı parça iki kez indi çünkü "zaten indi mi" diye soran bir yer yoktu.
 *
 * Bu dosya site adı İÇERMEZ (mimari çit: tests/architecture.unit.mjs). Kararlar ÖLÇÜLEBİLİR:
 *
 *   1. MANİFEST SAHİPLİĞİ — bir m3u8/mpd varsa, aynı dizindeki parçalar o manifeste aittir.
 *      Parçalar ASLA ayrı kart olmaz. (Dowser kuralı)
 *   2. İMZA TEMİZLİĞİ — hash/expires/ip/token/sig/signature/x-amz-* atılıp karşılaştırılır.
 *      Aynı temiz URL = aynı medya. (İmza her sayfa yüklemesinde değişir.)
 *   3. SÜRE KÜMESİ — süreler ±1 s / %1 içindeyse aynı medyanın rendition'larıdır.
 *   4. SAYFA ÇAPASI — sayfanın <video>'su bilinen bir süre oynatıyorsa en yakın akış ana akıştır;
 *      çok kısa olanlar önizleme/reklam sayılır. (FastStream kuralı)
 *   5. SAYFA TEK BAŞINA EŞLEME KURMAZ — feed/keşif sayfasında her video kendi kartıdır.
 *      `/discover` gibi kimliksiz sayfalarda sayfa anahtarı katalogdur, tek medya değildir.
 *
 * Saf fonksiyonlar: DOM yok, ağ yok, `Date.now` yok → birim testi deterministik.
 */
(function (root) {
  const MV = (root.MV = root.MV || {});

  const MIN_TRUSTED_BYTES = 64 * 1024;

  /* İmza/token parametreleri: her istekte değişir, kimliğe girmez. */
  const SIGNATURE_PARAMS = [
    'hash', 'expires', 'expire', 'expiry', 'ip', 'token', 'sig', 'signature',
    'policy', 'key-pair-id', 'x-amz-algorithm', 'x-amz-credential', 'x-amz-date',
    'x-amz-expires', 'x-amz-signature', 'x-amz-security-token', 'x-amz-signedheaders',
    'client_id', 'range', 'bytestart', 'byteend', 'start', 'end', 't', 's', 'n'
  ];

  /* Medya kimliği sayılabilecek parametreler: imza temizliğinde KORUNUR. */
  const KEEP_PARAMS = ['id', 'video_id', 'videoid', 'v', 'trackid', 'track_id', 'media_id', 'clip', 'provider_id'];

  function safeUrl(raw, base) {
    try { return new URL(String(raw || ''), base || 'https://x.invalid'); } catch { return null; }
  }

  /**
   * KURAL 2: URL'i imzadan arındır. Dönen değer kimlik karşılaştırması içindir, indirme için değil.
   * Örnek: `.../master.m3u8?hash=aa&expires=1` ile `.../master.m3u8?hash=bb&expires=2` → aynı.
   */
  function stripSignature(url) {
    const u = safeUrl(url);
    if (!u) return String(url || '');
    const keep = [];
    for (const [k, v] of u.searchParams.entries()) {
      const lk = k.toLowerCase();
      if (SIGNATURE_PARAMS.indexOf(lk) !== -1) continue;
      keep.push([k, v]);
    }
    keep.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const qs = keep.map(([k, v]) => k + '=' + v).join('&');
    return u.origin + u.pathname + (qs ? '?' + qs : '');
  }

  /** Yol üzerinde imza taşıyan URL'ler (/s1a2b3c4/v/hls.m3u8): imza segmentini at. */
  function pathShape(url) {
    const u = safeUrl(url);
    if (!u) return '';
    const segs = u.pathname.split('/').filter(Boolean);
    const shaped = segs.map((s) => {
      /* İmza segmenti: 12+ karakterlik kesintisiz alfanümerik (harf+rakam karışık).
       * Saf sayısal uzun segment kimliktir (track id), imza sayılmaz. */
      if (/^[A-Za-z0-9]{12,}$/.test(s) && /[A-Za-z]/.test(s) && /\d/.test(s)) return ':sig';
      if (/^[a-f0-9]{16,}$/i.test(s)) return ':sig';
      if (/^\d{9,}$/.test(s)) return ':num';
      return s;
    });
    return shaped.join('/');
  }

  /** Medya türü: 'manifest' | 'file' — kart/kalite kararları bu ayrıma dayanır. */
  function kindOf(capture) {
    const c = capture || {};
    const url = String(c.url || '');
    const ct = String(c.contentType || '').toLowerCase();
    if (/\.(m3u8)(\?|#|$)/i.test(url) || /mpegurl/i.test(ct)) return 'manifest';
    if (/\.(mpd)(\?|#|$)/i.test(url) || /dash\+xml/i.test(ct)) return 'manifest';
    /* v2.6.4 — UZANTISIZ MANİFEST (image-18). Sağlayıcılar manifesti uzantısız servis ediyor:
     *   `…/media/soundcloud:tracks:1/<uuid>/stream/hls`      (SoundCloud API)
     *   `…/<id>/aac_160k/<uuid>/playlist.m3u8`               (uzantılı, zaten yakalanıyor)
     *   `…/manifest`, `…/master`, `…:stream/dash`
     * Bunlar "dosya" sayıldığı için 1 KB'lık playlist m4a diye indiriliyordu (bozuk dosya). */
    if (/\/stream\/(hls|dash)(\?|#|$)/i.test(url)) return 'manifest';
    if (/:(stream|manifest)\/(hls|dash)(\?|#|$)/i.test(url)) return 'manifest';
    if (/\/(manifest|master|index)\.?(m3u8|mpd)?$/i.test(url.split('?')[0])) return 'manifest';
    if (c.manifest === true) return 'manifest';
    /* Yakalama kendini manifest diye işaretlediyse (kind) ona güven. */
    const k = String(c.kind || '').toLowerCase();
    if (k === 'hls' || k === 'dash') return 'manifest';
    return 'file';
  }

  /** URL bir manifest mi? (indirme kapısı bunu sorar) */
  function looksLikeManifestUrl(url, contentType) {
    return kindOf({ url, contentType }) === 'manifest';
  }

  /** Parça (segment) mı? Manifest değilse ve parça işareti taşıyorsa evet. */
  function looksLikeSegment(capture) {
    const c = capture || {};
    if (kindOf(c) === 'manifest') return false;
    const url = String(c.url || '');
    const ct = String(c.contentType || '').toLowerCase();
    if (MV.isSegmentUrl) {
      try { if (MV.isSegmentUrl(url, ct)) return true; } catch {}
    }
    return /\.(ts|m4s|m4v|cmfv|cmfa|aac|vtt)(\?|#|$)/i.test(url) || /\/seg[-_]\d+/i.test(url);
  }

  /** Manifest dizini: `.../aac_160k/<uuid>/playlist.m3u8` → `.../aac_160k/<uuid>/` */
  function manifestDir(url) {
    const u = safeUrl(url);
    if (!u) return '';
    const p = u.pathname.replace(/[^/]*$/, '');
    return u.origin + p;
  }

  /* ------------------------------------------------------------------ *
   *  KURAL 1 + 2 + 3: kümeleme
   * ------------------------------------------------------------------ */

  /**
   * Yakalamaları "tek medya" kümelerine ayırır.
   * Dönen: [{ id, reason, captures[], manifests[], files[], durationMs }]
   *
   * `reason` neden birleşti: 'manifest-dir' | 'stripped-url' | 'media-id' | 'alone'
   */
  function cluster(captures, opts) {
    const o = opts || {};
    const list = (Array.isArray(captures) ? captures : []).filter((c) => c && c.url);
    const parent = list.map((_, i) => i);
    const reasonOf = new Map();

    function find(i) {
      while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
      return i;
    }
    function union(i, j, reason) {
      const a = find(i), b = find(j);
      if (a === b) return;
      parent[b] = a;
      if (!reasonOf.has(a)) reasonOf.set(a, reason);
    }
    function link(i, j, reason) {
      if (i === j) return;
      union(i, j, reason);
    }

    /* 1) Manifest sahipliği: aynı dizindeki parçalar manifeste aittir. */
    const dirs = new Map();
    for (let i = 0; i < list.length; i++) {
      if (kindOf(list[i]) !== 'manifest') continue;
      const d = manifestDir(list[i].url);
      if (!d) continue;
      if (!dirs.has(d)) dirs.set(d, []);
      dirs.get(d).push(i);
    }
    for (const [dir, idxs] of dirs) {
      for (let k = 1; k < idxs.length; k++) link(idxs[0], idxs[k], 'manifest-dir');
      for (let i = 0; i < list.length; i++) {
        const onManifest = kindOf(list[i]) === 'manifest';
        if (onManifest) continue;
        if (!looksLikeSegment(list[i])) continue;
        if (manifestDir(list[i].url) === dir) link(idxs[0], i, 'manifest-dir');
      }
    }

    /* 2) İmza temizliği: temiz URL aynıysa aynı medya. */
    const byClean = new Map();
    for (let i = 0; i < list.length; i++) {
      const key = stripSignature(list[i].url);
      if (!byClean.has(key)) byClean.set(key, []);
      byClean.get(key).push(i);
    }
    for (const idxs of byClean.values()) {
      for (let k = 1; k < idxs.length; k++) link(idxs[0], idxs[k], 'stripped-url');
    }

    /* Buruşmuş imza yolları: /s1a2b3c4/v/hls.m3u8 vs /z9y8x7w6/v/hls.m3u8 */
    const byShape = new Map();
    for (let i = 0; i < list.length; i++) {
      const u = safeUrl(list[i].url);
      if (!u) continue;
      const key = u.origin + '|' + pathShape(list[i].url) + '|' + (u.searchParams.get('id') || '');
      if (!byShape.has(key)) byShape.set(key, []);
      byShape.get(key).push(i);
    }
    for (const idxs of byShape.values()) {
      for (let k = 1; k < idxs.length; k++) link(idxs[0], idxs[k], 'stripped-url');
    }

    /* 3) Açık medya kimliği (track id, video id): aynı kimlik = aynı medya. */
    const byId = new Map();
    const rules = MV.captureRules;
    for (let i = 0; i < list.length; i++) {
      let id = '';
      try {
        /* Kimlik TEK biçime iner: `sc:1` ile `sid:1` aynı parçadır (canonicalMediaId). */
        const raw = list[i].mediaId || (rules && rules.clipIdentity ? rules.clipIdentity(list[i]).key : '') || '';
        id = rules && rules.canonicalMediaId ? rules.canonicalMediaId(raw) : String(raw || '');
      } catch {}
      if (!id || String(id).startsWith('iso:')) continue;
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(i);
    }
    for (const idxs of byId.values()) {
      for (let k = 1; k < idxs.length; k++) link(idxs[0], idxs[k], 'media-id');
    }

    /* Grupları topla. */
    const groups = new Map();
    for (let i = 0; i < list.length; i++) {
      const r = find(i);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r).push(list[i]);
    }

    /* 4) Süre çapası: aynı süre kümesindeki dosyalar aynı medya olabilir (manifest yoksa). */
    if (o.clusterByDuration !== false) {
      const buckets = new Map();
      const roots = [...groups.keys()];
      for (const r of roots) {
        const g = groups.get(r);
        const d = finiteDuration(g);
        if (!d) continue;
        const bucket = Math.round(d / 1000);
        if (!buckets.has(bucket)) buckets.set(bucket, []);
        buckets.get(bucket).push(r);
      }
      for (const rs of buckets.values()) {
        if (rs.length < 2) continue;
        /* Sadece manifest taşımayan ya da tek manifest taşıyan gruplar birleşir: iki ayrı tur
         * ikisinin de tam DASH+HLS setini yakaladıysa bunlar ayrı videolardır. */
        const allCaps = rs.flatMap((r) => groups.get(r));
        const sameFamily = sameCdnFamily(allCaps);
        if (!sameFamily) continue;
        const first = rs[0];
        for (let k = 1; k < rs.length; k++) {
          const g = groups.get(rs[k]);
          for (const c of g) groups.get(first).push(c);
          groups.delete(rs[k]);
        }
      }
    }

    const out = [];
    let n = 0;
    for (const caps of groups.values()) {
      const manifests = caps.filter((c) => kindOf(c) === 'manifest');
      const files = caps.filter((c) => kindOf(c) !== 'manifest');
      const id = mediaIdOf(caps);
      out.push({
        id,
        index: n++,
        reason: reasonFor(caps),
        captures: caps,
        manifests,
        files,
        durationMs: finiteDuration(caps) || 0,
        pageMode: o.pageMode || 'watch'
      });
    }
    return out;
  }

  function reasonFor(caps) {
    if (caps.length === 1) return 'alone';
    if (caps.some((c) => kindOf(c) === 'manifest')) return 'manifest-dir';
    const ids = caps.map((c) => c.mediaId).filter(Boolean);
    if (ids.length) return 'media-id';
    return 'stripped-url';
  }

  function finiteDuration(caps) {
    for (const c of caps) {
      const d = Number(c.durationMs || c.duration || 0);
      if (Number.isFinite(d) && d > 0) return d;
    }
    return 0;
  }

  /** Aynı CDN ailesi mi? (host'un son iki etiketi) — farklı sitelerin aynı süreli videoları birleşmesin. */
  function sameCdnFamily(caps) {
    const fams = new Set();
    for (const c of caps) {
      const u = safeUrl(c.url);
      if (!u) continue;
      const parts = u.hostname.toLowerCase().split('.');
      fams.add(parts.slice(-2).join('.'));
    }
    return fams.size <= 1;
  }

  /**
   * Kümenin kimliği: açık medya kimliği > manifest URL'inin temiz hâli > dosya yolunun şekli.
   * Bu kimlik `pageKey`'den BAĞIMSIZDIR — tek kart kararı buradan gelir.
   */
  function mediaIdOf(caps) {
    const rules = MV.captureRules;
    for (const c of caps) {
      if (c.mediaId && !String(c.mediaId).startsWith('iso:')) {
        return rules && rules.canonicalMediaId ? rules.canonicalMediaId(c.mediaId) : String(c.mediaId);
      }
    }
    for (const c of caps) {
      try {
        const id = rules && rules.clipIdentity ? rules.clipIdentity(c).key : '';
        if (id && !String(id).startsWith('iso:')) {
          return rules && rules.canonicalMediaId ? rules.canonicalMediaId(id) : String(id);
        }
      } catch {}
    }
    const m = caps.find((c) => kindOf(c) === 'manifest');
    if (m) return 'media:' + stripSignature(m.url);
    return 'media:' + stripSignature(caps[0].url);
  }

  /* ------------------------------------------------------------------ *
   *  KURAL 4 + 5: hangi küme "bu sayfanın medyası"?
   * ------------------------------------------------------------------ */

  /**
   * Sayfanın oynattığı medyayı seçer.
   *  - `pageUrl` kimlik taşımıyorsa (feed/keşif) → hepsi ayrı kart (KURAL 5).
   *  - `<video>` süresi biliniyorsa → süresi en yakın küme (KURAL 4).
   *  - Aksi hâlde en uzun küme (Dowser'ın eski kuralı) — ama tek küme varsa o.
   */
  function pickForPage(clusters, opts) {
    const o = opts || {};
    const list = (Array.isArray(clusters) ? clusters : []).filter((c) => c && c.captures && c.captures.length);
    if (!list.length) return { cluster: null, reason: 'empty', all: [] };
    const pathless = Boolean(o.pathless);
    if (pathless) {
      /* Keşif/feed sayfası: tek küme olsa bile "sayfanın medyası" iddiası yoktur. */
      return { cluster: null, reason: 'pathless-page', all: list };
    }
    if (list.length === 1) return { cluster: list[0], reason: 'only-one', all: list };

    const target = Number(o.videoDurationMs || 0);
    if (target > 0) {
      let best = null;
      let bestDiff = Infinity;
      for (const c of list) {
        const d = finiteDuration(c.captures);
        if (!d) continue;
        const diff = Math.abs(d - target);
        if (diff < bestDiff) { bestDiff = diff; best = c; }
      }
      /* Ölçülen sapma: 3 s veya %0.25 — daha büyükse "eşleşme yok". */
      if (best && bestDiff <= Math.max(3000, target * 0.0025)) {
        return { cluster: best, reason: 'video-duration-match', all: list, diffMs: bestDiff };
      }
    }

    /* En uzun: canlı/reklam/önizleme ayrımının en eski ve en güvenli kuralı. */
    let longest = null;
    for (const c of list) {
      const d = finiteDuration(c.captures);
      if (!longest || d > finiteDuration(longest.captures)) longest = c;
    }
    return { cluster: longest || list[0], reason: 'longest', all: list };
  }

  /* ------------------------------------------------------------------ *
   *  FAZ 2: kalite merdiveni (yalnız ÖLÇÜLEN etiket)
   * ------------------------------------------------------------------ */

  const PRESET_LABELS = [
    [/flac/i, 'FLAC'],
    [/aac_256k/i, 'AAC 256'],
    [/aac_160k/i, 'AAC 160'],
    [/aac_96k/i, 'AAC 96'],
    [/aac_48k/i, 'AAC 48'],
    [/mp3_1_0/i, 'MP3 128'],
    [/mp3_0_0/i, 'MP3 64'],
    [/opus/i, 'Opus'],
    [/abr_sq/i, 'AAC (abr)']
  ];

  function presetLabel(preset) {
    const p = String(preset || '');
    if (!p) return '';
    for (const [re, label] of PRESET_LABELS) if (re.test(p)) return label;
    return p;
  }

  /** Ölçülen boyut etiketi. Ölçü yoksa null — uydurma yok. */
  function sizeLabel(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n < MIN_TRUSTED_BYTES) return null;
    if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
    return Math.round(n / 1024) + ' KB';
  }

  /** Gerçek yükseklik yalnız ölçüldüyse gösterilir (`height`), tahmin edilmez. */
  function heightLabel(height) {
    const h = Number(height || 0);
    if (!Number.isFinite(h) || h < 144) return null;
    return h + 'p';
  }

  /**
   * Bir varyantın kullanıcıya gösterilecek etiketi. Sıra: ölçülen yükseklik → preset → kap →
   * ölçülen boyut → "kalite bilgisi yok". ASLA tahmin yok: "1080p" ancak height=1080 ise yazılır.
   */
  function variantLabel(v) {
    const o = v || {};
    const parts = [];
    const h = heightLabel(o.height);
    const p = presetLabel(o.preset);
    const codec = shortCodec(o.codec);
    if (h) {
      parts.push(h);
      if (p && /AAC|MP3|Opus|FLAC/i.test(p)) parts.push(p);
      else if (codec) parts.push(codec);
    } else if (p && /\(abr\)/.test(p)) {
      /* `abr` = bitrate değişken; tek bir kalite iddia edilemez → dürüst etiket. */
      parts.push('AAC (abr)');
    } else if (p) {
      parts.push(p);
    } else if (o.kbps) {
      parts.push(o.kbps + ' kbps');
    } else if (codec) {
      parts.push(codec);
    } else {
      const c = String(o.container || '').toLowerCase();
      if (c === 'm3u8') parts.push('HLS akışı');
      else if (c === 'mpd') parts.push('DASH akışı');
      else if (c) parts.push(c.toUpperCase());
    }
    if (!h && !p && o.kbps) parts.pop(), parts.push(o.kbps + ' kbps');
    const s = sizeLabel(o.bytes);
    if (s) parts.push((o.sizeFromBandwidth ? '≈' : '') + s);
    if (!parts.length) {
      /* Tür biliniyorsa "bilgi yok" demek yanlış: kullanıcı ne indireceğini görmeli. */
      const k = String((o && (o.kind || o.category)) || '').toLowerCase();
      if (/audio/.test(k) || o.audio) parts.push('Ses akışı');
      else if (/video|hls|dash|mse/.test(k)) parts.push('Video akışı');
      else parts.push('kalite bilgisi yok');
    }
    return parts.join(' · ');
  }

  /** `avc1.640028` → `H.264`, `hvc1…` → `H.265`, `mp4a…` → `AAC`. Bilinmeyen codec gösterilmez. */
  function shortCodec(codec) {
    const c = String(codec || '').toLowerCase();
    if (!c) return '';
    if (/^(avc|avc1)/.test(c)) return 'H.264';
    if (/^(hvc|hev|hvc1)/.test(c)) return 'H.265';
    if (/^(vp0?9)/.test(c)) return 'VP9';
    if (/^(av01)/.test(c)) return 'AV1';
    if (/^mp4a/.test(c)) return 'AAC';
    if (/^opus/.test(c)) return 'Opus';
    return '';
  }

  /**
   * Manifest `BANDWIDTH` yazıyorsa ve süre biliniyorsa boyut TAHMİN edilebilir — ama tahmin
   * tahmin olarak işaretlenir (`≈`). Ölçülmüş bayt varsa o kazanır.
   */
  function bytesFromBandwidth(c, cluster) {
    const bw = Number((c && c.bandwidth) || 0);
    const dur = Number(((cluster && cluster.durationMs) || (c && c.durationMs)) || 0);
    if (!bw || !dur) return 0;
    const n = Math.round((bw / 8) * (dur / 1000));
    return Number.isFinite(n) && n >= MIN_TRUSTED_BYTES ? n : 0;
  }

  /**
   * FAZ 2 çekirdeği: yakalamalar → kalite satırları.
   * Kurallar:
   *   - Ses-only medyada video satırı OLMAZ.
   *   - Aynı sesin kapları tekilleşir (AAC varsa MP3 kopyası listelenmez) — site tercihi de bu.
   *   - Manifest varsa manifest satırı önce gelir (kalite merdiveni manifestten okunur).
   *   - `order`/`prefs` yalnız SIRALAMA verir (site profili), karar çekirdekte.
   */
  function qualityRows(cluster, opts) {
    const o = opts || {};
    /* Manifest varsa kalite merdiveni MANİFESTTEN okunur: `cluster.variants` master playlist'in
     * genişletilmiş hâlidir (variantsFromMaster). Yakalanan dosya satırları onunla birleşir. */
    const caps = ((cluster && cluster.captures) || []).slice();
    if (cluster && Array.isArray(cluster.variants)) caps.push(...cluster.variants);
    const pageUrl = o.pageUrl || '';
    const audioFirst = Boolean(o.audioFirst);
    const order = Array.isArray(o.order) ? o.order : [];
    const rows = [];
    const seen = new Set();

    function rank(v) {
      const s = String(v.preset || v.container || '').toLowerCase();
      if (!s || !order.length) return 999;
      for (let i = 0; i < order.length; i++) if (s.indexOf(String(order[i]).toLowerCase()) !== -1) return i;
      return 999;
    }

    const masterHasLadder = Boolean(cluster && Array.isArray(cluster.variants) && cluster.variants.length);
    for (const c of caps) {
      const kind = kindOf(c);
      if (looksLikeSegment(c)) continue; // parça asla kalite satırı değil
      /* Master playlist, kendi kalite merdiveninin KABI: satır olarak listelenmez
       * (satırlar merdivenden gelir), aksi hâlde panelde anlamsız bir "M3U8" satırı belirir. */
      if (masterHasLadder && kind === 'manifest' && !c.height && !c.bandwidth) continue;
      if (audioFirst || o.category === 'audio') {
        /* Ses-only: video satırı yok. */
        if (/^video\//i.test(String(c.contentType || '')) && !c.audio) continue;
      }
      const preset = String(c.preset || '');
      const container = containerOf(c);
      const dedupe = container + '|' + (c.height || 0) + '|' + stripSignature(c.url);
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      const bw = Number(c.bandwidth || 0);
      const row = {
        url: c.url,
        kind: kind === 'manifest' ? 'manifest' : 'file',
        container,
        width: Number(c.width || 0) || 0,
        preset,
        height: Number(c.height || 0) || 0,
        bytes: byteCountOf(c) || bytesFromBandwidth(c, cluster),
        sizeFromBandwidth: !byteCountOf(c) && Boolean(bytesFromBandwidth(c, cluster)),
        kbps: bw ? Math.round(bw / 1000) : 0,
        codec: String(c.codec || ''),
        audio: audioFirst || Boolean(c.audio) || /^audio\//i.test(String(c.contentType || '')),
        label: '',
        measured: Boolean(c.bytes || c.height || c.bandwidth || c.durationMs)
      };
      row.label = variantLabel(row);
      rows.push(row);
    }

    /* Aynı sesin iki kabı: AAC varsa MP3 satırını düşür. */
    const hasAac = rows.some((r) => /aac|m4a/i.test(r.container + ' ' + r.preset));
    let out = hasAac ? rows.filter((r) => !/mp3/i.test(r.container + ' ' + r.preset)) : rows.slice();

    out.sort((a, b) => {
      const ka = a.kind === 'manifest' ? 0 : 1;
      const kb = b.kind === 'manifest' ? 0 : 1;
      if (ka !== kb) return ka - kb;
      const ra = rank(a), rb = rank(b);
      if (ra !== rb) return ra - rb;
      const da = directness(a), db = directness(b);
      if (da !== db) return da - db;         // doğrudan indirilebilir olan önce
      return (b.height || 0) - (a.height || 0);
    });

    return out;
  }

  /**
   * v2.6.4 — "DOĞRUDAN İNDİRİLEBİLİRLİK" SIRASI.
   *
   * Aynı sesin iki adresi olabiliyor:
   *   A) `…/1/aac_160k/<uuid>/playlist.m3u8?client_id=…`  → doğrudan indirilebilir
   *   B) `…/media/…:tracks:1/<uuid>/stream/hls`           → API dolaylı, kimlik doğrulaması gerekir
   * B, A'nın yerine seçilirse indirme 401 ya da boş playlist'e düşer (image-18). Panelde ÖNCE
   * doğrudan indirilebilir olan görünür; ikisi de kalır (biri çalışmazsa öteki elle seçilir).
   *
   * Sıra: uzantılı adres (0) → sorgu/imza taşıyan (1) → çıplak API yolu (2).
   * Site adı geçmez: yalnız URL'in biçimine bakılır.
   */
  function directness(c) {
    const url = String((c && c.url) || '');
    if (!url) return 9;
    const path = url.split('?')[0];
    const hasExt = /\.(m3u8|mpd|mp3|m4a|aac|mp4|webm|opus|ogg|flac)(\/|$)/i.test(path);
    const hasQuery = /\?[^#]+/.test(url);
    if (hasExt) return 0;
    if (hasQuery) return 1;
    return 2;
  }

  function containerOf(c) {
    const ct = String((c && c.contentType) || '').toLowerCase();
    const url = String((c && c.url) || '');
    if (/mpegurl|m3u8/.test(ct + ' ' + url)) {
      if (/aac|m4a/.test(String(c.preset || '') + ' ' + (c.container || ''))) return 'm4a';
      return 'm3u8';
    }
    if (/dash\+xml|\.mpd/.test(ct + ' ' + url)) return 'mpd';
    if (/audio\/mp4|audio\/aac|audio\/m4a/.test(ct)) return 'm4a';
    if (/audio\/mpeg/.test(ct)) return 'mp3';
    if (/audio\/ogg|opus/.test(ct + ' ' + url)) return 'opus';
    if (/webm/.test(ct + ' ' + url)) return 'webm';
    if (/matroska|\.mkv/.test(ct + ' ' + url)) return 'mkv';
    if (/quicktime|\.mov/.test(ct + ' ' + url)) return 'mov';
    if (/\.(mp4|m4v)(\?|#|$)/.test(url) || /video\/mp4/.test(ct)) return 'mp4';
    const m = url.match(/\.([a-z0-9]{2,5})(?:\?|#|$)/i);
    if (m) return m[1].toLowerCase();
    /* UZANTISIZ AKIŞ (image-16): `api-v2…/media/…:stream/hls` gibi URL'lerde ne dosya uzantısı ne
     * content-type vardır. Kap olarak '' döner; TÜR bilgisi etikette kullanılır (`variantLabel`). */
    return '';
  }

  function byteCountOf(c) {
    const n = Number((c && (c.bytes || c.size)) || 0);
    if (!Number.isFinite(n) || n < MIN_TRUSTED_BYTES) return 0;
    if (c && (c.byteRange || c.contentRange || c.partial)) return 0;
    return n;
  }

  /**
   * FAZ 2: master playlist → kalite satırları. Etiket yalnız MANİFESTTE YAZANDAN gelir:
   * `RESOLUTION=1920x1080` → height 1080, `BANDWIDTH=5000000` → ~kbps, `CODECS` → codec.
   * Yazmayan alan `0` kalır ve etikete girmez (uydurma yok).
   */
  function variantsFromMaster(text, masterUrl) {
    const t = String(text || '');
    if (!/#EXT-X-STREAM-INF/i.test(t)) return [];
    const base = String(masterUrl || '');
    const lines = t.split(/\r?\n/);
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!/^#EXT-X-STREAM-INF/i.test(line)) continue;
      const attrs = {};
      const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
      let m;
      while ((m = re.exec(line)) !== null) {
        attrs[m[1].toUpperCase()] = m[2].replace(/^"|"$/g, '');
      }
      let uri = '';
      for (let k = i + 1; k < lines.length; k++) {
        const nxt = lines[k].trim();
        if (!nxt) continue;
        if (nxt[0] === '#') continue;
        uri = nxt;
        break;
      }
      if (!uri) continue;
      const res = String(attrs.RESOLUTION || '').match(/^(\d+)x(\d+)$/);
      const bw = Number(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || 0);
      out.push({
        url: (() => { try { return new URL(uri, base || undefined).href; } catch { return uri; } })(),
        kind: 'manifest',
        height: res ? Number(res[2]) : 0,
        width: res ? Number(res[1]) : 0,
        bandwidth: Number.isFinite(bw) ? bw : 0,
        codec: String(attrs.CODECS || ''),
        bytes: 0,
        audio: /audio/i.test(String(attrs.CODECS || '')) && !res
      });
    }
    return out;
  }

  /** "Bu medya zaten indi mi?" — Faz 6 çekirdeği (imza temizliği + süre). */
  function sameDownload(a, b) {
    const ca = typeof a === 'string' ? { url: a } : (a || {});
    const cb = typeof b === 'string' ? { url: b } : (b || {});
    if (!ca.url || !cb.url) return false;
    if (stripSignature(ca.url) === stripSignature(cb.url)) return true;
    const ua = safeUrl(ca.url), ub = safeUrl(cb.url);
    if (ua && ub && ua.origin === ub.origin && pathShape(ca.url) === pathShape(cb.url)) {
      const da = Number(ca.durationMs || 0), db = Number(cb.durationMs || 0);
      if (da && db && Math.abs(da - db) <= 1000) return true;
    }
    return false;
  }

  MV.mediaResolver = {
    stripSignature,
    pathShape,
    kindOf,
    looksLikeManifestUrl,
    looksLikeSegment,
    manifestDir,
    cluster,
    pickForPage,
    mediaIdOf,
    qualityRows,
    variantsFromMaster,
    variantLabel,
    shortCodec,
    bytesFromBandwidth,
    presetLabel,
    sizeLabel,
    heightLabel,
    containerOf,
    directness,
    sameDownload
  };
})(typeof self !== 'undefined' ? self : this);
