// server.js (CommonJS)
const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');
const net = require('net');
const { spawn } = require('child_process');

// ----- Config -----
const HOST = '127.0.0.1';
const START_PORT = 3000;
const MAX_PORT_TRIES = 1000;
const SPA_FALLBACK = true; // serve index.html for non-file routes

// Where are the static files?
// - In dev:    __dirname + '/public'
// - In exe:    also __dirname + '/public' (pkg snapshot), OR external ./public next to exe
const snapshotPublic = path.join(__dirname, 'public');
const externalPublic = path.join(path.dirname(process.execPath), 'public');
const ROOT_DIR = fs.existsSync(externalPublic) ? externalPublic : snapshotPublic;

// MIME map (minimal but comprehensive)
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm':  'text/html; charset=utf-8',
  '.js':   'text/javascript; charset=utf-8',
  '.mjs':  'text/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map':  'application/json; charset=utf-8',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif':  'image/gif',
  '.webp': 'image/webp',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
  '.wav':  'audio/wav',
  '.mp3':  'audio/mpeg',
  '.mp4':  'video/mp4',
  '.wasm': 'application/wasm',
  '.pdf':  'application/pdf',
  '.txt':  'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2':'font/woff2',
  '.ttf':  'font/ttf',
  '.otf':  'font/otf'
};

// Pick a port that’s free
function getAvailablePort(startPort, tries = MAX_PORT_TRIES) {
  return new Promise((resolve, reject) => {
    let port = startPort;
    const test = () => {
      if (tries-- <= 0) return reject(new Error('No free port found'));
      const srv = net.createServer().once('error', () => {
        port++; test();
      }).once('listening', () => {
        srv.close(() => resolve(port));
      }).listen(port, HOST);
    };
    test();
  });
}

// Open default browser cross-platform
function openBrowser(targetUrl) {
  const platform = process.platform;
  if (platform === 'win32') {
    // 'start' needs to run via cmd; empty title "" is required when URL has & or spaces
    spawn('cmd', ['/c', 'start', '', targetUrl], { stdio: 'ignore', detached: true });
  } else if (platform === 'darwin') {
    spawn('open', [targetUrl], { stdio: 'ignore', detached: true });
  } else {
    spawn('xdg-open', [targetUrl], { stdio: 'ignore', detached: true });
  }
}

// Strong-ish ETag from size+mtime
function makeETag(stat) {
  const h = crypto.createHash('md5');
  h.update(String(stat.size));
  h.update('|');
  h.update(String(stat.mtimeMs));
  return `"${h.digest('hex')}"`;
}

// Serve a file (supports HEAD)
function serveFile(req, res, filePath, stat) {
  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';

  // Conditional caching
  const etag = makeETag(stat);
  const lastModified = stat.mtime.toUTCString();
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', lastModified);

  // HTML should not be cached aggressively (helps dev + SPA)
  if (ext === '.html' || ext === '.htm') {
    res.setHeader('Cache-Control', 'no-cache');
  } else {
    // Modest default cache for assets
    res.setHeader('Cache-Control', 'public, max-age=86400');
  }
  res.setHeader('Content-Type', type);

  // 304?
  const inm = req.headers['if-none-match'];
  const ims = req.headers['if-modified-since'];
  if ((inm && inm === etag) || (ims && new Date(ims).getTime() >= stat.mtime.getTime())) {
    res.statusCode = 304;
    return res.end();
  }

  // HEAD?
  if (req.method === 'HEAD') {
    res.statusCode = 200;
    return res.end();
  }

  // Stream file
  res.statusCode = 200;
  fs.createReadStream(filePath).pipe(res);
}

// Resolve a path safely under ROOT_DIR
function resolveSafePath(rootDir, reqPathname) {
  const decoded = decodeURIComponent(reqPathname);
  let pathname = decoded.split('?')[0];
  if (pathname === '/' || pathname === '') pathname = '/index.html';

  // Normalize to prevent traversal
  const resolved = path.normalize(path.join(rootDir, pathname));
  if (!resolved.startsWith(rootDir)) return null; // blocked
  return resolved;
}

function createServer(port) {
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Allow': 'GET, HEAD' });
        return res.end('Method Not Allowed');
      }

      const parsed = url.parse(req.url);
      let requested = resolveSafePath(ROOT_DIR, parsed.pathname || '/');
      if (!requested) {
        res.writeHead(400);
        return res.end('Bad Request');
      }

      // If path is a directory, try index.html
      if (fs.existsSync(requested) && fs.statSync(requested).isDirectory()) {
        requested = path.join(requested, 'index.html');
      }

      // If file exists, serve it
      if (fs.existsSync(requested) && fs.statSync(requested).isFile()) {
        return serveFile(req, res, requested, fs.statSync(requested));
      }

      // SPA fallback for routes like /dashboard
      if (SPA_FALLBACK && !path.extname(requested)) {
        const indexPath = path.join(ROOT_DIR, 'index.html');
        if (fs.existsSync(indexPath)) {
          return serveFile(req, res, indexPath, fs.statSync(indexPath));
        }
      }

      // 404
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
    } catch (err) {
      console.error(err);
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('500 Internal Server Error');
    }
  });

  server.on('clientError', (err, socket) => {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  server.listen(port, HOST, () => {
    const url = `http://${HOST}:${port}`;
    console.log(`Serving ${ROOT_DIR}`);
    console.log(`Server running at ${url}`);
    openBrowser(url);
  });

  // Graceful shutdown
  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// Boot
(async () => {
  try {
    const port = await getAvailablePort(START_PORT);
    createServer(port);
  } catch (e) {
    console.error('Failed to start server:', e);
    process.exit(1);
  }
})();
