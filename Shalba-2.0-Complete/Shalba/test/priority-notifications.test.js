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

async function exercisePush(appRoot, t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shalba-push-test-'));
  const pushFile = path.join(dataDir, 'sent-push.jsonl');
  const port = await freePort();
  const preload = path.join(root, 'test', 'mock-web-push.js').replace(/\\/g, '/');
  const child = spawn(process.execPath, ['--require', preload, path.join(appRoot, 'server.js')], {
    cwd: appRoot,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      VAPID_PUBLIC_KEY: 'test-public-key',
      VAPID_PRIVATE_KEY: 'test-private-key',
      VAPID_SUBJECT: 'mailto:admin@example.test',
      SHALBA_TEST_PUSH_FILE: pushFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
    }
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Shalba exited before starting:\n${output}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      if (response.ok) break;
    } catch (error) {
      if (!['ECONNREFUSED', 'ECONNRESET'].includes(error.cause?.code)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  async function register(username) {
    const { response, data } = await api(port, '/api/register', {
      method: 'POST',
      body: {
        username, name: username, email: `${username}@example.test`,
        password: 'password123', adult: true,
      },
    });
    assert.equal(response.status, 200, JSON.stringify(data));
    return response.headers.get('set-cookie').split(';')[0];
  }
  const alice = await register('alice');
  const bob = await register('bob');
  const post = async (cookie, endpoint, body) => api(port, endpoint, { cookie, method: 'POST', body });

  assert.equal((await post(alice, '/api/friends/bob', { action: 'request' })).response.status, 200);
  assert.equal((await post(bob, '/api/friends/alice', { action: 'accept' })).response.status, 200);
  assert.equal((await post(alice, '/api/friends/bob', { action: 'important' })).response.status, 200);

  const state = await api(port, '/api/state', { cookie: alice });
  assert.equal(state.data.me.pushEnabled, true);
  assert.equal(state.data.friends.find((friend) => friend.username === 'bob').important, true);

  const invalidSubscription = await post(alice, '/api/push-subscription', {
    action: 'subscribe',
    subscription: { endpoint: 'https://127.0.0.1/private', keys: { p256dh: 'p', auth: 'a' } },
  });
  assert.equal(invalidSubscription.response.status, 400);

  const endpoint = 'https://fcm.googleapis.com/fcm/send/test-subscription';
  const subscribed = await post(alice, '/api/push-subscription', {
    action: 'subscribe',
    subscription: { endpoint, keys: { p256dh: 'test-p256dh', auth: 'test-auth' } },
  });
  assert.equal(subscribed.response.status, 200);

  const sent = await post(bob, '/api/messages/alice', { text: 'Priority hello' });
  assert.equal(sent.response.status, 200, JSON.stringify(sent.data));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const pushed = JSON.parse((await fs.readFile(pushFile, 'utf8')).trim());
  assert.equal(pushed.subscription.endpoint, endpoint);
  assert.match(pushed.payload.title, /★ bob/i);
  assert.equal(pushed.payload.body, 'Priority hello');
  assert.equal(pushed.payload.important, true);

  const unsubscribed = await post(alice, '/api/push-subscription', { action: 'unsubscribe', endpoint });
  assert.equal(unsubscribed.response.status, 200);
  await post(bob, '/api/messages/alice', { text: 'No push after unsubscribe' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await fs.readFile(pushFile, 'utf8')).trim().split('\n').length, 1);
}

test('important friends are prioritized and receive background push', { timeout: 60000 }, async (t) => {
  await t.test('root app', { timeout: 30000 }, (nested) => exercisePush(root, nested));
});
