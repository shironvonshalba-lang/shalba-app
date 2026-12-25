'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');

async function freePort() {
  const socket = net.createServer();
  await new Promise((resolve, reject) => socket.listen(0, '127.0.0.1', resolve).once('error', reject));
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return port;
}

function startServer(port, dataDir, appRoot) {
  const child = spawn(process.execPath, [path.join(appRoot, 'server.js')], {
    cwd: appRoot,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  return { child, getOutput: () => output };
}

async function waitForServer(port, server) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null) throw new Error(`Shalba exited before starting:\n${server.getOutput()}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      if (response.ok) return;
    } catch (error) {
      if (!['ECONNREFUSED', 'ECONNRESET'].includes(error.cause?.code)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Shalba did not start:\n${server.getOutput()}`);
}

async function stopServer(server) {
  if (server.child.exitCode !== null) return;
  const exited = once(server.child, 'exit');
  server.child.kill();
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
}

async function api(port, endpoint, { cookie, method = 'GET', body } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body ? { 'Content-Type': 'application/json', 'X-Shalba': '1' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { response, data: await response.json().catch(() => ({})) };
}

test('view-once text and voice open only once', async (t) => {
  const appRoot = path.join(__dirname, '..');
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shalba-feature-test-'));
  const port = await freePort();
  let server = startServer(port, dataDir, appRoot);
  t.after(async () => {
    await stopServer(server);
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await waitForServer(port, server);

  const register = async (username) => {
    const { response, data } = await api(port, '/api/register', {
      method: 'POST',
      body: { username, name: username, email: `${username}@example.test`, password: 'password123', adult: true },
    });
    assert.equal(response.status, 200, JSON.stringify(data));
    return response.headers.get('set-cookie').split(';')[0];
  };

  const a = await register('alice'), b = await register('bob');
  const post = (cookie, url, body) => api(port, url, { cookie, method: 'POST', body });
  await post(a, '/api/friends/bob', { action: 'request' });
  await post(b, '/api/friends/alice', { action: 'accept' });
  const open = (id) => fetch(`http://127.0.0.1:${port}/api/message/${id}/open`, { method: 'POST', headers: { Cookie: b, 'X-Shalba': '1' } });
  const sent = (await post(a, '/api/messages/bob', { text: 'secret', viewOnce: true })).data;
  const id = (sent.message || sent).id;
  assert.ok(!JSON.stringify(sent).includes('secret'));
  assert.equal(await (await open(id)).text(), 'secret');
  assert.equal((await open(id)).status, 410);
  const up = await fetch(`http://127.0.0.1:${port}/api/upload?purpose=message&to=bob&name=v.webm&viewOnce=1`, { method: 'POST', headers: { Cookie: a, 'X-Shalba': '1', 'Content-Type': 'audio/webm' }, body: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]) });
  const voice = await up.json();
  assert.equal(up.status, 200, JSON.stringify(voice));
  const vid = voice.id || voice.message?.id || (await api(port, '/api/messages/alice', { cookie: b })).data.messages.filter((m) => m.viewOnce && !m.opened).at(-1)?.id;
  assert.equal((await open(vid)).status, 200);
  assert.equal((await open(vid)).status, 410);

  const c = await register('carol');
  await post(a, '/api/friends/carol', { action: 'request' });
  await post(c, '/api/friends/alice', { action: 'accept' });
  const made = await post(a, '/api/groups', { name: 'Trio', members: ['bob', 'carol'] });
  const gid = made.data.id || made.data.group?.id;
  assert.ok(gid, JSON.stringify(made.data));
  const g = (await post(a, `/api/groups/${gid}/messages`, { text: 'group secret', viewOnce: true })).data;
  const openAs = (cookie) => fetch(`http://127.0.0.1:${port}/api/message/${g.id || g.message.id}/open`, { method: 'POST', headers: { Cookie: cookie, 'X-Shalba': '1' } });
  assert.equal(await (await openAs(b)).text(), 'group secret');
  assert.equal((await openAs(b)).status, 410);
  assert.equal(await (await openAs(c)).text(), 'group secret');
  assert.equal((await openAs(c)).status, 410);
});
