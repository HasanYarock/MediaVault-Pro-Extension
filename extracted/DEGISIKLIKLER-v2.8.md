# MediaVault Pro v2.8.0 — Değişiklik Notları

**Hedef:** Sayfanın oynatıcısında ne oynuyorsa eklenti onu yakalasın. Bunu her site için ayrı ayar yazmadan, tek bir ortak kuralla yapsın.
**Kaynak:** Google Drive'daki üç teşhis çıktısı. Üçü de **v2.7.0** ile alındı ve üçünde de `"nowPlaying": null` görünüyor.

---

## 1. Teşhis: üç sitenin ortak kökü

Üç sitede de eklenti "şu an oynayan" videoyu **hiç sabitleyemedi**. Panel o yüzden ağdan yakalanan her şeyi ayrı kart olarak gösterdi. Her sitede bunun nedeni farklıydı:

| Teşhis çıktısı | Görülen | Gerçek neden |
|---|---|---|
| noodlemagazine.txt | Oynayan video `cdn…/vid_240p.mp4` (1435×600, oynuyor). Panelde ise `/videofile/…mp4` kartı ve ayrı bir VTT kartı vardı. | Dosya adındaki **"240p"**, eski kuralla "önizleme klibi" sayıldı. Bu yüzden ana oynatıcı gürültü diye elendi ve oynayan video hiç bildirilmedi. Panel de sayfanın ayrıca çektiği başıboş bir adresi indirmeye çalıştı ve hata verdi. Videonun üstündeki buton ise oynatıcının canlı kaynağını kullandığı için çalışıyordu. |
| tiktok.txt | 1 blob oynatıcı, 8 ayrı akış kartı ve 1 MSE kartı. Kartların hepsinin başlığı sayfa başlığıydı. | Oynatıcı blob/MSE kullanıyor, yani URL'den eşleştirme yapılamaz. Arama sonuçlarının JSON'u adres listesine uymadığı için taranmıyordu. Bu yüzden "hangi akış hangi videoya ait" bilgisi yoktu. |
| X.com.txt | Doğru bir HLS kartı ve yanında 4 "boş" MP4 kartı vardı. | O 4 MP4, X'in kendi arayüz süs videoları (`grok-4-key-visual`, `inapp_*_square_v4`). Bunlar hiçbir oynatıcıya bağlı değil. Ayrıca sayfa içi gezinmede (SPA) sekme kayıtları temizleniyordu. Oynatıcı videoyu bellekten oynatıp ağa yeniden çıkmadığı için video ancak sayfa yenilenince görünüyordu. |

---

## 2. Çözüm: tek ortak çekirdek — `src/bg/focus.js` (ODAK)

Siteye özgü tek bir satır yok. Site adı çiti hâlâ **926** ve hiçbir dosyada artış yok. Çekirdek üç genel kanıta bakar:

1. **DOM kaynakları.** İçerik betiği, sayfadaki `<video>`, `<audio>` ve `<source>` öğelerine bağlı http(s) adreslerini bildirir.
2. **Ortak kimlik belirteci.** Oynayan öğenin posterinde, gönderi bağlantısında veya `data-*` kimliğinde geçen uzun sayısal kimlik, yakalanan akışın URL'sinde ya da onu taşıyan sayfa-JSON nesnesinde de geçiyorsa ikisi aynı medyadır.
   - Örnek (X): poster `…/amplify_video_thumb/2114798757468393472/…`, akış `…/amplify_video/2114798757468393472/…`
   - İmza zaman damgaları belirteç sayılmaz.
   - Beraberlik olursa tahmin yapılmaz.
3. **Ağ kanıtı.** Tarayıcının kendisinin indirdiği akış listesi (m3u8/mpd) bir oynatıcıya aittir.

Bu kanıtlardan **hiçbiri olmayan** doğrudan video dosyaları "sahipsiz" sayılır (arayüz süsleri, önceden indirilmiş akış öğeleri). Bunlar **silinmez**, panelde **"Diğer yakalanan videolar"** altında toplanır.

### Davranışa göre düzeltmeler

