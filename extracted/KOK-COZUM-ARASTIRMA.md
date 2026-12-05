# Kök Çözüm Araştırması
### "Tek medya = tek kart, doğru kalite listesi, istenen formatta indirme" neden bugün olmuyor ve kökten nasıl olur

Sürüm: v2.5.0 tabanı · Tarih: 2026-12-04 · Kapsam: **araştırma + plan** (bu turda kod değişmedi)

---

## 0. Tek paragraf cevap

Bugünkü eklenti, **her siteye ayrı yama** ekleyerek büyümüş bir toplayıcı. Ölçtüm: `background.js` içinde 127, `inject-main.js` 102, `extractors/social.js` 69, `card-core.js` 16, `capture-rules.js` 11 kez site adı geçiyor. Bu yüzden "bir yeri düzeltince başka yeri bozuluyor" — çünkü her site kendi kararını kendi veriyor, ortak bir **kimlik/tekleştirme/kalite** katmanı yok. Sektörde bu işi çözmüş araçların (yt-dlp, Dowser, N_m3u8DL-RE, media-harvest) ortak mimarisi şu: **site-özel bilgi yalnızca "nereden bakılacağı" ipucudur; tek kart, tek kalite listesi, tek indirme hattı siteden bağımsız tek çekirdekte yaşar.** Yani çözüm daha çok site kodu değil, **daha az site kodu + dört katmanlı bir omurga**.

---

## 1. Bugünkü durum: borcun ölçümü

| Dosya | Site adı geçişi | Anlamı |
|---|---|---|
| `src/background.js` | 127 | Karar + site bilgisi aynı dosyada |
| `src/inject-main.js` | 102 | Ayrıştırma site regex'lerine bağlı |
| `src/extractors/social.js` | 69 | IG/FB/TikTok ayrı yollar |
| `src/lib/card-core.js` | 16 | Kart üretimi site bilgisi taşıyor |
| `src/lib/capture-rules.js` | 11 | "Tek karar noktası" olması gereken yer |

v2.2–v2.5 arasında yapılan her düzeltme bu beş dosyanın en az ikisinde site adı çoğalttı. Bir sonraki site aynı işi bir kez daha istiyor. **Kırılganlığın kaynağı budur, tek tek bug'lar değil.**

Kanıt (image-14, SoundCloud): 5 kart birleşmedi çünkü `pageCardKey()` sadece `pathname` alıyor; SoundCloud tek parça için 4 farklı yol üretiyor (`/sanatci/<slug>`, `/sanatci/<slug>/s-<setId>`, `/muzikler/<slug>`, `/muzikler/<slug>/s-<setId>`) → 4 anahtar. Aynı parça 2 kez indi (`…vbrmp3` / `…_3cr.mp4`) çünkü **"bu medya zaten indi mi"** diye soran bir katman yok.

---

## 2. Sektör bunu nasıl çözüyor (kaynaklı)

