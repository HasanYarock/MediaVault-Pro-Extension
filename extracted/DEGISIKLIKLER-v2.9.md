# MediaVault Pro v2.9.0 — Değişiklik Notları

**Hedef:** TikTok'ta kart ve indirme izlenen videonun kendisi olsun. Kapak o videoya ait olsun. Ad doğru olsun. X'te ad düzelsin, X'in çalışan indirmesi bozulmasın. Instagram/Facebook olduğu gibi kalsın.
**Kaynak:** Google Drive `teşhisler` klasörü: `tiktok 1.txt`, `tiktok 2.txt`, `Screenshot_1.jpg`, `Screenshot_2.jpg`. Hepsi **v2.8.0** ile alındı.

---

## 1. Teşhis

| Teşhis | Görülen | Gerçek neden |
|---|---|---|
| tiktok 1/2 (arama → video penceresi) | 2 blob oynatıcı var. Panelde iki ayrı `v16-webapp-prime` MP4 kartı var, ikisinin adı da arama sayfasının başlığı. `nowPlaying: null`. | Akış adresinde videonun kimliği **yok**. Kimlik, açıklama, yazar ve kapak yalnızca sayfanın JSON'unda duruyor. Eklenti bu bilgiyi akışa bağlamıyordu. Bu yüzden oynayan video sabitlenemedi. Kartlar sayfa başlığını aldı. Kapak da en son görülen öğeden "sızdı". |
| Screenshot_2 (X) | İndirme doğru, ama ad **"Embedded video"**. | Bu, oynatıcının erişilebilirlik etiketi (aria-label). Eklenti onu videonun adı sandı. Gönderinin yazarı ve metni JSON'da iç içe kutularda duruyor (`core.user_results.result.legacy.screen_name`, `legacy.full_text`). |
| IG/FB | Sorun yok. | Bu siteler kendi izleme motorunu kullanıyor. v2.9 o motora **dokunmaz**. |

---

## 2. Çözüm: SAYFA KATALOĞU — `src/bg/page-catalog.js` (yeni, siteye özgü satır yok)

Sayfanın kendi JSON'u (ağ yanıtları ve sunucu tarafı başlangıç betikleri) taranır. Her medya akışı için şu kayıt çıkarılır: **"akış adresi → {kimlikler, metin, yazar, kapak}"**.

Arka plan yakalanan kartı bu kayda **alan adı + adres yolu** ile bağlar. Böylece imza parametreleri değişse bile eşleşme bozulmaz.

- **Katalog kart üretmez.** Yalnızca var olan kartı tanır.
- Eşleşen karta üç şey yazılır:
  - **Ad:** `@yazar · metin`. Metindeki bağlantılar temizlenir.
  - **Kapak:** öğenin kendi kapağı.
  - **Sahip kimlikleri.**
- Sahip kimlikleri sayesinde blob oynatıcı, **sayfa adresindeki** `/video/<id>` kimliğiyle doğru karta sabitlenir.

| # | Davranış (site adı değil) | Düzeltme | Dosya |
|---|---|---|---|
| 1 | Akış adresinde kimlik yok, bilgi sayfa JSON'unda | `harvestPageCatalog`: JSON yürüyücüsü medya adresinin sahibini bulur. Sahip, en yakın "kimlik + metin" nesnesidir. Metin ve yazar yakın atalardan da alınır. Kalabalık bir öğe listesini aşan ata o öğenin sayılmaz. | inject-main.js |
| 2 | Bilgi ağdan değil sunucu betiğinden geliyor | `<script type="application/json">`, ld+json ve `__NEXT_DATA__` sayfa açılınca ve oynatma başlayınca taranır. Her betik bir kez taranır. | inject-main.js |
| 3 | Büyük oynatıcının yanında başka bir öğenin bağlantısı var (öneri listesi) | **Tek puanlama kuralı:** `playbackTokenScore`. Ana oynatıcıda (≥ 90 000 px²) sayfa adresindeki kimlik, öğenin çevresindeki bağlantıdan daha güçlüdür. Kart eşleşmesi ve izleme motorunun bekleyen akışları aynı kuralı kullanır. Beraberlikte tahmin yapılmaz. | bg/focus.js, bg/now-playing.js |
| 4 | Ad olarak "Embedded video" / "Video" gibi genel etiket | Genel oynatıcı etiketleri ad sayılmaz. Katalog adı sayfa başlığını, genel etiketi ve JSON'dan kaba çıkarılmış başlığı geçer. Oynatıcı yapılandırmasından okunan özgün ad (video sitesi motoru) korunur. | bg/page-catalog.js, bg/now-playing.js, bg/tube-engine.js |
| 5 | Kapak/ad başka kartlara sızıyor | Sayfa meta verisi (og:image, sayfa başlığı) yalnızca sayfanın **tek** videosu varsa ya da kart sabitlenmişse uygulanır. Diğer kartlar kendi katalog kapağını taşır. | bg/now-playing.js |
| 6 | Katalog karttan sonra geliyor | Katalog gelince sekmedeki kartlara yeniden uygulanır. Son oynatma 120 sn içindeyse sabitleme yeniden denenir. | bg/page-catalog.js |
| 7 | Arayüz süs videosu (`…/webapp-desktop/playback1.mp4`) | Hiçbir oynatıcıya bağlı değil, "Diğer" altında kalır. | (v2.8 kuralı) |

