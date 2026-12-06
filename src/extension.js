const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const { Backend } = require('./backend');
const { PhoneServer } = require('./http');
const { PairingStore } = require('./pairing');
const { installLauncher } = require('./launcher');
const { socketPath } = require('./wire');

let cleanup;

async function activate(context) {
  const backend = new Backend();
  const address = socketPath(process.pid);
  const local = net.createServer(socket => backend.attach(socket));
  const output = vscode.window.createOutputChannel('Codex Phone Relay');
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 30);
  status.command = 'codexPhone.pair';
  status.tooltip = 'Pair a phone with this Codex window';
  let phone;
  let starting;
  let pairing;

  function config() {
    return vscode.workspace.getConfiguration('codexPhone');
  }

  function updateStatus() {
    status.text = backend.ready ? '$(device-mobile) Codex Phone' : '$(device-mobile) Codex Phone · Waiting';
    if (phone) status.show();
    else status.hide();
  }

  function pairingStore() {
    pairing ??= new PairingStore(path.join(context.globalStorageUri.fsPath, 'pairing'));
    return pairing;
  }

  function workspaces() {
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
    if (folders.length) return folders.map(folder => ({ name: folder.name, path: folder.uri.fsPath }));
    return [{ name: 'Home folder', path: os.homedir() }];
  }

  async function start() {
    if (phone) return phone;
    if (starting) return starting;
    starting = (async () => {
      const settings = config();
      const server = new PhoneServer(backend, path.join(context.extensionPath, 'web'), {
        address: settings.get('bindAddress'), port: settings.get('port'),
        certificate: settings.get('tlsCertificate'), key: settings.get('tlsKey'),
        pairing: pairingStore(), workspaces, windowName: () => vscode.workspace.name || 'No folder',
        defaultAccess: () => config().get('defaultAccess'),
        attachmentDirectory: path.join(context.globalStorageUri.fsPath, 'attachments'),
        generatedDirectory: path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'generated_images'),
      });
      await server.start();
      phone = server;
      updateStatus();
      output.appendLine('Phone page listening at ' + phone.origin);
      return phone;
    })();
    try { return await starting; }
    finally { starting = null; }
  }

  function report(error) {
    const message = error.code === 'EADDRINUSE'
      ? 'Another window or service is using this port. To switch windows, run “Stop Hosting Here” in the current host, then “Pair Phone” in this window.'
      : error.message;
    output.appendLine(message);
    return vscode.window.showErrorMessage('Codex Phone Relay — ' + message);
  }

  function stop() {
    phone?.stop();
    phone = undefined;
    updateStatus();
  }

  function launchPath() {
    return path.join(context.globalStorageUri.fsPath, 'bin', 'codex-phone');
  }

  function prepare() {
    const official = vscode.extensions.getExtension('openai.chatgpt');
    if (!official) throw new Error('Install the official Codex extension first.');
    const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
    if (!arch) throw new Error('This CPU architecture is unsupported.');
    const nativeCli = path.join(official.extensionPath, 'bin', 'linux-' + arch, 'codex');
    return installLauncher(context.extensionPath, context.globalStorageUri.fsPath, nativeCli);
  }

  const task = action => async () => {
    try { await action(); }
    catch (error) { await report(error); }
  };

  context.subscriptions.push(output, status,
    vscode.commands.registerCommand('codexPhone.setup', task(async () => {
      if (vscode.env.remoteName) throw new Error('Use a local Linux VS Code window.');
      const codex = vscode.workspace.getConfiguration('chatgpt');
      const existing = codex.get('cliExecutable')?.trim();
      if (existing && existing !== launchPath()) throw new Error('Codex already uses a custom CLI executable. Clear that setting to use this relay.');
      const options = Object.values(os.networkInterfaces()).flat().map(ip => ip.address).filter(isAssigned);
      const choice = await vscode.window.showQuickPick([...new Set(options)], {
        title: 'Select the PC address your phone can reach', placeHolder: 'For phone access, select the Ethernet or Wi-Fi address',
      });
      if (!choice) return;
      const launcher = prepare();
      await config().update('bindAddress', choice, vscode.ConfigurationTarget.Global);
      await config().update('autoStart', true, vscode.ConfigurationTarget.Global);
      await codex.update('cliExecutable', launcher, vscode.ConfigurationTarget.Global);
      stop();
      await start();
      await vscode.window.showInformationMessage('Codex Phone Relay is configured. When your current Codex work finishes, reload the VS Code window once.');
    })),
    vscode.commands.registerCommand('codexPhone.pair', task(async () => {
      if (vscode.workspace.getConfiguration('chatgpt').get('cliExecutable') !== launchPath()) {
        throw new Error('Run “Codex Phone Relay: Set Up” first.');
      }
      const server = await start();
      const { code, url } = server.pairCode();
      const copy = {
        label: '$(copy) Copy pairing link',
        description: 'Includes your pairing code',
      };
      const rotate = { label: '$(refresh) Rotate pairing code', description: 'Sign out all paired browsers' };
      const action = await vscode.window.showQuickPick([
        { label: code, description: 'Pairing code', detail: 'Open ' + server.origin + ' on your phone and enter ' + code + '.' },
        copy, rotate,
      ], {
        title: 'Pair a phone',
        placeHolder: backend.ready ? 'Reused until you rotate it in VS Code' : 'Waiting for the Codex window',
        ignoreFocusOut: true,
        matchOnDescription: true,
      });
      if (action === copy) await vscode.env.clipboard.writeText(url);
      if (action === rotate) await vscode.commands.executeCommand('codexPhone.rotateCode');
    })),
    vscode.commands.registerCommand('codexPhone.rotateCode', task(async () => {
      const action = await vscode.window.showWarningMessage(
        'Rotate the pairing code? All paired browsers will need to sign in with the new code.',
        { modal: true }, 'Rotate Code',
      );
      if (action !== 'Rotate Code') return;
      const code = pairingStore().rotate();
      if (phone) {
        phone.broadcast('ping', null);
        await vscode.commands.executeCommand('codexPhone.pair');
      } else {
        await vscode.window.showInformationMessage('New Codex Phone Relay pairing code: ' + code.match(/.{4}/g).join('-'));
      }
    })),
    vscode.commands.registerCommand('codexPhone.stopHosting', task(async () => {
      if (starting) await starting;
      stop();
    })),
    vscode.commands.registerCommand('codexPhone.stop', task(async () => {
      if (starting) await starting;
      await config().update('autoStart', false, vscode.ConfigurationTarget.Global);
      pairingStore().signOutAll();
      stop();
    })),
    vscode.commands.registerCommand('codexPhone.unhook', task(async () => {
      const codex = vscode.workspace.getConfiguration('chatgpt');
      if (codex.inspect('cliExecutable')?.globalValue === launchPath()) {
        await codex.update('cliExecutable', undefined, vscode.ConfigurationTarget.Global);
      }
      await config().update('autoStart', false, vscode.ConfigurationTarget.Global);
      if (starting) await starting;
      pairingStore().signOutAll();
      stop();
      await vscode.window.showInformationMessage('The original Codex launcher will be used after the next window reload.');
    })),
  );
  backend.on('update', updateStatus);
  cleanup = () => {
    stop();
    backend.socket?.destroy();
    local.close();
    try { fs.unlinkSync(address); } catch {}
  };
  if (vscode.env.remoteName) return;
  // A process that exited abruptly can leave its PID-named socket behind.
  try {
    const stat = fs.lstatSync(address);
    if (stat.isSocket() && stat.uid === process.getuid()) fs.unlinkSync(address);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await new Promise((resolve, reject) => {
    local.once('error', reject);
    local.listen(address, () => {
      local.off('error', reject);
      resolve();
    });
  });
  if (vscode.workspace.getConfiguration('chatgpt').get('cliExecutable') === launchPath()) {
    try {
      prepare();
      if (config().get('autoStart')) await start();
    } catch (error) {
      output.appendLine(error.message);
    }
  }
}

function deactivate() {
  cleanup?.();
}

module.exports = { activate, deactivate };
