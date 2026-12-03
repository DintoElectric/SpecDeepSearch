// Local development server:  npm run dev   ->  http://localhost:8888
// Serves public/ and runs the same API function Netlify runs, storing data in ./.data
// (plain files) instead of Netlify Blobs. Reads .env if present.
import http from 'node:http';
import { existsSync, readFileSync, statSync, createReadStream } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadDotEnv() {
  const file = join(root, '.env');
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    if (process.env[m[1]] === undefined && m[2] !== '') process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

// Reuse the security headers declared in netlify.toml so local testing matches production.
function siteHeaders() {
  const toml = readFileSync(join(root, 'netlify.toml'), 'utf8');
  const block = toml.split('[[headers]]').find((b) => /for\s*=\s*"\/\*"/.test(b)) || '';
  const out = {};
  for (const m of block.matchAll(/^\s*([A-Za-z-]+)\s*=\s*"(.*)"\s*$/gm)) if (m[1] !== 'for') out[m[1]] = m[2];
  return out;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8',
};

export async function startDevServer({ port = Number(process.env.PORT) || 8888, quiet = false } = {}) {
  loadDotEnv();
  process.env.LOCAL_DATA_DIR ||= join(root, '.data');
  if (!process.env.SESSION_SECRET) {
    process.env.SESSION_SECRET = 'dev-only-secret-change-me-0123456789';
    if (!quiet) console.log('dev: SESSION_SECRET not set, using an insecure development value.');
  }
  if (!process.env.ADMIN_USERNAME || !process.env.ADMIN_PASSWORD) {
    process.env.ADMIN_USERNAME = 'admin';
    process.env.ADMIN_PASSWORD = 'admin-dev-pw';
    if (!quiet) console.log('dev: ADMIN_USERNAME/ADMIN_PASSWORD not set. Sign in with admin / admin-dev-pw');
  }
  if (!existsSync(join(root, 'public', 'vendor', 'pdfjs', 'pdf.min.mjs'))) {
    spawnSync(process.execPath, [join(root, 'scripts', 'build.mjs')], { stdio: 'inherit' });
  }

  const { default: api } = await import(pathToFileURL(join(root, 'netlify', 'functions', 'api.mjs')).href);
  const baseHeaders = siteHeaders();
  const publicDir = join(root, 'public');

  const server = http.createServer(async (nreq, nres) => {
    try {
      const url = new URL(nreq.url, `http://${nreq.headers.host}`);
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        const chunks = [];
        for await (const c of nreq) chunks.push(c);
        const body = Buffer.concat(chunks);
        const req = new Request(url, {
          method: nreq.method,
          headers: nreq.headers,
          body: ['GET', 'HEAD'].includes(nreq.method) || !body.length ? undefined : body,
        });
        const res = await api(req, {});
        nres.writeHead(res.status, { ...baseHeaders, ...Object.fromEntries(res.headers) });
        nres.end(Buffer.from(await res.arrayBuffer()));
        return;
      }

      let rel = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '');
      if (rel.startsWith('..')) throw new Error('bad path');
      let file = join(publicDir, rel);
      if (!existsSync(file) || statSync(file).isDirectory()) file = join(publicDir, rel, 'index.html');
      if (!existsSync(file)) file = join(publicDir, 'index.html');
      nres.writeHead(200, { ...baseHeaders, 'content-type': MIME[extname(file)] || 'application/octet-stream' });
      createReadStream(file).pipe(nres);
    } catch (e) {
      console.error(e);
      nres.writeHead(500);
      nres.end('Server error');
    }
  });

  await new Promise((r) => server.listen(port, r));
  if (!quiet) console.log(`Spec Deep Search dev server: http://localhost:${server.address().port}`);
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) startDevServer();
