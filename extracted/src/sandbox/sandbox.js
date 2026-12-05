/* sandbox.js — builds and runs the YouTube `n` signature transform inside a CSP-exempt sandbox.
 *
 * MV3 forbids `new Function`/`eval` in extension pages AND in the service worker, so the player
 * bundle cannot be evaluated where the extractor runs. This page is declared under
 * `manifest.sandbox.pages`, receives the (already downloaded) player bundle from the service worker
 * and answers with the transformed `n` value. It has no chrome.* privileges.
 */
(function () {
  'use strict';

  function findCandidates(playerJs) {
    const fnRe = /([A-Za-z0-9_$]{2,})\s*=\s*function\s*\(\s*([A-Za-z0-9_$]+)\s*\)\s*\{([\s\S]{30,4000}?)\}\s*;/g;
    const out = [];
    let m;
    while ((m = fnRe.exec(playerJs)) !== null) {
      const name = m[1];
      const arg = m[2];
      const body = m[3];
      if (!/\.split\(\s*""\s*\)/.test(body)) continue;
      if (!/\.join\(\s*""\s*\)/.test(body)) continue;
      const esc = name.replace(/\$/g, '\\$');
      const used =
        new RegExp(`set\\(\\s*["']n["']\\s*,\\s*${esc}\\(`).test(playerJs) ||
        new RegExp(`["']n["']\\s*[:=]\\s*[^;]{0,40}${esc}\\(`).test(playerJs) ||
        new RegExp(`\\b${esc}\\(\\s*[A-Za-z0-9_$]+\\s*\\)`).test(playerJs);
      if (!used) continue;
      out.push({ name, arg, body });
    }
    return out;
  }

  // Collect the helper functions / objects the transform body references (same algorithm as the
  // extractor, kept identical so the sandbox and the page build the same solver).
  function collectDependencies(playerJs, body) {
    const deps = [];
    const seen = new Set();
    const idRe = /\b([A-Za-z0-9_$]{2,})\b/g;
    let m;
    const queue = [];
    while ((m = idRe.exec(body)) !== null) queue.push(m[1]);
    let guard = 0;
    while (queue.length && guard++ < 200) {
      const id = queue.shift();
      if (seen.has(id) || id.length < 2) continue;
      seen.add(id);
      const esc = id.replace(/\$/g, '\\$');
      // `var NAME=...;` / `function NAME(...){...}`
      const declRe = new RegExp(
        `(?:var|let|const)\\s+${esc}\\s*=\\s*([\\s\\S]{0,4000}?);(?=[\\s]*(?:var|let|const|function|return|$))`,
        'm'
      );
      const fnRe = new RegExp(`function\\s+${esc}\\s*\\(`);
      let found = null;
      const dm = declRe.exec(playerJs);
      if (dm) found = `var ${id}=${dm[1]};`;
      else if (fnRe.test(playerJs)) {
        const fm = new RegExp(`function\\s+${esc}\\s*\\([^)]*\\)\\s*\\{`).exec(playerJs);
        if (fm) {
          let depth = 1;
          let i = fm.index + fm[0].length;
          const start = fm.index;
          while (i < playerJs.length && depth > 0) {
            const ch = playerJs[i];
            if (ch === '{') depth++;
            else if (ch === '}') depth--;
            i++;
          }
          found = playerJs.slice(start, i);
        }
      }
      if (found && !deps.includes(found)) {
        deps.push(found);
        const sub = found.match(/\b([A-Za-z0-9_$]{2,})\b/g) || [];
        for (const sid of sub) if (!seen.has(sid)) queue.push(sid);
      }
    }
    return deps;
  }

  function build(playerJs) {
    if (!playerJs || typeof playerJs !== 'string') return null;
    for (const target of findCandidates(playerJs)) {
      let fn = null;
      try {
        const deps = collectDependencies(playerJs, target.body);
        // eslint-disable-next-line no-new-func
        fn = new Function(`"use strict";\n${deps.join('\n')}\nreturn function(${target.arg}){${target.body}};`)();
      } catch {
        continue;
      }
      if (typeof fn !== 'function') continue;
      let probe;
      try { probe = fn('MV_PROBE_n_0'); } catch { continue; }
      if (!probe || typeof probe !== 'string' || probe === 'MV_PROBE_n_0') continue;
      return { fn, name: target.name, probe };
    }
    return null;
  }

  const cache = new Map(); // url -> solver

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.__mvSandbox !== 1) return;
    const reply = (payload) => {
      try { e.source.postMessage(Object.assign({ __mvSandboxRes: 1, reqId: d.reqId }, payload), '*'); } catch {}
    };
    try {
      if (d.op === 'build') {
        const solver = build(d.playerJs);
        if (!solver) { reply({ ok: false, error: 'solver_not_found' }); return; }
        cache.set(d.key || d.playerJsUrl || 'k', solver);
        reply({ ok: true, name: solver.name, probe: solver.probe });
        return;
      }
      if (d.op === 'solve') {
        const solver = cache.get(d.key || d.playerJsUrl || 'k');
        if (!solver) { reply({ ok: false, error: 'solver_missing' }); return; }
        const values = Array.isArray(d.values) ? d.values : [];
        const out = values.map((v) => {
          try { const r = solver.fn(v); return typeof r === 'string' && r ? r : null; } catch { return null; }
        });
        reply({ ok: true, values: out });
        return;
      }
      reply({ ok: false, error: 'unknown_op' });
    } catch (err) {
      reply({ ok: false, error: String((err && err.message) || err) });
    }
  });
})();
