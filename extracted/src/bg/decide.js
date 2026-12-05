/* bg/decide.js — KARAR MERKEZİ (v3.0). Kartın kullanıcıya görünen her kararı YALNIZCA burada verilir:
 *
 *   1. AD     — hangi metin kartın adıdır?             → noteTitle()  + decideTitle()
 *   2. KAPAK  — hangi resim kartın kapağıdır?          → noteThumbs() + decideThumb()
 *   3. OYNAYAN— sayfada oynayan öğe hangi karttır?      → pickPlayingCard() + pinCard()
 *   4. GÜVEN  — sayfanın meta verisi bu karta ait mi?   → pageMetaBelongsTo()
 *   5. SUNUM  — panelin göreceği son liste             → decideTab()
 *
 * Motorlar (izleme, sosyal akış, ses parçası ve video sitesi motorları), yakalayıcılar ve sayfa kataloğu kararı
 * KENDİLERİ VERMEZ; yalnızca KANIT bildirir. Kanıtın değeri kaynağının sırasıyla belirlenir; aynı sırada
 * en yeni kanıt kazanır. Yeni bir site sorunu böylece ya "eksik kanıt türü" ya da "yanlış sıra" olur ve
 * tek yerde, her site için birden düzelir. Site adı YOKTUR.
 *
 * background.js tarafından bg/state.js'in hemen ardından yüklenir; hepsi aynı global kapsamı paylaşır. */

// ------------------------------------------------------------------ 0. Kanıt sırası (tek tablo)
/** Ad kanıtları, güçlüden zayıfa. */
const TITLE_RANK = Object.freeze({
  engine: 100,  // oynatıcı yapılandırması / sitenin kendi API'si (motor okudu)
  catalog: 80,  // sayfanın kendi JSON'u: o akışın sahibi olan öğenin yazar + metni
  media: 60,    // yakalamayla gelen, o medyaya özgü başlık
  element: 50,  // oynayan öğenin kendi yazar/açıklaması (genel etiket hariç)
  pagemeta: 30, // sayfa meta verisi (yalnız bu karta aitse)
  page: 20,     // sekme başlığı
  url: 10       // dosya adı
});
/** Kapak kanıtları, güçlüden zayıfa. */
const THUMB_RANK = Object.freeze({
  engine: 100,  // motorun bildirdiği kapak
  catalog: 80,  // sayfa JSON'undaki öğenin kendi kapağı
  poster: 60,   // oynayan öğenin posteri / karesi
  media: 50,    // yakalamayla gelen kapak
  pagemeta: 30  // og:image vb. (yalnız bu karta aitse)
});
const SPECIFIC_TITLE_RANK = TITLE_RANK.element; // bu sıra ve üstü "medyaya özgü ad" sayılır
let decideClock = 0;
function decideTick() { decideClock = Math.max(decideClock + 1, Date.now()); return decideClock; }

// ------------------------------------------------------------------ 1. Metin kuralları
/** Oynatıcı öğesinin erişilebilirlik etiketi ("Embedded video", "Video oynatıcı") medya adı değildir. */
function isGenericMediaLabel(title) {
  const t = String(title || '').toLowerCase().replace(/[^a-z0-9çğıöşü\s]/gi, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return true;
  // Kelime kelime ayıklanır (\b Türkçe harflerde çalışmaz).
  const FILLER = new Set(['embedded', 'inline', 'html5', 'gömülü', 'the', 'a', 'an', 'bu']);
  const stripped = t.split(' ').filter((w) => !FILLER.has(w)).join(' ');
  return /^(video|videos|media|medya|player|oynatıcı|video player|video oynatıcı|media player|clip|klip|movie|film|playback|oynat|play)?$/.test(stripped);
}

function cleanTitleText(v) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
}

// ------------------------------------------------------------------ 2. Kanıt deposu
function cardEvidence(card) {
  if (!card.ev || typeof card.ev !== 'object') card.ev = { t: {}, th: {} };
  if (!card.ev.t) card.ev.t = {};
  if (!card.ev.th) card.ev.th = {};
  return card.ev;
}

/** Yeni kart nesnesi önceki kartın kanıtlarını devralır (kopya; paylaşılan nesne değil). */
function inheritEvidence(card, prev) {
  if (!card) return card;
  const src = prev && prev.ev;
  card.ev = src ? { t: Object.assign({}, src.t || {}), th: Object.assign({}, src.th || {}) } : (card.ev && card.ev !== (prev && prev.ev) ? card.ev : { t: {}, th: {} });
  return card;
}

/** Kartın içeriği değişti (aynı sekme kartında başka klip): eski klibin ad/kapak kanıtları düşer. */
function forgetEvidence(card) {
  if (card) card.ev = { t: {}, th: {} };
}

/** AD kanıtı bildir. Kararı değiştirdiyse true. */
function noteTitle(card, source, value) {
  if (!card || !TITLE_RANK[source]) return false;
  const v = cleanTitleText(value);
  if (!v || isGenericMediaLabel(v)) return false;
  if (source !== 'url' && MV.isHashFilename && MV.isHashFilename(v)) return false;
  const ev = cardEvidence(card);
  const prev = ev.t[source];
  if (!prev || prev.v !== v) ev.t[source] = { v, at: decideTick() };
  return decideTitle(card);
}

