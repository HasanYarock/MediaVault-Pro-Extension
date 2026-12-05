/* bg/main.js — en son yüklenir: açılış ve kurulum kancaları.
 * Bütün modüller yüklendikten SONRA çalışır (fonksiyonlar dosyalar arası hoist edilmez). */
chrome.runtime.onInstalled.addListener(() => {
  setupMenus();
  boot();
});
chrome.runtime.onStartup.addListener(() => {
  boot();
});
boot();
