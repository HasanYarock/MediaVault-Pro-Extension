/**
 * live-host.mjs — Serve the local fixture server under the REAL Meta hostnames, over HTTPS, using
 * Chrome's `--host-resolver-rules`, so the extension exercises its genuine instagram.com /
 * facebook.com (watch-only) code path inside a hermetic, offline E2E test.
 *
 * A self-signed certificate (tests/harness/certs) is trusted only by the test browser instance
 * (`--ignore-certificate-errors-spki-list`), so behaviour (secure context, same-origin cookies,
 * CSP-free embedded JSON) matches the live site without patching production code.
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const CERT_DIR = path.join(import.meta.dirname, 'certs');
const CERT_PATH = path.join(CERT_DIR, 'cert.pem');
const KEY_PATH = path.join(CERT_DIR, 'key.pem');

function ensureCerts() {
  if (fs.existsSync(CERT_PATH) && fs.existsSync(KEY_PATH)) return { cert: CERT_PATH, key: KEY_PATH };
  fs.mkdirSync(CERT_DIR, { recursive: true });
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', KEY_PATH, '-out', CERT_PATH, '-days', '3650',
    '-subj', '/CN=www.instagram.com',
    '-addext', 'subjectAltName=DNS:instagram.com,DNS:www.instagram.com,DNS:facebook.com,DNS:www.facebook.com,DNS:fb.watch,DNS:*.facebook.com,DNS:*.instagram.com,DNS:*.fbcdn.net,DNS:*.cdninstagram.com,DNS:xvideos.com,DNS:www.xvideos.com,DNS:xhamster.com,DNS:www.xhamster.com,DNS:pornhub.com,DNS:www.pornhub.com'
  ], { stdio: 'ignore' });
  return { cert: CERT_PATH, key: KEY_PATH };
}

/** Public-key hash Chromium needs for `--ignore-certificate-errors-spki-list`. */
export function certSpkiHash() {
  const { cert } = ensureCerts();
  const pem = fs.readFileSync(cert, 'utf8');
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  const pub = execFileSync('openssl', ['x509', '-in', CERT_PATH, '-pubkey', '-noout'], { encoding: 'utf8' });
  const out = execFileSync('openssl', ['rsa', '-pubin', '-outform', 'der'], { input: Buffer.from(pub) });
  const hash = execFileSync('openssl', ['dgst', '-sha256', '-binary'], { input: out });
  // Chromium expects the SPKI as base64 of SHA-256 over the DER SubjectPublicKeyInfo.
  const spki = execFileSync('openssl', ['pkey', '-pubin', '-outform', 'der'], { input: Buffer.from(pub) });
  return createHash('sha256').update(spki).digest('base64');
}

/**
 * HTTPS front door for the fixture server on the real Meta hostnames.
 * Every request is proxied verbatim to the plain-HTTP fixture server.
 */
export async function startLiveHostServer(fixturePort) {
  const { cert, key } = ensureCerts();
  const server = https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) }, (req, res) => {
    const host = req.headers.host || 'www.instagram.com';
    const port = server.address() ? server.address().port : 443;
    const rewrite = (buf) => Buffer.from(String(buf)
      .replace(new RegExp(`http://127\\.0\\.0\\.1:${fixturePort}`, 'g'), `https://${host}`)
      .replace(new RegExp(`http://127\\.0\\.0\\.1:${port}`, 'g'), `https://${host}`));
    const upstream = http.request(
      {
        host: '127.0.0.1',
        port: fixturePort,
        path: req.url,
        method: req.method,
        headers: Object.assign({}, req.headers, { host: `127.0.0.1:${fixturePort}` })
      },
      (up) => {
        const headers = Object.assign({}, up.headers);
        // v2.2: playlists/manifests are text too — without rewriting them the fixture would serve
        // http://127.0.0.1 inside an https page and the video would never start (mixed content).
        const isText = /text\/html|application\/json|javascript|text\/plain|mpegurl|dash\+xml|application\/xml/i.test(String(headers['content-type'] || ''));
        if (isText) {
          delete headers['content-length'];
          const chunks = [];
          up.on('data', (c) => chunks.push(c));
          up.on('end', () => {
            const body = rewrite(Buffer.concat(chunks));
            headers['content-length'] = String(body.length);
            res.writeHead(up.statusCode || 502, headers);
            res.end(body);
          });
        } else {
          res.writeHead(up.statusCode || 502, headers);
          up.pipe(res);
        }
      }
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end('proxy error');
    });
    req.pipe(upstream);
  });
  await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
  const port = server.address().port;
  return { port, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** Chromium flags that map public Meta hosts onto the local HTTPS fixture. */
export function liveHostArgs(fixturePort, extraHosts = []) {
  const hosts = ['www.instagram.com', 'instagram.com', 'www.facebook.com', 'facebook.com', 'fb.watch', ...extraHosts];
  return [
    `--host-resolver-rules=${hosts.map((h) => `MAP ${h} 127.0.0.1:${fixturePort}`).join(', ')}`,
    `--ignore-certificate-errors-spki-list=${certSpkiHash()}`
  ];
}