/** KAPAK kanıtı bildir (tek adres ya da liste). Kararı değiştirdiyse true. */
function noteThumbs(card, source, ...values) {
  if (!card || !THUMB_RANK[source]) return false;
  const list = MV.aggregator ? MV.aggregator.mergeThumbnailCandidates(...values) : [];
  if (!list.length) return false;
  const ev = cardEvidence(card);
  const prev = ev.th[source];
  const next = list.slice(0, 8);
  if (!prev || prev.v.join('|') !== next.join('|')) ev.th[source] = { v: next, at: decideTick() };
  return decideThumb(card);
}

function bestEvidence(bag, rank) {
  let best = null; let bestSrc = null;
  for (const src of Object.keys(bag || {})) {
    const e = bag[src];
    if (!e || !rank[src]) continue;
    if (!best || rank[src] > rank[bestSrc] || (rank[src] === rank[bestSrc] && e.at > best.at)) { best = e; bestSrc = src; }
  }
  return best ? { src: bestSrc, e: best } : null;
}

/** AD kararı. Kanıt yoksa karta dokunmaz. */
function decideTitle(card) {
  const b = card && card.ev && bestEvidence(card.ev.t, TITLE_RANK);
  if (!b) return false;
  const specific = TITLE_RANK[b.src] >= SPECIFIC_TITLE_RANK;
  const changed = card.title !== b.e.v || card.titleFrom !== b.src || Boolean(card.mediaSpecificTitle) !== specific;
  card.title = b.e.v;
  card.titleFrom = b.src;
  card.mediaSpecificTitle = specific;
  return changed;
}

/** KAPAK kararı: kaynak sırasına göre birleşik aday listesi; ilk aday kapaktır. */
function decideThumb(card) {
  const bag = card && card.ev && card.ev.th;
  if (!bag) return false;
  const srcs = Object.keys(bag).filter((s) => THUMB_RANK[s] && bag[s] && Array.isArray(bag[s].v))
    .sort((a, b) => (THUMB_RANK[b] - THUMB_RANK[a]) || (bag[b].at - bag[a].at));
  if (!srcs.length) return false;
  const merged = MV.aggregator ? MV.aggregator.mergeThumbnailCandidates(...srcs.map((s) => bag[s].v)) : [];
  if (!merged.length) return false;
  const from = srcs.find((s) => bag[s].v.includes(merged[0])) || srcs[0];
  const next = merged.slice(0, 10);
  const changed = card.thumbnail !== next[0] || (card.thumbnailCandidates || []).join('|') !== next.join('|');
  card.thumbnailCandidates = next;
  card.thumbnail = next[0];
  card.thumbFrom = from;
  return changed;
}

function decideCard(card) {
  if (!card) return false;
  const a = decideTitle(card);
  const b = decideThumb(card);
  return a || b;
}

// ------------------------------------------------------------------ 3. Oynayan öğe → kart
function cardIdTokens(card) {
  if (!card || !MV.idTokensOf) return [];
  const vals = [card.url, card.key, card.postKey, card.videoId, card.streamId, card.tubeMasterUrl]
    .concat((card.variants || []).map((v) => v && v.url))
    .concat(card.ownerIds || []);
  return MV.idTokensOf(vals.filter(Boolean));
}

/** TEK puanlama kuralı (kart eşleşmesi + izleme motoru kovası). Sayfanın ANA oynatıcısı (≥ 90 000 px²)
 * için sayfa adresindeki kimlik en güçlü kanıttır (açılır pencere / detay sayfası); öğenin çevresindeki
 * ilk gönderi bağlantısı yandaki öneri listesine ait olabilir. */
function playbackTokenScore(np, tokens) {
  if (!np || !tokens || !tokens.length) return 0;
  const elem = new Set(Array.isArray(np.idTokens) ? np.idTokens : []);
  const page = new Set(Array.isArray(np.pageTokens) ? np.pageTokens : []);
  const pageWeight = Number(np.area) >= 90000 ? 12 : 1;
  let score = 0;
  for (const t of new Set(tokens)) {
    if (page.has(t)) score += pageWeight;
    if (elem.has(t)) score += 10;
  }
  return score;
}

/** Kimlik belirteçleriyle eşleşme. Tek bir en iyi aday yoksa eşleşme YOKTUR (tahmin edilmez). */
function matchCardByTokens(np, cards) {
  if (!np || !Array.isArray(cards) || !cards.length) return null;
  if (!(np.idTokens || []).length && !(np.pageTokens || []).length) return null;
  let best = null; let bestScore = 0; let tie = false;
  for (const c of cards) {
    if (!c || c.kind === 'mse' || c.category !== 'video') continue;
    const score = playbackTokenScore(np, cardIdTokens(c));
    if (score > bestScore) { best = c; bestScore = score; tie = false; }
    else if (score && score === bestScore) tie = true;
  }
  return (best && !tie) ? best : null;
}

