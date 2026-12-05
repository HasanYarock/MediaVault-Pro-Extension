/**
 * make-media.mjs — Generate real synthetic test media using ffmpeg:
 *   - Separate video-only H.264 MP4s (720p & 480p, 5.0s, >200 KB) for FB & IG
 *   - Separate audio-only AAC M4As (5.0s, 128 kbps) matching exact video duration
 *   - Real JPEG poster & og:image thumbnails
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function runFfmpeg(args) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

export function ensureTestMedia(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const files = {
    fbVideo720: path.join(dir, 'fb-video-720p.mp4'),
    fbVideo480: path.join(dir, 'fb-video-480p.mp4'),
    fbAudio: path.join(dir, 'fb-audio.m4a'),
    igVideo720: path.join(dir, 'ig-video-720p.mp4'),
    igVideo480: path.join(dir, 'ig-video-480p.mp4'),
    igAudio: path.join(dir, 'ig-audio.m4a'),
    // v5.3: content-identifiable media. Two DIFFERENT videos (different colours/counts) so a test can
    // prove that the file delivered is the one the card promised, not a neighbour from the same page.
    contentA: path.join(dir, 'content-A.mp4'),
    contentB: path.join(dir, 'content-B.mp4'),
    contentC: path.join(dir, 'content-C.mp4'),
    posterFb: path.join(dir, 'poster-fb.jpg'),
    posterIg: path.join(dir, 'poster-ig.jpg'),
    ogThumb: path.join(dir, 'og-thumb.jpg')
  };

  // v2.5 — the cache must also verify the SPECS, not just "a file exists": content-A was generated as
  // a 2 s clip by an older run, stayed on disk and kept failing the 5 s audio pairing forever.
  const hasFramesAtLeast = (file, frames, minBytes) => {
    if (!fs.existsSync(file) || fs.statSync(file).size <= (minBytes || 2048)) return false;
    try {
      const n = Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames',
        '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', file]).toString().trim());
      return Number.isFinite(n) && n >= frames;
    } catch { return false; }
  };
  // A red 640x360 clip is very compressible; 40 KB is the real floor here (the "> 100 KB" rule in the
  // E2E applies to the MUXED file, not to this silent source).
  const specsOk = hasFramesAtLeast(files.contentA, 150, 40000) &&
    hasFramesAtLeast(files.contentB, 120) &&
    hasFramesAtLeast(files.contentC, 180);
  const allExist = Object.values(files).every((f) => fs.existsSync(f) && fs.statSync(f).size > 2048) && specsOk;
  void allExist;
  if (allExist) return files;

  // Facebook 720p video-only (5.0s, H.264, > 200 KB)
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=5',
    '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-b:v', '520k', '-minrate', '400k', '-maxrate', '700k', '-bufsize', '1000k',
    '-movflags', '+faststart', files.fbVideo720
  ]);

  // Facebook 480p video-only (5.0s, H.264, different vencode_tag variant)
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=854x480:rate=30:duration=5',
    '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-b:v', '300k', '-movflags', '+faststart', files.fbVideo480
  ]);

  // Facebook audio-only (5.0s, AAC 128k)
  runFfmpeg([
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5',
    '-vn', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', files.fbAudio
  ]);

  // Instagram 720x1280 portrait Reel video-only (5.0s, H.264, > 200 KB)
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=30:duration=5',
    '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-b:v', '520k', '-minrate', '400k', '-maxrate', '700k', '-bufsize', '1000k',
    '-movflags', '+faststart', files.igVideo720
  ]);

  // Instagram 480x854 Reel video-only (5.0s, H.264)
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=480x854:rate=30:duration=5',
    '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-b:v', '300k', '-movflags', '+faststart', files.igVideo480
  ]);

  // Instagram audio-only (5.0s, AAC 128k)
  runFfmpeg([
    '-f', 'lavfi', '-i', 'sine=frequency=523.25:sample_rate=48000:duration=5',
    '-vn', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', files.igAudio
  ]);

  // ---- v5.3 content-identifiable media -------------------------------------------------------
  // A: red, 60 frames | B: blue, 240 frames | C: green, 360 frames. Frame COUNT is used as the id
  // because it survives re-muxing byte-exactly (no quality loss, no timestamp games).
  // v2.5 — content-A must have the SAME duration as the 5 s audio track it is paired with in the
  // fb-noid / reel-8903003003 fixtures. It used to be a 2 s clip: every merged download was then
  // flagged "sync delta 3 s / file too small" and the E2E could never pass, on any version.
  // A: 150 frames (5 s) | B: 120 (4 s) | C: 180 (6 s) — still uniquely identifiable by frame count.
  const contentSpecs = [
    { path: files.contentA, colour: 'red', frames: 150, seconds: 5 },
    { path: files.contentB, colour: 'blue', frames: 120, seconds: 4 },
    { path: files.contentC, colour: 'green', frames: 180, seconds: 6 }
  ];
  for (const spec of contentSpecs) {
    if (hasFramesAtLeast(spec.path, spec.frames, 40000)) continue;
    runFfmpeg([
      // v2.5 — solid colour compressed to ~16 KB, so the MUXED download could never reach the E2E's
      // 100 KB floor. A moving test pattern keeps the frame-count identity AND a realistic bitrate.
      '-f', 'lavfi', '-i', `testsrc2=size=640x360:rate=30:duration=${spec.seconds}`,
      '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-b:v', '700k', '-minrate', '500k', '-maxrate', '900k', '-bufsize', '1400k',
      '-frames:v', String(spec.frames), '-movflags', '+faststart', spec.path
    ]);
  }

  // Poster & og:image JPEGs
  runFfmpeg(['-f', 'lavfi', '-i', 'color=c=#1877f2:s=640x360:d=1', '-frames:v', '1', files.posterFb]);
  runFfmpeg(['-f', 'lavfi', '-i', 'color=c=#e1306c:s=360x640:d=1', '-frames:v', '1', files.posterIg]);
  runFfmpeg(['-f', 'lavfi', '-i', 'color=c=#10b981:s=640x360:d=1', '-frames:v', '1', files.ogThumb]);

  return files;
}
