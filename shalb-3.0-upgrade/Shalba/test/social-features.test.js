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

async function exerciseApp(appRoot, t) {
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
  const alice = await register('alice');
  const bob = await register('bob');
  const charlie = await register('charlie');
  const initialProfile = await api(port, '/api/state', { cookie: alice });
  const duplicateUsername = await api(port, '/api/register', {
    method: 'POST',
    body: { username: 'ALICE', name: 'Duplicate', password: 'password123', adult: true },
  });
  assert.equal(duplicateUsername.response.status, 409);
  const request = async (cookie, endpoint, body) => {
    const result = await api(port, endpoint, { cookie, method: 'POST', body });
    assert.equal(result.response.status, 200, JSON.stringify(result.data));
    return result.data;
  };

  await request(alice, '/api/friends/bob', { action: 'request' });
  await request(bob, '/api/friends/alice', { action: 'accept' });

  await request(bob, '/api/live-media-settings', { enabled: false });
  await request(alice, '/api/messages/bob', {
    text: 'Not saved while the setting is off: https://ignored.example/test',
    disappearAfter: false,
  });
  let bobState = await api(port, '/api/state', { cookie: bob });
  assert.deepEqual(bobState.data.me.liveMedia, []);
  await request(bob, '/api/live-media-settings', { enabled: true });
  await request(alice, '/api/messages/bob', {
    text: 'Kept link: https://saved.example/resources',
    disappearAfter: false,
  });
  // Things saved out of chats stay private to their owner.
  const aliceView = await api(port, '/api/users/bob', { cookie: alice });
  assert.deepEqual(aliceView.data.liveMedia, []);
  const sharedImage = Buffer.from([0, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]);
  const keptImageResponse = await fetch(`http://127.0.0.1:${port}/api/upload?${new URLSearchParams({
    purpose: 'message', to: 'bob', name: 'shared-photo.png', disappearAfter: '0',
  })}`, {
    method: 'POST',
    headers: { Cookie: alice, 'X-Shalba': '1', 'Content-Type': 'image/png' },
    body: sharedImage,
  });
  assert.equal(keptImageResponse.status, 200);
  bobState = await api(port, '/api/state', { cookie: bob });
  assert.equal(bobState.data.me.saveKeptMedia, true);
  assert.deepEqual(
    bobState.data.me.liveMedia.map((item) => [item.kind, item.title, item.sender?.username]),
    [['image', 'shared-photo.png', 'alice'], ['link', 'saved.example', 'alice']],
  );

  const liveLink = await request(alice, '/api/live-media/link', {
    title: 'Shalba site', url: 'https://example.test/resources',
  });
  assert.equal(liveLink.item.title, 'Shalba site');
  const invalidLiveLink = await api(port, '/api/live-media/link', {
    cookie: alice, method: 'POST', body: { url: 'javascript:alert(1)' },
  });
  assert.equal(invalidLiveLink.response.status, 400);
  const liveFileResponse = await fetch(`http://127.0.0.1:${port}/api/upload?${new URLSearchParams({
    purpose: 'live-media', name: 'guide.txt',
  })}`, {
    method: 'POST',
    headers: { Cookie: alice, 'X-Shalba': '1', 'Content-Type': 'text/plain' },
    body: 'A saved profile document',
  });
  assert.equal(liveFileResponse.status, 200);
  const aliceProfile = await api(port, '/api/users/alice', { cookie: bob });
  assert.equal(aliceProfile.data.liveMedia.length, 2);
  const aliceStateWithMedia = await api(port, '/api/state', { cookie: alice });
  assert.equal(aliceStateWithMedia.data.me.liveMedia.length, 2);
  const document = aliceProfile.data.liveMedia.find((item) => item.kind === 'file');
  assert.equal(document.title, 'guide.txt');
  const downloaded = await fetch(`http://127.0.0.1:${port}${document.url}`, { headers: { Cookie: bob } });
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.headers.get('content-disposition'), /attachment/);
  assert.equal(await downloaded.text(), 'A saved profile document');
  const hiddenProfile = await api(port, '/api/users/alice', { cookie: charlie });
  assert.deepEqual(hiddenProfile.data.liveMedia, []);
  const deniedDownload = await fetch(`http://127.0.0.1:${port}${document.url}`, { headers: { Cookie: charlie } });
  assert.equal(deniedDownload.status, 404);

  const groupResult = await request(alice, '/api/groups', { name: 'Friends', kind: 'group', members: ['bob'] });
  const groupId = groupResult.group.id;
  await request(alice, `/api/groups/${groupId}/messages`, {
    text: 'Group keep: https://group.example/resources',
    disappearAfter: false,
  });
  bobState = await api(port, '/api/state', { cookie: bob });
  assert.ok(bobState.data.me.liveMedia.some((item) =>
    item.kind === 'link' && item.title === 'group.example' && item.sender?.username === 'alice'));
  await request(alice, '/api/chat-settings/direct/bob', { action: 'archive', value: true });
  await request(alice, '/api/chat-settings/direct/bob', { action: 'mute', value: true });
  await request(alice, '/api/chat-settings/direct/bob', { action: 'rename', value: 'Night shift' });
  const privateSettings = await api(port, '/api/state', { cookie: alice });
  const bobSettings = privateSettings.data.friends.find((friend) => friend.username === 'bob').chat;
  assert.equal(bobSettings.archived, true);
  assert.equal(bobSettings.muted, true);
  assert.equal(bobSettings.title, 'Night shift');
  const groupSettings = await request(alice, `/api/chat-settings/group/${groupId}`, { action: 'rename', value: 'The Circle' });
  assert.equal(groupSettings.settings.title, 'The Circle');
  const invalidSchedule = await api(port, '/api/messages/bob/schedule', {
    cookie: alice, method: 'POST', body: { text: 'too late', scheduledAt: new Date(Date.now() - 1000).toISOString() },
  });
  assert.equal(invalidSchedule.response.status, 400);
  await request(alice, '/api/messages/bob/schedule', {
    text: 'scheduled message', scheduledAt: new Date(Date.now() + 4 * 60 * 1000).toISOString(),
  });
  await request(alice, `/api/groups/${groupId}/schedule`, {
    text: 'scheduled group message', scheduledAt: new Date(Date.now() + 4 * 60 * 1000).toISOString(),
  });

  const aliceClient = 'alice-group-call-test';
  const bobClient = 'bob-group-call-test';
  const aliceEvents = await fetch(`http://127.0.0.1:${port}/api/events?client=${aliceClient}`, {
    headers: { Cookie: alice },
  });
  const bobEvents = await fetch(`http://127.0.0.1:${port}/api/events?client=${bobClient}`, {
    headers: { Cookie: bob },
  });
  assert.equal(aliceEvents.status, 200);
  assert.equal(bobEvents.status, 200);
  const callUrl = `/api/groupcall/${groupId}`;
  const aliceJoined = await request(alice, callUrl, { kind: 'join' });
  assert.deepEqual(aliceJoined.peers, []);
  const bobJoined = await request(bob, callUrl, { kind: 'join' });
  assert.deepEqual(bobJoined.peers, ['alice']);
  await request(bob, callUrl, { kind: 'signal', to: 'alice', data: { ice: { candidate: 'test' } } });
  const outsider = await api(port, callUrl, { cookie: charlie, method: 'POST', body: { kind: 'join' } });
  assert.notEqual(outsider.response.status, 200);
  await request(alice, callUrl, { kind: 'leave' });
  await request(bob, callUrl, { kind: 'leave' });
  await aliceEvents.body.cancel();
  await bobEvents.body.cancel();

  const momentImage = Buffer.from([0, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]);
  const uploadMoment = async (color) => {
    const params = new URLSearchParams({ purpose: 'story', ...(color ? { color } : {}) });
    return fetch(`http://127.0.0.1:${port}/api/upload?${params}`, {
      method: 'POST',
      headers: { Cookie: alice, 'X-Shalba': '1', 'Content-Type': 'image/png' },
      body: momentImage,
    });
  };
  const coloredMoment = await uploadMoment('#2768a8');
  assert.equal(coloredMoment.status, 200);
  const defaultMoment = await uploadMoment();
  assert.equal(defaultMoment.status, 200);
  const invalidMoment = await uploadMoment('#123456');
  assert.equal(invalidMoment.status, 400);
  const bobMoments = await api(port, '/api/state', { cookie: bob });
  assert.deepEqual(
    bobMoments.data.moments.filter((moment) => moment.user.username === 'alice').map((moment) => moment.color),
    ['#2768a8', '#102f57'],
  );

  const expires = await request(alice, '/api/messages/bob', { text: 'expires', disappearAfter: true });
  assert.ok(expires.expiresAt >= Date.now() + 23 * 60 * 60 * 1000);
  const kept = await request(alice, '/api/messages/bob', { text: 'keep this', disappearAfter: false });
  assert.equal(kept.expiresAt, null);
  const edited = await api(port, `/api/message/${kept.id}`, {
    cookie: alice, method: 'PUT', body: { text: 'updated and saved' },
  });
  assert.equal(edited.response.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.message.text, 'updated and saved');
  const receivedEdit = await api(port, '/api/messages/alice', { cookie: bob });
  assert.equal(receivedEdit.data.messages.find((message) => message.id === kept.id).text, 'updated and saved');
  const pinned = await request(alice, '/api/chat-settings/direct/bob', { action: 'pin', messageId: kept.id });
  assert.equal(pinned.pinnedMessageId, kept.id);
  const pinnedHistory = await api(port, '/api/messages/bob', { cookie: alice });
  assert.equal(pinnedHistory.data.settings.pinnedMessageId, kept.id);
  const groupMessage = await request(alice, `/api/groups/${groupId}/messages`, { text: 'group note' });
  const groupPin = await request(alice, `/api/chat-settings/group/${groupId}`, { action: 'pin', messageId: groupMessage.id });
  assert.equal(groupPin.pinnedMessageId, groupMessage.id);

  const suggestion = await request(alice, '/api/chat-background/bob', {
    action: 'request', color: '#2768a8',
  });
  assert.equal(suggestion.pending, true);
  let history = await api(port, '/api/messages/alice', { cookie: bob });
  assert.deepEqual(history.data.backgroundRequest, { from: 'alice', color: '#2768a8' });
  const accepted = await request(bob, '/api/chat-background/alice', { action: 'accept' });
  assert.equal(accepted.background, '#2768a8');
  for (const cookie of [alice, bob]) {
    history = await api(port, `/api/messages/${cookie === alice ? 'bob' : 'alice'}`, { cookie });
    assert.equal(history.data.background, '#2768a8');
    assert.equal(history.data.backgroundRequest, null);
  }
  await request(alice, '/api/chat-background/bob', { action: 'request', color: '#102f57' });
  await request(bob, '/api/chat-background/alice', { action: 'decline' });
  history = await api(port, '/api/messages/bob', { cookie: alice });
  assert.equal(history.data.background, '#2768a8');
  assert.equal(history.data.backgroundRequest, null);

  const invalid = await api(port, '/api/chat-background/bob', {
    cookie: alice, method: 'POST', body: { action: 'request', color: 'url(javascript:alert(1))' },
  });
  assert.equal(invalid.response.status, 400);

  await new Promise((resolve) => setTimeout(resolve, 250));
  await stopServer(server);
  const dbFile = path.join(dataDir, 'db.json');
  const db = JSON.parse(await fs.readFile(dbFile, 'utf8'));
  const expiring = db.messages.find((message) => message.text === 'expires');
  expiring.expiresAt = 1;
  db.scheduledMessages.forEach((message) => { message.at = Date.now() - 1000; });
  db.stories.push({ id: 'expired-story', owner: 'alice', file: null, at: 1 });
  await fs.writeFile(dbFile, JSON.stringify(db));

  server = startServer(port, dataDir, appRoot);
  await waitForServer(port, server);
  await new Promise((resolve) => setTimeout(resolve, 5500));
  const savedHistory = await api(port, '/api/messages/bob', { cookie: alice });
  assert.deepEqual(savedHistory.data.messages.map((message) => message.text), [
    'Not saved while the setting is off: https://ignored.example/test',
    'Kept link: https://saved.example/resources',
    '',
    'updated and saved',
    'scheduled message',
  ]);
  const savedGroupHistory = await api(port, `/api/groups/${groupId}/messages`, { cookie: alice });
  assert.deepEqual(savedGroupHistory.data.messages.map((message) => message.text), [
    'Group keep: https://group.example/resources',
    'group note',
    'scheduled group message',
  ]);
  const state = await api(port, '/api/state', { cookie: bob });
  assert.equal(state.response.status, 200);
  assert.equal(state.data.me.username, 'bob');
  const persisted = JSON.parse(await fs.readFile(dbFile, 'utf8'));
  assert.deepEqual(Object.keys(persisted.users).sort(), ['alice', 'bob', 'charlie']);
  assert.equal(persisted.users.alice.liveMedia.length, 2);
  assert.equal(persisted.chatSettings.alice['direct:alice:bob'].muted, true);
  assert.equal(persisted.chatPins[`group:${groupId}`], groupMessage.id);

  await request(alice, '/api/chat-settings/direct/bob', { action: 'clear' });
  const clearedAliceHistory = await api(port, '/api/messages/bob', { cookie: alice });
  assert.deepEqual(clearedAliceHistory.data.messages, []);
  const unchangedBobHistory = await api(port, '/api/messages/alice', { cookie: bob });
  assert.deepEqual(unchangedBobHistory.data.messages.map((message) => message.text), [
    'Not saved while the setting is off: https://ignored.example/test',
    'Kept link: https://saved.example/resources',
    '',
    'updated and saved',
    'scheduled message',
  ]);
  assert.equal(persisted.stories.some((story) => story.id === 'expired-story'), false);
}

