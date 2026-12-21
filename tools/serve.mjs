/**
 * Zero-dependency static server for local development — `node tools/serve.mjs [port]`.
 *
 * Deliberately not `python3 -m http.server`: this has to behave like the nginx that serves it in
 * the container, or "works on my machine" stops meaning anything. So: correct MIME types for ES
 * modules (a wrong type makes the browser refuse to execute the file), `Cache-Control: no-store`
 * to match nginx.conf, and gzip for the big vendored three.js files.
 *
 * No npm packages, no build step — node's stdlib only, same rule as the app itself.
 */
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { gzip } from 'node:zlib';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = Number(process.argv[2] || process.env.PORT || 8765);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
};

const GZIP_EXT = new Set(['.js', '.mjs', '.css', '.svg', '.html', '.json']);

createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    res.end('ok\n');
    return;
  }

  /* Resolve inside ROOT only: `..` in a path must not escape the checkout. */
  const rel = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
  let file = join(ROOT, rel);
  if (!file.startsWith(ROOT.endsWith(sep) ? ROOT : ROOT + sep) && file !== ROOT) {
    res.writeHead(403).end('forbidden\n');
    return;
  }

  try {
    let info = await stat(file);
    if (info.isDirectory()) {
      file = join(file, 'index.html');
      info = await stat(file);
    }

    const headers = {
      'Content-Type': TYPES[extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Last-Modified': info.mtime.toUTCString(),
    };

    const acceptGzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    if (acceptGzip && GZIP_EXT.has(extname(file).toLowerCase()) && info.size > 512) {
      const body = await new Promise((resolve, reject) => {
        const chunks = [];
        createReadStream(file)
          .on('data', (c) => chunks.push(c))
          .on('error', reject)
          .on('end', () => {
            gzip(Buffer.concat(chunks), (err, out) => (err ? reject(err) : resolve(out)));
          });
      });
      res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip', 'Content-Length': body.length, Vary: 'Accept-Encoding' });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }

    res.writeHead(200, { ...headers, 'Content-Length': info.size });
    if (req.method === 'HEAD') return res.end();
    createReadStream(file).pipe(res);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end('not found\n');
  }
}).listen(PORT, () => {
  console.log(`MASH dev server: http://127.0.0.1:${PORT}/  (root ${ROOT})`);
});