| # | Davranış (site adı değil) | Düzeltme | Dosya |
|---|---|---|---|
| 1 | Büyük ana oynatıcının dosya adı önizlemeye benziyor | "Önizleme" tahmini artık yalnızca **küçük** öğelerde (< 90 000 px²) geçerli. Ana oynatıcı önizleme olamaz. | content.js |
| 2 | Ağ yakalaması oynayan kaynakla eşleşmiyor | Kart, oynatıcının **canlı kaynağından** kurulur. Başıboş adresler karta girmez. Panelin İndir'i de videonun üstündeki butonla aynı kaynağı kullanır. | bg/now-playing.js |
| 3 | Oynatıcı en düşük kalitede başlıyor | **Oynatıcı kütüphanesinin** kendi kalite listesi okunur (jwplayer `getPlaylistItem().sources`, video.js `currentSources()`, `<source>` listeleri). Kart tam kalite merdivenini gösterir. | extractors/tube.js (`player-api` okuyucu) |
| 4 | Blob/MSE oynatıcı, URL eşleşmesi imkânsız | Ortak kimlik belirteciyle sabitleme yapılır. Bu hem normal kartlarda hem öğrenilmiş oynatıcı sayfalarındaki bekleyen akışlarda çalışır. | bg/focus.js, bg/now-playing.js |
| 5 | Medya listesi bilinmeyen bir API adresinden geliyor | JSON artık adres listesine göre değil, **içerik ipucuna** göre taranır (`.m3u8`, `.mp4`, `playAddr`, `video_url` …). Medya URL'sini taşıyan nesnenin kimlik alanları (`id`, `rest_id`, `media_key` …) "sahip kimliği" olarak karta eklenir. | inject-main.js, content.js |
| 6 | Sayfa içi gezinmeden sonra video bellekten oynuyor | Tarayıcının **Resource Timing** tamponu (belge boyunca kalır) bir video oynamaya başladığında taranır. Oynayan öğenin kimliğini taşıyan akış listesi yeniden bildirilir. Yenileme gerekmez. | inject-main.js |
| 7 | Altyazı ayrı kart olarak görünüyor | Altyazı yakalaması **kartın altyazı seçeneği** olur (SRT/VTT, dil seçimi). Kart yeniden kurulsa bile sekme belleğinden yeniden uygulanır. | bg/focus.js |
| 8 | Seek önizlemesi VTT'si (küçük-resim haritası) | İçeriğine bakılır: `#xywh=` ya da resim satırları varsa altyazı değildir ve atılır. Bunun yanında eski bir hata da giderildi: adı `.vtt` ile biten **her** gerçek altyazı dosyası "önizleme" sayılıp atılıyordu. | bg/focus.js, bg/capture.js |
| 9 | Akış/arama sayfasında henüz hiçbir şey oynamıyor | Katalog yığını gösterilmez. "Videoyu oynatın" yönlendirmesi çıkar; liste "Sayfada görülen videolar" altında durur. | ui.js |

### Kod düzeni (gruplama korundu)

- Yeni mantığın tamamı **tek modülde**: `src/bg/focus.js`. Yükleme sırası `bg/state.js`'in hemen ardından.
- Mevcut modüllere yalnızca bağlantı satırları eklendi: capture, now-playing, tabs-downloads ve youtube-bridge (`resolveTabMedia` içinde sahipsiz işareti).
- `offscreen.js` **değişmedi**; indirme kilidinin özeti (hash) aynı.
- YouTube, SoundCloud (tek kart) ve IG/FB motorları **değişmedi**. Hepsi testlerle donduruldu.

---

## 3. Testler — 19/19 aşama

**Yeni: `focus.stage.mjs`.** Üç teşhis davranışı birebir canlandırılır, site adı kullanılmaz:

- **(a)** Ana oynatıcı `vid_240p.mp4`, oynatıcı API'sinde 720/480/240 kaliteleri, sayfanın çektiği başıboş bir `/videofile/…mp4`, bir küçük-resim VTT ve bir gerçek VTT.
  → **Tek kart**, merdiven 720/480/240. Başıboş dosya ve küçük-resim VTT kart olmaz. Altyazı kartın içinde, SRT/VTT butonlarıyla görünür.
- **(b)** Küçük blob oynatıcı, iki önceden indirilmiş akış ve bir arayüz süsü.
  → Gönderi bağlantısındaki kimlikle doğru kart sabitlenir. Diğerleri "Diğer" altında.
- **(c)** SPA: akış listesi ana sayfada indirilir, sonra sayfa içi gezinme olur, video bellekten oynar.
  → Test, X hatasını önce **yeniden üretir** (kayıt "cleared"). Ardından kart **yenileme olmadan** geri gelir ve poster kimliğiyle sabitlenir. Süs dosyası sahipsiz sayılır.

**Yeni: `focus.unit.mjs`.** Belirteç, eşleşme, küçük-resim VTT ve sahipsiz kart kurallarını kilitler.

**Mevcut aşamaların hepsi geçti:**
- facebook, instagram, aggregate-prefetch, thumbnail
- tube, generic-watch, social-watchonly, badge-ui
- güvenlik, site çiti (926), indirme kilidi, mimari ve diğer birim testleri

---

## 4. Bilinen sınırlar (dürüst not)

- **TikTok'ta doğru kartın sabitlenmesi** iki şeye bağlı: arama JSON'unun taranması (artık içerik ipucuyla yapılıyor) ve oynayan öğenin yanında `/video/<id>` bağlantısı bulunması. Bu iki koşul fikstürde kanıtlandı. Canlı TikTok'ta denenmedi; deneyip yeni bir teşhis çıktısı gönderirseniz doğrularım.
- **Sahip kimliği** (JSON) şimdilik yalnızca mevcut JSON yürüyücüsünün tanıdığı sayfalarda çıkarılıyor. Genel sitelerde eşleşme URL kimliği, poster ve DOM ile yapılıyor.
- **DRM'li akışlar** (Widevine) hâlâ indirilemez; panel bunu dürüstçe bildirir.
