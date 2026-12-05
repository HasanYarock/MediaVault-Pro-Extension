/* ui.js — Shared UI controller for both Popup (popup.html) and Side Panel (sidepanel.html).
 * Features:
 *   - Unified Social/Post Grouping Card with Quality Selector (`1080p HD`, `720p`, `MSE Tampon`)
 *   - Per-card one-click Multi-Format Conversion Menu (MP4, MKV, WebM, MP3 VBR/320/192/128, M4A, OPUS, WAV, SRT/VTT)
 *   - YouTube Live Stream Probe (4K/2K/1080p selector + multi-language audio tracks + subtitles)
 *   - Bulk Image Gallery ("Tümünü Seç" / "Seçimi Kaldır" + min size filter + Streaming ZIP64 Download)
 *   - Live Queue with Speed (MB/s), Progress %, Cancel, "Tamamlananları Temizle" & "Tüm Listeyi Temizle"
 *   - Full Advanced Settings Tab (Template, Default Quality, MP3 Bitrate, Concurrency 1-8, Min Image Size, Floating Bar, OPFS Clear) */
(function () {
  const MV = self.MV;
  const app = document.getElementById('app');
  const isPopup = document.body.classList.contains('mode-popup');
  const cssEsc = (typeof CSS !== 'undefined' && CSS.escape)
    ? CSS.escape.bind(CSS)
    : (s) => String(s).replace(/["\\]/g, '\\$&');

  const DEFAULT_TPL = (MV && MV.DEFAULT_FILENAME_TEMPLATE) || 'MediaVault/{site}/{category}/{title}_{resolution}.{ext}';

  const state = {
    tab: 'media',        // 'media' | 'images' | 'queue' | 'settings'
    backgroundVideosOpen: false,
    filter: 'all',       // 'all' | 'video' | 'audio' | 'subtitle'
    tabId: null,
    tabUrl: '',
    tabTitle: '',
    items: [],
    jobs: [],
    history: [],
    settings: {
      autoFolder: true,
      filenameTemplate: DEFAULT_TPL,
      defaultVideoFormat: 'mp4',
      defaultMp3Bitrate: 320,
      preferredHeight: 1080,
      concurrency: 6,
      lowResource: false,
      minImageSizeKb: 25,
      floatingBar: true
    },
    selectedImages: new Set(),
    seenImageIds: new Set(),
    ytProbes: new Map(), // videoId -> { loading, meta, heights, audioTracks, subtitles, error }
    socialProbes: new Map(), // cardId -> { loading, done }
    opfsStats: null,     // { sessions, files, bytes }
    opfsMessage: ''
  };

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtBytes(n) {
    if (!n || n <= 0) return '0 B';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
    return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  function fmtSpeed(bps) {
    if (!bps || bps <= 0) return '';
    return fmtBytes(bps) + '/s';
  }

  function getFilteredImages() {
    const minBytes = Math.max(0, Number(state.settings.minImageSizeKb || 0)) * 1024;
    return state.items.filter((i) => {
      if (i.category !== 'image') return false;
      if (minBytes > 0 && i.size && i.size > 0 && i.size < minBytes) return false;
      return true;
    });
  }

  function syncNewImagesSelection() {
    const imgs = getFilteredImages();
    for (const im of imgs) {
      if (!state.seenImageIds.has(im.id)) {
        state.seenImageIds.add(im.id);
        state.selectedImages.add(im.id);
      }
    }
  }

  async function refreshOpfsStats() {
    const r = await MV.sendBG({ type: MV.MSG.GET_OPFS_STATS });
    if (r && r.ok) {
      state.opfsStats = { sessions: r.sessions || 0, files: r.files || 0, bytes: r.bytes || 0 };
      if (state.tab === 'settings') render();
    }
  }

  async function refreshAll() {
    const qpTabId = (() => {
      try {
        const raw = new URLSearchParams(location.search).get('tabId');
        return raw != null && /^\d+$/.test(raw) ? Number(raw) : undefined;
      } catch { return undefined; }
    })();
    const res = await MV.sendBG(qpTabId != null ? { type: MV.MSG.GET_STATE, tabId: qpTabId } : { type: MV.MSG.GET_STATE });
    if (res && res.ok) {
      if (state.tabId !== res.tabId) {
        state.selectedImages.clear();
        state.seenImageIds.clear();
      }
      state.tabId = res.tabId;
      state.tabUrl = res.tabUrl || '';
      state.tabTitle = res.tabTitle || '';
      state.items = res.items || [];
      state.jobs = res.jobs || [];
      state.history = res.history || [];
      if (res.settings) state.settings = Object.assign({}, state.settings, res.settings);
      syncNewImagesSelection();
      for (const it of state.items) {
        if (it.kind === 'youtube' && it.videoId && !state.ytProbes.has(it.videoId)) {
          probeYoutubeItem(it.videoId);
        } else if (it.kind === 'youtube' && !it.videoId && !state.ytProbes.has('tab:' + state.tabId)) {
          // v2.1.1: a YouTube card without a videoId still needs the engine probe, otherwise the
          // card can never show qualities and the download can never resolve a stream.
          probeYoutubeItem(null);
        } else if ((it.site === 'instagram' || it.site === 'facebook') && it.category === 'video' && it.kind !== 'mse') {
          const probeState = state.socialProbes.get(it.id);
          // Re-probe whenever the watch card identity changed or it still has no quality ladder.
          const stale = !probeState || (probeState.forKey && probeState.forKey !== it.key) ||
            (!probeState.loading && (!Array.isArray(it.variants) || it.variants.length === 0));
          if (stale && (it.nowPlaying || it.watchOnly || state.items.filter((x) => x.category === 'video' && x.kind !== 'mse').length === 1)) {
            probeSocialItem(it);
          }
        }
      }
    }
    render();
  }

  async function probeSocialItem(item) {
    if (!item || !item.id) return;
    const prevProbe = state.socialProbes.get(item.id);
    if (prevProbe && prevProbe.loading) return;
    if (prevProbe && prevProbe.forKey === item.key && prevProbe.done && !prevProbe.stale) return;
    state.socialProbes.set(item.id, { loading: true, forKey: item.key });
    render();
    try {
      const res = await MV.sendBG({
        type: MV.MSG.PROBE_SOCIAL || 'MV_PROBE_SOCIAL',
        tabId: state.tabId,
        cardId: item.id,
        shortcode: item.shortcode || null,
        videoId: item.videoId || null
      });
      state.socialProbes.set(item.id, { loading: false, done: true, forKey: item.key });
      if (res && res.ok && Array.isArray(res.items) && res.items.length) {
        state.items = res.items;
        syncNewImagesSelection();
      }
    } catch {
      state.socialProbes.set(item.id, { loading: false, done: true, forKey: item.key });
    }
    render();
  }

  async function probeYoutubeItem(videoId) {
    const probeKey = videoId || ('tab:' + state.tabId);
    state.ytProbes.set(probeKey, { loading: true });
    render();
    const res = await MV.sendBG({ type: MV.MSG.PROBE_YOUTUBE, tabId: state.tabId, videoId });
    if (!res || !res.ok) {
      state.ytProbes.set(probeKey, { loading: false, error: (res && res.error) || 'Akış bilgisi alınamadı' });
      render();
      return;
    }
    const heightsSet = new Set();
    const audioMap = new Map();
    for (const s of (res.streams || [])) {
      if (s.hasVideo && s.height) heightsSet.add(s.height);
      if (s.hasAudio && !s.hasVideo) {
        const lang = s.language || 'default';
        if (!audioMap.has(lang)) {
          audioMap.set(lang, { lang, label: s.audioDisplayName || lang, isDefault: s.isDefaultAudio });
        }
      }
    }
    const heights = Array.from(heightsSet).sort((a, b) => b - a);
    state.ytProbes.set(probeKey, {
      loading: false,
      meta: res.meta || {},
      heights: heights.length ? heights : [2160, 1440, 1080, 720, 480, 360],
      audioTracks: Array.from(audioMap.values()),
      subtitles: (res.meta && res.meta.subtitles) || []
    });
    render();
  }

  function formatOptionsHtml(item) {
    if (item.kind === 'subtitle' || item.category === 'subtitle') {
      return `
        <option value="srt">SRT Altyazı (.srt)</option>
        <option value="vtt">WebVTT Altyazı (.vtt)</option>
      `;
    }
    if (item.site === 'soundcloud' && item.kind === 'hls') {
      /* v2.6.3 — `mp4` seçeneği bir SES kaynağı için video konteyneri istiyordu; ffmpeg video
       * akışı bulamayınca `out.mp4` üretemiyordu (image-16/17). Ses kartı yalnız ses kapları önerir. */
      return `<option value="m4a">M4A — Orijinal ses (yeniden kodlama yok)</option>
        <option value="mp3">MP3 — 320 kbps</option>
        <option value="mp3-192">MP3 — 192 kbps</option>
        <option value="mp3-128">MP3 — 128 kbps</option>
        <option value="wav">WAV — PCM</option>`;
    }
    const mp3Def = Number(state.settings.defaultMp3Bitrate) || 320;
    if (item.kind === 'audio' || item.category === 'audio') {
      return `
        <option value="mp3-vbr">MP3 — Hızlı VBR (-q:a 4)</option>
        <option value="mp3" ${mp3Def === 320 ? 'selected' : ''}>MP3 — 320 kbps</option>
        <option value="mp3-192" ${mp3Def === 192 ? 'selected' : ''}>MP3 — 192 kbps</option>
        <option value="mp3-128" ${mp3Def === 128 ? 'selected' : ''}>MP3 — 128 kbps</option>
        <option value="m4a" ${mp3Def ? '' : 'selected'}>M4A / AAC (yeniden kodlama yok)</option>
        <option value="opus">OPUS / OGG</option>
        <option value="wav">WAV (PCM Kayıpsız)</option>
      `;
    }
    // v2.1.2 — an AUDIO card (SoundCloud track, podcast, m4a stream) has no video track: offering
    // "MP4 Video (.mp4)" there was misleading. Audio-only sites get an audio-first list.
    if (item.site === 'soundcloud' || item.streamFormat === 'audio' || (item.container && ['mp3', 'm4a', 'aac', 'opus', 'ogg', 'flac'].includes(String(item.container).toLowerCase()))) {
      return `
        <optgroup label="Ses Formatları">
          <option value="mp3" ${mp3Def === 320 ? 'selected' : ''}>MP3 — 320 kbps (.mp3)</option>
          <option value="mp3-320" ${mp3Def === 320 ? 'selected' : ''}>MP3 — 320 kbps (yeniden kodla)</option>
          <option value="mp3-192">MP3 — 192 kbps (.mp3)</option>
          <option value="mp3-128">MP3 — 128 kbps (.mp3)</option>
          <option value="m4a">M4A / AAC — orijinal (.m4a)</option>
          <option value="opus">OPUS / OGG (.opus)</option>
          <option value="wav">WAV — PCM kayıpsız (.wav)</option>
        </optgroup>
      `;
    }
    const def = state.settings.defaultVideoFormat || 'mp4';
    return `
      <optgroup label="Video Formatları (Otomatik Ses Birleştirme)">
        <option value="mp4" ${def === 'mp4' ? 'selected' : ''}>MP4 Video (.mp4)</option>
        <option value="mkv" ${def === 'mkv' ? 'selected' : ''}>MKV Video (.mkv)</option>
        <option value="webm" ${def === 'webm' ? 'selected' : ''}>WebM Video (.webm)</option>
      </optgroup>
      <optgroup label="Tek Tıkla Ses Çıkar & Dönüştür (Turbo Demux)">
        <option value="mp3-vbr">MP3 — Hızlı VBR (.mp3)</option>
        <option value="mp3">MP3 — 320 kbps (.mp3)</option>
        <option value="mp3-192">MP3 — 192 kbps (.mp3)</option>
        <option value="mp3-128">MP3 — 128 kbps (.mp3)</option>
        <option value="m4a">M4A / AAC (.m4a)</option>
        <option value="opus">OPUS / OGG (.opus)</option>
        <option value="wav">WAV PCM (.wav)</option>
      </optgroup>
    `;
  }

  const THUMB_PLACEHOLDER_SVG = `<div class="card-thumb-placeholder" aria-label="Medya önizleme"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg></div>`;

  function getThumbnailChain(item) {
    const out = [];
    const seen = new Set();
    const push = (u) => {
      if (typeof u !== 'string') return;
      const t = u.trim();
      if (!t || (!/^https?:\/\//i.test(t) && !/^data:image\/(?!svg)/i.test(t)) || seen.has(t)) return;
      if (MV.social && MV.social.isGenericSiteIcon && MV.social.isGenericSiteIcon(t)) return;
      seen.add(t);
      out.push(t);
    };
    if (Array.isArray(item.thumbnailCandidates)) {
      for (const c of item.thumbnailCandidates) push(c);
    }
    push(item.thumbnail);
    return out;
  }

  function renderThumbHtml(item) {
    const chain = getThumbnailChain(item);
    if (!chain.length) {
      return `<div class="card-thumb-wrap" data-thumb-state="placeholder">${THUMB_PLACEHOLDER_SVG}</div>`;
    }
    return `<div class="card-thumb-wrap" data-thumb-state="loading"><img class="card-thumb js-card-thumb" src="${esc(chain[0])}" data-candidates="${esc(JSON.stringify(chain))}" data-idx="0" alt="${esc(item.title || 'Medya')}" referrerpolicy="no-referrer" /></div>`;
  }

  /** v2.1: the hero card shows live progress for the job that belongs to it, if one exists. */
  function heroProgressHtml(item) {
    if (!item.nowPlaying) return '';
    const jobs = state.jobs || [];
    const job = jobs.find((j) => j.id === item.jobId || (j.title && item.title && j.title === item.title) ||
      (j.media && (j.media.id === item.id || j.media.videoId === item.videoId)));
    if (!job) return '';
    const pct = Math.max(0, Math.min(100, job.progress || 0));
    const running = job.status === 'running' || job.status === 'queued';
    const tone = job.status === 'error' ? 'color:#fca5a5' : (running ? 'color:#94a3b8' : 'color:#6ee7b7');
    const stateTxt = job.error || (job.status === 'done' ? 'Tamamlandı' : (job.state || job.status || ''));
    return `<div class="progress-wrap"><div class="progress-bar" style="width:${pct}%"></div></div>
        <div class="job-meta"><span style="${tone}">${esc(stateTxt)}</span><span>${job.speedBps ? esc(fmtSpeed(job.speedBps)) + ' · ' : ''}${pct}%</span></div>`;
  }

  function renderMediaCard(item) {
    if (item.drm || item.kind === 'drm') {
      return `
        <div class="card drm-card">
          <div class="card-title">🔒 ${esc(item.title || 'DRM korumalı içerik desteklenmiyor')}</div>
          <div class="badges">
            <span class="badge kind-drm">DRM KORUMALI (${esc(item.keySystem || 'Widevine/CENC')})</span>
          </div>
          <div style="font-size:11.5px;color:#fecaca;">
            DRM korumalı içerik desteklenmiyor. Şifreli akışlar bozuk dosya üretmemek için engellendi.
          </div>
        </div>
      `;
    }

    const isSocialEngineCard = (item.site === 'instagram' || item.site === 'facebook') && item.category === 'video' && item.kind !== 'mse';
    // v2.5 — a page whose catalogue is the page itself (SoundCloud) gets the SAME single-card UX:
    // one card, one quality/format row, no "Other captured" pile.
    const isPageCard = item.singleCard === true || Boolean(item.trackId);
    const badges = [];
    if (item.nowPlaying) badges.push(`<span class="badge now-playing">▶ ŞU AN OYNATILIYOR</span>`);
    // v2.5 — size is shown for EVERY card kind (it used to be inside the non-engine branch only), and
    // only when the number is a WHOLE-file length: a `206`/Content-Range length is a chunk, not a file.
    const cardBytes = (MV.captureRules && MV.captureRules.trustedBytes(item)) || null;
    if (cardBytes) badges.push(`<span class="badge">${esc(fmtBytes(cardBytes))}</span>`);
    if (item.kind === 'youtube') badges.push(`<span class="badge kind-youtube">YOUTUBE ENGINE</span>`);
    else if (item.site === 'instagram' && isSocialEngineCard) {
      badges.push(`<span class="badge kind-instagram">INSTAGRAM ENGINE</span>`);
      if (item.hasPairedAudio || item.pairedAudioUrl) badges.push(`<span class="badge kind-dash">VIDEO (SESLİ) · AUTO-MUX</span>`);
      else if (item.fileTracks && item.fileTracks.hasAudio) badges.push(`<span class="badge kind-dash">VIDEO (SESLİ)</span>`);
      else if (item.fileTracks) badges.push(`<span class="badge kind-warn">SES KANALI YOK · YALNIZ GÖRÜNTÜ</span>`);
    } else if (item.site === 'facebook' && isSocialEngineCard) {
      badges.push(`<span class="badge kind-facebook">FACEBOOK ENGINE</span>`);
      if (item.hasPairedAudio || item.pairedAudioUrl) badges.push(`<span class="badge kind-dash">VIDEO (SESLİ) · AUTO-MUX</span>`);
      else if (item.fileTracks && item.fileTracks.hasAudio) badges.push(`<span class="badge kind-dash">VIDEO (SESLİ)</span>`);
      else if (item.fileTracks) badges.push(`<span class="badge kind-warn">SES KANALI YOK · YALNIZ GÖRÜNTÜ</span>`);
    } else if (isPageCard) {
      // The site's own catalogue is the card: badge it so it is obvious WHY there is exactly one card.
      badges.push(`<span class="badge kind-hls">${esc(String(item.site || 'SAYFA').toUpperCase())} · SAYFANIN KENDİ KAYNAĞI</span>`);
      if (Array.isArray(item.variants) && item.variants.length > 1) {
        badges.push(`<span class="badge">${item.variants.length} KAYNAK</span>`);
      }
    }
    else if (item.kind === 'hls') badges.push(`<span class="badge kind-hls">HLS + SES AUTO-MUX</span>`);
    else if (item.kind === 'dash') badges.push(`<span class="badge kind-dash">DASH AUTO-MUX</span>`);
    else if (item.hasPairedAudio || item.pairedAudioUrl) badges.push(`<span class="badge kind-dash">VIDEO (SESLİ) · AUTO-MUX</span>`);
    else if (item.kind === 'mse') badges.push(`<span class="badge kind-mse">MSE CANLI TAMPON</span>`);
    else badges.push(`<span class="badge">${esc((item.container || item.kind || 'MEDYA').toUpperCase())}</span>`);

    if (!isSocialEngineCard && item.kind !== 'youtube') {
      if (Array.isArray(item.variants) && item.variants.length > 1) {
        badges.push(`<span class="badge">${item.variants.length} KALİTE SEÇENEĞİ</span>`);
      } else if (item.resolution || item.qualityLabel) {
        badges.push(`<span class="badge">${esc(item.resolution || item.qualityLabel)}</span>`);
      }
      if (item.site) badges.push(`<span class="badge">${esc(item.site)}</span>`);
    } else if (item.kind === 'youtube') {
      if (item.site) badges.push(`<span class="badge">${esc(item.site)}</span>`);
    } else if (isSocialEngineCard) {
      const sp = state.socialProbes.get(item.id);
      if (sp && sp.loading) badges.push(`<span class="badge">Kaliteler Çözümleniyor…</span>`);
    }

    const prefH = Number(state.settings.preferredHeight) || 1080;
    let extraSelectors = '';
    let subButtons = '';

    if (item.kind === 'youtube' && item.videoId) {
      const p = state.ytProbes.get(item.videoId) || state.ytProbes.get('tab:' + state.tabId);
      if (p && p.loading) {
        badges.push(`<span class="badge">4K / Ses İzleri Çözümleniyor…</span>`);
      } else if (p && p.error) {
        badges.push(`<span class="badge kind-drm">${esc(p.error)}</span>`);
      } else if (p) {
        if (p.meta && p.meta.title) item.title = p.meta.title;
        const availHeights = p.heights || [2160, 1440, 1080, 720, 480, 360];
        const chosenH = availHeights.find((h) => h <= prefH) || availHeights[0];
        const heightOpts = availHeights.map((h) => {
          const lbl = h >= 2160 ? `4K (${h}p)` : h >= 1440 ? `2K (${h}p)` : h === 1080 ? '1080p Full HD' : `${h}p`;
          return `<option value="${h}" ${h === chosenH ? 'selected' : ''}>${lbl}</option>`;
        }).join('');

        let audioOpts = `<option value="default">Varsayılan Ses</option>`;
        for (const a of (p.audioTracks || [])) {
          audioOpts += `<option value="${esc(a.lang)}">${esc(a.label)} (${esc(a.lang)})</option>`;
        }
        if ((p.audioTracks || []).length > 1) {
          audioOpts += `<option value="all">Tüm Ses İzleri (Çoklu Ses MKV)</option>`;
        }

        extraSelectors = `
          <div class="controls-row">
            <select class="grow js-height" data-id="${esc(item.id)}" title="Çözünürlük">${heightOpts}</select>
            <select class="grow js-audiolang" data-id="${esc(item.id)}" title="Ses Dili / Dublaj">${audioOpts}</select>
          </div>
        `;
        if (p.subtitles && p.subtitles.length) {
          const subOpts = p.subtitles.map((s) => `<option value="${esc(s.language)}">${esc(s.name)} (${esc(s.language)})</option>`).join('');
          subButtons = `
            <div class="controls-row">
              <select class="grow js-sublang" data-id="${esc(item.id)}">${subOpts}</select>
              <button class="btn btn-ghost js-dl-sub" data-id="${esc(item.id)}" data-fmt="srt">SRT İndir</button>
              <button class="btn btn-ghost js-dl-sub" data-id="${esc(item.id)}" data-fmt="vtt">VTT İndir</button>
            </div>
          `;
        }
      }
    } else if (isPageCard && Array.isArray(item.variants) && item.variants.length) {
      // The page's own source list (SoundCloud: AAC HLS + MP3, picked by container/bitrate). No height
      // dedupe: every entry is a REAL deliverable of the site, not a resolution clone.
      const opts = item.variants.map((v, idx) => {
        const lbl = v.label || (v.kind === 'hls' ? 'HLS · Orijinal' : String(v.container || '').toUpperCase());
        return `<option value="${idx}" ${idx === 0 ? 'selected' : ''}>${esc(lbl)}</option>`;
      }).join('');
      extraSelectors = `
        <div class="controls-row">
          <select class="grow js-variant" data-id="${esc(item.id)}" title="Kaynak / Kalite">${opts}</select>
        </div>
      `;
    } else if (isSocialEngineCard || (Array.isArray(item.variants) && item.variants.length > 1)) {
      // Exact YouTube-style 2-column Quality + Audio selector row for Instagram / Facebook Engine cards
      const rawVariants = (Array.isArray(item.variants) && item.variants.length)
        ? item.variants
        : [{
            id: 'primary',
            label: item.resolution ? `${item.resolution}` : 'Orijinal Kalite',
            height: item.height || 0,
            kind: item.kind,
            hasPairedAudio: Boolean(item.hasPairedAudio || item.pairedAudioUrl),
            streamRole: item.streamRole || null
          }];
      // Deduplicate identical-height codec clones on IG/FB so the dropdown matches YouTube's clean height list (1080p Full HD, 720p HD, 480p, 360p)
      const displayEntries = [];
      const seenHeights = new Set();
      rawVariants.forEach((v, idx) => {
        if (isSocialEngineCard && v.kind === 'mse' && rawVariants.some((x) => x.kind !== 'mse')) return;
        const hKey = v.height > 0 ? String(v.height) : (v.label || String(idx));
        if (isSocialEngineCard && seenHeights.has(hKey)) return;
        seenHeights.add(hKey);
        displayEntries.push({ v, idx });
      });
      const listToShow = displayEntries.length ? displayEntries : rawVariants.map((v, idx) => ({ v, idx }));
      const bestEntry = listToShow.find((e) => e.v.kind !== 'mse' && e.v.height > 0 && e.v.height <= prefH) || listToShow[0];
      const varOpts = listToShow.map((e) => {
        const sel = (e.idx === bestEntry.idx) ? 'selected' : '';
        const cleanOptLabel = isSocialEngineCard
          ? (String(e.v.label || '').replace(/\s*·\s*Video\s*\(Sesli\)\s*$/i, '').trim() || 'Orijinal Kalite')
          : e.v.label;
        return `<option value="${e.idx}" ${sel}>${esc(cleanOptLabel)}</option>`;
      }).join('');
      const hasAudioTrack = Boolean(
        item.hasPairedAudio || item.pairedAudioUrl ||
        (item.fileTracks && item.fileTracks.hasAudio) ||
        (item.streamRole === 'progressive' && !item.fileTracks) ||
        rawVariants.some((v) => v.hasPairedAudio || v.pairedAudioUrl || (v.streamRole === 'progressive' && !item.fileTracks))
      );
      const audioModeHtml = isSocialEngineCard ? `
        <select class="grow js-audiomode" data-id="${esc(item.id)}" title="Ses Seçeneği">
          <option value="mux" selected>${hasAudioTrack ? 'Video + Ses (Varsayılan)' : 'Varsayılan Akış'}</option>
          ${hasAudioTrack ? '<option value="audio_only">Sadece Ses (M4A / MP3)</option>' : ''}
        </select>
      ` : '';
      // v2.7 — referans kart paritesi her sitede: master'daki ayrı ses izleri ve altyazılar karta gelir.
      const hlsAudio = Array.isArray(item.hlsAudioTracks) ? item.hlsAudioTracks : [];
      const hlsAudioHtml = (!isSocialEngineCard && hlsAudio.length > 1) ? `
        <select class="grow js-audiolang" data-id="${esc(item.id)}" title="Ses İzi / Dublaj">
          <option value="default" selected>Varsayılan Ses</option>
          ${hlsAudio.map((a) => `<option value="${esc(a.lang)}">${esc(a.name)} (${esc(a.lang)})</option>`).join('')}
        </select>
      ` : '';
      extraSelectors = `
        <div class="controls-row">
          <select class="grow js-variant" data-id="${esc(item.id)}" title="Çözünürlük / Kalite">${varOpts}</select>
          ${audioModeHtml}${hlsAudioHtml}
        </div>
      `;
      const hlsSubs = Array.isArray(item.hlsSubtitles) ? item.hlsSubtitles : [];
      if (hlsSubs.length && !subButtons) {
        subButtons = `
          <div class="controls-row">
            <select class="grow js-sublang" data-id="${esc(item.id)}">${hlsSubs.map((t) => `<option value="${esc(t.lang)}">${esc(t.name)} (${esc(t.lang)})</option>`).join('')}</select>
            <button class="btn btn-ghost js-dl-sub" data-id="${esc(item.id)}" data-fmt="srt">SRT İndir</button>
            <button class="btn btn-ghost js-dl-sub" data-id="${esc(item.id)}" data-fmt="vtt">VTT İndir</button>
          </div>
        `;
      }
    } else if (item.kind === 'hls' || item.kind === 'dash') {
      extraSelectors = `
        <div class="controls-row">
          <select class="grow js-height" data-id="${esc(item.id)}" title="Maksimum Kalite">
            <option value="2160" ${prefH >= 2160 ? 'selected' : ''}>En Yüksek (4K / 1080p)</option>
            <option value="1080" ${prefH === 1080 ? 'selected' : ''}>1080p Full HD</option>
            <option value="720" ${prefH === 720 ? 'selected' : ''}>720p HD</option>
            <option value="480" ${prefH <= 480 ? 'selected' : ''}>480p SD</option>
          </select>
        </div>
      `;
    }

    if (item.kind === 'mse' && (!item.variants || item.variants.length <= 1)) {
      return `
        <div class="card" data-card-id="${esc(item.id)}" data-video-id="${esc(item.videoId || '')}">
          <div class="card-header">
            ${renderThumbHtml(item)}
            <div class="card-head-meta">
              <div class="card-title">${esc(item.title || 'MSE Canlı Tampon')}</div>
              <div class="badges">${badges.join('')}</div>
            </div>
          </div>
          <div class="controls-row">
            <button class="btn js-dl" data-id="${esc(item.id)}" style="width:100%;">Canlı MSE Tamponunu Kaydet (${esc(fmtBytes(item.size))})</button>
          </div>
        </div>
      `;
    }

    // v2.5 — strip BOTH the identity bracket and any raw media URL that leaked into the title.
    const displayTitle = (MV.social && MV.social.stripRawUrlFromTitle)
      ? (MV.social.stripRawUrlFromTitle(item.title || '')
          || MV.social.stripIdentityBracketSuffix(item.title || '')
          || 'Medya')
      : (item.title || 'Medya');

    return `
      <div class="card${item.nowPlaying ? ' card-pinned' : ''}" data-card-id="${esc(item.id)}" data-video-id="${esc(item.videoId || '')}">
        <div class="card-header">
          ${renderThumbHtml(item)}
          <div class="card-head-meta">
            <div class="card-title">${item.nowPlaying ? '▶ ' : ''}${esc(displayTitle)}</div>
            <div class="badges">${badges.join('')}</div>
          </div>
        </div>
        ${extraSelectors}
        ${heroProgressHtml(item)}
        <div class="controls-row">
          <select class="grow js-fmt" data-id="${esc(item.id)}" title="Hedef Dönüştürme Formatı">
            ${formatOptionsHtml(item)}
          </select>
          <button class="btn js-dl" data-id="${esc(item.id)}">İndir & Dönüştür</button>
        </div>
        ${subButtons}
      </div>
    `;
  }

  function renderMediaTab() {
    const nonImages = state.items.filter((i) => i.category !== 'image');
    const filtered = nonImages.filter((i) => {
      if (state.filter === 'all') return true;
      if (state.filter === 'video') return i.category === 'video' || i.kind === 'hls' || i.kind === 'dash' || i.kind === 'youtube' || i.kind === 'mse';
      if (state.filter === 'audio') return i.category === 'audio';
      if (state.filter === 'subtitle') return i.category === 'subtitle';
      return true;
    });

    filtered.sort((a, b) => {
      if (Boolean(a.nowPlaying) !== Boolean(b.nowPlaying)) return a.nowPlaying ? -1 : 1;
      return 0;
    });

    const chips = [
      ['all', `Tümü (${nonImages.length})`],
      ['video', 'Video / Akış'],
      ['audio', 'Ses'],
      ['subtitle', 'Altyazı']
    ].map(([id, lbl]) => `<button class="chip ${state.filter === id ? 'active' : ''} js-chip" data-filter="${id}">${lbl}</button>`).join('');

    let body;
    const isVideo = (i) => i.category === 'video' || ['youtube', 'hls', 'dash', 'mse'].includes(i.kind);
    const hasEngineCard = filtered.some((i) => i.kind === 'youtube' || ((i.site === 'instagram' || i.site === 'facebook') && isVideo(i) && i.kind !== 'mse'));
    // When a real Engine/stream card exists, never show standalone MSE buffer above it
    const displayFiltered = hasEngineCard
      ? filtered.filter((i) => !(i.kind === 'mse' && i.site === 'youtube'))
      : filtered;

    // v5: on live Instagram/Facebook the extension captures ONLY the watched media, so collapse the
    // legacy "Diğer yakalanan videolar" pile — a single clean YouTube-style card must remain.
    // v2.5 — ONE PAGE = ONE CARD, decided by capture-rules (not by an IG/FB URL test). A page whose
    // catalogue is the page itself (SoundCloud) used to show one card per network capture (5 cards:
    // 2 MP3 + 3 HLS) because this gate only knew about instagram.com / facebook.com.
    const pageMode = (MV.captureRules && state.tabUrl) ? MV.captureRules.pageMode(state.tabUrl) : 'watch';
    if (pageMode === 'extract') {
      const single = displayFiltered.find((i) => i.singleCard || i.trackId) || null;
      if (single) {
        const restList = displayFiltered.filter((i) => i !== single);
        const others = restList.filter((i) => isVideo(i));
        body = renderMediaCard(single) +
          (others.length ? `<details class="background-videos"><summary>Diğer yakalanan akışlar (${others.length})</summary>${others.map(renderMediaCard).join('')}</details>` : '') +
          restList.filter((i) => !isVideo(i)).map(renderMediaCard).join('');
        return `
        <div class="chip-bar">
          ${chips}
          ${nonImages.length ? `<button class="chip js-clear" style="margin-left:auto;">Temizle</button>` : ''}
        </div>
        <div class="content">${body}</div>
      `;
      }
    }

    const isSocialSiteTab = Boolean(MV.social && MV.social.isSocialSiteUrl && MV.social.isSocialSiteUrl(state.tabUrl || ''));
    const socialWatchCards = isSocialSiteTab
      ? displayFiltered.filter((i) => (i.site === 'instagram' || i.site === 'facebook') && isVideo(i) && i.kind !== 'mse')
      : [];
    if (isSocialSiteTab && socialWatchCards.length) {
      const watchCard = socialWatchCards.find((i) => i.watchOnly) || socialWatchCards[0];
      const restOfList = displayFiltered.filter((i) => i !== watchCard);
      const others = restOfList.filter((i) => isVideo(i) && i.site !== 'instagram' && i.site !== 'facebook');
      body = renderMediaCard(watchCard) +
        (others.length ? `<details class="background-videos"><summary>Diğer yakalanan videolar (${others.length})</summary>${others.map(renderMediaCard).join('')}</details>` : '') +
        restOfList.filter((i) => !isVideo(i)).map(renderMediaCard).join('');
      return `
        <div class="chip-bar">
          ${chips}
          ${nonImages.length ? `<button class="chip js-clear" style="margin-left:auto;">Temizle</button>` : ''}
        </div>
        <div class="content">${body}</div>
      `;
    }

    let pinned = displayFiltered.filter((i) => i.nowPlaying && i.kind !== 'mse');
    // On Instagram/Facebook feed pages where multiple reels prefetched before `play` pinned one,
    // elevate the best active Engine video card cleanly (matching YouTube's single-card UX)
    // and collapse remaining prefetched reels into <details class="background-videos">.
    if (!pinned.length && displayFiltered.length > 1) {
      const socialVideos = displayFiltered.filter((i) => (i.site === 'instagram' || i.site === 'facebook') && isVideo(i) && i.kind !== 'mse');
      if (socialVideos.length >= 1) {
        const ranked = socialVideos.slice().sort((a, b) => {
          const aReady = (a.hasPairedAudio || a.streamRole === 'progressive') ? 1 : 0;
          const bReady = (b.hasPairedAudio || b.streamRole === 'progressive') ? 1 : 0;
          if (bReady !== aReady) return bReady - aReady;
          const aVars = (a.variants && a.variants.length) || 0;
          const bVars = (b.variants && b.variants.length) || 0;
          if (bVars !== aVars) return bVars - aVars;
          return (b.seenAt || 0) - (a.seenAt || 0);
        });
        pinned = [ranked[0]];
      }
    }

    if (pinned.length) {
      const pinnedIds = new Set(pinned.map((p) => p.id));
      const others = displayFiltered.filter((i) => !pinnedIds.has(i.id) && isVideo(i));
      const remaining = displayFiltered.filter((i) => !pinnedIds.has(i.id) && !isVideo(i));
      body = pinned.map(renderMediaCard).join('') + (others.length ? `<details class="background-videos" ${state.backgroundVideosOpen ? 'open' : ''}><summary>Diğer yakalanan videolar (${others.length})</summary>${others.map(renderMediaCard).join('')}</details>` : '') + remaining.map(renderMediaCard).join('');
    } else {
      // v2.8 — hiçbir oynatıcıya bağlanamayan doğrudan video dosyaları (arayüz süsleri, akış önbellekleri)
      // ancak sahipli bir video kartı varken "Diğer" altına toplanır; hiçbir şey kaybolmaz.
      const orphans = displayFiltered.filter((i) => isVideo(i) && i.orphan);
      const owned = displayFiltered.filter((i) => !(isVideo(i) && i.orphan));
      if (orphans.length && owned.some((i) => isVideo(i) && i.kind !== 'mse')) {
        body = owned.map(renderMediaCard).join('') + `<details class="background-videos" ${state.backgroundVideosOpen ? 'open' : ''}><summary>Diğer yakalanan videolar (${orphans.length})</summary>${orphans.map(renderMediaCard).join('')}</details>`;
      } else if (orphans.length > 3) {
        // Akış/arama sayfası, henüz hiçbir şey oynamıyor: katalog yığını yerine kısa bir yönlendirme.
        body = `<div class="empty">İndirmek istediğiniz videoyu sayfada oynatın; kart burada belirir.</div>` +
          owned.map(renderMediaCard).join('') +
          `<details class="background-videos" ${state.backgroundVideosOpen ? 'open' : ''}><summary>Sayfada görülen videolar (${orphans.length})</summary>${orphans.map(renderMediaCard).join('')}</details>`;
      } else {
        body = displayFiltered.length ? displayFiltered.map(renderMediaCard).join('') : `<div class="empty">Bu sekmede henüz video/ses yakalanmadı.<br>Sayfadaki oynatıcıyı başlatın veya yenileyin.</div>`;
      }
    }

    return `
      <div class="chip-bar">
        ${chips}
        ${nonImages.length ? `<button class="chip js-clear" style="margin-left:auto;">Temizle</button>` : ''}
      </div>
      <div class="content">${body}</div>
    `;
  }

  function renderImagesTab() {
    const images = getFilteredImages();
    if (!images.length) {
      return `<div class="empty">Bu sayfada filtreye uygun yüksek çözünürlüklü görsel bulunamadı.</div>`;
    }
    const visibleSelectedCount = images.filter((im) => state.selectedImages.has(im.id)).length;
    const tiles = images.map((im) => {
      const checked = state.selectedImages.has(im.id) ? 'checked' : '';
      return `
        <label class="img-tile">
          <input type="checkbox" class="js-img-chk" data-id="${esc(im.id)}" ${checked}>
          <img src="${esc(im.url)}" loading="lazy" alt="">
          <div class="img-info">${esc(im.resolution || im.container || 'IMG')} · ${esc(im.title || '')}</div>
        </label>
      `;
    }).join('');

    return `
      <div class="content">
        <div class="controls-row" style="justify-content:space-between;">
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn btn-ghost js-img-all">Tümünü Seç</button>
            <button type="button" class="btn btn-ghost js-img-none">Seçimi Kaldır</button>
          </div>
          <button type="button" class="btn js-dl-zip" ${visibleSelectedCount ? '' : 'disabled'}>
            Seçilenleri ZIP İndir (${visibleSelectedCount})
          </button>
        </div>
        <div class="img-grid">${tiles}</div>
      </div>
    `;
  }

  function renderQueueTab() {
    const active = state.jobs.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const finishedCount = active.filter((j) => j.status !== 'running' && j.status !== 'queued').length + (state.history || []).length;
    const totalCount = active.length + (state.history || []).length;

    const toolbarHtml = `
      <div class="controls-row" style="justify-content:space-between;gap:6px;margin-bottom:4px;">
        <button type="button" class="btn btn-ghost grow js-clear-completed" ${finishedCount ? '' : 'disabled'}>
          Tamamlananları Temizle
        </button>
        <button type="button" class="btn btn-danger btn-ghost grow js-clear-all" ${totalCount ? '' : 'disabled'}>
          Tüm Listeyi Temizle
        </button>
      </div>
    `;

    const activeHtml = active.map((j) => {
      const pct = Math.max(0, Math.min(100, j.progress || 0));
      const isRunning = j.status === 'running' || j.status === 'queued';
      const statusColor = j.status === 'error' ? 'color:#fca5a5;' : j.status === 'done' ? 'color:#6ee7b7;' : '';
      return `
        <div class="card">
          <div style="display:flex;justify-content:space-between;gap:8px;align-items:flex-start;">
            <div class="card-title">${esc(j.title || 'İndirme')}</div>
            ${isRunning ? `<button class="btn btn-danger btn-ghost js-cancel" data-job="${esc(j.id)}">İptal</button>`
              : ((j.status === 'paused' || j.status === 'error') ? `<button class="btn btn-primary btn-ghost js-resume" data-job="${esc(j.id)}">Sürdür</button>` : '')}
          </div>
          <div class="progress-wrap"><div class="progress-bar" style="width:${pct}%"></div></div>
          <div class="job-meta">
            <span style="${statusColor}">${esc(j.error || j.state || j.status)}</span>
            <span>${j.speedBps ? esc(fmtSpeed(j.speedBps)) + ' · ' : ''}${pct}%</span>
          </div>
          ${j.filename ? `<div style="font-size:10.5px;color:#94a3b8;">📁 ${esc(j.filename)}</div>` : ''}
        </div>
      `;
    }).join('');

    const histHtml = (state.history || []).slice(0, 15).map((h) => `
      <div class="card" style="padding:8px 10px;">
        <div class="card-title" style="font-size:11.5px;">✓ ${esc(h.title || h.filename || 'Tamamlandı')}</div>
        <div style="font-size:10.5px;color:#94a3b8;">${esc(h.filename || '')}</div>
      </div>
    `).join('');

    if (!activeHtml && !histHtml) {
      return `
        <div class="content">
          ${toolbarHtml}
          <div class="empty">Aktif veya geçmiş indirme görevi yok.</div>
        </div>
      `;
    }
    return `
      <div class="content">
        ${toolbarHtml}
        ${activeHtml}
        ${histHtml ? `<div style="font-size:11px;font-weight:700;color:#94a3b8;margin-top:6px;">Son Tamamlananlar</div>${histHtml}` : ''}
      </div>
    `;
  }

  function renderSettingsTab() {
    const s = state.settings;
    const tpl = s.filenameTemplate || DEFAULT_TPL;
    const prefH = Number(s.preferredHeight) || 1080;
    const mp3Br = Number(s.defaultMp3Bitrate) || 320;
    const minImgKb = s.minImageSizeKb != null ? Number(s.minImageSizeKb) : 25;
    const opfsInfo = state.opfsStats
      ? `${fmtBytes(state.opfsStats.bytes)} (${state.opfsStats.sessions} oturum, ${state.opfsStats.files} geçici dosya)`
      : 'Hesaplanıyor…';

    return `
      <div class="content">
        <div class="card">
          <div class="setting-row" style="flex-direction:column;align-items:stretch;gap:6px;">
            <div style="font-weight:700;">Teşhis (geçici)</div>
            <div style="font-size:11.5px;opacity:.75;line-height:1.45;">
              Video başlığı veya kalite listesi uyuşmadığında: videoyu bir kez oynatın, bu düğmeye basın,
              kopyalanan metni paylaşın. Sayfadaki başlık kimliği, oynatıcı durumu ve yakalanan akışlar
              tek raporda toplanır.
            </div>
            <button type="button" class="btn btn-ghost" id="btnDiag">Teşhis kopyala</button>
          </div>
        </div>
        <div class="card">
          <div class="setting-row" style="flex-direction:column;align-items:stretch;gap:6px;">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <div style="font-weight:700;">Klasör ve Dosya Adı Şablonu</div>
              <button type="button" class="btn btn-ghost" id="btnResetTpl">Varsayılan</button>
            </div>
            <input type="text" id="setTemplate" value="${esc(tpl)}" placeholder="${esc(DEFAULT_TPL)}" style="width:100%;">
            <div style="font-size:10.5px;color:#94a3b8;">
              Değişkenler: <code>{site}</code>, <code>{category}</code>, <code>{title}</code>, <code>{resolution}</code>, <code>{date}</code>, <code>{ext}</code>
            </div>
          </div>

          <div class="setting-row">
            <div>
              <div style="font-weight:700;">Alt Klasörleme Aktif</div>
              <div style="font-size:11px;color:#94a3b8;">Kapalıysa şablondaki klasörler atlanıp doğrudan İndirilenler'e kaydedilir</div>
            </div>
            <input type="checkbox" id="setAutoFolder" ${s.autoFolder !== false ? 'checked' : ''}>
          </div>

          <div class="setting-row">
            <div>
              <div style="font-weight:700;">Varsayılan Video Kalitesi</div>
              <div style="font-size:11px;color:#94a3b8;">YouTube, HLS, DASH ve sosyal akışlarda otomatik seçilecek çözünürlük</div>
            </div>
            <select id="setPrefHeight">
              <option value="2160" ${prefH >= 2160 ? 'selected' : ''}>4K (2160p)</option>
              <option value="1440" ${prefH === 1440 ? 'selected' : ''}>2K (1440p)</option>
              <option value="1080" ${prefH === 1080 ? 'selected' : ''}>1080p HD</option>
              <option value="720" ${prefH === 720 ? 'selected' : ''}>720p HD</option>
              <option value="480" ${prefH <= 480 ? 'selected' : ''}>480p SD</option>
            </select>
          </div>

          <div class="setting-row">
            <div>
              <div style="font-weight:700;">Varsayılan Video Konteyneri</div>
              <div style="font-size:11px;color:#94a3b8;">Kartlarda varsayılan seçili hedef video formatı</div>
            </div>
            <select id="setDefVid">
              <option value="mp4" ${s.defaultVideoFormat === 'mp4' ? 'selected' : ''}>MP4</option>
              <option value="mkv" ${s.defaultVideoFormat === 'mkv' ? 'selected' : ''}>MKV</option>
              <option value="webm" ${s.defaultVideoFormat === 'webm' ? 'selected' : ''}>WebM</option>
            </select>
          </div>

          <div class="setting-row">
            <div>
              <div style="font-weight:700;">Varsayılan MP3 Bit Hızı</div>
              <div style="font-size:11px;color:#94a3b8;">Ses dönüştürmede tercih edilen CBR MP3 kalitesi</div>
            </div>
            <select id="setMp3Bitrate">
              <option value="320" ${mp3Br === 320 ? 'selected' : ''}>320 kbps</option>
              <option value="192" ${mp3Br === 192 ? 'selected' : ''}>192 kbps</option>
              <option value="128" ${mp3Br === 128 ? 'selected' : ''}>128 kbps</option>
            </select>
          </div>

          <div class="setting-row">
            <div>
              <div style="font-weight:700;">Paralel Bağlantı Sayısı (1–8)</div>
              <div style="font-size:11px;color:#94a3b8;">HLS / DASH parçaları + büyük dosyalarda çoklu bağlantılı hızlı indirme (1 = kapalı)</div>
            </div>
            <input type="number" id="setConc" min="1" max="8" value="${Math.max(1, Math.min(8, Number(s.concurrency) || 6))}" style="width:62px;">
          </div>

          <div class="setting-row">
            <div>
              <div style="font-weight:700;">Düşük Kaynak Modu</div>
              <div style="font-size:11px;color:#94a3b8;">Aynı anda tek iş, en çok 2 bağlantı — zayıf bilgisayarda CPU/RAM tepelerini düşürür</div>
            </div>
            <input type="checkbox" id="setLowRes" ${s.lowResource ? 'checked' : ''}>
          </div>

          <div class="setting-row">
            <div>
              <div style="font-weight:700;">Minimum Görsel Boyutu Filtresi</div>
              <div style="font-size:11px;color:#94a3b8;">Görsel ZIP galerisinde küçük ikonları/önizlemeleri gizle</div>
            </div>
            <select id="setMinImgKb">
              <option value="0" ${minImgKb === 0 ? 'selected' : ''}>Tümü (0 KB)</option>
              <option value="25" ${minImgKb === 25 ? 'selected' : ''}>25 KB+</option>
              <option value="50" ${minImgKb === 50 ? 'selected' : ''}>50 KB+</option>
              <option value="100" ${minImgKb === 100 ? 'selected' : ''}>100 KB+</option>
              <option value="250" ${minImgKb === 250 ? 'selected' : ''}>250 KB+</option>
              <option value="500" ${minImgKb >= 500 ? 'selected' : ''}>500 KB+</option>
            </select>
          </div>

          <div class="setting-row">
            <div>
              <div style="font-weight:700;">Video Üstü Yüzen İndirme Çubuğu</div>
              <div style="font-size:11px;color:#94a3b8;">Sayfadaki videoların sağ üst köşesinde hızlı buton göster</div>
            </div>
            <input type="checkbox" id="setFloating" ${s.floatingBar !== false ? 'checked' : ''}>
          </div>

          <div class="setting-row">
            <div>
              <div style="font-weight:700;">OPFS Disk Önbelleği</div>
              <div style="font-size:11px;color:#94a3b8;" id="opfsStatsLabel">${esc(state.opfsMessage || opfsInfo)}</div>
            </div>
            <button type="button" class="btn btn-danger btn-ghost" id="btnClearOpfs">Önbelleği Temizle</button>
          </div>

        </div>
      </div>
    `;
  }

  function render() {
    const imgCount = getFilteredImages().length;
    const runningCount = state.jobs.filter((j) => j.status === 'running' || j.status === 'queued').length;

    let mainView = '';
    if (state.tab === 'media') mainView = renderMediaTab();
    else if (state.tab === 'images') mainView = renderImagesTab();
    else if (state.tab === 'queue') mainView = renderQueueTab();
    else mainView = renderSettingsTab();

    app.innerHTML = `
      ${state.toast ? `<div class="mv-toast">${esc(state.toast)}</div>` : ''}
      <div class="header">
        <div class="top-row">
          <div class="brand">
            <span class="brand-dot"></span>
            <span>MediaVault Pro</span>
          </div>
          <div class="header-actions">
            <button class="btn btn-ghost" id="btnRefresh" title="Yeniden Tara">↻ Tara</button>
            ${isPopup ? `<button class="btn btn-ghost" id="btnSidePanel" title="Yan Panelde Sabitle">Yan Panel ⧉</button>` : ''}
          </div>
        </div>
        <div class="tabs">
          <button class="tab-btn ${state.tab === 'media' ? 'active' : ''}" data-tab="media">Medya</button>
          <button class="tab-btn ${state.tab === 'images' ? 'active' : ''}" data-tab="images">Görsel ZIP (${imgCount})</button>
          <button class="tab-btn ${state.tab === 'queue' ? 'active' : ''}" data-tab="queue">Kuyruk${runningCount ? ` (${runningCount})` : ''}</button>
          <button class="tab-btn ${state.tab === 'settings' ? 'active' : ''}" data-tab="settings">Ayarlar</button>
        </div>
      </div>
      ${mainView}
    `;

    bindEvents();
  }

  function bindEvents() {
    const btnRefresh = document.getElementById('btnRefresh');
    if (btnRefresh) {
      /* v2.6.3 — "Tara" bilinçli yeniden yakalama: Temizle'nin susturmasını kaldırır.
       * (Eskiden yalnız listeyi yeniliyordu; kullanıcı Temizle'den sonra kartı geri getiremiyordu.) */
      btnRefresh.onclick = async () => {
        btnRefresh.disabled = true;
        try {
          await MV.sendBG({ type: MV.MSG.RESCAN_TAB, tabId: state.tabId, pageUrl: state.tabUrl });
          await refreshAll();
        } finally {
          btnRefresh.disabled = false;
        }
      };
    }

    const btnSide = document.getElementById('btnSidePanel');
    if (btnSide) {
      btnSide.onclick = async () => {
        if (state.tabId != null && chrome.sidePanel && chrome.sidePanel.open) {
          await chrome.sidePanel.open({ tabId: state.tabId }).catch(() => {});
          window.close();
        } else {
          await MV.sendBG({ type: MV.MSG.OPEN_SIDEPANEL, tabId: state.tabId });
        }
      };
    }

    app.querySelectorAll('.tab-btn').forEach((b) => {
      b.onclick = () => {
        state.tab = b.dataset.tab;
        state.opfsMessage = '';
        render();
        if (state.tab === 'settings') refreshOpfsStats();
      };
    });

    app.querySelectorAll('.js-chip').forEach((c) => {
      c.onclick = () => { state.filter = c.dataset.filter; render(); };
    });

    const clearBtn = app.querySelector('.js-clear');
    if (clearBtn) {
      clearBtn.onclick = async () => {
        await MV.sendBG({ type: MV.MSG.CLEAR_CAPTURED, tabId: state.tabId });
        state.items = [];
        render();
      };
    }

    const backgroundVideos = app.querySelector('.background-videos');
    if (backgroundVideos) backgroundVideos.ontoggle = () => { state.backgroundVideosOpen = backgroundVideos.open; };

    // Per-card one-click Download & Convert (supports grouped Social `variants` dropdown!)
    app.querySelectorAll('.js-dl').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.id;
        const baseItem = state.items.find((x) => x.id === id);
        if (!baseItem) return;

        // v5.4: never queue a card that has no real media stream yet (this used to download the PAGE,
        // which surfaced as an EMPTY row in "Kuyruk").
        const realUrl = (u) => typeof u === 'string' && /^https?:/i.test(u) && u !== baseItem.pageUrl &&
          !/^https?:\/\/(www\.)?(instagram|facebook)\.com\/(reel|reels|p|tv|watch|videos?|stories)\//i.test(u);
        const hasVariant = Array.isArray(baseItem.variants) && baseItem.variants.some((v) => v && realUrl(v.url));
        const isSocialCard = baseItem.site === 'instagram' || baseItem.site === 'facebook';
        // v2.1.1: a YouTube card has no URL/variants until the engine resolves it — that is NOT a
        // "social stream not ready" state. Send it to the background, which resolves the streams and
        // either queues a real download or shows the exact reason it cannot (never a silent no-op).
        if (!realUrl(baseItem.url) && !hasVariant && isSocialCard) {
          btn.disabled = false;
          btn.textContent = 'Akış hazırlanıyor…';
          await MV.sendBG({ type: MV.MSG.PROBE_SOCIAL, tabId: state.tabId, site: baseItem.site, shortcode: baseItem.shortcode || null, videoId: baseItem.videoId || null, isolate: true }).catch(() => {});
          setTimeout(() => { btn.textContent = 'İndir & Dönüştür'; refreshAll(); }, 1200);
          return;
        }

        const varSel = app.querySelector(`.js-variant[data-id="${cssEsc(id)}"]`);
        const fmtSel = app.querySelector(`.js-fmt[data-id="${cssEsc(id)}"]`);
        const hSel = app.querySelector(`.js-height[data-id="${cssEsc(id)}"]`);
        const aSel = app.querySelector(`.js-audiolang[data-id="${cssEsc(id)}"]`);
        const amSel = app.querySelector(`.js-audiomode[data-id="${cssEsc(id)}"]`);

        // Apply selected quality variant from unified post card if present
        let dispatchItem = Object.assign({}, baseItem);
        let explicitVariant = false;
        // v2.3.0 — the chosen HEIGHT travels with the job: the service worker re-resolves the quality
        // against the page's fresh table instead of trusting a URL that may have expired.
        let variantHeight = 0;
        if (varSel && Array.isArray(baseItem.variants)) {
          const chosenVar = baseItem.variants[Number(varSel.value)] || baseItem.variants.find((v) => v && realUrl(v.url)) || null;
          if (chosenVar) {
            explicitVariant = true;
            variantHeight = Number(chosenVar.height) || 0;
            dispatchItem = Object.assign({}, baseItem, {
              url: chosenVar.url,
              kind: chosenVar.kind,
              container: chosenVar.container || baseItem.container,
              resolution: chosenVar.resolution || baseItem.resolution,
              streamId: chosenVar.streamId || baseItem.streamId || null,
              pairedAudioUrl: chosenVar.pairedAudioUrl || null,
              hasPairedAudio: Boolean(chosenVar.hasPairedAudio || chosenVar.pairedAudioUrl),
              mseSession: chosenVar.mseSession || null,
              nowPlayingVariant: Boolean(baseItem.nowPlaying)
            });
          }
        }

        const cardIsAudio = baseItem.category === 'audio' || baseItem.kind === 'audio' || /^audio\//i.test(String(baseItem.contentType || ''));
    /* v2.6.3 — ses kartının varsayılanı video formatı OLAMAZ. */
    let container = fmtSel ? fmtSel.value : ((baseItem.singleCard || baseItem.trackId || cardIsAudio)
      ? 'm4a'
      : (state.settings.defaultVideoFormat || 'mp4'));
        const audioMode = amSel ? amSel.value : 'mux';
        if (audioMode === 'audio_only') {
          if (['mp4', 'mkv', 'webm'].includes(container)) container = 'm4a';
          if (dispatchItem.pairedAudioUrl) {
            dispatchItem = Object.assign({}, dispatchItem, {
              url: dispatchItem.pairedAudioUrl,
              kind: 'audio',
              category: 'audio',
              container: 'm4a',
              pairedAudioUrl: null,
              hasPairedAudio: false
            });
          }
        }
        const audioLang = aSel ? aSel.value : 'default';
        if (audioLang === 'all' && container === 'mp4') container = 'mkv';

        const defMp3 = Number(state.settings.defaultMp3Bitrate) || 320;
        const bitrate = container === 'mp3-128' ? 128 : (container === 'mp3-192' ? 192 : (container === 'mp3-vbr' ? undefined : defMp3));

        // v2.5 — a page card (SoundCloud) has ONE card and its own source list. When no format is picked
        // explicitly, the job must follow the chosen SOURCE (AAC HLS stays AAC) instead of silently
        // re-encoding it to MP3, and the HLS reader must be reachable (`kind:'hls'`).
        //
        // v2.6.2 — SES KARTI ASLA VIDEO KONTEYNERİNE ZORLANMAZ (image-16).
        // Eski satır `kind !== 'hls'` olan her kaynağa `mp4` veriyordu. Ses-only kartın kaynağı
        // `kind:'audio'` geldiğinde iş `out.mp4` üretmeye çalışıyor, ffmpeg video akışı bulamayınca
        // "FFmpeg çıktı üretemedi (out.mp4)" ile 0%'da ölüyordu. Ses kartında hedef kap DÂİMA ses kabı.
        if (dispatchItem.singleCard || dispatchItem.trackId) {
          const srcIsAudio = dispatchItem.category === 'audio' || dispatchItem.kind === 'audio' ||
            /^audio\//i.test(String(dispatchItem.contentType || ''));
          if (srcIsAudio) {
            const vidContainers = ['mp4', 'mkv', 'webm', 'mov'];
            if (vidContainers.includes(String(container))) {
              const srcContainer = String(dispatchItem.container || '').toLowerCase();
              const isHls = dispatchItem.kind === 'hls' || /m3u8|mpegurl/i.test(String(dispatchItem.url || ''));
              container = (srcContainer && !['hls', 'dash', 'mp4', 'mkv', 'webm'].includes(srcContainer))
                ? srcContainer
                : (isHls ? 'm4a' : 'm4a');
            }
          } else {
            const wanted = dispatchItem.container || 'm4a';
            if (wanted === 'm4a' || wanted === 'mp4') container = dispatchItem.kind === 'hls' ? 'm4a' : 'mp4';
            else if (['aac', 'opus', 'ogg', 'flac'].includes(String(wanted).toLowerCase())) container = String(wanted).toLowerCase();
          }
        }

        const bestAvailable = (Array.isArray(baseItem.variants) ? baseItem.variants : [])
          .map((v) => Number(v && v.height) || 0)
          .reduce((a, b) => Math.max(a, b), 0);
        const prefHeight = Number(state.settings.preferredHeight) || 2160;
        const target = {
          container,
          // Ask for the best quality that actually exists: requesting 2160p for a 720p reel only made
          // the engine hunt for a stream that was never there.
          // Audio has no height: asking for 2160p made the HLS reader pick a video rendition that does
          // not exist in the page's audio-only playlist.
          height: hSel ? Number(hSel.value) : ((dispatchItem.category === 'audio' || dispatchItem.singleCard) ? 0 : (bestAvailable ? Math.min(prefHeight, bestAvailable) : prefHeight)),
          audioLang,
          vbr: container === 'mp3-vbr',
          bitrate
        };

        btn.disabled = true;
        btn.textContent = 'Kuyruğa Alındı ✓';
        // v5.5: a refused download used to be swallowed -> the popup jumped to an EMPTY "Kuyruk".
        // Now the reason is always shown to the user.
        const res = await MV.sendBG({
          type: MV.MSG.DOWNLOAD_MEDIA,
          variantHeight,
          tabId: state.tabId,
          pageUrl: state.tabUrl,
          target,
          explicitVariant,
          item: dispatchItem
        });
        if (!res || res.ok === false) {
          state.toast = (res && res.error) || 'İndirme başlatılamadı. Sayfayı yenileyip videoyu bir kez oynatın.';
          state.toastAt = Date.now();
          btn.disabled = false;
          btn.textContent = 'İndir & Dönüştür';
          render();
          setTimeout(() => { state.toast = ''; render(); }, 12000);
          return;
        }
        if (dispatchItem.kind !== 'mse') {
          state.tab = 'queue';
          await refreshAll();
        } else {
          setTimeout(() => { btn.disabled = false; btn.textContent = 'İndir & Dönüştür'; }, 1500);
        }
      };
    });

    // YouTube subtitle download buttons
    app.querySelectorAll('.js-dl-sub').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.id;
        const fmt = btn.dataset.fmt || 'srt';
        const item = state.items.find((x) => x.id === id);
        if (!item) return;
        const subSel = app.querySelector(`.js-sublang[data-id="${cssEsc(id)}"]`);
        // v2.7 — a master-playlist card: the subtitle rendition comes straight from the page's master.
        const hlsSub = Array.isArray(item.hlsSubtitles) && item.hlsSubtitles.length
          ? (item.hlsSubtitles.find((t) => subSel && t.lang === subSel.value) || item.hlsSubtitles[0])
          : null;
        if (hlsSub) {
          const res = await MV.sendBG({
            type: MV.MSG.DOWNLOAD_MEDIA,
            tabId: state.tabId,
            pageUrl: state.tabUrl,
            target: { container: fmt, subLang: hlsSub.lang },
            item: { kind: 'subtitle', category: 'subtitle', url: hlsSub.uri, title: `${item.title || 'altyazi'} [${hlsSub.lang}]`, pageUrl: item.pageUrl || state.tabUrl, site: item.site }
          });
          if (res && res.ok === false) { state.toast = res.error || 'Altyazı indirilemedi'; state.toastAt = Date.now(); render(); return; }
          state.tab = 'queue';
          await refreshAll();
          return;
        }
        await MV.sendBG({
          type: MV.MSG.DOWNLOAD_MEDIA,
          tabId: state.tabId,
          pageUrl: state.tabUrl,
          target: { container: fmt, subLang: subSel ? subSel.value : 'tr' },
          item
        });
        state.tab = 'queue';
        await refreshAll();
      };
    });

    // Bulk Image ZIP controls ("Tümünü Seç" & "Seçimi Kaldır")
    app.querySelectorAll('.js-img-chk').forEach((chk) => {
      chk.onchange = () => {
        state.seenImageIds.add(chk.dataset.id);
        if (chk.checked) state.selectedImages.add(chk.dataset.id);
        else state.selectedImages.delete(chk.dataset.id);
        render();
      };
    });

    const btnAll = app.querySelector('.js-img-all');
    if (btnAll) {
      btnAll.onclick = () => {
        getFilteredImages().forEach((i) => {
          state.seenImageIds.add(i.id);
          state.selectedImages.add(i.id);
        });
        render();
      };
    }

    const btnNone = app.querySelector('.js-img-none');
    if (btnNone) {
      btnNone.onclick = () => {
        getFilteredImages().forEach((i) => state.seenImageIds.add(i.id));
        state.selectedImages.clear();
        render();
      };
    }

    const btnZip = app.querySelector('.js-dl-zip');
    if (btnZip) {
      btnZip.onclick = async () => {
        const chosen = getFilteredImages()
          .filter((i) => state.selectedImages.has(i.id))
          .map((i, idx) => ({ url: i.url, name: i.title || `image_${idx + 1}` }));
        if (!chosen.length) return;
        await MV.sendBG({
          type: MV.MSG.DOWNLOAD_ZIP,
          tabId: state.tabId,
          pageUrl: state.tabUrl,
          title: (state.tabTitle || 'galeri') + '_images',
          items: chosen
        });
        state.tab = 'queue';
        await refreshAll();
      };
    }

    // CSP-safe Thumbnail Candidates fallback chain (a -> b -> c -> d -> SVG placeholder)
    app.querySelectorAll('.js-card-thumb').forEach((img) => {
      const wrap = img.closest('.card-thumb-wrap');
      let candidates = [];
      try { candidates = JSON.parse(img.dataset.candidates || '[]'); } catch { candidates = []; }

      const tryNext = () => {
        const nextIdx = (Number(img.dataset.idx) || 0) + 1;
        if (nextIdx < candidates.length) {
          img.dataset.idx = String(nextIdx);
          img.src = candidates[nextIdx];
        } else if (wrap) {
          wrap.dataset.thumbState = 'placeholder';
          wrap.innerHTML = THUMB_PLACEHOLDER_SVG;
        }
      };

      img.addEventListener('load', () => {
        if (img.naturalWidth > 0 && wrap) {
          wrap.dataset.thumbState = 'loaded';
        } else {
          tryNext();
        }
      });
      img.addEventListener('error', tryNext);

      if (img.complete) {
        if (img.naturalWidth > 0 && wrap) wrap.dataset.thumbState = 'loaded';
        else tryNext();
      }
    });

    // Queue cancel & clear buttons
    /* v2.6.1 — kullanıcı onayı: duraklatılmış/hatalı iş YALNIZ bu düğmeyle yeniden denenir. */
    app.querySelectorAll('.js-resume').forEach((btn) => {
      btn.onclick = async () => {
        btn.disabled = true;
        btn.textContent = 'Sürdürülüyor…';
        await MV.sendBG({ type: MV.MSG.RESUME_JOB, jobId: btn.dataset.job });
        await refreshAll();
      };
    });

    app.querySelectorAll('.js-cancel').forEach((b) => {
      b.onclick = async () => {
        await MV.sendBG({ type: MV.MSG.CANCEL_JOB, jobId: b.dataset.job });
        await refreshAll();
      };
    });

    const btnClearCompleted = app.querySelector('.js-clear-completed');
    if (btnClearCompleted) {
      btnClearCompleted.onclick = async () => {
        const res = await MV.sendBG({ type: MV.MSG.CLEAR_COMPLETED_JOBS });
        if (res && res.ok) {
          state.jobs = res.jobs || [];
          state.history = [];
          render();
        } else {
          await refreshAll();
        }
      };
    }

    const btnClearAll = app.querySelector('.js-clear-all');
    if (btnClearAll) {
      btnClearAll.onclick = async () => {
        const res = await MV.sendBG({ type: MV.MSG.CLEAR_ALL_JOBS });
        if (res && res.ok) {
          state.jobs = [];
          state.history = [];
          render();
        } else {
          await refreshAll();
        }
      };
    }

    // Advanced Settings bindings
    const setTemplate = document.getElementById('setTemplate');
    const btnResetTpl = document.getElementById('btnResetTpl');
    const setAuto = document.getElementById('setAutoFolder');
    const setPrefHeight = document.getElementById('setPrefHeight');
    const setDefVid = document.getElementById('setDefVid');
    const setMp3Bitrate = document.getElementById('setMp3Bitrate');
    const setConc = document.getElementById('setConc');
    const setMinImgKb = document.getElementById('setMinImgKb');
    const setFloat = document.getElementById('setFloating');
    const setLowRes = document.getElementById('setLowRes');
    const btnClearOpfs = document.getElementById('btnClearOpfs');

    const pushSettings = async (overridePatch) => {
      const patch = Object.assign({
        filenameTemplate: (setTemplate && setTemplate.value.trim()) ? setTemplate.value.trim() : DEFAULT_TPL,
        autoFolder: setAuto ? setAuto.checked : true,
        preferredHeight: setPrefHeight ? Number(setPrefHeight.value) : 1080,
        defaultVideoFormat: setDefVid ? setDefVid.value : 'mp4',
        defaultMp3Bitrate: setMp3Bitrate ? Number(setMp3Bitrate.value) : 320,
        concurrency: setConc ? Math.max(1, Math.min(8, Number(setConc.value) || 6)) : 6,
        lowResource: setLowRes ? setLowRes.checked : false,
        minImageSizeKb: setMinImgKb ? Math.max(0, Number(setMinImgKb.value)) : 25,
        floatingBar: setFloat ? setFloat.checked : true
      }, overridePatch || {});
      const r = await MV.sendBG({ type: MV.MSG.SAVE_SETTINGS, settings: patch });
      if (r && r.settings) {
        state.settings = Object.assign({}, state.settings, r.settings);
        syncNewImagesSelection();
        render();
      }
    };

    if (setTemplate) setTemplate.onchange = () => pushSettings();
    if (btnResetTpl) btnResetTpl.onclick = () => pushSettings({ filenameTemplate: DEFAULT_TPL });
    if (setAuto) setAuto.onchange = () => pushSettings();
    if (setPrefHeight) setPrefHeight.onchange = () => pushSettings();
    if (setDefVid) setDefVid.onchange = () => pushSettings();
    if (setMp3Bitrate) setMp3Bitrate.onchange = () => pushSettings();
    if (setConc) setConc.onchange = () => pushSettings();
    if (setMinImgKb) setMinImgKb.onchange = () => pushSettings();
    if (setFloat) setFloat.onchange = () => pushSettings();
    if (setLowRes) setLowRes.onchange = () => pushSettings();

    // v2.2.1 (temporary) — diagnostics: copies a JSON report of the current page/player/captures so
    // title + quality mismatches can be fixed from real data instead of guesses.
    const btnDiag = document.getElementById('btnDiag');
    if (btnDiag) {
      btnDiag.onclick = async () => {
        btnDiag.disabled = true;
        btnDiag.textContent = 'Toplanıyor…';
        const res = await MV.sendBG({ type: MV.MSG.DIAGNOSE, tabId: state.tabId });
        btnDiag.disabled = false;
        if (!res || res.ok === false || !res.report) {
          btnDiag.textContent = 'Teşhis kopyala';
          state.toast = (res && res.error) || 'Teşhis alınamadı. Sayfayı yenileyip videoyu bir kez oynatın.';
          state.toastAt = Date.now();
          render();
          return;
        }
        const text = JSON.stringify(res.report, null, 2);
        let copied = false;
        try {
          await navigator.clipboard.writeText(text);
          copied = true;
        } catch {
          const ta = document.createElement('textarea');
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          try { copied = document.execCommand('copy'); } catch { copied = false; }
          ta.remove();
        }
        btnDiag.textContent = copied ? 'Kopyalandı ✓' : 'Kopyalanamadı';
        state.toast = copied
          ? 'Teşhis raporu panoya kopyalandı. Bu metni olduğu gibi paylaşın.'
          : 'Panoya kopyalanamadı; konsoldaki [MV_DIAG] satırını kullanın.';
        state.toastAt = Date.now();
        state.lastDiag = text;
        try { console.log('[MV_DIAG]', text); } catch {}
        render();
        setTimeout(() => { if (btnDiag) btnDiag.textContent = 'Teşhis kopyala'; }, 4000);
      };
    }

    if (btnClearOpfs) {
      btnClearOpfs.onclick = async () => {
        btnClearOpfs.disabled = true;
        btnClearOpfs.textContent = 'Temizleniyor…';
        const r = await MV.sendBG({ type: MV.MSG.CLEAR_OPFS_CACHE });
        state.opfsStats = r && r.ok ? { sessions: r.sessions || 0, files: r.files || 0, bytes: r.bytes || 0 } : { sessions: 0, files: 0, bytes: 0 };
        state.opfsMessage = `Önbellek temizlendi ✓ (${fmtBytes(state.opfsStats.bytes)})`;
        render();
      };
    }
  }

  // v3.0 hız: arka arkaya gelen kart/iş itmeleri (bir sayfa açılışında onlarca yakalama) her biri için
  // tüm paneli yeniden çizmiyordu artık: aynı karede tek çizim.
  let renderQueued = null;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = setTimeout(() => { renderQueued = null; render(); }, 40);
  }

  // Live push updates from Background Service Worker
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || !msg.type) return;
    if (msg.type === MV.MSG.MEDIA_FOUND && msg.tabId === state.tabId && !msg.item) {
      // v2.2.2 — bulk refresh signal (e.g. titles settled after a navigation): re-read the state.
      // v2.5 — coalesced: a burst of captures used to trigger one full GET_STATE (items + jobs +
      // history) per signal.
      if (state.refreshTimer) return;
      state.refreshTimer = setTimeout(() => { state.refreshTimer = null; refreshAll(); }, 200);
      return;
    }
    if (msg.type === MV.MSG.MEDIA_FOUND && msg.tabId === state.tabId && msg.item) {
      const idx = state.items.findIndex((x) => x.key === msg.item.key || x.id === msg.item.id);
      if (idx >= 0) state.items[idx] = msg.item;
      else state.items.unshift(msg.item);
      syncNewImagesSelection();
      if (msg.item.kind === 'youtube' && msg.item.videoId && !state.ytProbes.has(msg.item.videoId)) {
        probeYoutubeItem(msg.item.videoId);
      } else if ((msg.item.site === 'instagram' || msg.item.site === 'facebook') && msg.item.category === 'video') {
        const p = state.socialProbes.get(msg.item.id);
        if (!p || (!p.loading && (p.forKey !== msg.item.key || !Array.isArray(msg.item.variants) || !msg.item.variants.length))) {
          probeSocialItem(msg.item);
        }
      }
      scheduleRender();
    } else if (msg.type === MV.MSG.JOBS_SNAPSHOT && Array.isArray(msg.jobs)) {
      state.jobs = msg.jobs;
      if (state.tab === 'queue' || state.jobs.some((j) => j.status === 'running')) {
        scheduleRender();
      }
    } else if (msg.type === MV.MSG.SETTINGS_UPDATED && msg.settings) {
      state.settings = Object.assign({}, state.settings, msg.settings);
      render();
    }
  });

  render();
  refreshAll();
})();
