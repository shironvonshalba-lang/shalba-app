'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

test('online status and moments follow each person\'s privacy choices', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shalba-privacy-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir }, stdio: 'ignore',
  });
  const stop = new AbortController();
  t.after(async () => { stop.abort(); child.kill(); await fs.rm(dataDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try { await fetch(base); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  const call = async (url, body, cookie) => {
    const raw = Buffer.isBuffer(body);
    const res = await fetch(base + url, {
      method: body ? 'POST' : 'GET',
      headers: { 'X-Shalba': '1', ...(cookie ? { Cookie: cookie } : {}), ...(raw ? { 'Content-Type': 'image/png' } : {}) },
      body: raw ? body : body && JSON.stringify(body),
    });
    return { status: res.status, data: await res.json().catch(() => ({})), cookie: res.headers.get('set-cookie')?.split(';')[0] };
  };
  const who = {};
  for (const username of ['amy', 'ben', 'cat']) who[username] = (await call('/api/register', { username, password: 'password123', adult: true })).cookie;
  for (const friend of ['ben', 'cat']) {
    await call(`/api/friends/${friend}`, { action: 'request' }, who.amy);
    await call('/api/friends/amy', { action: 'accept' }, who[friend]);
  }
  await fetch(`${base}/api/events?client=amy`, { headers: { Cookie: who.amy }, signal: stop.signal });
  const seesAmy = async (viewer) => (await call('/api/state', null, who[viewer])).data.friends[0].online;
  assert.equal(await seesAmy('ben'), true);
  const privacy = { onlineVisibility: 'chosen', onlineList: ['cat'], momentAudience: 'friends', momentList: [] };
  assert.equal((await call('/api/privacy', privacy, who.amy)).status, 200);
  assert.equal(await seesAmy('ben'), false);
  assert.equal(await seesAmy('cat'), true);

  const picture = Buffer.from([0, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]);
  const posted = await call('/api/upload?purpose=story&audience=chosen&viewers=cat&caption=hi&song=accra', picture, who.amy);
  assert.equal(posted.status, 200);
  assert.equal((await call('/api/state', null, who.ben)).data.moments.length, 0);
  const [moment] = (await call('/api/state', null, who.cat)).data.moments;
  assert.equal(moment.caption, 'hi');
  assert.equal(moment.song, 'accra');
  assert.equal(moment.seen, false);
  assert.equal((await call(`/api/stories/${moment.id}/view`, {}, who.ben)).status, 404);
  assert.equal((await call(`/api/stories/${moment.id}/view`, {}, who.cat)).status, 200);
  assert.deepEqual((await call('/api/state', null, who.amy)).data.moments[0].views, ['cat']);
  const media = async (viewer) => (await fetch(base + moment.url, { headers: { Cookie: who[viewer] } })).status;
  assert.equal(await media('cat'), 200);
  assert.equal(await media('ben'), 404);
});
