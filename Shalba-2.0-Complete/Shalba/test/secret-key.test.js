'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

test('secret key resets the password once, and Discover matches people', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shalba-key-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir }, stdio: 'ignore',
  });
  t.after(async () => { child.kill(); await fs.rm(dataDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try { await fetch(base); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  const call = async (url, body, cookie, method = body ? 'POST' : 'GET') => {
    const res = await fetch(base + url, {
      method, headers: { 'X-Shalba': '1', ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] };
  };
  const join = (username) => call('/api/register', { username, password: 'password123', adult: true });
  const amy = await join('amy');
  const ben = await join('ben');
  assert.match(amy.data.secretKey, /^SHLB(-[A-Z2-9]{4}){4}$/);
  assert.ok(!(await fs.readFile(path.join(dataDir, 'db.json'), 'utf8').catch(() => '')).includes(amy.data.secretKey));

  // Nobody is visible until both switch Discover on.
  assert.deepEqual((await call('/api/discover', null, amy.cookie)).data.people, []);
  for (const who of [amy, ben]) await call('/api/me', { discoverable: true }, who.cookie, 'PATCH');
  assert.equal((await call('/api/discover', null, amy.cookie)).data.people[0].username, 'ben');
  assert.equal((await call('/api/discover/ben', { like: true }, amy.cookie)).data.match, false);
  assert.equal((await call('/api/discover/amy', { like: true }, ben.cookie)).data.match, true);

  const sent = await call('/api/messages/ben', { text: 'timed', disappearAfter: 3600 }, amy.cookie);
  assert.ok(Math.abs(sent.data.expiresAt - Date.now() - 3600000) < 5000);
  const timer = `/api/message/${sent.data.id}/timer`;
  assert.equal((await call(timer, { seconds: 60 }, ben.cookie)).status, 403);
  assert.equal((await call(timer, { seconds: 0 }, amy.cookie)).status, 200);
  assert.equal((await call('/api/messages/ben', null, amy.cookie)).data.messages.at(-1).expiresAt, null);

  const reset = (key, username = 'amy') => call('/api/reset-password', { username, key, password: 'newpassword1' });
  assert.equal((await reset(ben.data.secretKey)).status, 400);
  const done = await reset(amy.data.secretKey.toLowerCase());
  assert.equal(done.status, 200);
  assert.notEqual(done.data.secretKey, amy.data.secretKey);
  assert.equal((await reset(amy.data.secretKey)).status, 400);
  assert.equal((await call('/api/state', null, amy.cookie)).status, 401);
  assert.equal((await call('/api/login', { username: 'amy', password: 'newpassword1' })).status, 200);
  assert.equal((await call('/api/delete-account', { password: 'password123' }, ben.cookie)).status, 200);
});
