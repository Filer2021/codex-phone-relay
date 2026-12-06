const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { RelayError } = require('./backend');

const COOKIE_AGE = 400 * 24 * 60 * 60;
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{16}$/;
const TOKEN_PATTERN = /^[a-zA-Z0-9_-]{43}$/;
const MAX_SESSIONS = 16;

function randomToken() {
  return randomBytes(32).toString('base64url');
}

function hash(value) {
  return createHash('sha256').update(value).digest();
}

function writePrivate(filename, value, replace = false) {
  const temp = filename + '.' + randomUUID();
  fs.writeFileSync(temp, value, { flag: 'wx', mode: 0o600 });
  try {
    if (replace) fs.renameSync(temp, filename);
    else fs.linkSync(temp, filename);
  } finally {
    try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function readPrivate(filename) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
      throw new Error('Codex Phone Relay needs owner-only pairing files.');
    }
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function optionalRead(filename) {
  try { return readPrivate(filename); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function unlink(filename) {
  try { fs.unlinkSync(filename); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

class PairingStore {
  constructor(directory) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
      throw new Error('Codex Phone Relay needs an owner-only pairing directory.');
    }
    this.directory = directory;
    this.codeFile = path.join(directory, 'code');
    this.epochFile = path.join(directory, 'sessions-epoch');
  }

  saved(filename, create, pattern) {
    let value = optionalRead(filename);
    if (value === undefined) {
      try { writePrivate(filename, create()); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      value = readPrivate(filename);
    }
    if (!pattern.test(value)) throw new Error('Invalid Codex Phone Relay pairing data.');
    return value;
  }

  code() {
    return this.saved(this.codeFile, () => this.generateCode(), CODE_PATTERN);
  }

  generateCode() {
    return Array.from(randomBytes(16), byte => CODE_ALPHABET[byte & 31]).join('');
  }

  rotate() {
    writePrivate(this.codeFile, this.generateCode(), true);
    return this.code();
  }

  epoch() {
    return this.saved(this.epochFile, randomToken, TOKEN_PATTERN);
  }

  signOutAll() {
    writePrivate(this.epochFile, randomToken(), true);
  }

  sessionFile(session) {
    return TOKEN_PATTERN.test(session) ? path.join(this.directory, 'session-' + hash(session).toString('hex')) : null;
  }

  issue(input) {
    const code = this.code();
    const normalized = typeof input === 'string' && input.length <= 50 ? input.replace(/[\s-]/g, '').toUpperCase() : '';
    const fingerprint = hash(code);
    if (!CODE_PATTERN.test(normalized) || !timingSafeEqual(fingerprint, hash(normalized))) {
      throw new RelayError('Pairing code did not match.', 403);
    }

    const epoch = this.epoch();
    const now = Date.now();
    const records = [];
    for (const entry of fs.readdirSync(this.directory)) {
      if (!/^session-[a-f0-9]{64}$/.test(entry)) continue;
      const filename = path.join(this.directory, entry);
      const record = optionalRead(filename);
      const [savedFingerprint, savedEpoch, created] = (record ?? '').split(' ');
      if (savedFingerprint !== fingerprint.toString('hex') || savedEpoch !== epoch || +created + COOKIE_AGE * 1000 <= now) {
        unlink(filename);
      } else {
        records.push({ filename, created: +created });
      }
    }
    records.sort((a, b) => a.created - b.created);
    for (const record of records.slice(0, Math.max(0, records.length - MAX_SESSIONS + 1))) unlink(record.filename);
    const session = randomToken();
    writePrivate(this.sessionFile(session), [fingerprint.toString('hex'), epoch, now].join(' '));
    return session;
  }

  valid(session) {
    const filename = this.sessionFile(session);
    const record = filename && optionalRead(filename);
    if (!record) return false;
    const [fingerprint, epoch, created] = record.split(' ');
    return fingerprint === hash(this.code()).toString('hex') && epoch === this.epoch() && +created + COOKIE_AGE * 1000 > Date.now();
  }

  signOut(session) {
    const filename = this.sessionFile(session);
    if (filename) unlink(filename);
  }
}

module.exports = { PairingStore, COOKIE_AGE };
