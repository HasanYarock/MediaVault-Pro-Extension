/* v3.1 — Hızlandırılmış indirme (paralel Range) + ortak 429 bekleme penceresi birim testleri.
 * Gerçek bir HTTP sunucusu ile: doğru bayt, paralel bağlantı, Range desteklemeyen sunucuda
 * sıralı yola güvenli dönüş, Content-Range uyuşmazlığında dönüş, kısa 206 parçalarında devam. */
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
globalThis.self = globalThis;
require(path.resolve(import.meta.dirname, '../src/lib/retry.js'));
const MV = globalThis.MV;

const SIZE = 20 * 1024 * 1024 + 12345;
const DATA = crypto.randomBytes(SIZE);
const SHA = crypto.createHash('sha256').update(DATA).digest('hex');
let mode = 'ok';
let inflight = 0, peak = 0, hits = 0, throttled = 0;

const server = http.createServer(async (req, res) => {
  hits++;
  inflight++; peak = Math.max(peak, inflight);
  res.on('close', () => { inflight--; });
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  if (mode === '429' && m && throttled < 2) { throttled++; res.writeHead(429, { 'Retry-After': '1' }); return res.end(); }
  await new Promise((r) => setTimeout(r, 30));
  if (!m || mode === 'norange') {
    res.writeHead(200, { 'Content-Length': SIZE, 'Content-Type': 'video/mp4' });
    return res.end(DATA);
  }
  const s = Number(m[1]);
  let e = m[2] ? Number(m[2]) : SIZE - 1;
  if (mode === 'short') e = Math.min(e, s + 700 * 1024 - 1); // sunucu her seferinde en çok 700 KB verir
  const start = mode === 'badrange' ? s + 1 : s;
  res.writeHead(206, { 'Content-Length': e - s + 1, 'Content-Range': `bytes ${start}-${e}/${SIZE}`, 'Accept-Ranges': 'bytes' });
  res.end(DATA.subarray(s, e + 1));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/v.mp4`;

function memSink() {
  let buf = Buffer.alloc(0), cur = 0;
  const grow = (n) => { if (n > buf.length) { const b = Buffer.alloc(n); buf.copy(b); buf = b; } };
  return {
    async write(c) { grow(cur + c.byteLength); Buffer.from(c.buffer, c.byteOffset, c.byteLength).copy(buf, cur); cur += c.byteLength; },
    async writeAt(p, c) { grow(p + c.byteLength); Buffer.from(c.buffer, c.byteOffset, c.byteLength).copy(buf, p); },
    async truncate(n) { buf = buf.subarray(0, n); cur = Math.min(cur, n); },
    async seek(p) { cur = p; },
    sha() { return crypto.createHash('sha256').update(buf).digest('hex'); },
    get length() { return buf.length; }
  };
}

let fails = 0;
async function test(name, fn) {
  inflight = 0; peak = 0; hits = 0; throttled = 0;
  try { await fn(); console.log('  ✓ ' + name); } catch (e) { fails++; console.log('  ✗ ' + name + '\n    ' + e.message); }
}

MV.setSpeedConfig({ connections: 4 });
await test('streamingDownload: 4 bağlantı paralel, bayt bayt aynı', async () => {
  mode = 'ok'; const s = memSink(); let fb = null;
  const n = await MV.streamingDownload(url, s, { onParallelFallback: (e) => { fb = e; } });
  assert.equal(fb, null, 'geri dönüş olmamalı: ' + (fb && fb.message));
  assert.equal(n, SIZE); assert.equal(s.sha(), SHA);
  assert.ok(peak >= 3, 'en az 3 eşzamanlı bağlantı beklenir, görülen: ' + peak);
});
await test('chunkedRangeDownload: paralel, bayt bayt aynı', async () => {
  mode = 'ok'; const s = memSink();
  const n = await MV.chunkedRangeDownload(url, s, {});
  assert.equal(n, SIZE); assert.equal(s.sha(), SHA); assert.ok(peak >= 3, 'peak ' + peak);
});
await test('Range desteklemeyen sunucu → sıralı yola güvenli dönüş', async () => {
  mode = 'norange'; const s = memSink(); let fb = null;
  const n = await MV.streamingDownload(url, s, { onParallelFallback: (e) => { fb = e; } });
  assert.ok(fb, 'geri dönüş bekleniyordu'); assert.equal(n, SIZE); assert.equal(s.sha(), SHA);
});
await test('Content-Range uyuşmazlığı → dosya sıfırlanır, doğru bayt', async () => {
  mode = 'badrange'; const s = memSink();
  const n = await MV.streamingDownload(url, s, {});
  assert.equal(n, SIZE); assert.equal(s.sha(), SHA);
});
await test('kısa 206 yanıtları → parça kaldığı yerden tamamlanır', async () => {
  mode = 'short'; const s = memSink(); let fb = null;
  const n = await MV.chunkedRangeDownload(url, s, { onParallelFallback: (e) => { fb = e; } });
  assert.equal(fb, null, fb && fb.message); assert.equal(n, SIZE); assert.equal(s.sha(), SHA);
});
await test('429 + Retry-After → ortak bekleme, sonra başarı', async () => {
  mode = '429'; const s = memSink(); const t0 = Date.now();
  const n = await MV.chunkedRangeDownload(url, s, {});
  assert.equal(n, SIZE); assert.equal(s.sha(), SHA);
  assert.ok(Date.now() - t0 >= 900, 'Retry-After beklenmeli');
});
await test('bağlantı = 1 → paralel kapalı (tek bağlantı)', async () => {
  mode = 'ok'; MV.setSpeedConfig({ connections: 1 }); const s = memSink();
  const n = await MV.streamingDownload(url, s, {});
  MV.setSpeedConfig({ connections: 4 });
  assert.equal(n, SIZE); assert.equal(s.sha(), SHA); assert.equal(hits, 1);
});
await test('Range başlıklı istek (segment) paralelleşmez', async () => {
  mode = 'ok'; const s = memSink();
  await MV.streamingDownload(url, s, { fetchOpts: { headers: { Range: 'bytes=0-' } } });
  assert.equal(hits, 1); assert.equal(s.sha(), SHA);
});
await test('iptal → Cancelled', async () => {
  mode = 'ok'; const s = memSink(); const ac = new AbortController();
  setTimeout(() => ac.abort(), 60);
  await assert.rejects(MV.chunkedRangeDownload(url, s, { signal: ac.signal }), /Cancel|abort/i);
});

server.close();
if (fails) { console.log(`speed-boost: ${fails} hata`); process.exit(1); }
console.log('speed-boost: tümü geçti');
