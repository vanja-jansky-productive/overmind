// HTTP server: /api/* goes to the API handler (lib/api.mjs), everything else is served
// as static files from `uiDir` (web/ui/dist, or config.web.ui).
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

import { HttpError, contentTypeFor, resolveStaticPath, sendJson } from './http.mjs';
import { BackendError } from './backends.mjs';

const PLACEHOLDER_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>overmind-web</title>
<style>body{font:16px -apple-system,system-ui,sans-serif;background:#111;color:#eee;
display:grid;place-items:center;height:100vh;margin:0}</style>
</head><body><p>overmind-web: the web UI is not built — run <code>overmind web build</code> (API is at /api/)</p></body></html>
`;

/** Does an If-None-Match header (possibly a list, possibly `*`) match `etag`? Weak comparison. */
export function etagMatches(header, etag) {
  if (typeof header !== 'string' || !header) return false;
  const strip = (t) => t.trim().replace(/^W\//, '');
  const want = strip(etag);
  return header.split(',').some((t) => t.trim() === '*' || strip(t) === want);
}

const IMMUTABLE = 'public, max-age=31536000, immutable';

/**
 * Cache policy for a static request path. Build tools emit content-hashed file names
 * under /assets/ (Vite: `index-R-dVrV7d.js`): a new build means a new name, so those can
 * be cached for good. Everything else (index.html, manifest, icons) is `no-cache`: always revalidated, cheap with the ETag → 304.
 */
export function cacheControlFor(urlPath) {
  return /^\/assets\/(?:[^/]+\/)*[^/]+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/.test(urlPath) ? IMMUTABLE : 'no-cache';
}

const COMPRESSIBLE = /^(?:text\/|application\/(?:json|manifest\+json|xml)|image\/svg\+xml)/;
/** Smaller files are not worth a compressed copy; bigger ones are streamed as they are. */
export const MIN_COMPRESS_BYTES = 1024;
export const MAX_COMPRESS_BYTES = 16 * 1024 * 1024;
const COMPRESSED_CACHE_MAX = 32;
const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);
const ENCODERS = {
  // Quality 9, not 11: the UI bundle compresses in ~30 ms instead of ~1.3 s, ~8% bigger.
  br: (buf) => brotli(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } }),
  gzip: (buf) => gzip(buf, { level: 9 }),
};

/** The encoding to send for an Accept-Encoding header: br, then gzip, else null (identity). q=0 refuses. */
export function pickEncoding(header) {
  if (typeof header !== 'string' || !header) return null;
  const q = new Map();
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!name) continue;
    const qp = params.map((x) => x.trim()).find((x) => x.startsWith('q='));
    const v = qp ? Number(qp.slice(2)) : 1;
    q.set(name, Number.isFinite(v) ? v : 0);
  }
  const ok = (name) => (q.has(name) ? q.get(name) > 0 : q.has('*') && q.get('*') > 0);
  if (ok('br')) return 'br';
  if (ok('gzip')) return 'gzip';
  return null;
}

/** An API result that is a body stream (`files/raw`): headers first, then pipe; a client that goes away stops the read. */
function pipeResult(res, { status, headers = {}, stream }, logError, context) {
  return new Promise((resolve) => {
    res.writeHead(status, headers);
    const finish = () => {
      stream.destroy?.();
      resolve();
    };
    stream.on('error', (err) => {
      logError(err, context);
      res.destroy();
      finish();
    });
    res.on('close', finish);
    stream.pipe(res);
  });
}

export function createHttpServer({ handleApi, uiDir, log = () => {}, logError = () => {} }) {
  // Compressed static files, by file + validator + encoding: each built once per build.
  const compressed = new Map();
  function compressFile(file, key, encoding) {
    let p = compressed.get(key);
    if (!p) {
      p = fsp.readFile(file).then((buf) => ENCODERS[encoding](buf));
      p.catch(() => compressed.delete(key));
      compressed.set(key, p);
      if (compressed.size > COMPRESSED_CACHE_MAX) compressed.delete(compressed.keys().next().value);
    }
    return p;
  }

  async function serveStatic(req, res, url) {
    if (!uiDir) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    const resolved = resolveStaticPath(uiDir, url.pathname);
    if (!resolved.ok) {
      sendJson(res, resolved.status, { error: resolved.error });
      return;
    }

    let file = resolved.file;
    let stat = await fsp.stat(file).catch(() => null);
    if (stat?.isDirectory()) {
      file = path.join(file, 'index.html');
      stat = await fsp.stat(file).catch(() => null);
    }

    if (!stat?.isFile()) {
      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-cache',
          'content-length': Buffer.byteLength(PLACEHOLDER_HTML),
        });
        res.end(PLACEHOLDER_HTML);
        return;
      }
      sendJson(res, 404, { error: 'not found' });
      return;
    }

    const contentType = contentTypeFor(file);
    const encoding =
      COMPRESSIBLE.test(contentType) && stat.size >= MIN_COMPRESS_BYTES && stat.size <= MAX_COMPRESS_BYTES
        ? pickEncoding(req.headers['accept-encoding'])
        : null;
    // Weak validator from size + mtime (+ encoding: each representation has its own): a reload
    // revalidates (no-cache) and gets a 304.
    const base = `${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}`;
    const etag = `W/"${base}${encoding ? `-${encoding}` : ''}"`;
    const cacheControl = cacheControlFor(url.pathname);
    const vary = COMPRESSIBLE.test(contentType) ? { vary: 'accept-encoding' } : {};
    if (etagMatches(req.headers['if-none-match'], etag)) {
      res.writeHead(304, { etag, 'cache-control': cacheControl, ...vary });
      res.end();
      return;
    }
    if (encoding) {
      const body = await compressFile(file, `${file}\0${base}\0${encoding}`, encoding);
      res.writeHead(200, {
        'content-type': contentType,
        'content-encoding': encoding,
        'cache-control': cacheControl,
        etag,
        ...vary,
        'content-length': body.length,
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    res.writeHead(200, {
      'content-type': contentType,
      'cache-control': cacheControl,
      etag,
      ...vary,
      'content-length': stat.size,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    await new Promise((resolve) => {
      const stream = fs.createReadStream(file);
      stream.on('error', (err) => {
        logError(err, `static ${file}`);
        res.destroy();
        resolve();
      });
      stream.on('close', resolve);
      stream.pipe(res);
    });
  }

  const server = http.createServer((req, res) => {
    const startedAt = process.hrtime.bigint();
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    } catch {
      url = null;
    }

    const finish = (status) => {
      const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
      log(`${req.method} ${req.url} ${status} ${ms.toFixed(1)}ms`);
    };
    res.on('finish', () => finish(res.statusCode));
    res.on('close', () => {
      if (!res.writableEnded) finish(res.statusCode || 499);
    });

    (async () => {
      if (!url) {
        sendJson(res, 400, { error: 'bad request url' });
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        const result = await handleApi(req, url);
        // `take`: the route holds the response itself (GET /api/events).
        if (result?.take) result.take(res);
        else if (result?.stream) await pipeResult(res, result, logError, `${req.method} ${req.url}`);
        else if (result) sendJson(res, result.status, result.body);
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }
      await serveStatic(req, res, url);
    })().catch((err) => {
      const status = err instanceof HttpError || err instanceof BackendError ? err.status : 500;
      if (status >= 500) logError(err, `${req.method} ${req.url}`);
      if (!res.headersSent) sendJson(res, status, { error: err?.message ?? 'internal error' });
      else res.destroy();
    });
  });

  server.headersTimeout = 30000;
  // Whole-request budget: generous enough for a large upload over a slow link (uploads are
  // capped by web.uploads.maxMB); headersTimeout still cuts off stalled clients early.
  server.requestTimeout = 15 * 60 * 1000;
  return server;
}