/** Kesin kimlikle eşleşme: medya kimliği > kısa kod > akış kimliği > kaynak adresi > gönderi anahtarı. */
function resolveNowPlayingCard(tabId, np) {
  const map = capturedByTab.get(tabId);
  if (!map || !np) return null;
  // Sayfa kartları (sayfanın kendisi medya) oynatmadan çözülmez; yapıları gereği sabittir.
  const cards = Array.from(map.values()).filter((c) => c.kind !== 'mse' && !c.singleCard);
  const unique = (list) => (list.length === 1 ? list[0] : null);
  if (np.videoId) {
    const vidStr = String(np.videoId);
    const vidIdentity = 'vid:' + vidStr;
    const m = unique(cards.filter((c) => c.videoId === vidStr || c.identity === vidIdentity || c.streamId === vidIdentity ||
      (c.variants || []).some((v) => v && (v.videoId === vidStr || v.streamId === vidIdentity))));
    if (m) return m;
  }
  if (np.shortcode) {
    const m = unique(cards.filter((c) => c.shortcode && c.shortcode === np.shortcode));
    if (m) return m;
  }
  if (np.streamId) {
    const m = unique(cards.filter((c) => c.streamId === np.streamId || c.identity === np.streamId || (c.variants || []).some((v) => v && v.streamId === np.streamId)));
    if (m) return m;
  }
  if (np.src) {
    const src = MV.normalizeMediaKey(np.src);
    const m = unique(cards.filter((c) => MV.normalizeMediaKey(c.url) === src || (c.variants || []).some((v) => v && v.url && MV.normalizeMediaKey(v.url) === src)));
    if (m) return m;
  }
  if (np.postKey) {
    const m = unique(cards.filter((c) => c.key === np.postKey || c.postKey === np.postKey));
    if (m) return m;
  }
  return null;
}

/** OYNAYAN KART kararı: önce kesin kimlik, sonra kimlik belirteci (blob/MSE oynatıcılar). */
function pickPlayingCard(tabId, np) {
  const exact = resolveNowPlayingCard(tabId, np);
  if (exact) return exact;
  const map = capturedByTab.get(tabId);
  return map ? matchCardByTokens(np, Array.from(map.values()).filter((c) => !c.singleCard)) : null;
}

function clearNowPlaying(tabId) {
  for (const it of ((capturedByTab.get(tabId) || new Map()).values())) {
    // Sayfa kartı (sayfanın kendisi medya) bir <video> duraklamasıyla asla bırakılmaz.
    if (it.singleCard) continue;
    if (it.nowPlaying) {
      it.nowPlaying = false;
      delete it.nowPlayingAt;
    }
  }
}

/** Kartı sabitle: sekmede TEK sabit kart olur; bırakılan kartlar panele bildirilir. */
function pinCard(tabId, card, reason) {
  const map = capturedByTab.get(tabId);
  const released = map ? Array.from(map.values()).filter((c) => c && c.nowPlaying && c !== card && !c.singleCard) : [];
  clearNowPlaying(tabId);
  for (const old of released) MV.broadcast({ type: MV.MSG.MEDIA_FOUND, tabId, item: old });
  if (!card) return null;
  card.nowPlaying = true;
  card.nowPlayingAt = card.nowPlayingAt || Date.now();
  card.nowPlayingReason = reason || card.nowPlayingReason || 'playing';
  return card;
}

/** Sayfa meta verisi (oynayan <video>'nun posteri/karesi, og:image, sekme başlığı) yalnızca O videoya
 * aittir: sabit kart, sayfanın kendi kartı ya da sekmedeki TEK video. Aksi hâlde kapak/ad kayar. */
function pageMetaBelongsTo(tabId, card) {
  if (!card) return false;
  if (card.nowPlaying || card.watchOnly || card.isTubeWatch || card.singleCard) return true;
  const map = capturedByTab.get(tabId);
  const videos = map ? Array.from(map.values()).filter((c) => c && c.category === 'video' && c.kind !== 'mse') : [];
  return videos.length <= 1;
}

// ------------------------------------------------------------------ 4. Sunum
/** Panelin göreceği son liste: katalog → ad/kapak kararı → sahipsiz işareti → sabit kart başta. */
function decideTab(tabId, items) {
  const list = Array.isArray(items) ? items : [];
  for (const c of list) {
    if (!c) continue;
    if (typeof applyCatalogToCard === 'function') applyCatalogToCard(tabId, c);
    decideCard(c);
  }
  if (typeof markOrphanCards === 'function') markOrphanCards(tabId, list);
  return list;
}

/** Teşhis: kartın kararları ve kanıtları (panel teşhis çıktısı için). */
function decisionSummary(card) {
  if (!card) return null;
  const ev = card.ev || {};
  const t = {}; const th = {};
  for (const k of Object.keys(ev.t || {})) t[k] = String(ev.t[k].v).slice(0, 80);
  for (const k of Object.keys(ev.th || {})) th[k] = (ev.th[k].v || []).length;
  return { titleFrom: card.titleFrom || null, thumbFrom: card.thumbFrom || null, titleEvidence: t, thumbEvidence: th };
}
