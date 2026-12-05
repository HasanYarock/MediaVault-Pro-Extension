/* bg/page-catalog.js — v2.9 SAYFA KATALOĞU: "bu akış sayfadaki HANGİ öğeye ait?"
 * background.js tarafından importScripts ile sırayla yüklenir; hepsi aynı global kapsamı paylaşır.
 *
 * Siteye özgü kural YOKTUR. MAIN dünyası (inject-main.js §3b) sayfanın kendi JSON'unu okur ve
 * "akış adresi → {kimlikler, açıklama, yazar, kapak}" kayıtları bildirir. Ağdan yakalanan bir akışın
 * YOLU bu kayıtlardan birinde geçiyorsa:
 *   1. Ad    — kart, sekme başlığı ("… | Arama", "Embedded video") yerine öğenin kendi adını alır.
 *   2. Kapak — kart, o an oynayan videonun karesi yerine KENDİ kapağını alır (kapak kayması biter).
 *   3. Kimlik— kartın sahip kimliklerine öğenin kimliği eklenir; oynayan öğenin sayfa adresi / gönderi
 *              bağlantısı bu kimliği taşıdığından bg/focus.js eşleşmesi doğru kartı sabitler.
 * Katalog kart ÜRETMEZ ve karar VERMEZ: yalnızca kanıt bildirir (bg/decide.js karar verir). Kendi
 * motoru olan kartlar (watchOnly sosyal kartı, sayfa kartı) dokunulmadan kalır. */

const pageCatalogByTab = new Map(); // tabId -> { entries: [], byPath: Map<pathKey, entry>, byId: Map<id, entry> }
const CATALOG_MAX_ENTRIES = 800;

/** Akış adresinin katalog anahtarı: kayıtlı alan adı + yol. Aynı dosya farklı kenar sunucularından
 *  (v16/v19, bölgesel alt alan adı) gelebilir; yol aynı kalır. Kısa/genel yollar anahtar olamaz. */
function catalogPathKey(url) {
  try {
    const u = new URL(url);
    const path = u.pathname || '';
    if (path.length < 12 || !/[A-Za-z0-9_-]{8,}/.test(path)) return null;
    const dom = MV.registrableDomain ? MV.registrableDomain(u.hostname) : u.hostname;
    return (dom || u.hostname) + path;
  } catch {
    return null;
  }
}

function catalogCleanText(v, n) {
  return String(v || '').replace(/https?:\/\/\S+/g, ' ').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
}

/** Yazar + açıklama → kart adı. Kullanıcı adı boşluk içermiyorsa "@ad" biçimi. */
function formatCatalogTitle(e) {
  if (!e) return '';
  const text = catalogCleanText(e.title, 110);
  const rawAuthor = catalogCleanText(e.author, 60);
  const author = rawAuthor ? (/\s/.test(rawAuthor) || rawAuthor.startsWith('@') ? rawAuthor : '@' + rawAuthor) : '';
  if (author && text) return (author + ' · ' + text).slice(0, 130);
  return text || author || '';
}

function rememberPageCatalog(tabId, entries, pageUrl) {
  if (typeof tabId !== 'number' || tabId < 0 || !Array.isArray(entries)) return 0;
  let cat = pageCatalogByTab.get(tabId);
  if (!cat) { cat = { entries: [], byPath: new Map(), byId: new Map() }; pageCatalogByTab.set(tabId, cat); }
  let added = 0;
  for (const raw of entries.slice(0, 150)) {
    if (!raw || !Array.isArray(raw.urls)) continue;
    const ids = (Array.isArray(raw.ids) ? raw.ids : []).map((x) => String(x).slice(0, 64)).filter(Boolean).slice(0, 8);
    const paths = raw.urls.map((u) => (typeof u === 'string' && /^https?:/i.test(u) ? catalogPathKey(u) : null)).filter(Boolean);
    if (!paths.length) continue;
    // Aynı öğe birden çok yanıtta gelir (liste + detay): kimlik ya da yol ortaksa tek kayıt.
    let e = null;
    for (const id of ids) { if (cat.byId.has(id)) { e = cat.byId.get(id); break; } }
    if (!e) for (const p of paths) { if (cat.byPath.has(p)) { e = cat.byPath.get(p); break; } }
    if (!e) {
      e = { ids: [], title: '', author: '', cover: null, urls: [], at: 0 };
      cat.entries.push(e);
      added += 1;
    }
    for (const id of ids) if (!e.ids.includes(id) && e.ids.length < 12) e.ids.push(id);
    if (!e.title && raw.title) e.title = catalogCleanText(raw.title, 160);
    if (!e.author && raw.author) e.author = catalogCleanText(raw.author, 80);
    if (!e.cover && typeof raw.cover === 'string' && /^https?:/i.test(raw.cover)) e.cover = raw.cover;
    for (const u of raw.urls) if (typeof u === 'string' && !e.urls.includes(u) && e.urls.length < 24) e.urls.push(u);
    e.at = Date.now();
    for (const id of e.ids) cat.byId.set(id, e);
    for (const p of paths) cat.byPath.set(p, e);
  }
  // Sınır: en eski kayıtlar düşer (dizinler yeniden kurulur).
  if (cat.entries.length > CATALOG_MAX_ENTRIES) {
    cat.entries.sort((a, b) => b.at - a.at);
    cat.entries = cat.entries.slice(0, CATALOG_MAX_ENTRIES);
    cat.byPath = new Map(); cat.byId = new Map();
    for (const e of cat.entries) {
      for (const id of e.ids) cat.byId.set(id, e);
      for (const u of e.urls) { const p = catalogPathKey(u); if (p) cat.byPath.set(p, e); }
    }
  }
  // Var olan kartları hemen tanımla; sabitleme bekleyen bir oynatma varsa yeniden dene.
  const map = capturedByTab.get(tabId);
  if (map) {
    for (const c of map.values()) {
      if (applyCatalogToCard(tabId, c)) MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: c });
    }
    const last = lastPlayInfoByTab.get(tabId);
    const pinned = Array.from(map.values()).some((c) => c && c.nowPlaying);
    if (last && !pinned && Date.now() - last.at < 120000) {
      try { setNowPlaying(tabId, last.np); } catch {}
    }
    persistCapturedSoon();
  }
  return added;
}

