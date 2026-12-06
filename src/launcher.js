const fs = require('node:fs');
const path = require('node:path');

function installLauncher(extensionPath, storagePath, nativeCli) {
  fs.accessSync(nativeCli, fs.constants.X_OK);
  const bin = path.join(storagePath, 'bin');
  const src = path.join(storagePath, 'src');
  for (const dir of [storagePath, bin, src]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const launcher = path.join(bin, 'codex-phone');
  // Rename complete files so another VS Code window can launch during an update.
  for (const [filename, content, mode] of [
    [path.join(src, 'wire.js'), fs.readFileSync(path.join(extensionPath, 'src', 'wire.js')), 0o600],
    [path.join(bin, 'launcher.json'), JSON.stringify({ nativeCli }) + '\n', 0o600],
    [launcher, fs.readFileSync(path.join(extensionPath, 'bin', 'codex-phone')), 0o700],
  ]) {
    const temp = filename + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, content, { mode, flag: 'wx' });
    try { fs.renameSync(temp, filename); }
    catch (error) { fs.unlinkSync(temp); throw error; }
  }
  return launcher;
}

module.exports = { installLauncher };
