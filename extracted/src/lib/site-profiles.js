/* site-profiles.js — SİTE BİLGİSİ = VERİ (v2.6)
 *
 * Neden var: v2.2–v2.5 arasında her düzeltme `background.js`, `inject-main.js`, `social.js`
 * ve `card-core.js` dosyalarına yeni bir site adı ekledi. Sonuç: "bir yeri düzeltince öteki
 * bozuluyor". Çözüm, site bilgisini TEK bir veri tablosuna taşımak.
 *
 * Sözleşme (mimari çit — tests/architecture.unit.mjs kilitler):
 *   - ÇEKİRDEK dosyalar (capture-rules.js, media-resolver.js) site adı İÇERMEZ.
 *   - Site adı yalnız BURADA yaşar ve yalnızca ÜÇ işi yapar:
 *       hint   → nereye bakılır (ipucu)
 *       order  → aynı medyanın kaynakları hangi sırayla listelenir
 *       pathless → sayfa URL'i medya kimliği taşımıyorsa (ör. /discover) doğru URL nereden gelir
 *   - Profil YOKSA çekirdek tek başına çalışır (yt-dlp `GenericIE` davranışı). Profil yokluğu
 *     hata değil, normal durumdur.
 *
 * Bu dosyada DOM/ağ erişimi yok; saf veri + saf yardımcı.
 */
(function (root) {
  const MV = (root.MV = root.MV || {});

  /* ------------------------------------------------------------------ *
   *  PROFİLLER
   * ------------------------------------------------------------------ */

  const PROFILES = [
    {
      id: 'soundcloud',
      match: /(^|\.)(soundcloud\.com|snd\.sc|on\.soundcloud\.com)$/i,
      kind: 'audio-first',
      /* Sayfanın kendi kataloğunu okuduğumuz yerler (sırayla). */
      hint: ['__sc_hydration', 'api/v2/media', 'player/api/v2/media'],
      /* Aynı sesin kapları: AAC varsa MP3 kopyası listelenmez. */
      order: ['aac_160k', 'aac_96k', 'mp3_1_0', 'mp3_0_0', 'opus_0_0'],
      prefs: ['flac', 'aac_256k', 'aac_160k', 'mp3_1_0', 'aac_96k', 'opus_0_0'],
      /* Kimlik: sayfa yolunda yoksa, sayfanın kendi JSON'undan gelen track id geçerlidir. */
      identityFromPageSource: true,
      pathless: true
    },
    {
      id: 'instagram',
      match: /(^|\.)(instagram\.com|instagr\.am)$/i,
      kind: 'video',
      hint: ['graphql', 'api/v1/media'],
      order: ['mp4'],
      prefs: ['mp4'],
      pathless: false
    },
    {
      id: 'facebook',
      match: /(^|\.)(facebook\.com|fb\.watch|fb\.com)$/i,
      kind: 'video',
      hint: ['graphql', 'video_data'],
      order: ['mp4', 'dash'],
      prefs: ['mp4'],
      pathless: false
    },
    {
      id: 'tiktok',
      match: /(^|\.)(tiktok\.com)$/i,
      kind: 'video',
      hint: ['item_list', 'playurl'],
      order: ['mp4'],
      prefs: ['mp4'],
      pathless: false
    },
    {
      id: 'twitter',
      match: /(^|\.)(x\.com|twitter\.com)$/i,
      kind: 'video',
      hint: ['TweetDetail', 'TweetResultByRestId', 'UserTweets'],
      order: ['mp4'],
      prefs: ['mp4'],
      pathless: false
    },
    {
      id: 'pornhub',
      match: /(^|\.)(pornhub\.com|pornhub\.org)$/i,
      kind: 'video',
      hint: ['flashvars', 'master.m3u8'],
      order: ['hls', 'mp4'],
      prefs: ['hls', 'mp4'],
      pathless: false
    },
    {
      id: 'xvideos',
      match: /(^|\.)(xvideos\.com|xvideos\.es)$/i,
      kind: 'video',
      hint: ['html5player', 'hls'],
      order: ['hls', 'mp4'],
      prefs: ['hls', 'mp4'],
      pathless: false
    }
  ];

  function hostOf(url) {
    try {
      return new URL(String(url || ''), 'https://x.invalid').hostname.toLowerCase();
    } catch {
      return '';
    }
  }

  /** The profile owning this page URL, or null. NULL IS NORMAL. */
  function profileOf(url) {
    const h = hostOf(url);
    if (!h) return null;
    for (const p of PROFILES) {
      if (p.match.test(h)) return p;
    }
    return null;
  }

  function profileIdOf(url) {
    const p = profileOf(url);
    return p ? p.id : null;
  }

  /** Preset/format sırası: profil varsa onun sırası, yoksa boş (çekirdek kendi ölçümüne düşer). */
  function orderOf(url) {
    const p = profileOf(url);
    return p && Array.isArray(p.order) ? p.order : [];
  }

  /** Bir preset adının listedeki yeri; listede yoksa sona düşer (-1 yerine büyük sayı dönmez). */
  function orderIndex(url, presetOrFormat) {
    const list = orderOf(url);
    const s = String(presetOrFormat || '').toLowerCase();
    if (!s || !list.length) return -1;
    for (let i = 0; i < list.length; i++) {
      if (s.indexOf(String(list[i]).toLowerCase()) !== -1) return i;
    }
    return -1;
  }

  /** Sayfa URL'i medya kimliği taşımıyor mu? (ör. SoundCloud `/discover`, `/you/library`) */
  function isPathless(url) {
    const p = profileOf(url);
    if (!p || !p.pathless) return false;
    let u;
    try { u = new URL(url); } catch { return false; }
    const path = u.pathname.replace(/\/+$/, '') || '/';
    if (path === '/' || path === '') return true;
    /* Katalog/keşif yolları: /discover, /stream, /you, /search, /tags/… */
    return /^\/(discover|stream|you|search|tags|charts|upload|feed|notifications|messages|settings|library|muzikler)(\/|$)/i.test(path);
  }

  /** Audio-first site mi? (kart kategorisi) */
  function isAudioFirst(url) {
    const p = profileOf(url);
    return Boolean(p && p.kind === 'audio-first');
  }

  /** Profil listesi (test/teşhis için). */
  function all() {
    return PROFILES.map((p) => ({ id: p.id, kind: p.kind, order: p.order.slice() }));
  }

  MV.siteProfiles = {
    all,
    profileOf,
    profileIdOf,
    orderOf,
    orderIndex,
    isPathless,
    isAudioFirst
  };
})(typeof self !== 'undefined' ? self : this);
