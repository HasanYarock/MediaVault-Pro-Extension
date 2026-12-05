# MediaVault v3.1.0 — Hızlandırılmış indirme

anpa26/website-media-downloader "Speed Boost" fikirlerinden işimize yarayanlar, **kod kopyalanmadan**
(repo GPL-3.0) bizim mimarimize göre yeniden yazıldı. Modül düzeni korunur: ağ işi `src/lib/retry.js`,
disk işi `src/lib/opfs-store.js`, ayar `src/bg/state.js` + `src/ui.js`.

## 1. Tek dosyada paralel Range bağlantıları (lib/retry.js)
- 8 MB'tan büyük dosyalar 4 MB'lık parçalara bölünür, N bağlantıdan aynı anda iner.
- Her parça diskte **kendi konumuna** yazılır (`sink.writeAt`) → RAM'de birikme yok
  (anpa26 parçaları RAM'de toplayıp birleştiriyor; biz yapmıyoruz).
- Her parça `206` + `Content-Range` (başlangıç ve toplam boyut) ile doğrulanır. Sunucu Range'i
  desteklemez, reddeder (403/…) veya boyut tutmazsa dosya sıfırlanır ve **eski sıralı yola** dönülür.
- İlk GET yanıtı 0. parça olarak kullanılır → fazladan istek yok.
- Kısa 206 yanıtlarında / kopan bağlantıda parça kaldığı yerden devam eder.
- `&range=` parametreli CDN'de en çok 3 bağlantı. Segment işçisi iç içe paralelleşmez.

## 2. Ortak bekleme penceresi (429/503)
- Bir istek "yavaşla" (429/503, `Retry-After`) alınca aynı sunucuya giden **tüm** paralel istekler
  birlikte bekler. Geri çekilme süresine 0–500 ms rastgele sapma eklendi.

## 3. Eşli video + ses aynı anda iner (offscreen.js)
- Önce video sonra ses yerine `Promise.all`; ilerleme tek çubukta toplanır.

## 4. İlerleme mesajları seyreltildi (offscreen.js)
- Sayaç-yalnız ilerleme ~250 ms'de bire indi (önce her ağ parçası/örnek için mesaj + arayüz çizimi).

## 5. Ayarlar
- "Paralel Bağlantı Sayısı (1–8)": HLS/DASH segmentleri + tek dosya hızlandırma (1 = kapalı).
- "Düşük Kaynak Modu": aynı anda tek iş, en çok 2 bağlantı.

## Testler
- Yeni `tests/speed-boost.unit.mjs` (gerçek HTTP sunucusu, 9 senaryo): bayt bayt SHA eşitliği,
  ≥3 eşzamanlı bağlantı, Range'siz sunucuda güvenli dönüş, Content-Range uyuşmazlığı, kısa 206,
  429 + Retry-After, bağlantı=1, segment Range isteği, iptal.
- `download-guard` kilidi gerekçesiyle yenilendi (`81b495b97018`).