**yt-dlp** — 1800+ `InfoExtractor`, her biri sadece `_VALID_URL` + alan çıkarımı. Sayfa tanınmazsa `GenericIE` devreye girer (manifest / gömülü player). *İndirme katmanı siteden tamamen bağımsızdır* (`HlsFD`, `DashFD`, `FFmpegPostProcessor`). → **Ders: site-özel kod yalnız keşif; indirme/mux tek hat.** ([DeepWiki/yt-dlp](https://deepwiki.com/yt-dlp/yt-dlp))

**Dowser (Stream-Detector tarzı, Chromium'u sürer)** — sıfır site-özel kod: (1) sayfayı açar, istekleri kaydeder, (2) content-type/uzantı → hls/dash/file, (3) manifesti genişletip kalite ladder'ını çıkarır, (4) hiçbiri yoksa yt-dlp fallback, (5) `ffmpeg -c copy`. Kritik kural: **segment ve manifest dizini filtrelenir; süreleri ±1.5 s eşleşen yakalamalar tek videodur** ("one video, one download"). DRM indirilemez — tasarım gereği. ([Dowser](https://github.com/yt-dlp/yt-dlp) ekosistemindeki stream-detector yaklaşımı)

**The Stream Detector / PLUS** — kullanıcıya yalnız *manifest listesi* verir ve **User-Agent/Cookie/Referer'ı komuta gömer**, çünkü CDN'ler referer'sız reddediyor. ([54ac/stream-detector](https://github.com/54ac/stream-detector))

**media-harvest (MV3)** — `webRequest` ile medya yanıtlarını izler, **`declarativeNetRequest` session rule ile Referer/Origin enjekte eder**, MSE fallback buffer (≤150 MB), AES-128 Web Crypto, SAMPLE-AES/CENC'i bilerek engeller, ağır iş **offscreen**'te. ([GitHub](https://github.com/search?q=media-harvest))

**N_m3u8DL-RE** — tek pipeline: HLS/DASH/MSS → filtre → paralel segment → AES-128/CENC → concat/mux (`-c copy`). ([GitHub](https://github.com/nilaoda/N_m3u8DL-RE))

**mrDownload (aynı videoyu iki kez indirmeme)** — "Likely match": **imza parametreleri (hash, expires, ip, token, sig, x-amz-\*) atılmış URL aynıysa** veya *yol içinde imzalı* akışlar için **aynı tür + süre ±1 s** ise aynı video. Ve: *"bir sayfa tek başına eşleşme kurmaz — feed'de her video kendi akışıdır."* ([PR #1343](https://github.com/anefzaoui/misterdownloadmanager/pull/1343))

**FastStream `StreamPick`** — sayfanın kendi `<video>` elementinin `currentSrc` + `duration`'ını **kimlik çapası** yapar; "hangi akış bu videodur" sorusunu ölçülen süre eşleşmesiyle (3 s / %0.25) cevaplar, sayfaya soramazsa "en uzun" eski kuralına döner. ([PR #67](https://github.com/Nawid3333/FastStream/pull/67))

**SoundCloud özelinde 401'in kökü** — `api-v2.soundcloud.com/media/...:stream/hls` URL'leri **`client_id` olmadan 401 döner**; tarihsel olarak defalarca yaşanmış (NewPipe #2823, soundcloud-downloader). Yani image-14'teki "Manifest indirilemedi (401)" bir CDN hatası değil; **bizim sakladığımız URL'in eksik imzalı olması**. Gerçek yürütme URL'i manifest yanıtından gelir (`playback.media-streaming.../aac_160k/<uuid>/playlist.m3u8?client_id=…`). ([NewPipe #2823](https://github.com/TeamNewPipe/NewPipe/issues/2823), [scdl](https://www.npmjs.com/package/soundcloud-downloader))

---

## 3. Önerilen omurga: dört katman

```
L3  SINIR KATMANI      DRM (Widevine/SAMPLE-AES/CENC) · bot duvarı · yaş doğrulama
                       → indirme vaadi yok, dürüst teşhis "korunan içerik / reddedildi"
        ▲
L2  SİTE PROFİLLERİ    40 satırlık VERİ tablosu (kod değil): urlMatch, ipucu yerleri,
                       preset sırası, kimlik alanı. Yoksa L1 tek başına çalışır.
        ▲
L1  KAYNAK ÇÖZÜCÜ      (site adı GEÇMEZ) capture havuzu → MediaObject
                       tanıma · tekleştirme · kalite merdiveni · tek kart kimliği
        ▲
L0  AĞ KATMANI         webRequest (url + başlık) · MAIN-world fetch/XHR hook (JSON gövde)
                       · declarativeNetRequest ile Referer/Origin replay · <video> çapası
```

### L0 — Ağ gerçeği (neden gerekli)

MV3'te ölçülmüş sınırlar: `webRequest` **gövde vermez**, `blob:` URL'leri **hiç görünmez**, service worker ~30 s'de ölür, `type:"fetch"` geçersizdir (`xmlhttprequest`/`media`/`other` kullanılır). Gövde için iki yol var: `chrome.debugger` + CDP (`Network.getResponseBody`, ama devtools çakışması ve "debugging" bandı) veya **`world:"MAIN"` içinde `fetch`/`XHR` yaması + `postMessage` köprüsü**.

Bizim durumumuz: `inject-main.js` **zaten** MAIN-world `fetch`/`XHR` yamasına sahip ve JSON gövdesini okuyor — ama bugün onu **site regex'leriyle** kapılıyor (`youtubei/v1/player|TweetDetail|graphql|api/v1/…`). Bu, tam olarak "her site için çözüm üretiyoruz" borcunun L0'daki hâli. Doğrusu: gövdeyi **siteye göre değil, medya imzasına göre** kabul etmek (`transcodings`, `formats`, `adaptiveFormats`, `playlist`, `dash`, `preset`, `variants`) — ki SoundCloud'un `client_id`/preset bilgisi buradan, tek seferde gelsin.

### L1 — Tek kaynak çözücü (kalbin olduğu yer)

Girdi: capture havuzu `{url, contentType, initiator, pageUrl, videoDuration, playedSrc}`.
Çıktı: `{ mediaId, pageKey, kind: 'video'|'audio'|'set', durationMs, variants[] }`.

Karar sırası (hepsi ölçülebilir, hepsi site adı içermez):

1. **Manifest sahipliği** — bir manifest URL'i varsa, aynı dizindeki segment istekleri o manifeste aittir (Dowser kuralı). Segmentler *asla* ayrı kart olmaz.
2. **İmza temizliği** — `hash|expires|ip|token|sig|signature|x-amz-*|client_id` atılıp karşılaştırılır (mrDownload kuralı). Aynı temiz URL = aynı medya.
3. **Süre kümesi** — süreler ±1 s / %1 içinde ve aynı CDN ailesindense tek medya, farklı rendition.
4. **Sayfa çapası** — sayfanın `<video>`'su bilinen bir süreyi oynatıyorsa, o süreye en yakın akış "ana akış"tır; ötekiler önizleme/reklam sayılır (FastStream kuralı, tolerans 1–3 s).
5. **Tek negatif kural** — *sayfa tek başına eşleştirme kurmaz.* Feed'de her video kendi akışıdır (mrDownload). → **Tek kart** kuralı `pageKey`'e değil, **medya kimliğine** bağlanır; `pageKey` yalnız *görüntüleme grubu*.

`pageCardKey()` bugünkü 4-anahtar hatası burada erir: tek kart kararı pathname'den değil, `mediaId`'den gelir; pathname sadece "aynı sayfada mı" sorusuna yarar.

### L2 — Site profilleri (veri, kod değil)

Tek dosya: `src/lib/site-profiles.js`, ~40 satır. Her profilde yalnız:

```js
{ id: 'soundcloud', match: /(^|\.)soundcloud\.com$/,
  hint: ['__sc_hydration', 'player.json'],
  order: ['aac_160k', 'mp3_1_0', 'opus_0_0'],   // sadece sıralama
  identity: 'trackId' }
```

Profil *hiç yoksa* L1 tek başına çalışır (GenericIE davranışı). Profil yokluğu **hata değil, normal durum** olmalı — bugün tam tersi.

### L3 — Sınır katmanı (dürüstlük katmanı)

Tespit edilirse kart gösterilir ama **indirme düğmesi "korunan içerik"** der ve teşhis verir:

| Sinyal | Yorum |
|---|---|
| `ContentProtection` / `urn:uuid:edef8ba9…` (Widevine) | DRM, indirilemez |
| `#EXT-X-KEY:METHOD=SAMPLE-AES` veya `CENC` | Şifreli, araç gerektirir |
| 403/429 + challenge | Bot duvarı; eksik başlık (Referer/Origin/Cookie) raporlanır |
| `blob:` + MSE, manifest yok | Segmentler yakalanamadı; fallback buffer sınırı |

Bu katman olmadan ürün **yanlış söz veriyor**: "her sitede tek parça medya" iddiası DRM'li sitelerde teknik olarak yanlış. Doğru iddia: *"yakalanabilir her medya tek kart, doğru kalite listesiyle"*.

---

## 4. Zorluklar (dürüst liste)

| # | Zorluk | Neden kökten çözülemez/çözülür | Karar |
|---|---|---|---|
| D1 | `webRequest` gövde vermez | Çözülür: MAIN hook (var) veya CDP | MAIN hook + medya imzası |
| D2 | İmzalı URL'ler kısa ömürlü / 401 | Çözülür: `client_id`'yi yakala + `declarativeNetRequest` ile Referer/Origin replay + indirme anında tazeleme | L0 + indirme tazeleme |
| D3 | `blob:` / MSE → manifest yok | Kısmen: fallback buffer (≤150 MB) | Sınır olarak belgele |
| D4 | Aynı video N kez yakalanır | Çözülür: imza temizliği + süre | L1 kural 2–3 |
| D5 | Widevine/SAMPLE-AES | **Çözülmez** | L3: tespit + dürüst mesaj |
| D6 | Bot duvarı / challenge | Kısmen: başlık replay; tam çözüm değil | L3: teşhis |
| D7 | MV3 SW ömrü (~30 s) | Çözülür: durum OPFS/offscreen'te | Mevcut mimari yeterli |
| D8 | Kalite etiketi uydurma (`1080p`, `5 B`) | Çözülür: etiket **yalnız ölçülen** değerden | L1 kalite merdiveni |
| D9 | Tek kart kimliği (4 anahtar) | Çözülür: `mediaId` | L1 kural 1–5 |
| D10 | Site sayısı sonsuz | Çözülür: profil = veri; profil yoksa L1 | L2 |

---

## 5. image-14 vaka çalışması: 5 kök neden → hangi katman

| # | Belirti | Kök neden (kanıtlı) | Çözen katman |
|---|---|---|---|
| 1 | 5 kart | `pageCardKey` yalnız pathname; SoundCloud 4 yol | **L1** (mediaId tabanlı kart) |
| 2 | "Manifest indirilemedi (401)" | `card-core` `…/stream/hls` yazıyor; `client_id` taşınmıyor, preset yok sayılıyor | **L0** (gövdeden `client_id` + preset) |
| 3 | Kalite seçici yok | `hls_aac_160_url`/`hls_aac_96_url`/mp3 preset'leri tek `h:0`'a düşüyor | **L1** kalite merdiveni |
| 4 | Teşhis yanlış sekme | `canonical=/discover`, `ogTitle` site geneli; h1/ld+json/playerTitle okunmuyor | **L2** (profil: ipucu yerleri) |
| 5 | Aynı parça 2 kez indi | "zaten indi mi" katmanı yok | **L1** kural 2 (imza temizliği) |

---

## 6. Uygulama planı (aşama aşama, her aşama testli)

> Kırmızı çizgi: `src/offscreen.js`, `mp4-flat.js`, `mux-engine.js`, `opfs-store.js`, `audio-convert.js`, `youtube.js` **değişmez**. Yeni katmanlar bu dosyaların *önüne* girer, içine değil.

**Faz 0 — Envanter ve çit (en ucuz, en yüksek getiri)**
- `src/lib/site-profiles.js` doğar; `background.js`/`inject-main.js`/`social.js` içindeki site adları buraya taşınır.
- Regresyon testi: `capture-rules.js` ve `card-core.js` içinde site adı regex'i geçerse **test kırılır** (mimari çit).
- Kabul: mevcut 11/11 test aynı geçer; site adı sayısı çekirdek dosyalarda 0.

**Faz 1 — `media-resolver.js` (L1 çekirdek)**
- `resolveCaptures()` → yukarıdaki 5 kural; saf fonksiyon, ağ yok, DOM yok → birim testi kolay.
- Test: SoundCloud 4 yol → 1 mediaId; aynı parça 2 URL (imza farklı) → 1; feed'de 2 ayrı video → 2.
- Kabul: image-14 senaryosu **1 kart**.

**Faz 2 — Kalite merdiveni**
- `variant → {label, height, kbps, codec, container, bytes}`; ölçüm yoksa `"ölçülmedi"` (uydurma yasak).
- Test: `hls_aac_160_url` + `mp3_1_0` + `opus_0_0` → 3 satır, doğru etiketler; ses-only kartta video satırı yok.
- Kabul: `5 B`, `1080p` gibi uydurma etiket üretilemez (test bunu zorlar).

**Faz 3 — L0 gövde/kimlik**
- `inject-main.js`: JSON gövde kabulü **medya imzasına** göre (site regex'i değil); `client_id`, `preset`, `track_authorization` → resolver'a.
- `declarativeNetRequest` session rule ile Referer/Origin replay.
- Kabul: `api-v2…/stream/hls` 401'i biter; indirme anında manifest tazelenir.

**Faz 4 — Site profilleri (data-only)**
- SoundCloud, Instagram, Facebook, tube profilleri. Profil yoksa L1.
- Test: profil bilinçli olarak silinince SoundCloud hâlâ 1 kart + doğru kalite (GenericIE davranışı).

**Faz 5 — L3 sınır katmanı**
- DRM/bot duvarı tespiti + teşhis metni; indirme düğmesi devre dışı + sebep.
- Kabul: DRM'li sayfada yanlış indirme denemesi yok, teşhis doğru sınıfı söylüyor.

**Faz 6 — "Zaten indi mi"**
- `same_video` mantığı: imza-temiz URL + süre; kullanıcıya "bu medya zaten indirildi" (tekrar indirme yok).
- Kabul: image-14'ün çift indirmesi imkânsız.

Tahmini sıra etkisi: Faz 0+1+2 image-14'ün **4/5** kök nedenini kapatır (401 dahil, çünkü kalite merdiveni preset'i zorunlu kılar ve L0 `client_id` getirir). Faz 3 kalanı. Faz 4–6 kalıcılık.

---

## 7. Ne vaat etmiyorum

- **DRM'li sitelerde indirme.** (Widevine/SAMPLE-AES/CENC — ne bizde ne yt-dlp'de.)
- **Her sitede %100 yakalama.** `blob:`/MSE-only oynatıcılarda manifest görünmez; fallback buffer sınırlı.
- **"Tek parça" iddiasının mutlaklaşması.** Feed/keşif sayfalarında her video ayrı karttır — bu doğru davranıştır.
- **Sıfır site profili.** Profil gerekir ama *yalnız veri*; kod değil, karar değil.

---

## 8. Karar noktaları (onayınız gereken)

1. **Kapsam sırası:** Faz 0+1+2 mi (image-14'ü gerçekten bitirir, ~en yüksek getiri), yoksa önce Faz 3 (401'in kemik sorunu) mu?
2. **Gövde yakalama yöntemi:** mevcut MAIN-world hook'u genelleştirmek (eklenti içi, band yok, devtools çakışması yok) — CDP'ye göre daha az yetenekli ama kullanıcıyı rahatsız etmez. Öneri: MAIN hook.
3. **L3 davranışı:** DRM'li sayfada kart **gösterilsin + "indirilemez" densin** mi, yoksa **hiç kart çıkmasın** mı? Öneri: gösterilsin (kullanıcı neden olmadığını görsün).
4. **Mimari çit:** "çekirdek dosyalarda site adı yasak" kuralını regresyon testi olarak sertleştirelim mi? (Bu, "bir yeri düzeltince öteki bozulmuyor" garantisinin tek ölçülebilir hâli.)

---

## Kaynaklar

- yt-dlp mimarisi (extractor registry + GenericIE + bağımsız downloader) — https://deepwiki.com/yt-dlp/yt-dlp
- Stream Detector / PLUS (UA/Cookie/Referer gömme) — https://github.com/54ac/stream-detector
- N_m3u8DL-RE (tek pipeline) — https://github.com/nilaoda/N_m3u8DL-RE
- MV3 sınırları: `webRequest` gövde yok, `blob:` görünmez, CDP alternatifi — StackOverflow/Reddit tartışmaları (önceki tur taraması)
- "Aynı videoyu iki kez indirmeme" imza+süre kuralı — https://github.com/anefzaoui/misterdownloadmanager/pull/1343
- `<video>` süre çapası ile akış seçimi — https://github.com/Nawid3333/FastStream/pull/67
- SoundCloud `client_id` / 401 geçmişi — https://github.com/TeamNewPipe/NewPipe/issues/2823 , https://www.npmjs.com/package/soundcloud-downloader
- SoundCloud transcoding preset'leri (`aac_160k`, `mp3_1_0`, `opus_0_0`) — https://scrapecreators.com/tutorials/how-to-scrape-soundcloud-tracks-with-python

---

# EK (2026-12-04): DRM sorusu — "VDH ve Quetta yapıyorsa biz de yapabilir miyiz?"

Kullanıcı Video DownloadHelper ve Quetta'yı örnek vererek "çözebiliyorsan bunu da çöz" dedi.
Bu iki aracın **kendi resmî beyanları** kontrol edildi. İkisi de DRM'i çözmüyor:

| Araç | Resmî beyan | Kaynak |
|---|---|---|
| Video DownloadHelper | *"If you encounter this type of content, there's nothing you can do. Video DownloadHelper cannot and will never try to break DRM protections."* Maintainer: *"DRM is intended to block downloading… the key is not available to VDH."* | help.downloadhelper.net; GitHub Discussion #220, #50 |
| Quetta Video Downloader | *"Quetta does not bypass logins, paywalls, DRM, private access, or website restrictions."* / *"DRM-protected videos and streams are not supported."* | quetta.net çözüm sayfası; Chrome Web Store + AMO listesi |

Yani "VDH/Quetta yapıyor" izlenimi, **DRM'siz ama `blob:` görünen** içerikten geliyor. Bunu ayıran
test basit ve bizim de uygulayabileceğimiz şey tam olarak bu:

## DRM ≠ blob. Ayrım ölçülebilir

| Durum | Nasıl anlaşılır | Yapılabilir mi |
|---|---|---|
| `blob:` + **manifest var** (m3u8/mpd istekleri görünüyor) | Ağda manifest + segment | **EVET** — manifesti al, segmentleri indir, `-c copy` ile birleştir |
| `blob:` + **MSE'ye ham mp4 parçaları** | Arka arkaya `range` istekleri | **EVET** — `SourceBuffer.appendBuffer` kancası (media-harvest/video-extractor yöntemi) |
| HLS `METHOD=AES-128` (anahtar manifestte) | `#EXT-X-KEY:METHOD=AES-128` | **EVET** — Web Crypto ile çöz (ffmpeg'in varsayılanı da bu) |
| `SAMPLE-AES` / `CENC` / `ContentProtection` / EME oturumu | `#EXT-X-KEY:METHOD=SAMPLE-AES`, MPD `ContentProtection`, `requestMediaKeySystemAccess` | **HAYIR** — CDM anahtarı tarayıcıdan çıkmaz |
| Widevine / PlayReady / FairPlay | EME + lisans isteği | **HAYIR** — lisans sunucusuna biz giremeyiz |

## Bunun bizim plana etkisi

Faz 5 (sınır katmanı) artık iki iş yapar:

1. **Çözülebiliri çöz:** blob arkasındaki manifesti ve MSE `appendBuffer` verisini yakala
   (L0'ın zaten yaptığı MAIN-world kancasının ikinci yarısı). Bu, "blob: görünüyor, indirilemiyor"
   şikâyetinin **gerçek** çözümüdür ve DRM gerektirmez.
2. **Çözülemeyeni dürüstçe söyle:** SAMPLE-AES/CENC/Widevine tespit edilirse kart görünür ama
   düğme "korunan içerik — indirilemez" der ve **hangi sinyalin** görüldüğünü yazar. Sessiz başarısızlık
   ya da sahte indirme yok.

Tek eklenen risk: (1) maddesi "her şeyi indirir" beklentisi yaratmamalı. Ayrım cümlesi şu:
**"Blob indirilebilir; DRM indirilemez."** Bu cümle ürün metnine de girmeli.

> Not: DRM anahtarlarını çıkarmak (pywidevine + kendi CDM'iniz gibi araçlar) bu ürünün kapsamı dışıdır;
> hem tarayıcı eklentisiyle yapılamaz hem de lisans koşullarını ihlal eder.
