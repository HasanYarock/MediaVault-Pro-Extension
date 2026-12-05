/**
 * convert-bench.mjs — v3.1 HIZ ÖLÇÜMÜ (gerçek Chromium, gerçek eklenti kodu).
 * Her senaryo: süre (sn), CPU (sn, tüm Chrome süreçleri), tepe RAM artışı (MB, tüm Chrome süreçleri RSS),
 * çıktı ffprobe ile doğrulanır. Kullanım: node bench/convert-bench.mjs [etiket] [senaryo-filtresi]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { launchExtensionBrowser } from '../harness/launch.mjs';

const label = process.argv[2] || 'run';
const only = process.argv[3] ? new RegExp(process.argv[3]) : null;
const MEDIA = path.join(os.tmpdir(), 'mv-bench-media');
fs.mkdirSync(MEDIA, { recursive: true });
const ff = (args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const files = {
  video: path.join(MEDIA, 'v180.mp4'),
  audio: path.join(MEDIA, 'a600.m4a'),
  opus: path.join(MEDIA, 'o180.webm')
};
if (!fs.existsSync(files.video)) ff(['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '180', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '30', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-shortest', files.video]);
if (!fs.existsSync(files.audio)) ff(['-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100', '-t', '600', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', files.audio]);
if (!fs.existsSync(files.opus)) ff(['-f', 'lavfi', '-i', 'sine=frequency=550:sample_rate=48000', '-t', '180', '-c:a', 'libopus', '-b:a', '128k', '-ac', '2', files.opus]);

// Bağlantı başına hız sınırlı (CDN benzeri) aralık destekli sunucu.
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const f = files[u.pathname.slice(1)];
  if (!f) { res.writeHead(404); return res.end(); }
  const total = fs.statSync(f).size;
  const rate = Number(u.searchParams.get('bps')) || 0;
  let start = 0, end = total - 1, code = 200;
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  if (m) { start = +m[1]; end = m[2] ? Math.min(+m[2], total - 1) : total - 1; code = 206; }
  res.writeHead(code, { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*',
    'Content-Length': end - start + 1, ...(code === 206 ? { 'Content-Range': `bytes ${start}-${end}/${total}` } : {}) });
  const stream = fs.createReadStream(f, { start, end, highWaterMark: 64 * 1024 });
  if (!rate) return stream.pipe(res);
  const t0 = Date.now(); let sent = 0;
  stream.on('data', (chunk) => {
    sent += chunk.length; stream.pause(); res.write(chunk);
    const wait = Math.max(0, (sent / rate) * 1000 - (Date.now() - t0));
    setTimeout(() => stream.resume(), wait);
  });
  stream.on('end', () => res.end());
  res.on('close', () => stream.destroy());
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

function chromePids(rootPid) {
  const all = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d));
  const parent = new Map();
  for (const p of all) { try { const st = fs.readFileSync(`/proc/${p}/stat`, 'utf8'); parent.set(+p, +st.slice(st.lastIndexOf(')') + 2).split(' ')[1]); } catch {} }
  const out = new Set([rootPid]); let grew = true;
  while (grew) { grew = false; for (const [p, pp] of parent) if (out.has(pp) && !out.has(p)) { out.add(p); grew = true; } }
  return [...out];
}
function sample(rootPid) {
  let rss = 0, cpu = 0;
  for (const p of chromePids(rootPid)) {
    try {
      const st = fs.readFileSync(`/proc/${p}/stat`, 'utf8').slice(fs.readFileSync(`/proc/${p}/stat`, 'utf8').lastIndexOf(')') + 2).split(' ');
      cpu += (+st[11] + +st[12]) / 100;
      const sm = fs.readFileSync(`/proc/${p}/status`, 'utf8').match(/VmRSS:\s+(\d+)/);
      if (sm) rss += +sm[1] / 1024;
    } catch {}
  }
  return { rss, cpu };
}

const env = await launchExtensionBrowser("bench");
const rootPid = env.browser.process().pid;
const page = await env.browser.newPage();
page.on('console', (m) => { if (/hata|error/i.test(m.text()) && !/Failed to load resource/.test(m.text())) console.log('  [sayfa]', m.text().slice(0, 200)); });
await page.goto(`chrome-extension://${env.extId}/src/offscreen.html`, { waitUntil: 'load' });
await new Promise((r) => setTimeout(r, 1500));

async function stage(name) {
  // kaynak dosyayı OPFS'e indir (gerçek akıştaki gibi OPFS File girdi olur)
  return page.evaluate(async (url, sid, name) => {
    const w = await MV.opfs.createAppendWriter(sid, name, { append: false });
    const r = await fetch(url); const rd = r.body.getReader();
    for (;;) { const { done, value } = await rd.read(); if (done) break; await w.write(value); }
    await w.close(); return true;
  }, `${base}/${name}`, 'bench_src', name);
}
await stage('video'); await stage('audio'); await stage('opus');

const SCEN = [
  { id: 'mp4→mp3-320', src: 'video', ext: 'mp4', target: { container: 'mp3-320', bitrate: 320 }, out: 'out.mp3', codec: 'mp3', dur: 180 },
  { id: 'mp4→mp3-vbr', src: 'video', ext: 'mp4', target: { container: 'mp3-vbr', vbr: true }, out: 'out.mp3', codec: 'mp3', dur: 180 },
  { id: 'mp4→wav', src: 'video', ext: 'mp4', target: { container: 'wav' }, out: 'out.wav', codec: 'pcm_s16le', dur: 180 },
  { id: 'mp4→m4a', src: 'video', ext: 'mp4', target: { container: 'm4a' }, out: 'out.m4a', codec: 'aac', dur: 180 },
  { id: 'mp4→mkv', src: 'video', ext: 'mp4', target: { container: 'mkv' }, out: 'out.mkv', codec: 'h264', dur: 180 },
  { id: 'm4a(10dk)→mp3-320', src: 'audio', ext: 'm4a', target: { container: 'mp3-320', bitrate: 320 }, out: 'out.mp3', codec: 'mp3', dur: 600 },
  { id: 'webm-opus→mp3-192', src: 'opus', ext: 'webm', target: { container: 'mp3-192', bitrate: 192 }, out: 'out.mp3', codec: 'mp3', dur: 180 },
  { id: 'indir 26MB (4MB/sn/bağlantı)', download: 'video', bps: 4_000_000 }
];
const LIMIT_SN = Number(process.env.BENCH_LIMIT || 300);
async function runInPage(fn, arg) {
  await page.evaluate((src, arg) => {
    window.__bench = { done: false, err: null };
    const f = (0, eval)('(' + src + ')');
    f(arg).then(() => { window.__bench.done = true; }, (e) => { window.__bench.done = true; window.__bench.err = String((e && e.message) || e); });
  }, fn.toString(), arg);
  const t0 = Date.now();
  for (;;) {
    await new Promise((r) => setTimeout(r, 300));
    const st = await page.evaluate(() => window.__bench);
    if (st.done) { if (st.err) throw new Error(st.err); return; }
    if (Date.now() - t0 > LIMIT_SN * 1000) throw new Error(`zaman aşımı (${LIMIT_SN} sn)`);
  }
}
const results = [];
for (const sc of SCEN) {
  if (only && !only.test(sc.id)) continue;
  await new Promise((r) => setTimeout(r, 1500));
  const before = sample(rootPid);
  let peak = before.rss; let stop = false;
  const poll = (async () => { while (!stop) { const s = sample(rootPid); if (s.rss > peak) peak = s.rss; await new Promise((r) => setTimeout(r, 100)); } })();
  const t0 = Date.now();
  let err = null;
  try {
    if (sc.download) {
      await runInPage(async (url) => {
        const sid = 'bench_dl'; await MV.opfs.deleteSession(sid).catch(() => {});
        if (MV.fastDownloadToOpfs) { await MV.fastDownloadToOpfs(url, sid, 'dl.bin', { onProgress: () => {} }); return; }
        const sink = await MV.opfs.createAppendWriter(sid, 'dl.bin', { append: false });
        await MV.streamingDownload(url, sink, { onProgress: () => {} }); await sink.close();
      }, `${base}/${sc.download}?bps=${sc.bps}`);
    } else {
      await runInPage(async (sc) => {
        const sid = 'bench_out'; await MV.opfs.deleteSession(sid).catch(() => {});
        const blob = await MV.opfs.readBlob('bench_src', sc.src);
        await MV.muxWorker.convertMediaToOpfs({ sessionId: sid, inputBlob: blob, srcExt: sc.ext, target: sc.target, outName: sc.out, onProgress: () => {} });
      }, sc);
    }
  } catch (e) { err = String(e.message || e).slice(0, 160); }
  const sec = (Date.now() - t0) / 1000;
  stop = true; await poll;
  const after = sample(rootPid);
  const row = { senaryo: sc.id, sure_sn: +sec.toFixed(2), cpu_sn: +(after.cpu - before.cpu).toFixed(2), tepe_ram_mb: Math.round(peak - before.rss) };
  if (err) row.hata = err;
  if (!sc.download && !err) {
    const b64 = await page.evaluate(async (out) => {
      const b = await MV.opfs.readBlob('bench_out', out); const u8 = new Uint8Array(await b.arrayBuffer());
      let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s);
    }, sc.out);
    const f = path.join(MEDIA, 'res_' + sc.out); fs.writeFileSync(f, Buffer.from(b64, 'base64'));
    try {
      const pj = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f]).toString());
      const codecs = pj.streams.map((s) => s.codec_name);
      const d = +pj.format.duration;
      row.cikti = `${codecs.join('+')} ${d.toFixed(1)}sn ${(fs.statSync(f).size / 1048576).toFixed(1)}MB`;
      row.dogru = codecs.includes(sc.codec) && Math.abs(d - sc.dur) < 1.5;
    } catch (e) { row.cikti = 'ffprobe okuyamadı'; row.dogru = false; }
  }
  if (sc.download) row.dogru = !err;
  results.push(row);
  console.log(JSON.stringify(row));
}
fs.mkdirSync(path.join(import.meta.dirname, '..', 'reports'), { recursive: true });
fs.writeFileSync(path.join(import.meta.dirname, '..', 'reports', `bench-${label}.json`), JSON.stringify(results, null, 1));
await env.close(); server.close();
