/* Bounded packet-copy mux and chunked audio conversion. Runs only in a dedicated worker.
 * Inputs are OPFS-backed File objects; output is written to OPFS with backpressure. */
importScripts('../../vendor/mediabunny.min.js', '../../vendor/lame.min.js', '../lib/opfs-store.js');
const MB = Mediabunny;
let cancelled = false;
self.onmessage = async ({data:m}) => {
  if (m.type === 'cancel') { cancelled = true; return; }
  if (m.type !== 'run') return;
  try {
    const result = m.op === 'mux' ? await mux(m) : await audio(m);
    postMessage({type:'done', result});
  } catch (e) { postMessage({type:'error', error:String(e && e.message || e)}); }
};
function check() { if (cancelled) throw new Error('İşlem iptal edildi'); }
function input(blob) { return new MB.Input({source:new MB.BlobSource(blob), formats:MB.ALL_FORMATS}); }
function format(c) { if (c==='mkv') return new MB.MkvOutputFormat(); if (c==='webm') return new MB.WebMOutputFormat(); return new MB.Mp4OutputFormat({fastStart:'fragmented'}); }
async function mux(m) {
  const ins=[], tracks=[]; let output, writable;
  try {
    for (const entry of m.inputs) {
      const i=input(entry.blob); ins.push(i);
      if (entry.video) { const t=await i.getPrimaryVideoTrack(); if (!t) throw Error('Video izi bulunamadı'); tracks.push({track:t,kind:'video'}); }
      if (entry.audio) { const t=await i.getPrimaryAudioTrack(); if (!t) throw Error('Ses izi bulunamadı'); tracks.push({track:t,kind:'audio',language:entry.language,name:entry.name}); }
    }
    if (!tracks.length) throw Error('Kopyalanacak medya izi yok');
    writable=await MV.opfs.createSafeWritable(m.sessionId,m.outName); // v3.1: disk dolunca hemen hata
    output=new MB.Output({format:format(m.container),target:new MB.StreamTarget(writable,{chunked:true,chunkSize:4*1024*1024})}); // v3.1: 4 MB parça
    for (const entry of tracks) {
      const codec=await entry.track.getCodec(); if (!codec) throw Error('Kaynak codec belirlenemedi');
      if (m.expectedAudioCodec && entry.kind === 'audio' && codec !== m.expectedAudioCodec) throw Error('Kaynak ses AAC değil; orijinal M4A kopyası oluşturulamaz');
      entry.source = entry.kind==='video' ? new MB.EncodedVideoPacketSource(codec) : new MB.EncodedAudioPacketSource(codec);
      if (entry.kind==='video') output.addVideoTrack(entry.source);
      else {
        const meta = {};
        if (/^[a-z]{3}$/.test(entry.language || '') && entry.language !== 'und') meta.languageCode = entry.language;
        if (entry.name) meta.name = entry.name;
        output.addAudioTrack(entry.source, meta);
      }
      entry.config=await entry.track.getDecoderConfig();
      if (!entry.config) throw Error('Akış için codec bilgisi bulunamadı');
    }
    await output.start();
    const duration=Math.max(1,...await Promise.all(tracks.map(x=>x.track.computeDuration())));
    await Promise.all(tracks.map(async entry=>{
      let first=true, count=0;
      for await (const packet of new MB.EncodedPacketSink(entry.track).packets()) {
        check(); await entry.source.add(packet, first ? {decoderConfig:entry.config}:undefined); first=false;
        if (++count % 150 === 0) postMessage({type:'progress',value:Math.min(.99,Math.max(0,packet.timestamp/duration))});
      }
      if(first) throw Error('Akış boş'); entry.source.close();
    }));
    check(); await output.finalize(); return m.outName;
  } catch(e) { try { if(output) await output.cancel(); } catch {} try { if(writable) await writable.abortFile(); } catch {} throw e; }
  finally {for(const i of ins) try{i.dispose();}catch{}}
}
function wavHeader(ch,rate,bytes) {
  const b=new ArrayBuffer(44),d=new DataView(b);const str=(o,s)=>{for(let i=0;i<s.length;i++) d.setUint8(o+i,s.charCodeAt(i));};
  str(0,'RIFF');d.setUint32(4,36+bytes,true);str(8,'WAVE');str(12,'fmt ');d.setUint32(16,16,true);d.setUint16(20,1,true);d.setUint16(22,ch,true);d.setUint32(24,rate,true);d.setUint32(28,rate*ch*2,true);d.setUint16(32,ch*2,true);d.setUint16(34,16,true);str(36,'data');d.setUint32(40,bytes,true);return new Uint8Array(b);
}
// v3.1 — küçük örnek yazımları 1 MB'lık partilerde diske gider; ilerleme ~250 ms'de bir.
function batched(writer, limit=1<<20) {
  let parts=[], size=0;
  const flush=async()=>{ if(!size) return; const out=new Uint8Array(size); let o=0; for(const p of parts){out.set(p,o);o+=p.byteLength;} parts=[]; size=0; await writer.write(out); };
  return { async write(u8){ parts.push(u8); size+=u8.byteLength; if(size>=limit) await flush(); }, flush };
}
let lastProgressAt=0;
function progress(v){ const now=Date.now(); if(now-lastProgressAt<250) return; lastProgressAt=now; postMessage({type:'progress',value:v}); }
async function audio(m) {
  const i=input(m.blob); let writer;
  try {
    const track=await i.getPrimaryAudioTrack(); if(!track) throw Error('Ses izi bulunamadı');
    if(!await track.canDecode()) throw Error('Bu tarayıcı ses codec bileşenini WebCodecs ile çözemiyor');
    const ch=await track.getNumberOfChannels(), rate=await track.getSampleRate();
    if(ch<1 || ch>2) throw Error('Akış tabanlı dönüşüm yalnızca mono/stereo sesi destekliyor');
    if(m.format==='mp3' && ![32000,44100,48000].includes(rate)) throw Error('MP3 için bu örnekleme hızı desteklenmiyor');
    const duration=Math.max(1,await track.computeDuration());
    writer=await MV.opfs.createAppendWriter(m.sessionId,m.outName,{append:false});
    if(m.format==='wav') await writer.write(wavHeader(ch,rate,0));
    const out$=batched(writer);
    const encoder=m.format==='mp3'?new lamejs.Mp3Encoder(ch,rate,m.bitrate||320):null;
    let bytes=0, sampleCount=0;
    for await (const sample of new MB.AudioSampleSink(track).samples()) {
      try {
        check(); if(sample.numberOfChannels!==ch || sample.sampleRate!==rate) throw Error('Akış ortasında ses biçimi değişti');
        const n=sample.numberOfFrames; sampleCount += n; const planes=[];
        for(let c=0;c<ch;c++){const a=new Int16Array(n);sample.copyTo(a,{format:'s16-planar',planeIndex:c});planes.push(a);}
        if(encoder){const out=ch===1?encoder.encodeBuffer(planes[0]):encoder.encodeBuffer(planes[0],planes[1]);if(out.length)await out$.write(new Uint8Array(out));}
        else {const out=new Int16Array(n*ch);for(let f=0;f<n;f++)for(let c=0;c<ch;c++)out[f*ch+c]=planes[c][f]; bytes+=out.byteLength;if(bytes>0xffffffff-36)throw Error('WAV RIFF boyut sınırı aşıldı');await out$.write(new Uint8Array(out.buffer));}
        progress(Math.min(.99,Math.max(0,(sample.timestamp+sample.duration)/duration)));
      } finally {sample.close();}
    }
    if (!sampleCount) throw Error('Çözümlenebilir ses örneği bulunamadı');
    if(encoder){const tail=encoder.flush();if(tail.length)await out$.write(new Uint8Array(tail));}
    await out$.flush();
    if(!encoder){await writer.seek(0);await writer.write(wavHeader(ch,rate,bytes));}
    await writer.close();writer=null;return m.outName;
  } catch(e){if(writer)try{await writer.abort();}catch{}throw e;} finally {try{i.dispose();}catch{}}
}
