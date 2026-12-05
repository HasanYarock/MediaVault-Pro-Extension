/** v2.7 — background.js artık bir yükleyici; asıl kod src/bg/*.js içinde (yüklenme sırasıyla).
 * Kaynak metni okuyan testler hepsini birleşik metin olarak görür. */
import fs from 'node:fs';
import path from 'node:path';

export function readBackgroundSource(root) {
  const loader = fs.readFileSync(path.join(root, 'src/background.js'), 'utf8');
  const parts = [loader];
  const re = /'(bg\/[^']+\.js)'/g;
  let m;
  while ((m = re.exec(loader))) parts.push(fs.readFileSync(path.join(root, 'src', m[1]), 'utf8'));
  return parts.join('\n');
}
