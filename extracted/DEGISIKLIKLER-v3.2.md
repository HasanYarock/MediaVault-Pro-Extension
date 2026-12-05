# MediaVault v3.2.0 — FFmpeg / dönüştürme CPU-RAM optimizasyonu

Düzenlenen dosyalar: `src/workers/ffmpeg-worker.js`, `src/workers/mux-worker.js`,
`src/workers/stream-media-worker.js`, `src/lib/opfs-store.js`, `src/bg/state.js`. (offscreen.js değişmedi.)

1. **FFmpeg WASM bir kez derlenir.** İlk iş derler, derlenmiş modül önbelleğe alınır; sonraki işler
   base64+gzip çözme ve derleme yapmaz. Her iş yine temiz Worker'da (aynı Worker'da 2. iş asılı kalıyordu).
2. **FFmpeg çıktısı doğrudan diske (OPFS) yazılır** (`mkfsfhfile`) — çıktı RAM'de birikmez, sonra bir de
   kopyalanmaz. Desteklenmezse eski bayt yoluna döner.
3. **Girdi ana iş parçacığında kopyalanmaz:** dosya Blob referansıyla Worker'a gider; ana tarafta yalnız
   ilk 512 KB başlık kontrol edilir. Gereksiz `slice()` kopyaları kaldırıldı.
4. **Aynı anda FFmpeg sınırı:** zayıf cihazda 1, güçlü cihazda (≥8 çekirdek, ≥8 GB) 2.
   Eşzamanlı iş sayısı da cihaza göre (≤4 çekirdek/≤4 GB → 2, aksi 3; düşük kaynak modu → 1).
5. **Mediabunny çıktıları 4 MB parçalarla yazılır** (3 yer). 180 sn MKV: 1510 yazım → 11.
6. **Disk dolunca takılma yerine hemen anlaşılır hata** ("Disk alanı yetersiz…"); yedek yollar boşuna denenmez.
7. **WAV dönüştürme akış tabanlı** (Worker'da parça parça çöz → diske yaz). Eskiden tüm ses tek seferde
   PCM'e açılıyordu (1 saat ≈ 1,2 GB RAM, ana iş parçacığında). Olmazsa eski yol yedek.
8. **Ses akış Worker'ı:** küçük yazımlar 1 MB partilerde, ilerleme ~250 ms'de bir.
9. FFmpeg günlük çıktısı kısıldı (`-loglevel error -nostats`) — konsol spam'i CPU yakıyordu.

Not: `mkreadaheadfile` (girdiyi diskten parça parça okuma) bu libav derlemesinde dosya sonunda asılı
kaldığı için kullanılmadı.
