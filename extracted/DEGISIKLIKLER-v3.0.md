# MediaVault v3.0.0 — Karar Merkezi

## Neden
v2.7–v2.9 arasında her düzeltme bir sitede iyileşirken başka bir siteyi bozabiliyordu. Sebebi:
kartın **adı**, **kapağı** ve **oynayan kart işareti** 9 ayrı dosyada (yakalayıcı, şimdi-oynayan,
sayfa kataloğu, sosyal motor, video sitesi motoru, sayfa-parça motoru, yönlendirici, sekme olayları…)
birbirinin üzerine yazılıyordu. Hangisi en son yazdıysa o kazanıyordu; doğru olan değil.

## Yeni düzen: `src/bg/decide.js` (Karar Merkezi)
Kullanıcının gördüğü her karar artık **tek bir yerde** verilir. Diğer bütün modüller yalnızca
**kanıt bildirir**, karar vermez.

| Karar | Tek giriş noktası |
|---|---|
| Kartın adı | `noteTitle(kart, kaynak, metin)` → `decideTitle` |
| Kartın kapağı | `noteThumbs(kart, kaynak, …resimler)` → `decideThumb` |
| Oynayan kart | `pickPlayingCard` + `pinCard(sekme, kart)` |
| Sayfa meta verisi bu karta ait mi? | `pageMetaBelongsTo` |
| Panelin göreceği son liste | `decideTab` |

### Kanıt sırası (tek tablo — site adı yok)
**Ad:** motor (oynatıcı yapılandırması / sitenin kendi verisi) › sayfa kataloğu (akışın sahibi öğe) ›
yakalamanın kendi başlığı › oynayan öğenin yazar/açıklaması › sayfa meta › sekme başlığı › dosya adı.

**Kapak:** motor › katalog › oynayan öğenin posteri › yakalamanın kapağı › sayfa meta (og:image).

Aynı sıradaki iki kanıttan **en yenisi** kazanır. "Embedded video", "Video oynatıcı" gibi genel etiketler
ve karma dosya adları hiçbir zaman kanıt sayılmaz. Bir kart başka klibe geçtiğinde (SPA gezinmesi)
eski klibin kanıtları silinir (`forgetEvidence`); kart yeniden kurulduğunda kanıtlar devredilir
(`inheritEvidence`).

### Sonuç
* Bir sitede ad/kapak yanlışsa sorun artık ya **"eksik kanıt türü"** ya da **"yanlış sıra"**dır ve
  tek tabloda, bütün siteler için birden düzelir. Hiçbir siteye özel yama yoktur.
* Bir motoru düzeltmek diğerini bozamaz: motorlar artık birbirinin yazdığı adı ezemez, yalnızca
  kanıt ekler; kazananı sıra belirler.
* Panel teşhis çıktısında her kart için `decision` alanı: hangi kaynak kazandı, hangi kanıtlar vardı.

### Kilit (testle korunur)
`tests/decide.unit.mjs`:
* `src/bg/` altında `decide.js` dışındaki hiçbir dosya kartın adını, kapağını, kapak adaylarını,
  "özgün ad" işaretini veya oynayan kart işaretini doğrudan yazamaz. Yazarsa test kırılır.
* Kanıt sırası, genel etiket filtresi, kanıt devri/unutma, sayfa meta güveni ve tek oynayan kart
  kuralları tabloyla sınanır.

### Taşınan / birleştirilen kod
* `focus.js`, `tube-engine.js`, `page-catalog.js` içindeki eşleşme, oynayan kart seçimi ve genel etiket
  işlevleri `decide.js`'e taşındı (çift tanım kalmadı).
* Kart yazan yerlerin hepsi kanıt bildirimine çevrildi: yakalama (iki yol), şimdi-oynayan, sayfa meta
  zenginleştirme, sayfa kataloğu, sosyal izleme kartı ve yoklama sonucu, video sitesi motoru (yeni kart,
  sayfa değişimi, oynatıcı yapılandırması), sayfa-parça motoru, yönlendiricideki oynatma ipucu, sekme
  başlığı yenileme.
* Panelin listesi artık `decideTab` üzerinden gelir.

## Hız ve optimizasyon
| Alan | Önce | Şimdi |
|---|---|---|
| Her yakalamada gruplama | Sekmenin tüm ham kayıtları (≤300) baştan gruplanıyordu | Yalnız o yakalamanın kimliği gruplanır (`groupCapturesFor`) — 300 kayıtta **5,4 ms → 0,65 ms** (~8×), sonuç birebir aynı (testli) |
| Panel yenilemesi | Her yenileme sayfanın DOM'unu baştan taratıyordu (yakala → yenile → tara döngüsü) | Aynı sekme için en çok 1,5 sn'de bir tarama |
| Panel çizimi | Her kart/iş itmesinde tüm panel yeniden çiziliyordu | Arka arkaya gelen itmeler tek çizimde birleşir (40 ms) |
| Sayfa kataloğu (sayfa içi) | Aynı JSON'un alt nesneleri ayrıca taranınca ağaç tekrar yürünüyordu; medya içermeyen API yanıtları da yürünüyordu | Yürünmüş ağaç tekrar yürünmez; metninde medya adresi/anahtarı olmayan yanıt kataloğa hiç girmez |
| Çözünürlük yuvarlama | 3 ayrı kopya | Tek tanım (`snapVideoHeight` → `MV.social.snapStandardHeight`) |

## Doğrulama
* Tam test paketi: **21/21 aşama geçti** (yeni `decide-unit` aşaması dahil; FB, IG, video siteleri,
  genel izleme, odak, katalog, sosyal izleme, rozet/arayüz).
* Site çiti: 926 → **924** (site adı sayısı azaldı).
* İndirme koruması (offscreen.js karması) değişmedi.
* Canlı TikTok video sayfası: oynayan kart doğru ad (`@yazar · açıklama`), doğru kapak, sabit;
  karar kaynağı: katalog.
