const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { RelayError } = require('./backend');
const { COOKIE_AGE } = require('./pairing');
const { Attachments } = require('./attachments');

const PAIR_WINDOW_MS = 5 * 60 * 1000;
const MAX_PAIR_ATTEMPTS = 10;
const THREAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const COMMON_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

function isPrivate(address) {
  if (!net.isIPv4(address)) return false;
  const [first, second] = address.split('.').map(Number);
  return address === '127.0.0.1' || first === 10 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

function isAssigned(address) {
  return isPrivate(address) && Object.values(os.networkInterfaces()).flat().some(ip => ip.address === address);
}

async function jsonBody(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new RelayError('Send JSON to this endpoint.', 415);
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 192000) {
      req.resume();
      throw new RelayError('The request is too large.', 413);
    }
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new RelayError('The request was not valid JSON.');
  }
}

function json(res, status, data, headers = {}) {
  res.writeHead(status, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(data));
}

class PhoneServer {
  constructor(backend, root, config) {
    const { address, port, certificate, key } = config;
    if (!isAssigned(address)) throw new Error('Select a private IPv4 address assigned to this computer.');
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Select a port between 1024 and 65535.');
    if (Boolean(certificate) !== Boolean(key)) throw new Error('Set both the TLS certificate and key paths.');
    this.secure = Boolean(certificate);
    this.host = address + ':' + port;
    this.origin = (this.secure ? 'https://' : 'http://') + this.host;
    this.cookieName = this.secure ? '__Host-codex_phone' : 'codex_phone';
    this.backend = backend;
    this.pairing = config.pairing;
    this.failedPairs = new Map();
    this.workspaces = config.workspaces ?? (() => []);
    this.windowName = config.windowName ?? (() => null);
    this.defaultAccess = config.defaultAccess ?? (() => '');
    if (config.attachmentDirectory) this.attachments = new Attachments(config.attachmentDirectory, config.generatedDirectory);
    this.streams = new Map();
    this.assets = new Map([
      ['/', ['text/html; charset=utf-8', fs.readFileSync(path.join(root, 'index.html'))]],
      ['/style.css', ['text/css; charset=utf-8', fs.readFileSync(path.join(root, 'style.css'))]],
      ['/app.js', ['text/javascript; charset=utf-8', fs.readFileSync(path.join(root, 'app.js'))]],
    ]);
    const listener = (req, res) => this.handle(req, res);
    const opts = { requestTimeout: 120000, headersTimeout: 12000, maxHeaderSize: 8192 };
    this.server = this.secure
      ? https.createServer({ ...opts, cert: fs.readFileSync(certificate), key: fs.readFileSync(key) }, listener)
      : http.createServer(opts, listener);
    this.server.maxConnections = 48;
    this.server.keepAliveTimeout = 5000;
    this.config = config;
    this.update = event => this.broadcast('update', event);
  }

  async start() {
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.config.port, this.config.address, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    this.backend.on('update', this.update);
    this.heartbeat = setInterval(() => {
      this.broadcast('ping', null);
      this.attachments?.purgeExpired();
      for (const [address, failure] of this.failedPairs) {
        if (failure.until <= Date.now()) this.failedPairs.delete(address);
      }
    }, 15000);
  }

  stop() {
    clearInterval(this.heartbeat);
    this.backend.off('update', this.update);
    this.streams.clear();
    this.failedPairs.clear();
    this.server.close();
    this.server.closeAllConnections();
  }

  pairCode() {
    const code = this.pairing.code();
    return { code: code.match(/.{4}/g).join('-'), url: this.origin + '/#pair=' + code };
  }

  authenticatePair(value, address) {
    const now = Date.now();
    const previous = this.failedPairs.get(address);
    const attempts = previous && previous.until > now ? previous : { count: 0, until: now + PAIR_WINDOW_MS };
    if (attempts.count >= MAX_PAIR_ATTEMPTS) throw new RelayError('Too many pairing attempts. Try again in a few minutes.', 429);
    try {
      const session = this.pairing.issue(value);
      this.failedPairs.delete(address);
      return session;
    } catch (error) {
      if (error instanceof RelayError) {
        attempts.count += 1;
        this.failedPairs.set(address, attempts);
      }
      throw error;
    }
  }

  selectedWorkspace(cwd) {
    if (typeof cwd !== 'string' || !this.workspaces().some(folder => folder.path === cwd)) {
      throw new RelayError('Choose a folder from this VS Code window.');
    }
    return cwd;
  }

  cookie(value, maxAge) {
    return this.cookieName + '=' + value + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + maxAge +
      (this.secure ? '; Secure' : '');
  }

  sessionKey(req) {
    const cookie = (req.headers.cookie ?? '').split(';').map(value => value.trim())
      .find(value => value.startsWith(this.cookieName + '='));
    const session = cookie?.slice(this.cookieName.length + 1);
    return session && this.pairing.valid(session) ? session : null;
  }

  broadcast(event, data) {
    for (const [res, session] of this.streams) {
      if (res.writableLength > 65536 || (event === 'ping' && !this.pairing.valid(session))) {
        res.end();
        continue;
      }
      res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
    }
  }