**Teşhis çıktısı:** `catalog` (girdi sayısı ve son öğeler) ile `lastPlay` (oynayan öğenin sayfa ve öğe kimlikleri) eklendi. Her kartta `titleFrom`, `thumbFrom` ve `ownerIds` görünür.

### Kod düzeni (gruplama korundu)

- Yeni mantık tek modülde: `src/bg/page-catalog.js`. `bg/focus.js`'in hemen ardından yüklenir.
- Diğer modüllere yalnızca bağlantı satırları eklendi:
  - router: `MV_PAGE_CATALOG` mesajı, beyaz listede
  - capture
  - now-playing
  - tabs-downloads: sekme kapanınca katalog silinir; SPA gezinmesinde katalog **korunur**
  - youtube-bridge
- `offscreen.js` **değişmedi**. İndirme kilidi aynı.
- Site adı çiti **926**, hiçbir dosyada artış yok.
- IG/FB izleme motoru, YouTube ve SoundCloud tek kartı dokunulmadan kaldı. Katalog bu kartlara hiç uygulanmaz.

---

## 3. Testler — 20/20 aşama

**Yeni: `catalog.stage.mjs`.** Site adı kullanılmaz.

- **(a)** Arama JSON'u gelir. Akış adreslerinde kimlik yok. Sayfa içi gezinmeyle bir video penceresi açılır. Blob oynatıcı ikinci öğenin düşük bit hızlı adresini oynatır. Etiketi "Embedded video". Yanında birinci öğeye ait bir öneri bağlantısı var.
  → **İkinci** öğe sabitlenir. Ad `@ikinci_kanal · İkinci klip açıklaması`. Kapak ikinci öğenin kapağı. Panelin ilk kartı bu.
- **(b)** Video sayfası doğrudan açılır. Bilgi yalnızca sunucu betiğinde.
  → Kart sabitlenir. Ad ve kapak betikten gelir.
- **(c)** Gönderi sayfası, oynatıcı doğrudan `.mp4` oynatıyor, etiketi "Embedded video". Yazar `core.user_results.result.legacy.screen_name` içinde.
  → Ad `@dort_yazar · Bunu ben yaptım, dördüncü gönderi`. Kısa bağlantı ve oynatıcı etiketi adda yok.

**Mevcut aşamaların hepsi geçti:** facebook, instagram, aggregate-prefetch, thumbnail, tube, generic-watch, focus, social-watchonly, badge-ui. Güvenlik, site çiti, indirme kilidi, mimari ve diğer birim testleri de geçti.

**Canlı TikTok denemesi** (`@mahalleabisi010/video/7611135040012963092`, gerçek Chrome + eklenti):
- Sabitlenen kart `v16-webapp-prime…/oEGFvLGvga…` (oynayan akış).
- Ad: `@mahalleabisi010 · #erkanabi#mahelleabisi#erkanabisaglam`.
- Kapak: öğenin `p19-common-sign…` kapağı.
- Süs videosu `playback1.mp4` "Diğer" altında.

---

## 4. Bilinen sınırlar (dürüst not)

- **TikTok araması** sunucudan bakınca giriş istiyor. Bu yüzden arama → pencere akışı canlı olarak denenemedi. Aynı davranış fikstürde (a) ile kanıtlandı. Video sayfası ise canlı olarak doğrulandı.
- **X** oturum açmadan denenemez. X'in JSON yapısı fikstürde (c) ile birebir canlandırıldı.
- **DRM'li akışlar** (Widevine) hâlâ indirilemez.
