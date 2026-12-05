/**
 * social.unit.mjs — Unit tests for the Instagram/Facebook engine helpers (v5 watch-only).
 * Covers the exact 2025–2026 conversions the live probe depends on:
 *   - BigInt Base64URL shortcode <-> media PK (JS Number corrupts 19-digit PKs)
 *   - canonical page identity parsing (reels/posts/stories/watch)
 *   - clean quality ladder building (DASH+paired audio preferred, progressive fallback kept)
 *   - clean title formatting (no CDN leaves / [path:...] junk)
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
globalThis.self = globalThis;
require('../src/lib/media-detect.js');
require('../src/extractors/social.js');
const MV = globalThis.MV;

const results = [];
const test = (name, fn) => {
  try {
    fn();
    results.push({ name, ok: true });
    console.log('  PASS ', name);
  } catch (err) {
    results.push({ name, ok: false, error: String(err && err.message || err) });
    console.log('  FAIL ', name, '→', err && err.message);
  }
};

test('shortcodeToPk / pkToShortcode round-trip stays exact for 19-digit PKs', () => {
  for (const code of ['CvB2XyZaBcD', 'DgQYrQRxsaS', 'De4qoHwNU0k', 'B9uZ3-_xYz0']) {
    const pk = MV.social.shortcodeToPk(code);
    assert.ok(/^\d{5,}$/.test(pk), `pk expected for ${code}`);
    assert.equal(MV.social.pkToShortcode(pk), code);
    // BigInt sanity: no float corruption
    assert.equal(pk, BigInt(pk).toString());
  }
});

test('shortcode -> PK matches an independent BigInt implementation (no float rounding)', () => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const reference = (code) => {
    let n = 0n;
    for (const ch of code) n = n * 64n + BigInt(alphabet.indexOf(ch));
    return n.toString();
  };
  for (const code of ['B9uZ3-_xYz0', 'CvB2XyZaBcD', 'DgQYrQRxsaS', 'De4qoHwNU0k']) {
    assert.equal(MV.social.shortcodeToPk(code), reference(code));
  }
  // 19-digit PKs exceed Number.MAX_SAFE_INTEGER -> must stay exact
  assert.ok(MV.social.shortcodeToPk('DgQYrQRxsaS').length >= 19);
});

test('extractActivePageMediaId parses IG reels/posts and FB reels/watch', () => {
  const reel = MV.social.extractActivePageMediaId('https://www.instagram.com/reels/DgQYrQRxsaS/');
  assert.equal(reel.site, 'instagram');
  assert.equal(reel.shortcode, 'DgQYrQRxsaS');
  assert.equal(reel.cardKey, 'social:ig:DgQYrQRxsaS');
  assert.equal(reel.mediaPk, MV.social.shortcodeToPk('DgQYrQRxsaS'));

  const post = MV.social.extractActivePageMediaId('https://www.instagram.com/p/De4qoHwNU0k/');
  assert.equal(post.mediaKind, 'post');

  const fb = MV.social.extractActivePageMediaId('https://www.facebook.com/reel/1738090941315815');
  assert.equal(fb.site, 'facebook');
  assert.equal(fb.cardKey, 'social:fb:1738090941315815');

  const watch = MV.social.extractActivePageMediaId('https://www.facebook.com/watch/?v=1738090941315815');
  assert.equal(watch.videoId, '1738090941315815');

  assert.equal(MV.social.extractActivePageMediaId('https://www.instagram.com/explore/'), null);
});

test('isSocialSiteUrl only matches real hosts (test fixtures keep the legacy path)', () => {
  assert.equal(MV.social.isSocialSiteUrl('https://www.instagram.com/reels/x/'), true);
  assert.equal(MV.social.isSocialSiteUrl('https://m.facebook.com/reel/1'), true);
  assert.equal(MV.social.isSocialSiteUrl('http://127.0.0.1:8080/instagram/reel'), false);
});

test('buildSocialVariants prefers DASH+paired audio and keeps progressive as an extra resolution', () => {
  const r = MV.social.buildSocialVariants({
    videoId: '1',
    dashVideos: [
      { url: 'https://cdn/v1080.mp4', width: 1080, height: 1920, bandwidth: 3000000, streamRole: 'video_only' },
      { url: 'https://cdn/v720.mp4', width: 720, height: 1280, bandwidth: 2000000, streamRole: 'video_only' }
    ],
    dashAudios: [{ url: 'https://cdn/a.m4a', bandwidth: 128000 }],
    progressiveVideos: [{ url: 'https://cdn/p720.mp4', height: 720, quality: 'HD', streamRole: 'progressive' }]
  });
  assert.ok(r.variants.length >= 2);
  assert.equal(r.variants[0].height, 1080);
  assert.equal(r.variants[0].hasPairedAudio, true);
  assert.equal(r.variants[0].pairedAudioUrl, 'https://cdn/a.m4a');
  // Same-height progressive entry is merged into the DASH+audio variant (no duplicate dropdown row)
  assert.equal(r.variants.filter((v) => v.height === 720).length, 1);
  assert.equal(r.variants.find((v) => v.height === 720).hasPairedAudio, true);
});

test('buildSocialVariants dedupes the same URL into the DASH+audio entry', () => {
  const r = MV.social.buildSocialVariants({
    videoId: '1',
    dashVideos: [{ url: 'https://cdn/same.mp4', height: 720, streamRole: 'video_only' }],
    dashAudios: ['https://cdn/a.m4a'],
    progressiveVideos: [{ url: 'https://cdn/same.mp4', height: 720, quality: 'HD', streamRole: 'progressive' }]
  });
  assert.equal(r.variants.length, 1);
  assert.equal(r.variants[0].hasPairedAudio, true);
  assert.equal(r.variants[0].streamRole, 'video_only');
});

test('formatCleanSocialTitle never leaks CDN leaves or identity brackets', () => {
  const t1 = MV.social.formatCleanSocialTitle({
    site: 'instagram',
    author: 'kedi_dunyasi',
    caption: 'Minik kedi ile sabah kahvesi [path:https://scontent.cdninstagram.com/v/t50/123]',
    shortcode: 'DgQYrQRxsaS'
  });
  assert.equal(t1.includes('[path:'), false);
  assert.equal(t1.includes('v/t50'), false);
  assert.ok(/kedi_dunyasi/.test(t1) && /Minik kedi/.test(t1));

  const t2 = MV.social.formatCleanSocialTitle({ site: 'facebook', author: 'Sokak Lezzetleri', caption: 'İzmir turu', videoId: '123456789' });
  assert.ok(/Sokak Lezzetleri/.test(t2) && /İzmir turu/.test(t2));

  const t3 = MV.social.formatCleanSocialTitle({ site: 'instagram', shortcode: 'DgQYrQRxsaS' });
  assert.equal(t3, 'Instagram Reel · DgQYrQRxsaS');
});

test('isGenericSiteIcon filters site logos/avatars but keeps real covers', () => {
  assert.equal(MV.social.isGenericSiteIcon('https://static.cdninstagram.com/rsrc.php/v3/yz/r/abc.png'), true);
  assert.equal(MV.social.isGenericSiteIcon('https://scontent.cdninstagram.com/v/t51.2885-19/avatar.jpg'), true);
  assert.equal(MV.social.isGenericSiteIcon('https://scontent.cdninstagram.com/v/t51.82787-15/cover123_n.jpg'), false);
});

test('efg asset id decoding keeps a video paired with ITS OWN audio only', () => {
  const enc = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const vA = `https://cdn/a720.mp4?efg=${enc({ video_id: '111', vencode_tag: 'dash_h264_720p' })}`;
  const aA = `https://cdn/a.m4a?efg=${enc({ video_id: '111', vencode_tag: 'dash_aac_audio' })}`;
  const aB = `https://cdn/b.m4a?efg=${enc({ video_id: '222', vencode_tag: 'dash_aac_audio' })}`;
  assert.equal(MV.social.efgAssetId(vA), '111');
  const r = MV.social.buildSocialVariants({
    videoId: '111',
    dashVideos: [{ url: vA, height: 720, streamRole: 'video_only' }],
    dashAudios: [{ url: aB, bandwidth: 256000 }, { url: aA, bandwidth: 128000 }]
  });
  assert.equal(r.variants[0].pairedAudioUrl, aA, 'must never pair with another media id audio track');
});

test('Facebook id-less DASH audio pairs with its video, but never with another video', () => {
  const enc = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const v720 = `https://scontent.xx.fbcdn.net/v/t39.25447-2/10000000_1_n.mp4?efg=${enc({ vencode_tag: 'dash_h264_640p' })}`;
  const v360 = `https://scontent.xx.fbcdn.net/v/t39.25447-2/30000000_1_n.mp4?efg=${enc({ vencode_tag: 'dash_h264_360p' })}`;
  const aAud = `https://scontent.xx.fbcdn.net/v/t39.25447-2/20000000_1_n.mp4?efg=${enc({ vencode_tag: 'dash_audio_aac_128kbps' })}`;

  assert.equal(MV.efgInfoFromUrl(aAud).isAudio, true);
  assert.equal(MV.inspectSocialStream(aAud, 'video/mp4').streamRole, 'audio');
  // FB audio carries no media id: identity comes from the card's videoId
  assert.equal(MV.streamIdentity({ url: v720, videoId: '8901001001' }), 'vid:8901001001');
  // Pairing: video <-> its audio track
  assert.equal(MV.sameStreamIdentity({ url: v720, videoId: '8901001001' }, { url: aAud }), true);
  // Never video <-> video, never two unknowns
  assert.equal(MV.sameStreamIdentity({ url: v720, videoId: '8901001001' }, { url: v360 }), false);
  assert.equal(MV.sameStreamIdentity({ url: 'https://example.com/a.mp4' }, { url: 'https://example.com/b.m4a' }), false);
});

const failed = results.filter((r) => !r.ok);
console.log(`[Unit] ${results.length - failed.length}/${results.length} social engine tests passed.`);
if (failed.length) {
  console.error(failed.map((f) => `${f.name}: ${f.error}`).join('\n'));
  process.exit(1);
}
