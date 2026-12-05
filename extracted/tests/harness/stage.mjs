/**
 * stage.mjs — Shared MediaVault E2E helpers:
 *   - Popup UI opener (chrome-extension://<id>/src/popup.html?tabId=<tabId>)
 *   - File download waiter (scans downloadDir recursively for completed files)
 *   - Mandatory ffprobe verification (video+audio codecs, |v.dur - a.dur| < 0.5s, size > 100 KB)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function listFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

export async function getTabIdByUrl(sw, urlPrefix) {
  return sw.evaluate(async (prefix) => {
    const tabs = await chrome.tabs.query({});
    const match = tabs.find((t) => t.url && t.url.startsWith(prefix));
    return match ? match.id : null;
  }, urlPrefix);
}

export async function waitForCapturedItems(sw, tabId, predicate, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const items = await sw.evaluate(async (tid) => {
      const map = typeof capturedByTab !== 'undefined' ? capturedByTab.get(tid) : null;
      return map ? Array.from(map.values()) : [];
    }, tabId);
    if (predicate(items)) return items;
    await sleep(250);
  }
  const finalItems = await sw.evaluate(async (tid) => {
    const map = typeof capturedByTab !== 'undefined' ? capturedByTab.get(tid) : null;
    return map ? Array.from(map.values()) : [];
  }, tabId);
  throw new Error(`Timed out waiting for captured items (got ${finalItems.length}): ${JSON.stringify(finalItems.map(i => ({ key: i.key, videoId: i.videoId, role: i.streamRole, paired: i.hasPairedAudio, variants: i.variants?.length, thumbs: i.thumbnailCandidates?.length })))}`);
}

export async function openPopupForTab(browser, extId, tabId) {
  const popup = await browser.newPage();
  await popup.setViewport({ width: 460, height: 760 });
  await popup.goto(`chrome-extension://${extId}/src/popup.html?tabId=${tabId}`, { waitUntil: 'domcontentloaded' });
  await popup.waitForSelector('.card', { timeout: 10000 }).catch(() => {});
  return popup;
}

export async function waitForDownloadedFile(downloadDir, beforeFiles, timeoutMs = 45000) {
  const beforeSet = new Set(beforeFiles);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const all = listFilesRecursive(downloadDir);
    const ready = all.filter((f) => {
      if (beforeSet.has(f)) return false;
      if (f.endsWith('.crdownload') || f.endsWith('.tmp')) return false;
      const st = fs.statSync(f);
      return st.size > 0;
    });
    if (ready.length > 0) {
      // Wait briefly to ensure file flush is complete
      await sleep(500);
      const chosen = ready.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0];
      return chosen;
    }
    await sleep(300);
  }
  throw new Error(`Timed out waiting for downloaded file in ${downloadDir} (found: ${JSON.stringify(listFilesRecursive(downloadDir))})`);
}

/**
 * Mandatory ffprobe validation per user specification:
 *   ffprobe -v error -show_entries stream=codec_type,codec_name,duration -of json <file>
 *   - streams[] contains BOTH "video" AND "audio"
 *   - |video.duration - audio.duration| < 0.5s
 *   - file size > 100 KB
 *   - video codec_name in ["h264", "vp9"]
 *   - audio codec_name in ["aac", "opus"]
 */
export function verifyMediaWithFfprobe(filePath) {
  const stat = fs.statSync(filePath);
  const raw = execFileSync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,codec_name,duration',
    '-of', 'json',
    filePath
  ], { encoding: 'utf8' });

  const parsed = JSON.parse(raw);
  const streams = parsed.streams || [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');

  const errors = [];
  if (!video) errors.push('Missing video stream in ffprobe output');
  if (!audio) errors.push('Missing audio stream in ffprobe output');

  const vDur = video ? Number(video.duration) : NaN;
  const aDur = audio ? Number(audio.duration) : NaN;
  const syncDelta = (Number.isFinite(vDur) && Number.isFinite(aDur)) ? Math.abs(vDur - aDur) : NaN;

  if (!Number.isFinite(syncDelta) || syncDelta >= 0.5) {
    errors.push(`Sync tolerance failed: video.duration=${vDur}, audio.duration=${aDur}, delta=${syncDelta} (>= 0.5s)`);
  }
  if (stat.size <= 100 * 1024) {
    errors.push(`File size too small: ${stat.size} bytes (must be > 102400 bytes)`);
  }
  if (video && !['h264', 'vp9'].includes(String(video.codec_name).toLowerCase())) {
    errors.push(`Unexpected video codec_name: ${video.codec_name} (expected h264 or vp9)`);
  }
  if (audio && !['aac', 'opus'].includes(String(audio.codec_name).toLowerCase())) {
    errors.push(`Unexpected audio codec_name: ${audio.codec_name} (expected aac or opus)`);
  }

  return {
    ok: errors.length === 0,
    errors,
    filePath,
    fileSizeBytes: stat.size,
    fileSizeKb: Number((stat.size / 1024).toFixed(1)),
    videoCodec: video ? video.codec_name : null,
    audioCodec: audio ? audio.codec_name : null,
    videoDuration: vDur,
    audioDuration: aDur,
    syncDeltaSec: Number.isFinite(syncDelta) ? Number(syncDelta.toFixed(4)) : null,
    streams
  };
}
