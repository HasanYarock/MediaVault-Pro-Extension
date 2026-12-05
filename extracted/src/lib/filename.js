/* filename.js — template expansion + safe path building for chrome.downloads.
 * Supports full custom template `MediaVault/{site}/{category}/{title}_{resolution}.{ext}`
 * as well as legacy `savePath` + `nameFormat` settings. */
(function (root) {
  const MV = (root.MV = root.MV || {});

  const DEFAULT_TEMPLATE = 'MediaVault/{site}/{category}/{title}_{resolution}.{ext}';
  const FORBIDDEN_SEG = /[\\/:*?"<>|]/g;

  function sanitize(s, max = 180) {
    s = String(s == null ? '' : s).normalize('NFKC').replace(FORBIDDEN_SEG, '_').replace(/\s+/g, ' ').trim();
    s = s.replace(/[. ]+$/, '');
    if (s.length > max) s = s.slice(0, max).replace(/[. ]+$/, '');
    return s || 'untitled';
  }

  function pad(n) { return String(n).padStart(2, '0'); }

  function dateParts(d = new Date()) {
    return {
      date: `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`,
      year: `${d.getFullYear()}`,
      month: pad(d.getMonth() + 1),
      day: pad(d.getDate())
    };
  }

  function resolutionLabel(media) {
    if (media && media.resolution) return String(media.resolution);
    if (media && media.height) return `${media.height}p`;
    if (media && media.width && media.height) return `${media.height}p`;
    return (media && media.quality) || 'src';
  }

  const DEFAULTS = {
    savePath: 'MediaVault/{site}/',
    nameFormat: '{title}_{resolution}',
    categoryFolders: true
  };

  function categoryFolder(category) {
    return {
      video: 'Videolar',
      audio: 'Muzikler',
      image: 'Gorseller',
      subtitle: 'Altyazilar',
      archive: 'Arsivler',
      stream: 'Akislar'
    }[category] || 'Diger';
  }

  function expand(tpl, ctx) {
    return String(tpl || '').replace(/\{(\w+)\}/g, (_, k) => {
      const v = ctx[k];
      return v == null ? '' : String(v);
    });
  }

  /** Build final relative path+filename for chrome.downloads.download({filename}). */
  function buildPath(settings, media = {}, target = {}) {
    const s = Object.assign({}, DEFAULTS, settings || {});
    const dp = dateParts(media.capturedAt ? new Date(media.capturedAt) : new Date());
    const extClean = sanitize((target && target.ext) || media.container || 'bin', 12).replace(/^\.+/, '');
    const ctx = {
      site: sanitize(media.site || 'site', 50),
      title: sanitize(media.title || media.name || 'media', 140),
      tab: sanitize(media.tabTitle || '', 100),
      name: sanitize(media.name || '', 100),
      resolution: sanitize(resolutionLabel(media), 24),
      ext: extClean,
      duration: media.duration ? `${Math.round(media.duration)}s` : '',
      id: sanitize(media.id || '', 40),
      date: dp.date,
      year: dp.year,
      month: dp.month,
      day: dp.day,
      category: categoryFolder(media.category || 'file')
    };

    // Custom full path template (`MediaVault/{site}/{category}/{title}_{resolution}.{ext}`)
    if (s.filenameTemplate && typeof s.filenameTemplate === 'string' && s.filenameTemplate.trim()) {
      const rawExpanded = expand(s.filenameTemplate.trim().replace(/\\/g, '/'), ctx);
      const rawParts = rawExpanded.split('/').map((p) => p.trim()).filter(Boolean);
      const safeParts = rawParts.map((seg, idx) => {
        const isLast = idx === rawParts.length - 1;
        // Clean dangling `_.ext` if `{resolution}` was empty
        const cleanedSeg = seg.replace(/_\.(?=[a-z0-9]+$)/i, '.');
        return sanitize(cleanedSeg, isLast ? 180 : 64);
      }).filter(Boolean);

      if (!safeParts.length) safeParts.push(`${ctx.title}.${ctx.ext}`);
      let leaf = safeParts[safeParts.length - 1];
      if (!/\.[a-z0-9]{2,5}$/i.test(leaf)) leaf += '.' + ctx.ext;
      safeParts[safeParts.length - 1] = leaf;

      if (s.autoFolder === false) return leaf;
      return safeParts.join('/');
    }

    let name = expand(s.nameFormat, ctx);
    if (!/\.\w+$/.test(name)) name += '.' + ctx.ext;
    if (s.autoFolder === false) {
      return name.replace(/^\/+/, '');
    }
    let path = expand(s.savePath, ctx);
    if (s.categoryFolders && (media.category === 'video' || media.category === 'audio' || media.category === 'image' || media.category === 'subtitle' || media.category === 'archive')) {
      path = path.replace(/\{category\}/g, ctx.category);
      if (!path.includes(ctx.category)) path = path + ctx.category + '/';
    }
    path = path.replace(/\/+/g, '/').replace(/^\//, '');
    return (path + name).replace(/\/+/g, '/');
  }

  MV.DEFAULT_FILENAME_TEMPLATE = DEFAULT_TEMPLATE;
  MV.sanitize = sanitize;
  MV.buildPath = buildPath;
  MV.categoryFolder = categoryFolder;
  MV.expandTemplate = expand;
  MV.resolutionLabel = resolutionLabel;
})(typeof self !== 'undefined' ? self : this);
