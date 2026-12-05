/* capture-rules.js — TEK YER: "bu yakalama kart olabilir mi, hangi kimlikle, hangi ölçüyle?"
 *
 * Neden var: aynı kararlar (kimlik anahtarı, "kart olmaz" kuralları, etiket için gerçek mi ölçü mü)
 * background.js, aggregator.js, social.js ve ui.js içine dağılmıştı. Bir sitede yapılan düzeltme
 * diğerini bozuyordu (ör. IG/FB watch-only kapısı açılınca SoundCloud'un 5 HLS kartı ortaya çıktı).
 * Artık bu kararların TEK kaynağı bu dosya. Çağıranlar karar vermez, sorar.
 *
 * Kural seti (site-bağımsız):
 *   1. KİMLİK: klip kimliği = efg.video_id > videoId > sndcdn track id > assetId > streamId >
 *      normalizeMediaKey(url). Kimlik URL'den türetildiğinde sorgu parametreleri ATILIR (imza/token
 *      her istekte değişir).
 *   2. KİMLİK VAR MI: kimlik yalnız URL'den türediyse ve URL'de sabit bir medya kimliği yoksa,
 *      yakalama yalnız AYNI SAYFADA oynayan medyayı temsil eder (tek karta kabul edilebilir).
 *   3. TEK KART: ikisi de kimlik taşıyorsa → tek kart. Biri kimliksizse → birleştirme YOK.
 *      (Eskiden eşleşmeyen kartlar sessizce birleşiyordu: IG'de 3 kart, SoundCloud'da 5 kart.)
 *   4. GÖRÜNÜRLÜK: içerik tipi medya değilse, parça ise, sessiz önizleme/hotlink ise kart olmaz.
 *   5. ÖLÇÜ: yalnız TAM yanıtın uzunluğu gösterilir; `206`/`Content-Range`, 0 ve <64 KB → ölçü yok.
 *      (Panelde "MP3 · 155.9 KB" / "720P 5 B" = parça boyu yanılgısı buradan geliyordu.)
 *
 * Saf fonksiyonlar; DOM/ağ erişimi yok → testes edilebilir.
 */
