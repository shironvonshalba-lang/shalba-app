'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', (error) => error ? reject(error) : resolve()));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

test('chat favourites, archive and manual unread persist in account state', async (t) => {
  const port = await unusedPort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shalba-chat-settings-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(port) },
    stdio: 'ignore',
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Server exited with ${child.exitCode}`);
    try {
      const response = await fetch(`${base}/api/ping`);
      ready = response.ok;
      if (ready) break;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, 'server should start');

  const request = async (url, { cookie, method = 'GET', body } = {}) => {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: {
        'X-Shalba': '1',
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json();
    assert.equal(response.ok, true, data.error || `${method} ${url} failed`);
    return { data, cookie: response.headers.get('set-cookie')?.split(';', 1)[0] };
  };
  const register = async (username) => {
    const result = await request('/api/register', {
      method: 'POST',
      body: { username, name: username, password: 'correct horse battery', adult: true },
    });
    return result.cookie;
  };

  const alice = await register('alice');
  const bob = await register('bobby');
  await request('/api/friends/bobby', { cookie: alice, method: 'POST', body: { action: 'request' } });
  await request('/api/friends/alice', { cookie: bob, method: 'POST', body: { action: 'request' } });
  const settingsUrl = '/api/chat-settings/direct/bobby';
  for (const action of ['favorite', 'archive', 'unread']) {
    await request(settingsUrl, { cookie: alice, method: 'POST', body: { action, value: true } });
  }

  let state = await request('/api/state', { cookie: alice });
  let chat = state.data.friends.find((friend) => friend.username === 'bobby');
  assert.equal(chat.chat.favorite, true);
  assert.equal(chat.chat.archived, true);
  assert.equal(chat.chat.unread, true);
  assert.equal(chat.unread, 1, 'a manually unread chat should appear in the unread filter');

  await request('/api/read/bobby', { cookie: alice, method: 'POST', body: {} });
  state = await request('/api/state', { cookie: alice });
  chat = state.data.friends.find((friend) => friend.username === 'bobby');
  assert.equal(chat.chat.favorite, true, 'reading a chat should not clear its favourite or archive');
  assert.equal(chat.chat.archived, true);
  assert.equal(chat.chat.unread, false);
  assert.equal(chat.unread, 0);
});