  async handle(req, res) {
    try {
      if (req.headers.host !== this.host || typeof req.url !== 'string' || !req.url.startsWith('/') || req.url.startsWith('//')) {
        throw new RelayError('Open the address shown in VS Code.', 403);
      }
      const url = new URL(req.url, this.origin);
      if (url.origin !== this.origin) throw new RelayError('Open the address shown in VS Code.', 403);
      const route = url.pathname;
      const pageNavigation = route === '/' && req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate';
      if (req.headers['sec-fetch-site'] === 'cross-site' && !pageNavigation) {
        throw new RelayError('Open the address shown in VS Code.', 403);
      }
      if (req.method === 'GET' && this.assets.has(route)) {
        const [type, content] = this.assets.get(route);
        res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': type });
        return res.end(content);
      }
      if (req.method === 'POST' && req.headers.origin !== this.origin) {
        throw new RelayError('This action must come from the paired phone page.', 403);
      }
      const session = this.sessionKey(req);
      if (route === '/api/session' && req.method === 'GET') {
        return json(res, 200, {
          paired: Boolean(session), connected: this.backend.ready,
          ...(session ? { window: this.windowName() } : {}),
        });
      }
      if (route === '/api/pair' && req.method === 'POST') {
        const body = await jsonBody(req);
        const secret = this.authenticatePair(body.code, req.socket.remoteAddress);
        return json(res, 200, {}, { 'Set-Cookie': this.cookie(secret, COOKIE_AGE) });
      }
      if (!session) throw new RelayError('Pair this browser in VS Code.', 401);
      if (route === '/api/logout' && req.method === 'POST') {
        this.pairing.signOut(session);
        this.broadcast('ping', null);
        return json(res, 200, {}, { 'Set-Cookie': this.cookie('', 0) });
      }
      if (route === '/api/events' && req.method === 'GET') {
        if (this.streams.size >= 16) throw new RelayError('Too many open browser tabs.', 429);
        res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8',
          'X-Accel-Buffering': 'no' });
        res.write('event: update\ndata: {}\n\n');
        this.streams.set(res, session);
        res.on('close', () => this.streams.delete(res));
        return;
      }
      if (route === '/api/upload' && req.method === 'POST' && this.attachments) {
        return json(res, 201, await this.attachments.upload(req, url.searchParams.get('name'), session));
      }
      if (route === '/api/file' && req.method === 'GET' && this.attachments) {
        return await this.attachments.deliver(res, url.searchParams.get('asset'), session, url.searchParams.get('download') === '1');
      }
      if (route === '/api/chats' && req.method === 'GET') {
        const search = url.searchParams.get('search')?.slice(0, 180);
        return json(res, 200, await this.backend.list(url.searchParams.get('cursor'), search || undefined));
      }
      if (route === '/api/workspaces' && req.method === 'GET') {
        return json(res, 200, this.workspaces());
      }
      if (route === '/api/chats' && req.method === 'POST') {
        const body = await jsonBody(req);
        const cwd = this.selectedWorkspace(body.cwd);
        const inputFiles = this.attachments?.inputs(body.uploads, session);
        const created = await this.backend.create(cwd, { ...body, inputFiles, access: body.access ?? this.defaultAccess() });
        if (!created.error) this.attachments?.commit(body.uploads);
        return json(res, 200, created);
      }
      const threadId = url.searchParams.get('id');
      if (threadId && !THREAD_ID.test(threadId)) throw new RelayError('Chat not found.', 404);
      if (route === '/api/models' && req.method === 'GET') {
        const cwd = threadId ? undefined : this.selectedWorkspace(url.searchParams.get('cwd'));
        return json(res, 200, await this.backend.modelOptions(threadId, cwd));
      }
      if (route === '/api/access' && req.method === 'GET') {
        const cwd = threadId ? undefined : this.selectedWorkspace(url.searchParams.get('cwd'));
        return json(res, 200, await this.backend.accessChoices(threadId, cwd, this.defaultAccess()));
      }
      if (!threadId) throw new RelayError('Chat not found.', 404);
      if (route === '/api/chat' && req.method === 'GET') {
        const presentFiles = this.attachments && ((item, cwd) => this.attachments.forItem(item, cwd, session));
        return json(res, 200, await this.backend.chat(threadId, url.searchParams.get('cursor'), this.secure, presentFiles));
      }
      if (route === '/api/message' && req.method === 'POST') {
        const body = await jsonBody(req);
        const inputFiles = this.attachments?.inputs(body.uploads, session);
        await this.backend.message(threadId, { ...body, inputFiles });
        this.attachments?.commit(body.uploads);
        return json(res, 200, {});
      }
      if (route === '/api/access' && req.method === 'POST') {
        const { access } = await jsonBody(req);
        return json(res, 200, await this.backend.setAccess(threadId, access));
      }
      if (route === '/api/answer' && req.method === 'POST') {
        await this.backend.answer(threadId, await jsonBody(req), this.secure);
        return json(res, 200, {});
      }
      throw new RelayError('Page not found.', 404);
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.end();
      json(res, error instanceof RelayError ? error.status : 500, {
        error: error instanceof RelayError ? error.message : 'The relay could not complete that action.',
      });
    }
  }
}

module.exports = { PhoneServer, isAssigned };
