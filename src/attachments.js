const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { createHash, randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { RelayError, UPLOAD_NOTE } = require('./backend');

const MAX_UPLOAD = 20 * 1024 * 1024;
const MAX_DOWNLOAD = 256 * 1024 * 1024;
const MAX_EMBEDDED = 8 * 1024 * 1024;
const MAX_FILES = 4;
const MAX_PENDING = 32;
const PENDING_MS = 60 * 60 * 1000;
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const DISPLAY_EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (/^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function safeName(value) {
  const name = String(value ?? '').split(/[\\/]/).at(-1).replace(/[\x00-\x1f\x7f]/g, '_').trim();
  if (!name || name === '.' || name === '..') return 'attachment';
  return Array.from(name).slice(0, 56).join('');
}

function contained(root, candidate) {
  if (!root) return null;
  const relative = path.relative(root, candidate);
  return relative && !relative.startsWith('../') && relative !== '..' && !path.isAbsolute(relative) ? relative : null;
}

function realPath(value) {
  try { return fs.realpathSync(value); } catch { return null; }
}

function sharedLocalPath(target, cwd) {
  if (typeof target !== 'string' || !target || target.length > 4000 || target.startsWith('//')) return null;
  try {
    if (target.startsWith('file://')) return fileURLToPath(target);
    if (target.startsWith('sandbox:/')) target = target.slice('sandbox:'.length);
    else if (/^[a-z][a-z\d+.-]*:/i.test(target)) return null;
    const decoded = decodeURIComponent(target);
    return path.isAbsolute(decoded) ? decoded : cwd ? path.resolve(cwd, decoded) : null;
  } catch { return null; }
}

function markdownPaths(text) {
  return [...text.matchAll(/\[[^\]\n]+\]\(\s*(?:<([^>\n]+)>|([^\s)]+))\s*(?:"[^"]*")?\)/g)]
    .slice(0, 12).map(match => match[1] ?? match[2]);
}

function fileNotes(text) {
  const marker = text.lastIndexOf(UPLOAD_NOTE);
  if (marker === -1) return [];
  return text.slice(marker + UPLOAD_NOTE.length).split('\n').slice(0, MAX_FILES).flatMap(line => {
    if (!line.startsWith('- ')) return [];
    try { const value = JSON.parse(line.slice(2)); return typeof value === 'string' ? [value] : []; }
    catch { return []; }
  });
}

function contentDisposition(inline, filename) {
  const name = encodeURIComponent(safeName(filename)).replace(/['()*]/g, char =>
    '%' + char.charCodeAt(0).toString(16).toUpperCase());
  return (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + name;
}

class Attachments {
  constructor(directory, generatedDirectory) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
      throw new Error('Codex Phone Relay needs an owner-only attachment directory.');
    }
    this.directory = fs.realpathSync(directory);
    this.generatedDirectory = generatedDirectory;
    this.staged = new Map();
    this.uploading = 0;
    this.downloads = new Map();
    this.downloadKeys = new Map();
    this.embeddedBytes = 0;
  }

  async upload(req, name, session) {
    if (req.headers['content-type'] !== 'application/octet-stream') throw new RelayError('Send a binary file.', 415);
    if (Number(req.headers['content-length']) > MAX_UPLOAD) throw new RelayError('Each attachment can be up to 20 MB.', 413);
    if (this.staged.size + this.uploading >= MAX_PENDING) throw new RelayError('Too many pending uploads.', 429);
    this.uploading++;
    const id = randomUUID();
    const label = safeName(name);
    const folder = path.join(this.directory, id);
    let file = path.join(folder, label);
    let size = 0;
    let header = Buffer.alloc(0);
    try {
      await fsp.mkdir(folder, { mode: 0o700 });
      const handle = await fsp.open(file, 'wx', 0o600);
      try {
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > MAX_UPLOAD) {
            req.resume();
            throw new RelayError('Each attachment can be up to 20 MB.', 413);
          }
          if (header.length < 12) header = Buffer.concat([header, chunk.subarray(0, 12 - header.length)]);
          await handle.writeFile(chunk);
        }
      } finally {
        await handle.close();
      }
      if (!size) throw new RelayError('This file is empty.');
      const type = imageType(header);
      const suffix = path.extname(file).toLowerCase();
      if (type && suffix !== '.' + DISPLAY_EXTENSIONS[type] && !(type === 'image/jpeg' && suffix === '.jpeg')) {
        const renamed = path.join(folder, label + '.' + DISPLAY_EXTENSIONS[type]);
        await fsp.rename(file, renamed);
        file = renamed;
      }
      this.staged.set(id, { path: file, image: Boolean(type), session, created: Date.now() });
      return { id };
    } catch (error) {
      await fsp.rm(folder, { recursive: true, force: true });
      throw error;
    } finally {
      this.uploading--;
    }
  }

  inputs(ids, session) {
    if (ids === undefined) return [];
    if (!Array.isArray(ids) || ids.length > MAX_FILES || new Set(ids).size !== ids.length) {
      throw new RelayError('Attach up to four files per message.');
    }
    return ids.map(id => {
      const record = typeof id === 'string' && ID.test(id) ? this.staged.get(id) : null;
      if (!record || record.session !== session) throw new RelayError('One or more attachments need to be uploaded again.');
      return { path: record.path, image: record.image };
    });
  }

  commit(ids) {
    for (const id of ids ?? []) this.staged.delete(id);
  }

  purgeExpired() {
    for (const [id, record] of this.staged) {
      if (record.created + PENDING_MS > Date.now()) continue;
      this.staged.delete(id);
      fsp.rm(path.join(this.directory, id), { recursive: true, force: true }).catch(() => {});
    }
  }

  roots(cwd) {
    const workspace = cwd ? realPath(cwd) : null;
    return [this.directory, realPath(this.generatedDirectory), realPath('/mnt/data'),
      workspace !== realPath(os.homedir()) && workspace !== '/' ? workspace : null].filter(Boolean);
  }

  localGrant(candidate, roots) {
    if (!candidate) return null;
    const actual = realPath(candidate) ?? realPath(candidate.replace(/:\d+(?::\d+)?$/, ''));
    if (!actual || !roots.some(root => {
      const relative = contained(root, actual);
      // Never traverse private dot directories or repository internals when sharing workspace files.
      return relative && (root === this.directory || !relative.split(path.sep).some(part => part.startsWith('.')));
    })) return null;
    // Use the real path at open time. Do not read a FIFO, device or directory.
    let fd;
    try {
      fd = fs.openSync(actual, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_DOWNLOAD || realPath('/proc/self/fd/' + fd) !== actual) return null;
      const prefix = Buffer.alloc(12);
      fs.readSync(fd, prefix, 0, 12, 0);
      const type = imageType(prefix);
      return { file: actual, roots, name: path.basename(actual), type };
    } catch { return null; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  grant(session, asset) {
    const key = session + ':' + (asset.file ?? 'image:' + asset.digest);
    let id = this.downloadKeys.get(key);
    if (!id) {
      id = randomUUID();
      this.downloadKeys.set(key, id);
      this.embeddedBytes += asset.data?.length ?? 0;
    } else {
      if (asset.data) asset = this.downloads.get(id).asset;
      this.downloads.delete(id);
    }
    this.downloads.set(id, { key, asset, session });
    while (this.downloads.size > 256 || this.embeddedBytes > 32 * 1024 * 1024) {
      const [oldId, entry] = this.downloads.entries().next().value;
      this.downloads.delete(oldId);
      this.downloadKeys.delete(entry.key);
      this.embeddedBytes -= entry.asset.data?.length ?? 0;
    }
    return { id, name: asset.name, image: Boolean(asset.type) };
  }

  embedded(value, name, session) {
    if (typeof value !== 'string' || value.length > Math.ceil(MAX_EMBEDDED / 3) * 4 + 32) return null;
    const payload = value.replace(/^data:image\/(?:png|jpeg|gif|webp);base64,/, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return null;
    const data = Buffer.from(payload, 'base64');
    const type = imageType(data);
    if (!type || data.length > MAX_EMBEDDED) return null;
    return this.grant(session, {
      name: name + '.' + DISPLAY_EXTENSIONS[type], data, type, digest: createHash('sha256').update(data).digest('hex'),
    });
  }

  forItem(item, cwd, session) {
    const core = item.content ?? item.input ?? [];
    const isUser = item.type === 'userMessage' || item.type === 'steeringUserMessage';
    let files = [];
    if (item.type === 'agentMessage') files = markdownPaths(item.text ?? '');
    else if (item.type === 'imageGeneration') files = [item.savedPath];
    else if (isUser && Array.isArray(core)) {
      files = core.flatMap(input => {
        if (input.type === 'localImage') return [input.path];
        if (input.type === 'text') return fileNotes(input.text);
        return [];
      });
    } else return [];
    const results = new Map();
    if (files.length) {
      const roots = this.roots(cwd);
      for (const file of files) {
        const location = item.type === 'agentMessage' ? sharedLocalPath(file, cwd)
          : typeof file === 'string' && path.isAbsolute(file) ? file : null;
        const grant = this.localGrant(location, roots);
        if (grant) {
          const result = this.grant(session, grant);
          results.set(result.id, result);
        }
      }
    }
    if (item.type === 'imageGeneration' && !results.size) {
      const result = this.embedded(item.result, 'generated-image', session);
      if (result) results.set(result.id, result);
    }
    if (isUser && Array.isArray(core)) {
      for (const input of core) {
        if (input.type !== 'image' || !input.url?.startsWith('data:image/')) continue;
        const result = this.embedded(input.url, 'attached-image', session);
        if (result) results.set(result.id, result);
      }
    }
    return [...results.values()];
  }

  async deliver(res, id, session, download) {
    const entry = this.downloads.get(id);
    if (!entry || entry.session !== session) throw new RelayError('Open the file from its chat again.', 404);
    const asset = entry.asset;
    let handle;
    try {
      let size = asset.data?.length;
      let type = asset.type;
      if (asset.file) {
        // Revalidate before opening so changed or moved paths do not inherit the grant.
        const checked = this.localGrant(asset.file, asset.roots);
        if (!checked || checked.file !== asset.file) throw new RelayError('This file is no longer available.', 404);
        handle = await fsp.open(checked.file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_DOWNLOAD || realPath('/proc/self/fd/' + handle.fd) !== checked.file) {
          throw new RelayError('This file is no longer available.', 404);
        }
        const prefix = Buffer.alloc(12);
        await handle.read(prefix, 0, 12, 0);
        type = imageType(prefix);
        size = stat.size;
      }
      const inline = !download && Boolean(type);
      res.writeHead(200, {
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'",
        'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Length': size,
        'Content-Type': inline ? type : 'application/octet-stream',
        'Content-Disposition': contentDisposition(inline, asset.name),
      });
      if (asset.data) res.end(asset.data);
      else if (size) await pipeline(handle.createReadStream({ autoClose: false, start: 0, end: size - 1 }), res);
      else res.end();
    } finally {
      if (handle) await handle.close();
    }
  }
}

module.exports = { Attachments, UPLOAD_NOTE };
