const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { Backend } = require('../src/backend');
const { PhoneServer } = require('../src/http');
const { PairingStore } = require('../src/pairing');
const { socketPath } = require('../src/wire');
const { installLauncher } = require('../src/launcher');

const ROOT = path.resolve(__dirname, '..');
const THREAD_ID = '019abcde-1234-7654-8234-56789abcdef0';

async function unusedPort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function startRig() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-phone-test-'));
  const socket = socketPath(process.pid);
  const backend = new Backend();
  const listener = net.createServer(peer => backend.attach(peer)).listen(socket);
  await once(listener, 'listening');
  const port = await unusedPort();
  const generatedDirectory = path.join(root, 'generated');
  await fs.mkdir(generatedDirectory);
  async function startApp() {
    const server = new PhoneServer(backend, path.join(ROOT, 'web'), {
      address: '127.0.0.1', port, pairing: new PairingStore(path.join(root, 'pairing')),
      defaultAccess: () => ':workspace', windowName: () => 'Fixture window',
      attachmentDirectory: path.join(root, 'attachments'), generatedDirectory,
      workspaces: () => [{ name: 'Demo', path: '/projects/demo' }, { name: 'Another project', path: '/projects/other' }],
    });
    await server.start();
    return server;
  }
  let app = await startApp();
  const launcher = installLauncher(ROOT, root, path.join(__dirname, 'fake-codex'));
  const desktop = spawn(launcher, ['app-server']);
  const received = [];
  const lines = readline.createInterface({ input: desktop.stdout });
  lines.on('line', line => received.push(JSON.parse(line)));
  let sequence = 0;

  async function waitFor(check) {
    for (let index = 0; index < 100; index++) {
      const result = check();
      if (result) return result;
      await delay(20);
    }
    throw new Error('Desktop fixture timed out');
  }

  async function request(method, params) {
    const id = ++sequence;
    desktop.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    return waitFor(() => received.find(message => message.id === id && 'result' in message));
  }

  await request('initialize');
  await waitFor(() => backend.ready);
  return { get app() { return app; }, backend, received, request, waitFor, root, generatedDirectory,
    async restart() {
      app.stop();
      app = await startApp();
    },
    async close() {
      app.stop();
      desktop.kill();
      await once(desktop, 'close');
      await new Promise(resolve => listener.close(resolve));
      await fs.rm(root, { recursive: true });
    } };
}

module.exports = { startRig, THREAD_ID };
