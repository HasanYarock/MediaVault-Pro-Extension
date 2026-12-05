/* mp4-flat.js — pure-JS ISO-BMFF toolkit (no dependencies).
 *   flatten(initBuf, segIterFactory, sink)   : fragmented MP4 (init moov + moof/mdat segments)
 *                                             -> progressive single-track MP4, streamed to a sink
 *                                             (OPFS append writer) so RAM never holds the whole file.
 *   combineStreaming(videoBuf, audioBuf, sink): merge two single-track progressive MP4s into one.
 * Adapted in spirit from VictorLoad's mp4flat.js (MIT). */
(function (root) {
  const MV = (root.MV = root.MV || {});

  function u32(b, o) { return (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]; }
  function u64(b, o) { return u32(b, o) * 4294967296 + u32(b, o + 4); }
  function boxSize(b, o) { const s = u32(b, o); return s === 1 ? u64(b, o + 8) : s; }
  function writeU32(arr, o, v) { arr[o] = (v >>> 24) & 255; arr[o + 1] = (v >>> 16) & 255; arr[o + 2] = (v >>> 8) & 255; arr[o + 3] = v & 255; }
  const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf', 'edts', 'mvex', 'udta', 'traf', 'moof', 'gmhd']);

  function parseTree(buf, start, end) {
    const nodes = []; let o = start;
    while (o + 8 <= end) {
      const size = boxSize(buf, o); if (size < 8 || o + size > end) break;
      const type = String.fromCharCode(buf[o + 4], buf[o + 5], buf[o + 6], buf[o + 7]);
      const node = { type, start: o, size, dataStart: o + 8, dataEnd: o + size, children: [], bytes: null };
      if (CONTAINERS.has(type)) node.children = parseTree(buf, o + 8, o + size);
      nodes.push(node); o += size;
    }
    return nodes;
  }
  function find(nodes, type) { for (const n of nodes) if (n.type === type) return n; return null; }
  function findDeep(nodes, path) { let c = nodes, n = null; for (const t of path) { n = find(c, t); if (!n) return null; c = n.children; } return n; }
  function makeBox(type, payload) {
    const b = new Uint8Array(8 + payload.length);
    writeU32(b, 0, 8 + payload.length);
    for (let i = 0; i < 4; i++) b[4 + i] = type.charCodeAt(i);
    b.set(payload, 8); return b;
  }
  function mkLeaf(type, payload) { return { type, start: 0, size: payload.length, dataStart: 0, dataEnd: payload.length, children: [], bytes: payload }; }
  function serializeNode(buf, node) {
    if (node.bytes) return node.bytes;
    if (!node.children.length) return buf.subarray(node.start, node.start + node.size);
    const parts = node.children.map((c) => serializeNode(buf, c));
    let inner = 0; for (const p of parts) inner += p.length;
    const out = new Uint8Array(8 + inner);
    writeU32(out, 0, 8 + inner);
    for (let i = 0; i < 4; i++) out[4 + i] = node.type.charCodeAt(i);
    let o = 8; for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }

  function getTrex(moovBuf, moovNode) {
    const mvex = findDeep([moovNode], ['mvex']); if (!mvex) return { defaultSampleDuration: 0, defaultSampleSize: 0 };
    const trex = find(mvex.children, 'trex'); if (!trex) return { defaultSampleDuration: 0, defaultSampleSize: 0 };
    const d = moovBuf.subarray(trex.dataStart, trex.dataEnd);
    return { defaultSampleDuration: u32(d, 8), defaultSampleSize: u32(d, 12) };
  }
  function getStsdInfo(moovBuf, moovNode) {
    const stsd = findDeep([moovNode], ['trak', 'mdia', 'minf', 'stbl', 'stsd']); if (!stsd) return { codec: 'unknown', width: 0, height: 0 };
    const d = moovBuf.subarray(stsd.dataStart, stsd.dataEnd);
    const entryCount = u32(d, 4); let off = 8;
    for (let i = 0; i < entryCount && off + 8 <= d.length; i++) {
      const esize = u32(d, off); if (esize < 8) break;
      const et = String.fromCharCode(d[off + 4], d[off + 5], d[off + 6], d[off + 7]);
      let width = 0, height = 0;
      if (['avc1', 'avc3', 'hev1', 'hvc1', 'vp09', 'av01'].includes(et)) { width = (d[off + 32] << 8) | d[off + 33]; height = (d[off + 34] << 8) | d[off + 35]; }
      return { codec: et, width, height };
    }
    return { codec: 'unknown', width: 0, height: 0 };
  }
  function getTimescale(moovBuf, moovNode) {
    const mdhd = findDeep([moovNode], ['trak', 'mdia', 'mdhd']); if (!mdhd) return 1000;
    const d = moovBuf.subarray(mdhd.dataStart, mdhd.dataEnd);
    return d[0] === 1 ? u32(d, 20) : u32(d, 12);
  }

  function parseMoof(buf, moofStart) {
    const end = moofStart + boxSize(buf, moofStart);
    const nodes = parseTree(buf, moofStart, end);
    const moof = find(nodes, 'moof'); if (!moof) return null;
    const traf = find(moof.children, 'traf'); if (!traf) return null;
    const tfhdNode = find(traf.children, 'tfhd'); if (!tfhdNode) return null;
    const tfdtNode = find(traf.children, 'tfdt');
    const trunNodes = traf.children.filter((c) => c.type === 'trun');
    const tfhd = buf.subarray(tfhdNode.dataStart, tfhdNode.dataEnd);
    let flags = u32(tfhd, 0) & 0xffffff, baseDataOffset = moofStart, p = 4;
    if (flags & 0x000001) { baseDataOffset = u64(tfhd, p); p += 8; }
    if (flags & 0x000002) p += 4;
    let defDur = 0, defSize = 0, defFlags = 0;
    if (flags & 0x000008) { defDur = u32(tfhd, p); p += 4; }
    if (flags & 0x000010) { defSize = u32(tfhd, p); p += 4; }
    if (flags & 0x000020) { defFlags = u32(tfhd, p); p += 4; }
    let baseMediaTime = 0;
    if (tfdtNode) { const td = buf.subarray(tfdtNode.dataStart, tfdtNode.dataEnd); baseMediaTime = td[0] === 1 ? u64(td, 4) : u32(td, 4); }
    const samples = [];
    for (const trunNode of trunNodes) {
      const t = buf.subarray(trunNode.dataStart, trunNode.dataEnd);
      const tflags = u32(t, 0) & 0xffffff, sampleCount = u32(t, 4); let tp = 8;
      let dataOffset = 0; if (tflags & 0x000001) { dataOffset = (t[tp] << 24) | (t[tp + 1] << 16) | (t[tp + 2] << 8) | t[tp + 3]; tp += 4; }
      let firstFlags = 0; if (tflags & 0x000004) { firstFlags = u32(t, tp); tp += 4; }
      let cursor = baseDataOffset + dataOffset;
      for (let i = 0; i < sampleCount; i++) {
        let dur = defDur, size = defSize, sflags = defFlags, cts = 0;
        if (tflags & 0x000100) { dur = u32(t, tp); tp += 4; }
        if (tflags & 0x000200) { size = u32(t, tp); tp += 4; }
        if (tflags & 0x000400) { sflags = (tflags & 0x000004 && i === 0) ? firstFlags : u32(t, tp); tp += 4; }
        if (tflags & 0x000800) { cts = (t[tp] << 24) | (t[tp + 1] << 16) | (t[tp + 2] << 8) | t[tp + 3]; tp += 4; }
        const isKey = !((i === 0 && (tflags & 0x000004) ? firstFlags : sflags) & 0x02000000);
        samples.push({ segOff: cursor, size, dur, cts, isKey, baseMediaTime });
        cursor += size;
      }
    }
    return { samples, baseMediaTime };
  }

  function buildStbl(stsdNode, samples, initMoovBuf) {
    const stsdBytes = initMoovBuf.subarray(stsdNode.dataStart, stsdNode.dataEnd);
    const sttsRuns = [];
    for (const s of samples) { const l = sttsRuns[sttsRuns.length - 1]; if (l && l.dur === s.dur) l.count++; else sttsRuns.push({ dur: s.dur, count: 1 }); }
    const stts = new Uint8Array(8 + sttsRuns.length * 8); writeU32(stts, 0, 0); writeU32(stts, 4, sttsRuns.length);
    let o = 8; for (const r of sttsRuns) { writeU32(stts, o, r.count); writeU32(stts, o + 4, r.dur); o += 8; }
    const stsc = new Uint8Array(16); writeU32(stsc, 0, 0); writeU32(stsc, 4, 1); writeU32(stsc, 8, 1); writeU32(stsc, 12, samples.length); writeU32(stsc, 16, 1);
    const stsz = new Uint8Array(12 + samples.length * 4); writeU32(stsz, 0, 0); writeU32(stsz, 4, 0); writeU32(stsz, 8, samples.length);
    o = 12; for (const s of samples) { writeU32(stsz, o, s.size); o += 4; }
    const stco = new Uint8Array(8 + samples.length * 4); writeU32(stco, 0, 0); writeU32(stco, 4, samples.length);
    o = 8; for (const s of samples) { writeU32(stco, o, s.offset); o += 4; }
    const keyIdx = []; samples.forEach((s, i) => { if (s.isKey) keyIdx.push(i + 1); });
    const stss = new Uint8Array(8 + keyIdx.length * 4); writeU32(stss, 0, 0); writeU32(stss, 4, keyIdx.length);
    o = 8; for (const k of keyIdx) { writeU32(stss, o, k); o += 4; }
    const children = [mkLeaf('stsd', stsdBytes), mkLeaf('stts', stts), mkLeaf('stsc', stsc), mkLeaf('stsz', stsz), mkLeaf('stco', stco)];
    if (keyIdx.length) children.push(mkLeaf('stss', stss));
    if (samples.some((s) => s.cts !== 0)) {
      const ctts = new Uint8Array(8 + samples.length * 8); writeU32(ctts, 0, 0); writeU32(ctts, 4, samples.length);
      o = 8; for (const s of samples) { writeU32(ctts, o, 1); writeU32(ctts, o + 4, s.cts); o += 8; }
      children.push(mkLeaf('ctts', ctts));
    }
    return children;
  }

  async function flatten(initBuf, segIterFactory, sink) {
    const buf = new Uint8Array(initBuf);
    const top = parseTree(buf, 0, buf.length);
    const ftyp = find(top, 'ftyp'), moov = find(top, 'moov');
    if (!ftyp || !moov) throw new Error('invalid init segment (no ftyp/moov)');
    const ftypBytes = new Uint8Array(buf.subarray(ftyp.start, ftyp.start + ftyp.size));
    const trex = getTrex(buf, moov);
    const stsdInfo = getStsdInfo(buf, moov);
    const timescale = getTimescale(buf, moov);
    const stbl = findDeep([moov], ['trak', 'mdia', 'minf', 'stbl']);
    const stsdNode = find(stbl.children, 'stsd');

    const samples = []; let lastBase = 0, segId = 0;
    let iter = segIterFactory(); let seg = await iter.next();
    while (!seg.done && seg.value && seg.value.buf) {
      const sb = new Uint8Array(seg.value.buf);
      const st = parseTree(sb, 0, sb.length);
      const m = find(st, 'moof');
      if (m) {
        const parsed = parseMoof(sb, m.start);
        if (parsed) { for (const s of parsed.samples) samples.push(Object.assign({ segId }, s)); if (parsed.baseMediaTime > lastBase) lastBase = parsed.baseMediaTime; }
      } else {
        const md = find(st, 'mdat');
        if (md) samples.push({ segId, segOff: md.dataStart, size: md.dataEnd - md.dataStart, dur: trex.defaultSampleDuration, cts: 0, isKey: true, baseMediaTime: lastBase });
      }
      segId++; seg = await iter.next();
    }
    if (!samples.length) throw new Error('no samples found in segments');
    const totalDur = Math.round((lastBase + samples.reduce((a, s) => a + s.dur, 0)) / timescale);

    const moovNode = Object.assign({}, moov, { children: moov.children.slice() });
    const stblNode = findDeep([moovNode], ['trak', 'mdia', 'minf', 'stbl']);
    stblNode.children = buildStbl(stsdNode, samples.map((s) => Object.assign({}, s, { offset: 0 })), buf);
    const mvex = find(moovNode.children, 'mvex'); if (mvex) moovNode.children = moovNode.children.filter((c) => c !== mvex);
    const moovBytes = serializeNode(buf, moovNode);
    const mvhd = findDeep([moovNode], ['mvhd']), tkhd = findDeep([moovNode], ['trak', 'tkhd']);
    const md = moovBytes.subarray(mvhd.dataStart, mvhd.dataEnd); if (md[0] === 1) writeU32(md, 24, totalDur); else writeU32(md, 16, totalDur);
    const td = moovBytes.subarray(tkhd.dataStart, tkhd.dataEnd); if (td[0] === 1) writeU32(td, 28, totalDur); else writeU32(td, 20, totalDur);

    const mdatStart = ftypBytes.length + moovBytes.length;
    let cursor = mdatStart; for (const s of samples) { s.offset = cursor; cursor += s.size; }
    const stcoNode = findDeep([moovNode], ['trak', 'mdia', 'minf', 'stbl', 'stco']);
    const sd = moovBytes.subarray(stcoNode.dataStart, stcoNode.dataEnd);
    if (u32(sd, 4) !== samples.length) throw new Error('stco count mismatch');
    let so = 8; for (const s of samples) { writeU32(sd, so, s.offset); so += 4; }

    await sink.write(ftypBytes); await sink.write(new Uint8Array(moovBytes));

    iter = segIterFactory(); seg = await iter.next(); let si = 0;
    while (!seg.done && seg.value && seg.value.buf) {
      const sb = new Uint8Array(seg.value.buf);
      const st = parseTree(sb, 0, sb.length);
      const md = find(st, 'mdat');
      if (md) {
        const mdatData = sb.subarray(md.dataStart, md.dataEnd);
        while (si < samples.length && samples[si].segId === seg.value.id) {
          const s = samples[si]; await sink.write(mdatData.subarray(s.segOff, s.segOff + s.size)); si++;
        }
      }
      seg = await iter.next();
    }
    await sink.close?.();
    return { codec: stsdInfo.codec, width: stsdInfo.width, height: stsdInfo.height, samples: samples.length, totalDur, timescale };
  }

  async function combineStreaming(videoBuf, audioBuf, sink) {
    const v = new Uint8Array(videoBuf), a = new Uint8Array(audioBuf);
    const vTree = parseTree(v, 0, v.length), aTree = parseTree(a, 0, a.length);
    const vFtyp = find(vTree, 'ftyp'), vMoov = find(vTree, 'moov'), vMdat = find(vTree, 'mdat');
    const aMoov = find(aTree, 'moov'), aMdat = find(aTree, 'mdat');
    if (!vMoov || !vMdat || !aMoov || !aMdat) throw new Error('combine needs two progressive MP4');
    const vMdatBytes = v.subarray(vMdat.dataStart, vMdat.dataEnd);
    const aMdatBytes = a.subarray(aMdat.dataStart, aMdat.dataEnd);

    const vMoovBytes = serializeNode(v, vMoov);
    const aMoovBytes = serializeNode(a, aMoov);
    const vMoovTree = parseTree(vMoovBytes, 0, vMoovBytes.length);
    const aMoovTree = parseTree(aMoovBytes, 0, aMoovBytes.length);
    const vTrak = find(vMoovTree, 'trak'), aTrak = find(aMoovTree, 'trak');
    const setTkhdId = (tree, trakNode, id) => { const tk = find(trakNode.children, 'tkhd'); const d = tree.subarray(tk.dataStart, tk.dataEnd); if (d[0] === 1) writeU32(d, 20, id); else writeU32(d, 12, id); };
    setTkhdId(vMoovBytes, vTrak, 1); setTkhdId(aMoovBytes, aTrak, 2);
    const aStco = findDeep([aTrak], ['mdia', 'minf', 'stbl', 'stco']);
    const ad = aMoovBytes.subarray(aStco.dataStart, aStco.dataEnd);
    const acount = u32(ad, 4); let ao = 8;
    for (let i = 0; i < acount; i++) { writeU32(ad, ao, u32(ad, ao) + vMdatBytes.length); ao += 4; }

    const newMoovNode = Object.assign({}, vMoov, { children: vMoov.children.slice() });
    const aTrakEdited = Object.assign({}, aTrak, { bytes: serializeNode(aMoovBytes, aTrak) });
    const mvhd = find(newMoovNode.children, 'mvhd');
    const mdb = vMoovBytes.subarray(mvhd.dataStart, mvhd.dataEnd);
    // next_track_ID sits right after duration; for v0 at offset 28, v1 at offset 36
    if (mdb[0] === 1) writeU32(mdb, 36, 3); else writeU32(mdb, 28, 3);
    newMoovNode.children.push(aTrakEdited);
    const newMoovBytes = serializeNode(vMoovBytes, newMoovNode);

    const ftypBytes = new Uint8Array(v.subarray(vFtyp.start, vFtyp.start + vFtyp.size));
    await sink.write(ftypBytes); await sink.write(new Uint8Array(newMoovBytes));
    await sink.write(vMdatBytes); await sink.write(aMdatBytes); await sink.close?.();
    return { combined: true, size: ftypBytes.length + newMoovBytes.length + vMdatBytes.length + aMdatBytes.length };
  }

  MV.mp4Flat = { parseTree, findDeep, parseMoof, getStsdInfo, flatten, combineStreaming, serializeNode };
})(typeof self !== 'undefined' ? self : this);
