# MediaVault Pro v2.7.0 — Değişiklikler

## 1. Güvenlik açığı kapatıldı
- `content.js` içindeki sayfa → eklenti "test aktarıcısı" (`__mvTestDl`) **silindi**. Herhangi bir web sayfası
  (veya reklam) bu kapıdan eklentiye komut gönderip başka sekmelerin içeriğini okuyabiliyor, sessiz indirme
  başlatabiliyordu.
- Arka plana **gönderen politikası** eklendi (`src/bg/router.js`):
  - Eklenti sayfaları (popup, yan panel, offscreen) her şeyi çağırabilir.
  - İçerik betikleri yalnızca beyaz listedeki 13 mesaj türünü gönderebilir; `tabId` her zaman **gönderenin
    kendi sekmesine** zorlanır (başka sekme adına iş yapılamaz).
  - Başka eklentiler / gönderensiz mesajlar reddedilir.
- Sayfa üzerinden yapılan fetch'ler yalnız `http(s)` adreslerine gider (content.js + inject-main.js).
- Test: `tests/security.unit.mjs` (13 kontrol).

## 2. Kod düzeni
- 4.400 satırlık `background.js` artık bir yükleyici; kod `src/bg/` altında sorumluluğa göre bölündü:
  `state` · `tube-engine` · `now-playing` · `capture` · `network` · `page-track-engine` · `social-engine` ·
  `tabs-downloads` · `youtube-bridge` · `router` · `main`. Davranış birebir aynı (tüm testler yeşil).
- **Site adı çiti** (`tests/site-fence.unit.mjs`): kaynak koddaki site adı sayısı artık **artamaz**.
  "Bir site için özel yama" yazılırsa test kırılır; doğru yol çekirdeği genel olarak düzeltmektir.

## 3. "Her site" — oynayan medya = tek kart
- Eskiden "oynayan klip + kalite merdiveni" motoru yalnızca elle yazılmış ~70 sitelik listede açılıyordu.
  Artık **her sitede**, sayfada büyük bir ana video gerçekten oynadığı an kendiliğinden açılır.
  - Önizlemeler, reklam kutuları, aynı videonun tekrar kopyaları kart olmaz.
  - O ana kadar oluşmuş "akış başına" kartlar tek karta katlanır.
  - MSE kaydı, ayrı ses ve altyazı yakalamaları kendi yollarında kalır (karmaşık sitelerin son çaresi bozulmaz).
- Kanıt: aynı gürültülü test sayfası listede olmayan bir alan adında → v2.6.5: **10 kart**, v2.7: **1 kart +
  4 kalite (1080/720/480/240)**.

## 4. Referans kart (YouTube) paritesi her sitede
- Sayfanın HLS master'ında **ayrı ses izleri** varsa karta "Varsayılan Ses / Türkçe / English…" seçimi gelir.
- Master'da **altyazı** varsa karta altyazı seçimi + **SRT İndir / VTT İndir** gelir.
- **Hata düzeltmesi:** ses ayrı rendition olan master'larda kalite seçince indirilen dosya **sessiz**
  çıkıyordu (yalnız video playlist'i indiriliyordu). Artık seçilen kalite + seçilen ses birlikte birleşir.
- **Hata düzeltmesi:** SRT/VTT düğmesi tanımsız bir değişken yüzünden hiç çalışmıyordu (`ReferenceError`).

## Testler
`cd tests && npm ci && CHROME_PATH=<chrome> node run-all.mjs` → 17 aşamanın hepsi PASSED.
Yeni: `security-unit`, `site-fence-unit`, `generic-watch` (bilinmeyen alan adı: tek kart + merdiven, MSE-only
oynatıcı, çok dilli HLS → 360p + English ses ffprobe ile doğrulanır, SRT içeriği doğrulanır).
