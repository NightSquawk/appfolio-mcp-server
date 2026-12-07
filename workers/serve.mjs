import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { pipeline, Readable } from 'node:stream';
import { binaryUploadLimit, handleRequest } from './index.mjs';

function sendBinary(url, { method, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const request = https.request(url, { method, headers, signal }, response => {
      resolve({
        ok: response.statusCode >= 200 && response.statusCode < 300,
        status: response.statusCode,
        body: Readable.toWeb(response),
      });
    });
    request.once('error', reject);
    pipeline(Readable.from(body, { objectMode: false, highWaterMark: 64 * 1024 }),
      request, error => {
        if (error) reject(error);
      });
  });
}

// index.mjs and catalog.json come from appfolio-mcp-server/workers at deployment.
const { listen, port, sources, credentials } =
  JSON.parse(readFileSync('/run/secrets/appfolio.json', 'utf8'));
const maxBinaryUploadBytes = binaryUploadLimit(process.env.APPFOLIO_MAX_BINARY_UPLOAD_BYTES);
const allowed = new Set(sources);
const server = http.createServer(
  { maxHeaderSize: 16384, headersTimeout: 10000, requestTimeout: 30 * 60 * 1000 },
  async (req, res) => {
    if (!allowed.has(req.socket.remoteAddress)) {
      res.writeHead(403).end();
      return;
    }
    const isUpload = req.url === '/attachment-upload';
    const path = req.url === '/mcp' || isUpload ? req.url : '/invalid';
    const controller = new AbortController();
    const receiveTimeout = setTimeout(() => {
      if (!req.complete) req.destroy();
    }, isUpload ? 30 * 60 * 1000 : 30_000);
    res.once('close', () => {
      clearTimeout(receiveTimeout);
      if (!res.writableFinished) controller.abort();
    });
    try {
      const options = { method: req.method, headers: req.headers, signal: controller.signal };
      if (!isUpload && req.method !== 'GET' && req.method !== 'HEAD') {
        options.body = Readable.toWeb(req);
        options.duplex = 'half';
      }
      const response = await handleRequest(new Request(`http://localhost${path}`, options),
        credentials, fetch, {
          binaryUploads: true,
          binaryBody: isUpload ? req.iterator({ destroyOnReturn: false }) : undefined,
          binaryFetcher: sendBinary,
          maxBinaryUploadBytes,
        });
      if (isUpload && !response.ok) res.setHeader('Connection', 'close');
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  }
);
server.maxConnections = 32;
server.listen(port, listen);
