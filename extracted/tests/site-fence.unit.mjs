/**
 * site-fence.unit.mjs — v2.7 "SİTE ADI ÇİTİ".
 * Kullanıcı: "site site uğraşmak istemiyorum". Bu test, kaynak koddaki site adı geçişlerinin
 * dosya başına SADECE AZALABİLECEĞİNİ garanti eder. Yeni bir site için özel kod yazmak bu testi
 * kırar; doğru yol çekirdek (oynayan medya → kart) davranışını genel olarak düzeltmektir.
 * Sayılar azaldığında / bir ad tek yere taşındığında: `node site-fence.unit.mjs --update` (toplam asla artamaz).
 */
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const baseFile = path.join(import.meta.dirname, 'site-fence.json');
export const SITE_RE = /\b(instagram|cdninstagram|facebook|fbcdn|fb\.watch|youtube|youtu\.be|googlevideo|ytimg|soundcloud|sndcdn|tiktok|twitter|twimg|x\.com|vimeo|dailymotion|twitch|reddit|redd\.it|bilibili|pornhub|phncdn|xhamster|xvideos|xnxx|redtube|youporn|spankbang|eporner|tnaflix|txxx|hqporner|beeg|stripchat|chaturbate|onlyfans|kick\.com|rumble|odysee|streamable|vk\.com|ok\.ru|9gag|imgur|pinterest|linkedin|snapchat|threads\.net|bsky|tumblr|mixcloud|bandcamp|spotify|deezer|netflix|disneyplus|primevideo|hulu)\b/gi;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!['vendor', 'wasm', 'selftest', '_locales'].includes(e.name)) walk(p, out); }
    else if (/\.(js|html)$/.test(e.name)) out.push(p);
  }
  return out;
}
export function countSites() {
  const counts = {};
  for (const f of walk(path.join(root, 'src'))) {
    const n = (fs.readFileSync(f, 'utf8').match(SITE_RE) || []).length;
    if (n) counts[path.relative(root, f)] = n;
  }
  return counts;
}

const now = countSites();
const total = Object.values(now).reduce((a, b) => a + b, 0);
if (process.argv.includes('--update') || !fs.existsSync(baseFile)) {
  const prev = fs.existsSync(baseFile) ? JSON.parse(fs.readFileSync(baseFile, 'utf8')) : null;
  // Taşıma serbest (bir adı dosyadan dosyaya tek yere toplamak), TOPLAM artışı yasak.
  if (prev && total > prev.total) { console.error(`[site-fence] toplam ${prev.total} → ${total} (artış yasak)`); process.exit(1); }
  fs.writeFileSync(baseFile, JSON.stringify({ total, files: now }, null, 2) + '\n');
  console.log(`[site-fence] taban yazıldı: toplam ${total}`);
  process.exit(0);
}
const base = JSON.parse(fs.readFileSync(baseFile, 'utf8'));
const grew = Object.entries(now).filter(([f, n]) => n > (base.files[f] || 0));
if (grew.length) {
  console.error('[site-fence] FAIL — site adı sayısı arttı:\n' + grew.map(([f, n]) => `  ${f}: ${base.files[f] || 0} → ${n}`).join('\n'));
  process.exit(1);
}
console.log(`[site-fence] OK — toplam ${total} (taban ${base.total}); hiçbir dosyada artış yok.`);