/** Kartın (ya da varyantlarının) akış yolu katalogda geçiyor mu? */
function catalogEntryForCard(tabId, card) {
  const cat = pageCatalogByTab.get(tabId);
  if (!cat || !card) return null;
  const urls = [card.url, card.activeSrc, card.tubeMasterUrl].concat((card.variants || []).map((v) => v && v.url));
  for (const u of urls) {
    if (typeof u !== 'string' || !/^https?:/i.test(u)) continue;
    const p = catalogPathKey(u);
    if (p && cat.byPath.has(p)) return cat.byPath.get(p);
  }
  return null;
}

/** Tek bir akış adresinin katalogdaki sahip kimlikleri (izleme motoru kovası için). */
function catalogIdsForUrl(tabId, url) {
  const cat = pageCatalogByTab.get(tabId);
  if (!cat || typeof url !== 'string' || !/^https?:/i.test(url)) return [];
  const p = catalogPathKey(url);
  const e = p && cat.byPath.get(p);
  return e ? e.ids.slice() : [];
}

/** Katalog bilgisini karta uygula. Değişiklik olduysa true. */
function applyCatalogToCard(tabId, card) {
  // Sayfa kartı (adres = sayfanın kendisi; video sitesi motoru) katalog hedefi değildir.
  if (!card || card.category !== 'video' || card.watchOnly || card.singleCard || (card.url && card.url === card.pageUrl)) return false;
  // Kendi izleme motoru olan sosyal sayfalar (tek izleme kartı) kendi adını/kapağını üretir.
  if (MV.social && MV.social.isSocialSiteUrl && MV.social.isSocialSiteUrl(card.pageUrl || '')) return false;
  const e = catalogEntryForCard(tabId, card);
  if (!e) return false;
  let changed = false;
  if (e.ids.length) {
    const before = (card.ownerIds || []).length;
    card.ownerIds = Array.from(new Set([].concat(card.ownerIds || [], e.ids))).slice(0, 24);
    if (card.ownerIds.length !== before) changed = true;
  }
  // Katalog yalnızca KANIT bildirir; ad/kapak kararı Karar Merkezi'nindir (bg/decide.js).
  if (noteTitle(card, 'catalog', formatCatalogTitle(e))) changed = true;
  if (e.author && !card.author) { card.author = e.author; changed = true; }
  if (e.cover && noteThumbs(card, 'catalog', e.cover)) changed = true;
  return changed;
}

/* Sabitleme yeniden denemesi için son oynatma bilgisi (katalog oynatmadan SONRA gelebilir). */
const lastPlayInfoByTab = new Map(); // tabId -> { at, np }
function rememberPlayInfo(tabId, np) {
  if (typeof tabId !== 'number' || !np || np.found === false || np.domOnly || np.paused) return;
  lastPlayInfoByTab.set(tabId, { at: Date.now(), np });
}

function forgetPageCatalog(tabId) {
  pageCatalogByTab.delete(tabId);
  lastPlayInfoByTab.delete(tabId);
}

function catalogSummary(tabId) {
  const cat = pageCatalogByTab.get(tabId);
  if (!cat) return { entries: 0 };
  return {
    entries: cat.entries.length,
    paths: cat.byPath.size,
    recent: cat.entries.slice(-6).map((e) => ({ ids: e.ids.slice(0, 3), title: formatCatalogTitle(e).slice(0, 80), urls: e.urls.length, cover: Boolean(e.cover) }))
  };
}