test('messages expire by default, can be kept, and shared backgrounds require acceptance', { timeout: 60000 }, async (t) => {
  await t.test('root app', { timeout: 30000 }, (nested) => exerciseApp(root, nested));
});

test('replies quote a message from the same chat and never keep unsent text', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shalba-reply-test-'));
  const port = await freePort();
  const server = startServer(port, dataDir, root);
  t.after(async () => {
    await stopServer(server);
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await waitForServer(port, server);

  const cookies = {};
  for (const username of ['ann', 'ben', 'cat']) {
    const { response } = await api(port, '/api/register', {
      method: 'POST',
      body: { username, password: 'password123', email: `${username}@example.com`, adult: true },
    });
    cookies[username] = response.headers.get('set-cookie').split(';')[0];
  }
  const post = async (who, url, body) => (await api(port, url, { cookie: cookies[who], method: 'POST', body })).data;
  for (const other of ['ben', 'cat']) {
    await post('ann', `/api/friends/${other}`, { action: 'request' });
    await post(other, '/api/friends/ann', { action: 'accept' });
  }

  const first = await post('ann', '/api/messages/ben', { text: 'the secret plan' });
  const reply = await post('ben', '/api/messages/ann', { text: 'sounds good', replyTo: first.id });
  assert.equal(reply.reply.text, 'the secret plan');
  assert.equal(reply.reply.from, 'ann');

  const elsewhere = await post('cat', '/api/messages/ann', { text: 'hello', replyTo: first.id });
  assert.equal(elsewhere.reply, null);

  await api(port, `/api/message/${first.id}`, { cookie: cookies.ann, method: 'DELETE', body: {} });
  const { data } = await api(port, '/api/messages/ann', { cookie: cookies.ben });
  const quoted = data.messages.find((m) => m.id === reply.id).reply;
  assert.equal(quoted.deleted, true);
  assert.equal(quoted.text, '');
});

test('streaks, this-or-that votes and buzz work between friends only', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shalba-play-test-'));
  const port = await freePort();
  const server = startServer(port, dataDir, root);
  t.after(async () => {
    await stopServer(server);
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await waitForServer(port, server);

  const cookies = {};
  for (const username of ['ann', 'ben', 'cat']) {
    const { response } = await api(port, '/api/register', {
      method: 'POST',
      body: { username, password: 'password123', email: `${username}@example.com`, adult: true },
    });
    cookies[username] = response.headers.get('set-cookie').split(';')[0];
  }
  const post = (who, url, body) => api(port, url, { cookie: cookies[who], method: 'POST', body });
  await post('ann', '/api/friends/ben', { action: 'request' });
  await post('ben', '/api/friends/ann', { action: 'accept' });
  const streak = async () => (await api(port, '/api/state', { cookie: cookies.ann })).data.friends[0].streak;

  const poll = (await post('ann', '/api/messages/ben', { poll: { a: 'Tea', b: 'Coffee' } })).data;
  assert.equal(await streak(), 0);
  await post('ben', '/api/messages/ann', { buzz: true });
  assert.equal(await streak(), 1);

  assert.equal((await post('cat', `/api/message/${poll.id}/vote`, { choice: 0 })).response.status, 404);
  await post('ben', `/api/message/${poll.id}/vote`, { choice: 1 });
  const { data } = await api(port, '/api/messages/ben', { cookie: cookies.ann });
  assert.equal(data.messages.find((m) => m.id === poll.id).poll.votes.ben, 1);
});