(function (root) {
  const MV = (root.MV = root.MV || {});

  const MIN_TRUSTED_BYTES = 64 * 1024;

  function safeUrl(raw) {
    try { return new URL(String(raw || ''), 'https://x.invalid'); } catch { return null; }
  }

  function hostOf(url) {
    const u = safeUrl(url);
    return u ? u.hostname.toLowerCase() : '';
  }

  function resolveUrl(raw, base) {
    try { return new URL(String(raw || ''), base || 'https://x.invalid').href; } catch { return String(raw || ''); }
  }

  /**
   * STREAM ID — siteden bağımsız, KALIP tanıma (v2.6).
   *
   * Eskiden burada site adı geçiyordu (`sndcdn.com`), yani CDN adı çekirdeğe sızmıştı. Artık yalnız
   * yol kalıbına bakılır; hangi CDN'in hangi kalıbı kullandığı `site-profiles.js` verisidir:
   *
   *   `/media/<id>/0/<hash>.128.mp3`        → medya yolu + sayısal kimlik
   *   `/<id>/aac_160k/<uuid>/playlist.m3u8` → kalite klasörü (aac|mp3|opus|flac)_Nk + sayısal kimlik
   *   `/<id>.128.mp3`                       → bitrate'li düz dosya
   *
   * Kimlik `sid:<id>` olarak döner. Sayfa URL'lerinde aynı kalıp aranmaz (yanlış pozitif olur).
   */
  function streamIdFromUrl(url) {
    const u = safeUrl(url);
    if (!u) return null;
    const p = u.pathname;
    const qualityM = p.match(/\/(\d{3,})\/(?:aac|mp3|opus|flac)_\d+k\//i);
    if (qualityM) return 'sid:' + qualityM[1];
    /* `.../media/<urn:…:tracks:148427119>/<uuid>/stream/hls` — API biçimi */
    const urnM = p.match(/\/media\/[^/]*?:(\d{3,})(?:\/|$)/i);
    if (urnM) return 'sid:' + urnM[1];
    const mediaM = p.match(/\/media\/(\d{3,})\//i);
    if (mediaM) return 'sid:' + mediaM[1];
    const fileM = p.match(/\/(\d{5,})\.(?:\d{2,3})\.(?:mp3|opus|m4a)/i);
    if (fileM) return 'sid:' + fileM[1];
    return null;
  }

  /**
   * KANONİK MEDYA KİMLİĞİ — aynı medyanın farklı kaynaklardan gelen kimlikleri tek biçime iner.
   * Örnek: kart üreticisi `sc:148427119`, ağ kalıbı `sid:148427119` diyorsa bunlar AYNI parçadır;
   * farklı yazıldıkları için iki karta bölünmemeli. (image-14: 5 kart → 2 karta düşen ara hâl.)
   */
  function canonicalMediaId(key) {
    const k = String(key || '');
    const m = k.match(/^(?:sc|sid|sc-track|track):(\d{3,})$/i);
    if (m) return 'sid:' + m[1];
    return k;
  }

  /**
   * The identity of the MEDIA (not of this URL).
   * Returns { key, fromUrl } — `fromUrl` false means the key came from explicit metadata.
   */
  function clipIdentity(captureOrUrl) {
    const c = (captureOrUrl && typeof captureOrUrl === 'object') ? captureOrUrl : { url: captureOrUrl };
    const url = c.url || '';
    const agg = MV.aggregator;
    let aggKey = '';
    if (agg && agg.identityOf) {
      try { const id = agg.identityOf(c); if (id) aggKey = String(id); } catch {}
    }
    /* Açık medya kimliği taşıyan bir anahtar varsa o kazanır. `path:`/`iso:` URL'den türetilmiştir,
     * yani medya kimliği DEĞİLDİR — o yüzden aşağıdaki kalıp tanımayı beklemeden dönülmez. */
    if (aggKey && !aggKey.startsWith('path:') && !aggKey.startsWith('iso:')) {
      return { key: canonicalMediaId(aggKey), fromUrl: false };
    }
    const sc = streamIdFromUrl(url);
    if (sc) return { key: canonicalMediaId(sc), fromUrl: false };
    if (c.assetId) return { key: 'asset:' + String(c.assetId), fromUrl: false };
    if (c.streamId) return { key: String(c.streamId), fromUrl: false };
    if (aggKey) return { key: aggKey, fromUrl: true };
    const u = safeUrl(url);
    const path = u ? (u.hostname.toLowerCase() + u.pathname) : String(url).split(/[?#]/)[0];
    return { key: path ? 'iso:' + path : '', fromUrl: true };
  }

  /**
   * "Can these two captures be the same card?" — the rule that stops silent merging of
   * unattributed captures (IG triple cards) without breaking the page-table merge on tube sites.
   */
  function sameMedia(a, b) {
    const ka = clipIdentity(a);
    const kb = clipIdentity(b);
    if (!ka.key || !kb.key) return false;
    if (ka.key === kb.key) return true;
    if (ka.fromUrl !== kb.fromUrl) return false; // one side has no media identity → never merge
    const agg = MV.aggregator;
    if (agg && agg.extractVideoId) {
      const va = c_id(a);
      const vb = c_id(b);
      if (va && vb) return String(va).split('_')[0] === String(vb).split('_')[0];
    }
    return false;
  }

  function c_id(x) {
    const c = (x && typeof x === 'object') ? x : { url: x };
    const agg = MV.aggregator;
    if (c.videoId) return String(c.videoId);
    if (agg && agg.extractVideoId) { try { return agg.extractVideoId(c.url || ''); } catch { return null; } }
    return null;
  }

  /** Track id of a SoundCloud track (used to bind HLS/media streams of the SAME track together). */
  function trackIdOf(captureOrUrl) {
    const c = (captureOrUrl && typeof captureOrUrl === 'object') ? captureOrUrl : { url: captureOrUrl };
    if (c.trackId) return String(c.trackId);
    return streamIdFromUrl(c.url || '') || null;
  }

  /**
   * May this capture become a card at all?
   * `ctx.site` is the page's site (from tab URL), never the CDN's registrable domain.
   */
  function mayCard(capture, ctx) {
    const c = capture || {};
    const o = ctx || {};
    const url = c.url || '';
    if (!url || !/^https?:/i.test(url)) return { ok: false, reason: 'not-http' };
    const ct = String(c.contentType || '').toLowerCase();
    // A manifest is a manifest even when Chrome labels the response `text/plain` (SoundCloud's HLS):
    // it must be re-classified BEFORE the "ignored kind" test, otherwise the card is silently deleted.
    const isManifest = /\.(m3u8|mpd)(\?|#|$)/i.test(url) || /mpegurl|dash\+xml/i.test(ct);
    if (!isManifest && (c.kind === 'ignore' || c.category === 'ignore')) return { ok: false, reason: 'ignored-kind' };
    if (MV.isNoiseUrl && MV.isNoiseUrl(url)) return { ok: false, reason: 'noise' };
    if (MV.isAdHost && MV.isAdHost(url)) return { ok: false, reason: 'ad-host' };
    const isImage = c.category === 'image' || c.kind === 'image' || /^image\//.test(ct);
    if (!isImage) {
      if (MV.isPreviewStream && MV.isPreviewStream(url, ct)) return { ok: false, reason: 'preview' };
      if (!isManifest && MV.isSegmentUrl && MV.isSegmentUrl(url, ct)) return { ok: false, reason: 'segment' };
    }
    // A manifest that Chrome reports as text/plain must still be a manifest, otherwise the card is
    // mis-classified as "ignore" and the HLS reader can never be reached (SoundCloud regression).
    let kind = c.kind;
    let category = c.category;
    if (c.category === 'ignore') category = undefined;
    if (isManifest && (kind === 'ignore' || !kind)) {
      kind = /\.mpd(\?|#|$)/i.test(url) || /dash\+xml/i.test(ct) ? 'dash' : 'hls';
      category = category && category !== 'ignore' ? category : 'video';
      // Audio-first siteler (profil verisi): teslimatın tamamı ses (AAC/MP3 HLS).
      if (MV.siteProfiles && MV.siteProfiles.isAudioFirst && MV.siteProfiles.isAudioFirst(o.pageUrl || url)) {
        category = 'audio';
      }
    }
    if (kind === 'ignore' || !kind) return { ok: false, reason: 'unknown-kind' };
    return { ok: true, kind, category, isManifest };
  }

  /**
   * The ONE-card key for the current page (site-independent).
   * "Which page am I on?" is a property of the SITE, not of the card. Everything else — IG/FB reels,
   * SoundCloud tracks, tube clips — uses the same builder so no site owns its own duplication bug.
   */
  function pageCardKey(pageUrl, fallbackIdentity, mediaKey) {
    const u = safeUrl(pageUrl);
    /* v2.6 — TEK KART KİMLİĞİ MEDYADAN GELİR, SAYFA YOLUNDAN DEĞİL.
     * image-14 kök nedeni: SoundCloud tek parça için 4 yol üretiyor
     * (`/<user>/<slug>`, `/<user>/<slug>/s-<setId>`, `/muzikler/<slug>`, `/muzikler/<slug>/s-<setId>`),
     * pathname'e bağlı anahtar 4 farklı anahtar verdi → 5 kart. Artık:
     *   - `mediaKey` verilmişse kart kimliği odur (yol ne olursa olsun tek kart),
     *   - sayfa yolu medya kimliği taşımıyorsa (keşif/feed: `/discover`) kart katalogdur,
     *     yani tek medya iddiası YOKTUR (KURAL 5). */
    const mk = String(mediaKey || '').trim();
    if (mk) {
      const site = (MV.siteOf ? MV.siteOf(pageUrl) : (u ? u.hostname.split('.').slice(-2)[0] : 'site')) || 'site';
      return 'media:' + site + ':' + mk;
    }
    if (!u) return fallbackIdentity ? 'page:any:' + fallbackIdentity : '';
    const site = (MV.siteOf ? MV.siteOf(pageUrl) : u.hostname.split('.').slice(-2)[0]) || 'site';
    const path = u.pathname.replace(/\/+$/, '');
    const pathless = Boolean(MV.siteProfiles && MV.siteProfiles.isPathless && MV.siteProfiles.isPathless(pageUrl));
    if (pathless) return 'page:' + site + ':catalog';
    if (!path || path === '') return fallbackIdentity ? 'page:' + site + ':root:' + fallbackIdentity : '';
    const trackId = streamIdFromUrl(pageUrl) || '';
    return 'page:' + site + ':' + path + (trackId ? '#' + trackId : '');
  }

  /**
   * The "one page = one card" mode a page belongs to. `watch` = attributes media the page can show,
   * `extract` = the page's own catalogue decides (SoundCloud track id / YouTube style).
   */
  function pageMode(pageUrl) {
    /* `extract` = sitenin kendi kataloğu karar verir (profilde audio-first olan siteler).
     * Karar artık burada site adıyla değil, profil VERİSİYLE verilir. */
    if (MV.siteProfiles && MV.siteProfiles.isAudioFirst) {
      return MV.siteProfiles.isAudioFirst(pageUrl) ? 'extract' : 'watch';
    }
    return 'watch';
  }

  /** Size label shown to the user: only whole-file lengths are trustworthy. */
  function trustedBytes(capture) {
    const c = capture || {};
    const n = Number(c.size || 0);
    if (!Number.isFinite(n) || n < MIN_TRUSTED_BYTES) return null;
    if (c.byteRange || c.contentRange || c.partial) return null;
    if (c.partial === false && n >= MIN_TRUSTED_BYTES) return n;
    return n;
  }

  /** True when a response is a partial (`206`) body, i.e. its length is a CHUNK length, not a file length. */
  function isPartialResponse(statusCode, headers) {
    if (Number(statusCode) === 206) return true;
    const h = headers || {};
    const cr = h['content-range'] || h['Content-Range'];
    return Boolean(cr && /^bytes\s+\d+-\d+\//i.test(String(cr)));
  }

  MV.captureRules = {
    clipIdentity,
    sameMedia,
    mayCard,
    pageCardKey,
    pageMode,
    trackIdOf,
    streamIdFromUrl,
    canonicalMediaId,
    trustedBytes,
    isPartialResponse,
    MIN_TRUSTED_BYTES
  };
})(typeof self !== 'undefined' ? self : this);
