/**
 * launch.mjs — Launch Headless Chromium with MediaVault Pro extension loaded
 * and CDP Browser.setDownloadBehavior configured to a temp downloads directory.
 */
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EXT_DIR = path.resolve(import.meta.dirname, '..', '..');

function findChromiumBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome'
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Chromium binary not found. Set CHROME_PATH or install chromium.');
}

export async function launchExtensionBrowser(label = 'mv', extraArgs = []) {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), `mv-e2e-${label}-`));
  const userDataDir = path.join(runDir, 'profile');
  const downloadDir = path.join(runDir, 'downloads');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });

  const browser = await puppeteer.launch({
    protocolTimeout: Number(process.env.MV_PROTOCOL_TIMEOUT) || 180000,
    executablePath: findChromiumBinary(),
    headless: 'new',
    userDataDir,
    args: [
      `--disable-extensions-except=${EXT_DIR}`,
      `--load-extension=${EXT_DIR}`,
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--autoplay-policy=no-user-gesture-required',
      '--allow-running-insecure-content',
      '--window-size=1280,900',
      ...extraArgs
    ]
  });

  // Configure browser-wide download directory so chrome.downloads saves directly into downloadDir
  const cdp = await browser.target().createCDPSession();
  await cdp.send('Browser.setDownloadBehavior', {
    behavior: 'allowAndName',
    downloadPath: downloadDir,
    eventsEnabled: true
  }).catch(async () => {
    await cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDir
    });
  });

  // Wait for the MediaVault MV3 Service Worker target. Under load (many browsers launched in one run)
  // the worker can take longer than 20s to register, so retry a few times before failing.
  let swTarget = null;
  let sw = null;
  for (let attempt = 0; attempt < 4 && !sw; attempt++) {
    swTarget = await browser.waitForTarget(
      (t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'),
      { timeout: 20000 }
    ).catch(() => null);
    if (!swTarget) {
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }
    sw = await swTarget.worker().catch(() => null);
    if (!sw) await new Promise((r) => setTimeout(r, 1000));
  }
  if (!swTarget || !sw) throw new Error('Extension service worker did not start (timed out after 4 attempts)');
  const extId = new URL(swTarget.url()).hostname;

  return {
    browser,
    sw,
    extId,
    downloadDir,
    runDir,
    async close() {
      await browser.close().catch(() => {});
    }
  };
}
