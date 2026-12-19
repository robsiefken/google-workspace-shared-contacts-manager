import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { ROOT, loadVars, parsePort, resolveDatabasePath } from './config';
import worker from './index';
import { migrateDatabase, openLocalDatabase } from './sqlite';
import type { AssetFetcher, Env } from './types';

const PUBLIC_DIR = join(ROOT, 'public');
const MIGRATIONS_DIR = join(ROOT, 'migrations');

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function createAssetsFetcher(): AssetFetcher {
  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      let pathname: string;
      try {
        pathname = decodeURIComponent(url.pathname);
      } catch {
        return new Response('Bad request.', { status: 400 });
      }
      if (pathname === '/') pathname = '/index.html';

      let filePath = resolve(PUBLIC_DIR, `.${pathname}`);
      if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + sep)) {
        return new Response('Not found.', { status: 404 });
      }
      if (!existsSync(filePath) || !statSync(filePath).isFile()) {
        // No file extension means a page route; serve the single-page app.
        if (extname(pathname)) return new Response('Not found.', { status: 404 });
        filePath = join(PUBLIC_DIR, 'index.html');
      }
      const data = readFileSync(filePath);
      return new Response(request.method === 'HEAD' ? null : data, {
        status: 200,
        headers: {
          'Content-Type': CONTENT_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream',
          'Content-Length': String(data.byteLength),
        },
      });
    },
  };
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function toWebRequest(request: IncomingMessage, origin: string): Promise<Request> {
  const method = (request.method || 'GET').toUpperCase();
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  }
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    const raw = await readBody(request);
    body = new Uint8Array(raw.byteLength);
    body.set(raw);
  }
  return new Request(`${origin}${request.url || '/'}`, { method, headers, body });
}

async function sendWebResponse(response: Response, target: ServerResponse): Promise<void> {
  target.statusCode = response.status;
  if (response.statusText) target.statusMessage = response.statusText;
  const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') return;
    target.setHeader(key, value);
  });
  if (cookies.length > 0) target.setHeader('Set-Cookie', cookies);
  else {
    const cookie = response.headers.get('set-cookie');
    if (cookie) target.setHeader('Set-Cookie', cookie);
  }
  target.end(Buffer.from(await response.arrayBuffer()));
}

const vars = loadVars();
const dbPath = resolveDatabasePath(vars);
const database = openLocalDatabase(dbPath);
const applied = migrateDatabase(database, MIGRATIONS_DIR);
const host = '127.0.0.1';
const port = parsePort(vars.APP_PORT);
const env = {
  ...vars,
  DB: database,
  ASSETS: createAssetsFetcher(),
} as unknown as Env;

console.log(`SQLite database: ${dbPath}`);
if (applied.length > 0) console.log(`Applied migrations: ${applied.join(', ')}`);

const server = createServer(async (request, response) => {
  try {
    const origin = `http://${request.headers.host || `${host}:${port}`}`;
    const url = new URL(request.url || '/', origin);
    if (url.pathname === '/__scheduled' && (request.method === 'GET' || request.method === 'POST')) {
      await worker.scheduled(env);
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    const webRequest = await toWebRequest(request, origin);
    const webResponse = await worker.fetch(webRequest, env);
    await sendWebResponse(webResponse, response);
  } catch (error) {
    console.error('Local server request error:', error instanceof Error ? error.message : error);
    if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Something went wrong on the server.');
  }
});

server.listen(port, host, () => {
  console.log(`Local app: http://${host}:${port}`);
});

const timer = setInterval(() => {
  void worker.scheduled(env);
}, 15 * 60 * 1000);

function shutdown(): void {
  clearInterval(timer);
  server.close();
  database.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
