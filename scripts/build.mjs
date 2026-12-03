// Copies third-party browser libraries out of node_modules into public/vendor so the
// site serves them itself (no CDN needed). Runs on every Netlify build: `npm run build`.
import { cpSync, mkdirSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const nm = (...p) => join(root, 'node_modules', ...p);
const out = (...p) => join(root, 'public', 'vendor', ...p);

const version = (pkg) => JSON.parse(readFileSync(nm(pkg, 'package.json'), 'utf8')).version;

rmSync(out(), { recursive: true, force: true });
mkdirSync(out('pdfjs'), { recursive: true });

const copies = [
  [nm('pdfjs-dist', 'build', 'pdf.min.mjs'), out('pdfjs', 'pdf.min.mjs')],
  [nm('pdfjs-dist', 'build', 'pdf.worker.min.mjs'), out('pdfjs', 'pdf.worker.min.mjs')],
  [nm('pdfjs-dist', 'wasm'), out('pdfjs', 'wasm')],
  [nm('pdfjs-dist', 'cmaps'), out('pdfjs', 'cmaps')],
  [nm('pdfjs-dist', 'standard_fonts'), out('pdfjs', 'standard_fonts')],
  [nm('pdfjs-dist', 'iccs'), out('pdfjs', 'iccs')],
  [nm('marked', 'lib', 'marked.esm.js'), out('marked.esm.js')],
  [nm('dompurify', 'dist', 'purify.es.mjs'), out('purify.es.mjs')],
];

for (const [from, to] of copies) {
  if (!existsSync(from)) {
    console.error(`build: missing ${from}. Did "npm install" finish?`);
    process.exit(1);
  }
  cpSync(from, to, { recursive: true });
}

writeFileSync(
  out('VERSIONS.json'),
  JSON.stringify(
    { 'pdfjs-dist': version('pdfjs-dist'), marked: version('marked'), dompurify: version('dompurify') },
    null,
    2,
  ),
);

console.log('build: vendor files copied to public/vendor');
