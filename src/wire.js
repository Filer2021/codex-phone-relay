const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Transform } = require('node:stream');
const { StringDecoder } = require('node:string_decoder');

function socketPath(pid) {
  const uid = process.getuid();
  const root = fs.existsSync('/run/user/' + uid) ? '/run/user/' + uid : os.tmpdir();
  const dir = path.join(root, 'codex-phone-' + uid);
  try { fs.mkdirSync(dir, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077)) {
    throw new Error('Codex Phone Relay needs an owner-only socket directory');
  }
  return path.join(dir, pid + '.sock');
}

class LineTap extends Transform {
  constructor(observe, forward = true) {
    super();
    this.observe = observe;
    this.forward = forward;
    this.decoder = new StringDecoder('utf8');
    this.partial = '';
  }

  _transform(chunk, _encoding, callback) {
    this.partial += this.decoder.write(chunk);
    const lines = this.partial.split('\n');
    this.partial = lines.pop();
    for (const line of lines) {
      const relay = this.observe(line);
      if (this.forward && relay !== false) this.push(line + '\n');
    }
    callback();
  }

  _flush(callback) {
    this.partial += this.decoder.end();
    if (this.partial && this.observe(this.partial) !== false && this.forward) this.push(this.partial);
    callback();
  }
}

function parse(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function send(socket, data) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  if (socket.writableLength > 8 * 1024 * 1024) {
    socket.destroy();
    return false;
  }
  socket.write(JSON.stringify(data) + '\n');
  return true;
}

function effectiveAccess(settings) {
  const native = settings?.activePermissionProfile?.id;
  if (typeof native === 'string') return native;
  switch ((settings?.sandboxPolicy ?? settings?.sandbox)?.type) {
    case 'readOnly': return ':read-only';
    case 'workspaceWrite': return ':workspace';
    case 'dangerFullAccess': return ':danger-full-access';
    default: return null;
  }
}

function promptKey(id) {
  return JSON.stringify(id);
}

const promptMethods = new Set([
  'item/tool/requestUserInput', 'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval', 'item/permissions/requestApproval',
  'mcpServer/elicitation/request',
]);

module.exports = { socketPath, LineTap, parse, send, promptKey, promptMethods, effectiveAccess };
