/**
 * aggregator.unit.mjs — Unit tests for src/lib/aggregator.js (pure Vanilla JS).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const ctx = { self: {}, URL, atob: (s) => Buffer.from(s, 'base64').toString('binary') };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(root, 'src/lib/media-detect.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(root, 'src/extractors/social.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(root, 'src/lib/aggregator.js'), 'utf8'), ctx);

const agg = ctx.self.MV.aggregator;
const encEfg = (obj) => encodeURIComponent(Buffer.from(JSON.stringify(obj), 'utf8').toString('base64'));

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.error(`  FAIL  ${name}: ${err.message}`);
    throw err;
  }
}

console.log('[Unit] MV.aggregator');

test('identityOf prioritizes efg.video_id over xpv_asset_id', () => {
  const u1 = `https://video.fbcdn.net/v/t42/clip_a.mp4?efg=${encEfg({ video_id: '112233', xpv_asset_id: '999999', vencode_tag: 'dash_h264_720p' })}`;
  const u2 = `https://video.fbcdn.net/v/t42/clip_b.mp4?efg=${encEfg({ video_id: '112233', xpv_asset_id: '888888', vencode_tag: 'dash_aac_audio' })}`;
  assert.equal(agg.identityOf({ url: u1 }), 'vid:112233');
  assert.equal(agg.identityOf({ url: u2 }), 'vid:112233');
  assert.equal(ctx.self.MV.sameStreamIdentity({ url: u1 }, { url: u2 }), true);
});

test('identityOf falls back to CDN path id when efg.video_id is absent', () => {
  const u = 'https://scontent.cdninstagram.com/v/t39.25447-2/10000000_9876543210_n.mp4';
  assert.equal(agg.identityOf({ url: u }), 'path:10000000');
});

test('same video_id + different vencode_tag merges into ONE MediaItem with variants[]', () => {
  const v720 = `https://video.fbcdn.net/v/a.mp4?efg=${encEfg({ video_id: '555001', vencode_tag: 'dash_h264_720p' })}`;
  const v480 = `https://video.fbcdn.net/v/b.mp4?efg=${encEfg({ video_id: '555001', vencode_tag: 'dash_h264_480p' })}`;
  const aud = `https://video.fbcdn.net/v/c.m4a?efg=${encEfg({ video_id: '555001', vencode_tag: 'dash_aac_audio' })}`;

  const items = agg.groupCaptures([
    { url: v720, kind: 'video', category: 'video', container: 'mp4', streamRole: 'video_only', resolution: '720p' },
    { url: v480, kind: 'video', category: 'video', container: 'mp4', streamRole: 'video_only', resolution: '480p' },
    { url: aud, kind: 'audio', category: 'audio', container: 'm4a', streamRole: 'audio' }
  ]);

  assert.equal(items.length, 1);
  assert.equal(items[0].videoId, '555001');
  assert.equal(items[0].variants.length, 2);
  assert.equal(items[0].hasPairedAudio, true);
  assert.equal(items[0].pairedAudioUrl, aud);
  assert.match(items[0].variants[0].label, /Video \(Sesli\)/);
  assert.match(items[0].variants[1].label, /Video \(Sesli\)/);
});

test('same formatKey deduplicates into a single variant', () => {
  const v720a = `https://video.fbcdn.net/v/a.mp4?efg=${encEfg({ video_id: '555002', vencode_tag: 'dash_h264_720p' })}&bytestart=0&byteend=99999`;
  const v720b = `https://video.fbcdn.net/v/a.mp4?efg=${encEfg({ video_id: '555002', vencode_tag: 'dash_h264_720p' })}&bytestart=100000&byteend=199999`;

  const items = agg.groupCaptures([
    { url: v720a, kind: 'video', category: 'video', container: 'mp4', streamRole: 'video_only', resolution: '720p', size: 100000 },
    { url: v720b, kind: 'video', category: 'video', container: 'mp4', streamRole: 'video_only', resolution: '720p', size: 450000 }
  ]);

  assert.equal(items.length, 1);
  assert.equal(items[0].variants.length, 1);
  assert.equal(items[0].variants[0].size, 450000);
});

test('audio arriving BEFORE video still auto-pairs cleanly and NEVER cross-pairs another video_id', () => {
  const audA = `https://video.cdninstagram.com/a.m4a?efg=${encEfg({ video_id: 'AAA111', vencode_tag: 'dash_aac_audio' })}`;
  const vidA = `https://video.cdninstagram.com/a.mp4?efg=${encEfg({ video_id: 'AAA111', vencode_tag: 'dash_h264_720p' })}`;
  const vidB = `https://video.cdninstagram.com/b.mp4?efg=${encEfg({ video_id: 'BBB222', vencode_tag: 'dash_h264_720p' })}`;

  const items = agg.groupCaptures([
    { url: audA, kind: 'audio', category: 'audio', container: 'm4a', streamRole: 'audio' },
    { url: vidA, kind: 'video', category: 'video', container: 'mp4', streamRole: 'video_only', resolution: '720p' },
    { url: vidB, kind: 'video', category: 'video', container: 'mp4', streamRole: 'video_only', resolution: '720p' }
  ]);

  assert.equal(items.length, 2);
  const itemA = items.find((i) => i.videoId === 'AAA111');
  const itemB = items.find((i) => i.videoId === 'BBB222');
  assert.equal(itemA.hasPairedAudio, true);
  assert.equal(itemA.pairedAudioUrl, audA);
  assert.equal(itemB.hasPairedAudio, false);
  assert.equal(itemB.pairedAudioUrl, null);
});

test('thumbnailCandidates merges without duplicates preserving priority order', () => {
  const merged = agg.mergeThumbnailCandidates(
    ['https://ex.com/a.jpg', 'https://ex.com/b.jpg'],
    'https://ex.com/b.jpg',
    ['https://ex.com/c.jpg', 'data:image/svg+xml,<svg/>', 'https://static.cdninstagram.com/rsrc.php/icon.png', '']
  );
  assert.deepEqual(Array.from(merged), ['https://ex.com/a.jpg', 'https://ex.com/b.jpg', 'https://ex.com/c.jpg']);
});

test('real 2026 Instagram/Facebook m366 (video) + m367 (audio) sharing efg.xpv_asset_id merge into ONE auto-muxed card', () => {
  const v1080 = `https://instagram.fadb6-5.fna.fbcdn.net/o1/v/t2/f2/m366/AQN0UHsqG6fSuK0N8.mp4?efg=${encEfg({ vencode_tag: 'dash_h264-basic-gen2_1080p', xpv_asset_id: 145520193844021 })}`;
  const v720 = `https://instagram.fadb6-1.fna.fbcdn.net/o1/v/t2/f2/m366/AQPe6aItUYEFjZrXQ.mp4?efg=${encEfg({ vencode_tag: 'dash_h264-basic-gen2_720p', xpv_asset_id: 145520193844021 })}`;
  const aud = `https://instagram.fadb6-2.fna.fbcdn.net/o1/v/t2/f2/m367/AQMhaknVRcVt_XQVx.mp4?efg=${encEfg({ vencode_tag: 'dash_ln_heaac_vbr3_audio', xpv_asset_id: 145520193844021 })}`;

  const c1 = ctx.self.MV.classify({ url: v1080, contentType: 'video/mp4' });
  const c2 = ctx.self.MV.classify({ url: v720, contentType: 'video/mp4' });
  const c3 = ctx.self.MV.classify({ url: aud, contentType: 'video/mp4' });

  assert.equal(c1.streamRole, 'video_only');
  assert.equal(c2.streamRole, 'video_only');
  assert.equal(c3.streamRole, 'audio');
  assert.equal(ctx.self.MV.sameStreamIdentity(c1, { url: aud }), true);

  const items = agg.groupCaptures([c1, c2, c3]);
  assert.equal(items.length, 1);
  assert.equal(items[0].videoId, '145520193844021');
  assert.equal(items[0].variants.length, 2);
  assert.equal(items[0].hasPairedAudio, true);
  assert.equal(items[0].pairedAudioUrl, aud);
  assert.match(items[0].variants[0].label, /1080p.*Video \(Sesli\)/);
  assert.match(items[0].variants[1].label, /720p.*Video \(Sesli\)/);
});

test('MV.social strips raw [path:...] suffixes and formats clean YouTube-like titles', () => {
  const title = ctx.self.MV.social.formatCleanSocialTitle({
    site: 'instagram',
    author: 'bidari3d',
    caption: 'Trying to pet my antimatter cat',
    shortcode: 'DgQYrQRxsaS'
  });
  assert.equal(title, '@bidari3d · Trying to pet my antimatter cat');

  const fallback = ctx.self.MV.social.formatCleanSocialTitle({
    site: 'instagram',
    title: 'Instagram_DgQYrQRxsaS [path:https://instagram.fadb6-1.fna.fbcdn.net/o1/v/t2/f2/m366/AQPe.mp4]',
    shortcode: 'DgQYrQRxsaS'
  });
  assert.equal(fallback, 'Instagram Reel · DgQYrQRxsaS');
  assert.equal(fallback.includes('http'), false);
});

console.log(`[Unit] All ${results.length} aggregator unit tests passed.`);
