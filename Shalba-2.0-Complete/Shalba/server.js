'use strict';

// Shalba server. Run it with `node server.js`.
//
// How the "live" part works:
//   browser -> server : ordinary POST requests
//   server -> browser : one Server-Sent Events stream per open tab
// There are no live calls. Voice messages are uploaded like any other file.

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const webPush = require('web-push');
const { db, save, saveNow, newId, filePath, storeFile, deleteFile: dropFile } = require('./store');
const deleteFile = (id) => { if (id) dropFile(id); }; // most messages have no file

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = __dirname;
const SESSION_DAYS = 365; // renewed every time the app is opened
const DAY = 24 * 60 * 60 * 1000;
const LOCATION_LIFETIME = 60 * 60 * 1000; // a shared location fades after 1 hour
const CHAT_BACKGROUNDS = ['#091b35', '#102f57', '#2768a8', '#3979b8', '#8fa9c5'];
const MOMENT_COLORS = new Set(CHAT_BACKGROUNDS);
const DEFAULT_MOMENT_COLOR = CHAT_BACKGROUNDS[1];
const MB = 1024 * 1024;
const UPLOAD_LIMITS = { 'story-voice': 5 * MB, avatar: 5 * MB, gallery: 40 * MB, story: 40 * MB, message: 40 * MB, sticker: 12 * MB, 'live-media': 40 * MB, 'chat-image': 5 * MB };
const STORAGE_PER_USER = 500 * MB;
const REACTIONS = ['❤️', '😂', '😮', '😢', '👍', '🔥'];
const REPORT_REASONS = [
  'Spam or scam', 'Harassment or bullying', 'Inappropriate content',
  'Fake profile or impersonation', 'Seems to be under 18', 'Something else',
];
const RESERVED_NAMES = ['admin', 'administrator', 'support', 'shalba', 'moderator', 'staff', 'help', 'root'];

// Admins are named in the ADMIN_USERS setting, e.g. ADMIN_USERS=yourname
const ADMINS = (process.env.ADMIN_USERS || '')
  .split(',').map((n) => n.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
const isAdmin = (user) => ADMINS.includes(user.username);

// Used for share links and search engines. Render fills in RENDER_EXTERNAL_URL itself.
const APP_URL = (process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || '').trim()
  .replace(/\/+$/, '').replace(/^(?!https?:\/\/)(?=.)/i, 'https://');
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || '';
const vapidSettings = [VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT];
const hasVapidSetting = vapidSettings.some(Boolean);
if (hasVapidSetting && !vapidSettings.every(Boolean)) {
  throw new Error('Set VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT together to enable push notifications.');
}

const PUSH_ENABLED = hasVapidSetting;
if (PUSH_ENABLED) webPush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

// ---------------------------------------------------------------- helpers ---

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => { throw new HttpError(status, message); };

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const findUser = (name) => (typeof name === 'string' && has(db.users, name) ? db.users[name] : null);
const usernameInUse = (username) => Object.entries(db.users).some(([key, user]) =>
  [key, user.username].some((value) => typeof value === 'string' && value.toLowerCase() === username));
const cleanText = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const remove = (list, item) => {
  const at = list.indexOf(item);
  if (at !== -1) list.splice(at, 1);
};
const addOnce = (list, item) => { if (!list.includes(item)) list.push(item); };

const areFriends = (a, b) => a.friends.includes(b.username);
const isBlocked = (a, b) => a.blocked.includes(b.username) || b.blocked.includes(a.username);

// Looks up another person. Blocked people simply "don't exist" to each other.
function otherUser(me, name) {
  const user = findUser(name);
  if (!user || user.suspended || (user !== me && isBlocked(me, user))) fail(404, 'No one by that username.');
  return user;
}

function requireFriend(me, name) {
  const user = otherUser(me, name);
  if (!areFriends(me, user)) fail(403, 'You can only do that with friends.');
  return user;
}

const chatKey = (a, b) => [a, b].sort().join(':');

// Glow streaks: days in a row on which both people sent something (UTC days).
// Only the count is kept, because the messages themselves disappear.
function feedStreak(from, to, at) {
  const key = chatKey(from, to);
  const today = Math.floor(at / DAY);
  const streak = db.streaks[key] || (db.streaks[key] = { count: 0, mutualDay: 0, day: 0, senders: [] });
  if (streak.day !== today) Object.assign(streak, { day: today, senders: [] });
  if (!streak.senders.includes(from)) streak.senders.push(from);
  if (streak.senders.length === 2 && streak.mutualDay !== today) {
    streak.count = streak.mutualDay === today - 1 ? streak.count + 1 : 1;
    streak.mutualDay = today;
  }
}

function streakOf(a, b) {
  const streak = db.streaks[chatKey(a, b)];
  return streak && streak.mutualDay >= Math.floor(Date.now() / DAY) - 1 ? streak.count : 0;
}

// Turns a "This or That" or a Buzz into the fields a message stores.
function playFields(body) {
  if (body.buzz === true) return { buzz: true, text: '👋 Buzz!', sticker: null };
  if (!body.poll) return null;
  const options = [cleanText(body.poll.a, 60), cleanText(body.poll.b, 60)];
  if (!options[0] || !options[1]) fail(400, 'Fill in both choices.');
  return { poll: { options, votes: {} }, text: `This or That: ${options[0]} or ${options[1]}`, sticker: null };
}

// ------------------------------------------------------------ live stream ---

const connections = new Map(); // username -> Map(clientId -> response)

const isOnline = (username) => connections.has(username);

function writeEvent(res, event, data) {
  if (res.writableEnded || res.destroyed) return; // that tab is already gone
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// Send to every open tab of a person, or just one tab if clientId is given.
const groupCalls = new Map(); // group id -> usernames now in its voice call

function emit(username, event, data = {}, clientId = null) {
  const tabs = connections.get(username);
  if (!tabs) return;
  for (const [id, res] of tabs) {
    if (!clientId || id === clientId) writeEvent(res, event, data);
  }
}

function announcePresence(username) {
  const me = findUser(username);
  if (!me) return;
  const online = isOnline(username);
  for (const name of connections.keys()) {
    const viewer = findUser(name);
    if (viewer && !isBlocked(viewer, me)) emit(name, 'presence', { username, online: online && seesOnline(viewer, me) });
  }
}

function openStream(req, res, me, clientId) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  res.on('error', () => {}); // a dropped connection must never take the server down

  const wasOffline = !isOnline(me.username);
  if (wasOffline) connections.set(me.username, new Map());
  connections.get(me.username).set(clientId, res);
  if (wasOffline) announcePresence(me.username);
  writeEvent(res, 'ready', {});

  const heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) clearInterval(heartbeat);
    else res.write(': still here\n\n');
  }, 25000);

  res.on('close', () => {
    clearInterval(heartbeat);
    const tabs = connections.get(me.username);
    if (!tabs || tabs.get(clientId) !== res) return; // already replaced
    tabs.delete(clientId);
    if (!tabs.size) {
      connections.delete(me.username);
      me.lastSeen = Date.now();
      save();
      announcePresence(me.username);
    }
  });
}

// ------------------------------------------------------- passwords & login ---

const scrypt = (password, salt) =>
  new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key.toString('hex'))));
  });

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}

function currentUser(req) {
  const token = readCookie(req, 'sid');
  if (!token) return null;
  const session = db.sessions[sha256(token)];
  if (!session || session.expires < Date.now()) return null;
  const user = findUser(session.username);
  return user && !user.suspended ? user : null;
}

const currentSession = (req) => db.sessions[sha256(readCookie(req, 'sid') || '')];

async function handleLock(req, res, me, session, action) {
  const reply = () => sendJson(res, 200, {
    enabled: Boolean(session.lock), locked: Boolean(session.locked),
  });
  if (req.method === 'GET') return reply();
  const body = await readJson(req);
  if (action === 'now') {
    if (session.lock) session.locked = true;
  } else {
    rateLimit(`lock-password:${me.username}`, 10, 10 * 60 * 1000);
    if (!(await passwordMatches(me, body.password))) fail(403, 'That password is not right.');
    if (action === 'unlock') session.locked = false;
    else if (session.locked) fail(423, 'Unlock Shalba first.');
    else if (action === 'on') session.lock = {};
    else if (action === 'off') delete session.lock;
    else fail(400, 'Unknown action.');
  }
  save();
  return reply();
}

function sessionCookie(req, value, maxAgeSeconds) {
  const secure = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
  return `sid=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}

function startSession(req, res, username) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[sha256(token)] = { username, expires: Date.now() + SESSION_DAYS * DAY };
  save();
  res.setHeader('Set-Cookie', sessionCookie(req, token, SESSION_DAYS * 86400));
}

// Slows down people guessing passwords or mass-creating accounts.
const attempts = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || entry.reset < now) {
    attempts.set(key, { count: 1, reset: now + windowMs });
  } else if (++entry.count > max) {
    fail(429, 'Too many tries. Please wait a few minutes.');
  }
}

// -------------------------------------------------------- what others see ---

// Who may see that someone is online. Friends only, unless they choose otherwise.
const ONLINE_CHOICES = ['everyone', 'friends', 'except', 'chosen', 'nobody'];
function seesOnline(viewer, user) {
  if (!viewer) return false;
  if (viewer === user) return true;
  if (isBlocked(viewer, user)) return false;
  const choice = user.onlineVisibility || 'friends';
  if (choice === 'everyone') return true;
  if (choice === 'friends') return areFriends(user, viewer);
  if (!areFriends(user, viewer)) return false;
  const listed = (user.onlineList || []).includes(viewer.username);
  return (choice === 'except' && !listed) || (choice === 'chosen' && listed);
}

function card(user, viewer) {
  return {
    username: user.username,
    name: user.name,
    avatar: user.avatar ? `/media/${user.avatar}` : null,
    online: isOnline(user.username) && seesOnline(viewer, user),
  };
}

function relationship(me, other) {
  if (me === other) return 'self';
  if (areFriends(me, other)) return 'friend';
  if (me.incoming.includes(other.username)) return 'incoming';
  if (other.incoming.includes(me.username)) return 'outgoing';
  return 'none';
}

const canSeeAbout = (viewer, owner) =>
  viewer === owner || (!isBlocked(viewer, owner) && (owner.aboutVisibility === 'everyone' || areFriends(viewer, owner)));

function publicLiveMedia(user, own = false) {
  // Things saved out of chats are for their owner only.
  return (user.liveMedia || []).filter((item) => (own || !(item.private || item.sender)) && (item.kind === 'link' || db.files[item.id])).map((item) => ({
    id: item.id,
    kind: item.kind,
    title: item.title,
    at: item.at,
    url: item.kind === 'link' ? item.url : `/media/${item.id}`,
    type: item.kind === 'link' ? '' : db.files[item.id]?.type || '',
    sender: item.sender ? {
      username: item.sender,
      name: findUser(item.sender)?.name || item.sender,
    } : null,
  }));
}

function profile(me, user) {
  const visible = canSeeAbout(me, user);
  return {
    ...card(user, me),
    relationship: relationship(me, user),
    lastSeen: areFriends(me, user) && seesOnline(me, user) ? user.lastSeen : null,
    aboutHidden: !visible,
    bio: visible ? user.bio : '',
    gallery: visible
      ? user.gallery.map((item) => ({
          id: item.id,
          url: `/media/${item.id}`,
          type: db.files[item.id]?.type || '',
          caption: item.caption,
          likes: item.likes.length,
          liked: item.likes.includes(me.username),
        }))
      : [],
    liveMedia: visible ? publicLiveMedia(user) : [],
  };
}

function publicMessage(m) {
  const hidden = m.viewOnce || m.deleted;
  return {
    id: m.id, from: m.from, to: m.to, at: m.at, read: m.read,
    expiresAt: m.expiresAt || null,
    text: hidden ? '' : m.text,
   media: !hidden && m.file ? { url: `/media/${m.file}`, type: m.type, voice: Boolean(m.voice) || String(m.type || '').startsWith('audio/') } : null,
    viewOnce: Boolean(m.viewOnce) && !m.deleted,
    opened: Boolean(m.opened),
    openedBy: m.openedBy || [],
    card: !m.deleted && m.card && findUser(m.card) ? card(findUser(m.card)) : null,
    reactions: m.reactions,
    sticker: m.sticker || null,
    groupId: m.groupId || null,
    edited: Boolean(m.edited),
    deleted: Boolean(m.deleted),
    reply: m.replyTo ? quoteOf(m.replyTo) : null,
    buzz: Boolean(m.buzz) && !m.deleted,
    poll: m.poll && !m.deleted ? m.poll : null,
  };
}

// The quoted line above a reply. It is looked up fresh every time and never copied,
// so an unsent or expired message cannot live on inside someone's reply.
function quoteOf(id) {
  const original = db.messages.find((m) => m.id === id && (!m.expiresAt || m.expiresAt > Date.now()));
  if (!original) return { id, gone: true };
  const hidden = original.viewOnce || original.deleted;
  return {
    id,
    from: original.from,
    text: hidden ? '' : original.text.slice(0, 140),
    deleted: Boolean(original.deleted),
    viewOnce: Boolean(original.viewOnce),
    sticker: !hidden && original.sticker ? original.sticker : null,
    media: !hidden && original.file ? { type: original.type, voice: original.voice } : null,
    card: !hidden && original.card ? { username: original.card } : null,
  };
}

// A reply may only quote a message from the same conversation.
function replyTarget(id, sameChat) {
  const original = id && db.messages.find((m) => m.id === id);
  return original && sameChat(original) ? { replyTo: original.id } : {};
}

const between = (m, a, b) => (m.from === a && m.to === b) || (m.from === b && m.to === a);

const directChatKey = (a, b) => `direct:${chatKey(a, b)}`;
const groupChatKey = (id) => `group:${id}`;

function chatSettingsFor(user, key) {
  const stored = db.chatSettings?.[user.username]?.[key] || {};
  return {
    archived: Boolean(stored.archived),
    muted: Boolean(stored.muted),
    favorite: Boolean(stored.favorite),
    unread: Boolean(stored.unread),
    clearedAt: Number(stored.clearedAt) || 0,
    title: stored.title || '',
    image: stored.imageId && db.files[stored.imageId] ? `/media/${stored.imageId}` : null,
    pinnedMessageId: db.chatPins?.[key] || null,
  };
}

function updateChatSettings(user, key, updates) {
  if (!db.chatSettings) db.chatSettings = {};
  if (!db.chatSettings[user.username]) db.chatSettings[user.username] = {};
  const current = db.chatSettings[user.username][key] || {};
  db.chatSettings[user.username][key] = { ...current, ...updates };
  save();
  return chatSettingsFor(user, key);
}

function appState(me) {
  const friends = me.friends.map(findUser).filter((u) => u && !u.suspended).map((friend) => {
    const chat = chatSettingsFor(me, directChatKey(me.username, friend.username));
    let last = null;
    let unread = 0;
    const now = Date.now();
    for (const m of db.messages) {
      if (!between(m, me.username, friend.username) || m.at <= chat.clearedAt) continue;
      if (m.expiresAt && m.expiresAt <= now) continue;
      last = m;
      if (m.to === me.username && !m.read) unread++;
    }
    return {
      ...card(friend, me), unread: Math.max(unread, chat.unread ? 1 : 0), last: last ? publicMessage(last) : null,
      important: Array.isArray(me.importantFriends) && me.importantFriends.includes(friend.username),
      chat,
      streak: streakOf(me.username, friend.username),
    };
  });

  const stillFresh = db.stories.filter((s) => s.at > Date.now() - DAY);
  const moments = stillFresh
    .filter((s) => canSeeStory(me, s))
    .map((s) => ({
      id: s.id, user: card(findUser(s.owner), me), url: `/media/${s.file}`,
      voiceUrl: s.voice ? `/media/${s.voice}` : null,
      song: s.song || null,
      seen: s.owner === me.username || (s.views || []).includes(me.username),
      views: s.owner === me.username ? (s.views || []).map(findUser).filter(Boolean).map((u) => u.name) : undefined,
      tags: (s.tags || []).map(findUser).filter((u) => u && !isBlocked(me, u)).map((u) => ({ username: u.username, name: u.name })),
      audience: s.owner === me.username ? s.audience || 'friends' : undefined,
      type: db.files[s.file]?.type || '', caption: s.caption, at: s.at,
      color: MOMENT_COLORS.has(s.color) ? s.color : DEFAULT_MOMENT_COLOR,
    }));

  const cards = (names) => names.map(findUser).filter((u) => u && !u.suspended).map((u) => card(u, me));
  return {
    me: {
      ...card(me, me), bio: me.bio,
      onlineVisibility: me.onlineVisibility || 'friends', onlineList: me.onlineList || [],
      momentAudience: me.momentAudience || 'friends', momentList: me.momentList || [], aboutVisibility: me.aboutVisibility,
      locationSharing: me.locationSharing,
      liveMedia: publicLiveMedia(me, true),
      saveKeptMedia: me.saveKeptMedia !== false,
      admin: isAdmin(me), discoverable: Boolean(me.discoverable),
      importantFriends: Array.isArray(me.importantFriends) ? me.importantFriends : [],
      pushEnabled: PUSH_ENABLED, pushPublicKey: PUSH_ENABLED ? VAPID_PUBLIC_KEY : '',
    },
    friends,
    incoming: cards(me.incoming),
    outgoing: cards(Object.values(db.users).filter((u) => u.incoming.includes(me.username) && !u.suspended).map((u) => u.username)),
    blocked: me.blocked,
    moments,
    stickers: (me.stickers || []).map((s) => s.id),
    reactions: REACTIONS,
    reportReasons: REPORT_REASONS,
    openReports: isAdmin(me) ? db.reports.filter((r) => r.status === 'open').length : 0,
  };
}

// ---------------------------------------------------------------- friends ---

function friendAction(me, name, action) {
  const other = findUser(name);
  if (!other || other === me || other.suspended) fail(404, 'No one by that username.');
  if (other.blocked.includes(me.username)) fail(404, 'No one by that username.');

  const becomeFriends = () => {
    addOnce(me.friends, other.username);
    addOnce(other.friends, me.username);
    remove(me.incoming, other.username);
    remove(other.incoming, me.username);
  };
  const separate = () => {
    remove(me.friends, other.username);
    remove(other.friends, me.username);
    remove(me.incoming, other.username);
    remove(other.incoming, me.username);
    remove(me.importantFriends || [], other.username);
    remove(other.importantFriends || [], me.username);
  };

  switch (action) {
    case 'request':
      if (me.blocked.includes(other.username)) fail(409, 'Unblock this person first.');
      if (areFriends(me, other)) break;
      if (me.incoming.includes(other.username)) becomeFriends(); // they asked already
      else addOnce(other.incoming, me.username);
      break;
    case 'accept':
      if (!me.incoming.includes(other.username)) fail(409, 'That request is gone.');
      becomeFriends();
      break;
    case 'decline': remove(me.incoming, other.username); break;
    case 'cancel': remove(other.incoming, me.username); break;
    case 'remove': separate(); break;
    case 'block': separate(); addOnce(me.blocked, other.username); break;
    case 'unblock': remove(me.blocked, other.username); break;
    case 'important':
      if (!areFriends(me, other)) fail(403, 'Add this person as a friend before marking them important.');
      if (!Array.isArray(me.importantFriends)) me.importantFriends = [];
      if (me.importantFriends.includes(other.username)) remove(me.importantFriends, other.username);
      else addOnce(me.importantFriends, other.username);
      break;
    default: fail(400, 'Unknown action.');
  }
  save();
  emit(me.username, 'refresh');
  emit(other.username, 'refresh');
}

// Random suggestions: only people who switched them on appear, and only to each other.
function discover(me) {
  if (!me.discoverable) return [];
  return Object.values(db.users)
    .filter((u) => u !== me && u.discoverable && !u.suspended && !isBlocked(me, u) && !areFriends(me, u)
      && !u.incoming.includes(me.username) && !(me.passed || []).includes(u.username))
    .map((user) => ({ user, order: Math.random() }))
    .sort((a, b) => a.order - b.order)
    .slice(0, 30)
    .map(({ user }) => user)
    .map((u) => ({ ...card(u, me), bio: u.aboutVisibility === 'everyone' ? u.bio : '' }));
}

// --------------------------------------------------------------- messages ---

// How long a message lasts: true means 24 hours, a number is seconds (up to 30 days).
function lifetimeOf(value) {
  if (value === true || value === '1') return DAY;
  const seconds = Math.floor(Number(value));
  return seconds > 0 ? Math.min(seconds * 1000, 30 * DAY) : null;
}

function addMessage(from, to, extra) {
  feedStreak(from.username, to.username, Date.now());
  const at = Date.now();
  const { disappearAfter, ...fields } = extra;
  const message = {
    id: newId(), from: from.username, to: to.username, at,
    text: '', file: null, type: null, voice: false, card: null,
    viewOnce: false, opened: false, read: false, deleted: false, reactions: {},
    expiresAt: lifetimeOf(disappearAfter) && at + lifetimeOf(disappearAfter),
    ...fields,
  };
  db.messages.push(message);
  if (message.expiresAt === null && !message.viewOnce) saveKeptMessageMedia(to, message, from);
  save();
  const view = publicMessage(message);
  emit(from.username, 'message', view);
  emit(to.username, 'message', view);
  const important = Array.isArray(to.importantFriends) && to.importantFriends.includes(from.username);
  if (!chatSettingsFor(to, directChatKey(to.username, from.username)).muted) {
    sendPush(to.username, {
      title: `${important ? '★ ' : ''}${from.name}`,
      buzz: Boolean(message.buzz), body: pushText(message),
      url: `/#chat/${encodeURIComponent(from.username)}`,
      send: `/api/messages/${encodeURIComponent(from.username)}`,
      icon: card(from, to).avatar || '',
      id: message.id,
      tag: `shalba-chat-${from.username}`,
      important,
    });
  }
  return view;
}

// One line saying what arrived, as chat apps show it.
function pushText(m) {
  if (m.viewOnce) return 'View-once message';
  if (m.buzz) return 'Buzz!';
  if (m.text) return m.text.slice(0, 180);
  if (m.sticker) return 'Sticker';
  if (m.poll) return 'Poll';
  const type = String(m.type || '');
  if (type.startsWith('image/')) return '📷 Photo';
  if (type.startsWith('video/')) return '🎥 Video';
  if (type.startsWith('audio/')) return '🎤 Voice message';
  return m.file ? '📄 Document' : 'New message';
}

function sendPush(username, payload) {
  if (!PUSH_ENABLED) return;
  const subscriptions = db.pushSubscriptions?.[username] || [];
  for (const subscription of [...subscriptions]) {
    Promise.resolve().then(() => webPush.sendNotification(subscription, JSON.stringify(payload))).catch((error) => {
      if (error.statusCode === 404 || error.statusCode === 410) {
        const current = db.pushSubscriptions?.[username] || [];
        db.pushSubscriptions[username] = current.filter((item) => item.endpoint !== subscription.endpoint);
        if (!db.pushSubscriptions[username].length) delete db.pushSubscriptions[username];
        save();
      } else {
        console.error('Could not send a push notification:', error.statusCode || error.name || 'push error');
      }
    });
  }
}

function myMessage(me, id) {
  const m = db.messages.find((x) => x.id === id);
  if (m?.expiresAt && m.expiresAt <= Date.now()) {
    expireMessages();
    fail(404, 'Message not found.');
  }
  const mine = m && (m.groupId ? db.groups[m.groupId]?.members.includes(me.username) : m.from === me.username || m.to === me.username);
  if (!mine) fail(404, 'Message not found.');
  return m;
}


function groupFor(me, id) {
  const group = db.groups[id];
  if (!group || !group.members.includes(me.username)) fail(404, 'Group not found.');
  return group;
}

function publicGroup(group) {
  return {
    id: group.id, name: group.name, description: group.description,
    kind: group.kind, owner: group.owner, members: group.members.length,
    role: group.members.includes(group.owner) ? 'member' : 'member',
    createdAt: group.createdAt,
    last: db.messages.filter((m) => m.groupId === group.id).slice(-1)[0]
      ? publicMessage(db.messages.filter((m) => m.groupId === group.id).slice(-1)[0]) : null,
  };
}

function publicGroupFor(user, group) {
  const chat = chatSettingsFor(user, groupChatKey(group.id));
  const last = db.messages.filter((message) => message.groupId === group.id && message.at > chat.clearedAt).slice(-1)[0];
  return { ...publicGroup(group), chat, last: last ? publicMessage(last) : null };
}

function addGroupMessage(me, group, extra) {
  const at = Date.now();
  const { disappearAfter, ...fields } = extra;
  const message = {
    id: newId(), from: me.username, to: null, groupId: group.id, at,
    text: '', file: null, type: null, voice: false, card: null,
    viewOnce: false, opened: false, read: false, deleted: false, reactions: {},
    expiresAt: lifetimeOf(disappearAfter) && at + lifetimeOf(disappearAfter),
    ...fields,
  };
  db.messages.push(message);
  if (message.expiresAt === null && !message.viewOnce) {
    for (const username of group.members) {
      if (username !== me.username) {
        const recipient = findUser(username);
        if (recipient) saveKeptMessageMedia(recipient, message, me);
      }
    }
  }
  save();
  const view = publicMessage(message);
  for (const member of group.members) {
    emit(member, 'group-message', view);
    const recipient = findUser(member);
    if (recipient && member !== me.username && !chatSettingsFor(recipient, groupChatKey(group.id)).muted) {
      sendPush(member, {
        title: group.name,
        body: `${me.name}: ${pushText(message)}`,
        url: `/#group/${encodeURIComponent(group.id)}`,
        send: `/api/groups/${encodeURIComponent(group.id)}/messages`,
        id: message.id,
        tag: `shalba-chat-group-${group.id}`,
      });
    }
  }
  return view;
}

function saveKeptMessageMedia(recipient, message, sender, asked = false) {
  if (message.viewOnce || message.deleted || (!asked && recipient.saveKeptMedia === false)) return;
  if (!Array.isArray(recipient.liveMedia)) recipient.liveMedia = [];
  const addItem = (item) => {
    if (recipient.liveMedia.length >= 100) return;
    recipient.liveMedia.unshift({ ...item, private: true });
  };
  if (message.file && !recipient.liveMedia.some((item) => item.id === message.file)) {
    const file = db.files[message.file];
    if (file) {
      const type = file.type || message.type || '';
      const kind = type.startsWith('image/') ? 'image'
        : type.startsWith('video/') ? 'video'
          : type.startsWith('audio/') ? 'audio' : 'file';
      addItem({
        id: message.file, kind,
        title: message.voice ? 'Voice message' : file.name || 'Shared file',
        at: message.at, sender: sender.username,
      });
    }
  }
  const urls = String((!message.viewOnce && message.text) || '').match(/https?:\/\/[^\s<>"']+/gi) || [];
  for (const raw of urls) {
    const value = raw.replace(/[),.!?;:]+$/, '');
    let url;
    try { url = new URL(value); } catch { continue; }
    if (!['http:', 'https:'].includes(url.protocol)) continue;
    if (recipient.liveMedia.some((item) => item.kind === 'link' && item.url === url.href)) continue;
    addItem({
      id: newId(), kind: 'link', title: url.hostname,
      url: url.href, at: message.at, sender: sender.username,
    });
  }
}

function messageChanged(m) {
  save();
  const view = publicMessage(m);
  emit(m.from, 'message-update', view);
  if (m.groupId && db.groups[m.groupId]) db.groups[m.groupId].members.forEach((name) => emit(name, 'message-update', view));
  else emit(m.to, 'message-update', view);
}

function clearPinIfMessage(messageId) {
  for (const [key, pinnedId] of Object.entries(db.chatPins || {})) {
    if (pinnedId === messageId) delete db.chatPins[key];
  }
}

function expireMessages(now = Date.now()) {
  const expired = db.messages.filter((message) => message.expiresAt && message.expiresAt <= now);
  for (const message of expired) {
    clearPinIfMessage(message.id);
    deleteFile(message.file);
    remove(db.messages, message);
    const recipients = message.groupId
      ? db.groups[message.groupId]?.members || []
      : [message.to];
    for (const username of new Set([message.from, ...recipients])) {
      emit(username, 'message-expired', { id: message.id, groupId: message.groupId || null });
    }
  }
  if (expired.length) save();
}

// ----------------------------------------------------------------- nearby ---

function kmBetween(a, b) {
  const rad = (deg) => (deg * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const freshLocation = (u) =>
  !u.suspended && u.locationSharing !== 'off' && u.location && Date.now() - u.location.at < LOCATION_LIFETIME;

// Only rough bands ever leave the server, never anyone's coordinates.
function distanceLabel(km) {
  if (km < 2) return 'within about 2 km';
  if (km < 5) return '2 to 5 km away';
  if (km < 10) return '5 to 10 km away';
  if (km < 25) return '10 to 25 km away';
  return '25 to 50 km away';
}

function nearby(me) {
  if (!freshLocation(me)) fail(409, 'Share your location first.');
  return Object.values(db.users)
    .filter((u) => u !== me && !isBlocked(me, u) && freshLocation(u))
    // Both sides have to be happy to be seen by the other.
    .filter((u) => areFriends(me, u) || (u.locationSharing === 'everyone' && me.locationSharing === 'everyone'))
    .map((u) => ({ user: u, km: kmBetween(me.location, u.location) }))
    .filter((entry) => entry.km <= 50)
    .sort((a, b) => a.km - b.km)
    .slice(0, 50)
    .map(({ user, km }) => ({ ...card(user, me), relationship: relationship(me, user), distance: distanceLabel(km) }));
}

// ---------------------------------------------------------------- uploads ---

// We trust the first bytes of a file, not the name or type the browser claims.
function sniffType(buf, claimed) {
  const ascii = (from, to) => buf.toString('latin1', from, to);
  const audio = claimed.startsWith('audio/');
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (ascii(1, 4) === 'PNG') return 'image/png';
  if (ascii(0, 4) === 'GIF8') return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio/wav';
  if (ascii(0, 4) === 'OggS') return 'audio/ogg';
  if (audio && (ascii(0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0))) return 'audio/mpeg';
  if (buf.readUInt32BE(0) === 0x1a45dfa3) return audio ? 'audio/webm' : 'video/webm';
  if (ascii(4, 8) === 'ftyp') {
    if (/^(heic|heix|mif1|avif)/.test(ascii(8, 12))) return null; // many browsers can't show these
    if (audio) return 'audio/mp4';
    return ascii(8, 10) === 'qt' ? 'video/quicktime' : 'video/mp4';
  }
  return null;
}

function liveMediaType(buf, claimed) {
  const detected = sniffType(buf, claimed);
  if (detected) return detected;
  if (buf.subarray(0, 5).toString('ascii') === '%PDF-') return 'application/pdf';
  const type = String(claimed || '').split(';', 1)[0].trim().toLowerCase();
  if (['text/plain', 'text/csv'].includes(type)
    && !buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) return type;
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b
    && [0x03, 0x05, 0x07].includes(buf[2]) && [0x04, 0x06, 0x08].includes(buf[3])) {
    return [
      'application/zip',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ].includes(type) ? type : 'application/zip';
  }
  return 'application/octet-stream';
}

function safeFileName(value) {
  return cleanText(value, 120).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || 'download';
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        tooBig = true;
        chunks.length = 0; // keep draining so the browser can read our answer
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      if (tooBig) reject(new HttpError(413, `That file is too big (limit ${Math.round(limit / MB)} MB).`));
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

async function readJson(req) {
  const raw = await readBody(req, 128 * 1024);
  if (!raw.length) return {};
  let value;
  try {
    value = JSON.parse(raw.toString('utf8'));
  } catch {
    fail(400, 'That request was not valid.');
  }
  return value && typeof value === 'object' ? value : {};
}

function canSeeStory(me, story) {
  const owner = findUser(story.owner);
  if (!owner || owner.suspended || story.at <= Date.now() - DAY) return false;
  if (owner === me) return true;
  if (isBlocked(me, owner)) return false;
  if (story.audience === 'everyone') return true;
  if (!areFriends(me, owner)) return false;
  if (story.audience === 'except') return !(story.except || []).includes(me.username);
  return story.audience !== 'chosen' || (story.viewers || []).includes(me.username);
}

// A comma-separated list of names from the browser, cut down to real friends.
const SONG_IDS = ['sunrise', 'midnight', 'accra', 'ocean', 'party', 'lullaby'];

const friendList = (me, value) => [...new Set(String(value || '').split(','))].filter((name) => me.friends.includes(name)).slice(0, 200);

async function handleUpload(req, me, query) {
  const purpose = query.get('purpose');
  if (!has(UPLOAD_LIMITS, purpose)) fail(400, 'Unknown upload.');
  rateLimit(`upload:${me.username}`, 60, 10 * 60 * 1000);

  const buffer = await readBody(req, UPLOAD_LIMITS[purpose]);
  if (purpose === 'live-media' && !buffer.length) fail(400, 'Choose a non-empty file.');
  const type = purpose === 'live-media' || purpose === 'message'
    ? liveMediaType(buffer, req.headers['content-type'] || '')
    : sniffType(buffer, req.headers['content-type'] || '');
  if (!type) fail(415, 'Please use JPG, PNG, GIF, WEBP, MP4, MOV or WEBM files.');
  const kind = type.split('/')[0];

  const used = Object.entries(db.files)
    .filter(([, f]) => f.owner === me.username)
    .reduce((sum, [id]) => sum + (fs.statSync(filePath(id), { throwIfNoEntry: false })?.size || 0), 0);
  if (used + buffer.length > STORAGE_PER_USER) fail(413, 'Your storage is full. Delete something first.');

  const caption = cleanText(query.get('caption'), 200);
  const keep = () => {
    const id = storeFile(newId(), buffer, { owner: me.username, type, purpose });
    db.files[id].name = safeFileName(query.get('name'));
    return id;
  };

  if (purpose === 'avatar') {
    if (kind !== 'image') fail(415, 'A profile picture has to be an image.');
    const old = me.avatar;
    me.avatar = keep();
    deleteFile(old);
  } else if (purpose === 'gallery') {
    if (kind === 'audio') fail(415, 'Add a picture or a video.');
    if (me.gallery.length >= 30) fail(409, 'Your About page holds 30 items. Remove one first.');
    me.gallery.unshift({ id: keep(), caption, likes: [] });
  } else if (purpose === 'story') {
    const color = query.get('color') || DEFAULT_MOMENT_COLOR;
    if (!MOMENT_COLORS.has(color)) fail(400, 'Choose one of the original moment colors.');
    const audience = ['everyone', 'except', 'chosen'].includes(query.get('audience')) ? query.get('audience') : 'friends';
    const tags = friendList(me, query.get('tags'));
    // Tagging someone lets them see the moment too.
    const viewers = audience === 'chosen' ? [...new Set([...friendList(me, query.get('viewers')), ...tags])] : [];
    // Someone you tag is never left out.
    const except = audience === 'except' ? friendList(me, query.get('except')).filter((name) => !tags.includes(name)) : [];
    if (audience === 'chosen' && !viewers.length) fail(400, 'Pick at least one friend to see this moment.');
    const song = SONG_IDS.includes(query.get('song')) ? query.get('song') : null;
    const story = { song, views: [], id: newId(), owner: me.username, file: keep(), caption, color, audience, viewers, except, tags, at: Date.now() };
    db.stories.push(story);
    for (const name of tags) {
      const friend = findUser(name);
      if (friend && !friend.suspended && !isBlocked(me, friend)) addMessage(me, friend, { text: '🏷️ I tagged you in my moment', disappearAfter: true });
    }
    save();
    emit(me.username, 'refresh');
    me.friends.forEach((name) => emit(name, 'refresh'));
    return { id: story.id };
  } else if (purpose === 'story-voice') {
    const story = db.stories.find((item) => item.id === query.get('story') && item.owner === me.username);
    if (!story) fail(404, 'That moment is gone.');
    if (kind !== 'audio') fail(415, 'Record a voice message.');
    deleteFile(story.voice);
    story.voice = keep();
  } else if (purpose === 'sticker') {
    if (kind !== 'image') fail(415, 'A sticker must be an image.');
    const to = query.get('to');
    const groupId = query.get('group');
    // Check the destination before saving, so a refused upload leaves no file behind.
    const target = groupId ? groupFor(me, groupId) : requireFriend(me, to);
    const file = keep();
    if (groupId) {
      const group = target;
      addGroupMessage(me, group, { file, type, sticker: true, disappearAfter: query.get('disappearAfter'), ...replyTarget(query.get('replyTo'), (m) => m.groupId === group.id) });
    } else {
      const friend = target;
      addMessage(me, friend, { file, type, sticker: true, disappearAfter: query.get('disappearAfter'), ...replyTarget(query.get('replyTo'), (m) => !m.groupId && between(m, me.username, friend.username)) });
    }
    return {};
  } else if (purpose === 'live-media') {
    if (!Array.isArray(me.liveMedia)) me.liveMedia = [];
    if (me.liveMedia.length >= 100) fail(409, 'Your Live Media library holds 100 items. Remove one first.');
    const id = keep();
    const name = safeFileName(query.get('name'));
    db.files[id].name = name;
    me.liveMedia.unshift({
      id,
      kind: ['image', 'video', 'audio'].includes(kind) ? kind : 'file',
      title: name,
      at: Date.now(),
    });
  } else if (purpose === 'chat-image') {
    if (kind !== 'image') fail(415, 'A chat image has to be an image.');
    const groupId = query.get('group');
    let chatId;
    if (groupId) {
      groupFor(me, groupId);
      chatId = groupChatKey(groupId);
    } else {
      chatId = directChatKey(me.username, requireFriend(me, query.get('to')).username);
    }
    const current = db.chatSettings?.[me.username]?.[chatId] || {};
    const imageId = keep();
    updateChatSettings(me, chatId, { imageId });
    deleteFile(current.imageId);
    return {};
  } else {
    const groupId = query.get('group');
    const viewOnce = query.get('viewOnce') === '1' ;
    const disappearAfter = query.get('disappearAfter');
    if (groupId) {
      const group = groupFor(me, groupId);
      addGroupMessage(me, group, { file: keep(), type, voice: kind === 'audio', viewOnce, disappearAfter, ...replyTarget(query.get('replyTo'), (m) => m.groupId === group.id) });
    } else {
      const friend = requireFriend(me, query.get('to'));
      addMessage(me, friend, { file: keep(), type, voice: kind === 'audio', viewOnce, disappearAfter, ...replyTarget(query.get('replyTo'), (m) => !m.groupId && between(m, me.username, friend.username)) });
    }
    return {};
  }

  save();
  emit(me.username, 'refresh');
  me.friends.forEach((name) => emit(name, 'refresh'));
  return {};
}

// Who is allowed to download a stored file?
function canSeeFile(me, id) {
  const file = db.files[id];
  const owner = findUser(file.owner);
  if (!owner) return false;
  if (file.purpose === 'message' || file.purpose === 'sticker') {
    const mediaMessage = db.messages.some((m) => m.file === id && !m.viewOnce && !m.deleted && (!m.expiresAt || m.expiresAt > Date.now())
      && (m.from === me.username || m.to === me.username || (m.groupId && db.groups[m.groupId]?.members.includes(me.username))));
    if (mediaMessage) return true;
    return Object.values(db.users).some((user) =>
      canSeeAbout(me, user)
      && !isBlocked(me, owner)
      && user.liveMedia?.some((item) => item.id === id && db.messages.some((message) =>
        message.file === id && message.from === item.sender && !message.viewOnce && !message.deleted
        && (!message.expiresAt || message.expiresAt > Date.now())
        && (message.to === user.username
          || (message.groupId && db.groups[message.groupId]?.members.includes(user.username))))));
  }
  if (owner === me) return true;
  if (isBlocked(me, owner)) return false;
  if (file.purpose === 'avatar') return true;
  if (file.purpose === 'gallery') return canSeeAbout(me, owner);
  if (file.purpose === 'live-media') return canSeeAbout(me, owner)
    && (owner.liveMedia || []).some((item) => item.id === id);
  return db.stories.some((s) => (s.file === id || s.voice === id) && canSeeStory(me, s));
}

// Sends a file, including partial ranges so videos can be scrubbed (Safari insists).
function sendMedia(req, res, me, id) {
  if (!has(db.files, id) || !canSeeFile(me, id)) fail(404, 'Not found.');
  const stat = fs.statSync(filePath(id), { throwIfNoEntry: false });
  if (!stat) fail(404, 'Not found.');

  const headers = {
    'Content-Type': db.files[id].type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-cache',
    ETag: `"${id}"`,
  };
  // Unchanged files are not downloaded again. Permission is still checked above every time.
  if (!req.headers.range && req.headers['if-none-match'] === headers.ETag) {
    res.writeHead(304, headers);
    return res.end();
  }
  if (['live-media', 'message'].includes(db.files[id].purpose) && !/^(image|video|audio)\//.test(db.files[id].type)) {
    const filename = safeFileName(db.files[id].name).replace(/[^a-zA-Z0-9._ -]/g, '_');
    headers['Content-Disposition'] = `attachment; filename="${filename}"`;
  }
  let start = 0;
  let end = stat.size - 1;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else {
      start = Math.max(0, stat.size - Number(range[2]));
    }
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(headers['Content-Range'] ? 206 : 200, headers);
  fs.createReadStream(filePath(id), { start, end }).on('error', () => res.destroy()).pipe(res);
}

// ------------------------------------------- leaving, suspending, admins ---

// The secret key replaces email resets. Only its fingerprint is saved.
const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newSecretKey() {
  const letters = [...crypto.randomBytes(16)].map((byte) => KEY_ALPHABET[byte % 32]).join('');
  return `SHLB-${letters.match(/.{4}/g).join('-')}`;
}
const keyFingerprint = (key) => sha256(`secret-key:${String(key || '').toUpperCase().replace(/[^A-Z0-9]/g, '')}`);

async function passwordMatches(user, password) {
  const hash = await scrypt(String(password || '').slice(0, 200), user.salt);
  return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(user.hash));
}

function requireAdmin(me) {
  if (!isAdmin(me)) fail(404, 'Not found.'); // regular users should not even know the page exists
}

const adminRow = (u) => ({ ...card(u), suspended: Boolean(u.suspended), createdAt: u.createdAt || null });

function adminReports() {
  return db.reports.slice(-200).reverse().map((r) => {
    const target = findUser(r.target);
    return {
      id: r.id, at: r.at, reason: r.reason, details: r.details, snapshot: r.snapshot,
      status: r.status, note: r.note, reporter: r.reporter,
      target: target ? adminRow(target) : { username: r.target, name: r.target, gone: true },
    };
  });
}

function dropSessions(username) {
  for (const [key, session] of Object.entries(db.sessions)) {
    if (session.username === username) delete db.sessions[key];
  }
}

// Tells every open tab of a person that they are out, then hangs up on them.
function closeTabs(username, reason) {
  const tabs = connections.get(username);
  if (!tabs) return;
  for (const [clientId, res] of [...tabs]) {
    writeEvent(res, 'signedout', { reason });
    tabs.delete(clientId); // so nothing else tries to write to it
    res.end();
  }
  connections.delete(username);
}

// Moves everything stored under a username to the new one, then tells the people who know them.
function renameUser(me, next) {
  const old = me.username;
  const swap = (value) => (value === old ? next : value);
  const list = (values) => { if (Array.isArray(values)) values.forEach((v, i) => { values[i] = swap(v); }); };
  const fields = (item, ...names) => { for (const name of names) if (item && item[name] === old) item[name] = next; };
  const move = (object) => {
    if (object && has(object, old)) { object[next] = object[old]; delete object[old]; }
  };
  // Chat ids look like "ama:kofi" or "direct:ama:kofi", with the two names in order.
  const rekey = (object) => {
    for (const key of Object.keys(object || {})) {
      const parts = key.split(':');
      const direct = parts[0] === 'direct' && parts.length === 3;
      if (parts[0] === 'group' || !(direct ? parts.slice(1) : parts).includes(old)) continue;
      const pair = chatKey(...(direct ? parts.slice(1) : parts).map(swap));
      object[direct ? `direct:${pair}` : pair] = object[key];
      delete object[key];
    }
  };

  // Who to tell, worked out before anything changes. A Set means nobody is told twice.
  const known = new Set([...me.friends, ...me.incoming]);
  for (const m of db.messages) {
    if (m.from === old && m.to) known.add(m.to);
    if (m.to === old) known.add(m.from);
  }
  for (const group of Object.values(db.groups)) {
    if (group.kind !== 'community' && group.members.includes(old)) group.members.forEach((n) => known.add(n));
  }
  for (const [name, user] of Object.entries(db.users)) if (user.friends.includes(old) || user.incoming.includes(old)) known.add(name);
  known.delete(old);

  move(db.users);
  me.username = next;
  if (me.name === old) me.name = next;
  for (const user of Object.values(db.users)) {
    for (const key of ['friends', 'incoming', 'blocked', 'importantFriends', 'passed', 'onlineList', 'momentList']) list(user[key]);
    (user.gallery || []).forEach((item) => list(item.likes));
    (user.liveMedia || []).forEach((item) => fields(item, 'sender'));
  }
  for (const m of db.messages) {
    fields(m, 'from', 'to', 'card');
    move(m.reactions);
    move(m.poll?.votes);
  }
  for (const item of db.scheduledMessages || []) fields(item, 'from', 'to');
  for (const group of Object.values(db.groups)) { fields(group, 'owner'); list(group.members); }
  for (const story of db.stories) {
    fields(story, 'owner');
    for (const key of ['views', 'viewers', 'except', 'tags']) list(story[key]);
  }
  for (const file of Object.values(db.files)) fields(file, 'owner');
  for (const request of Object.values(db.chatBackgroundRequests || {})) fields(request, 'from', 'to');
  for (const report of db.reports) fields(report, 'reporter', 'target');
  for (const session of Object.values(db.sessions)) fields(session, 'username'); // stays signed in
  move(db.chatSettings);
  Object.values(db.chatSettings).forEach(rekey);
  rekey(db.chatPins);
  rekey(db.chatBackgrounds);
  rekey(db.chatBackgroundRequests);
  rekey(db.streaks);
  Object.values(db.streaks).forEach((streak) => list(streak.senders));
  move(db.pushSubscriptions);
  move(db.byUsername);

  // Open screens reconnect by themselves under the new name.
  for (const stream of connections.get(old)?.values() || []) stream.end();
  connections.delete(old);

  const text = `${old} changed their username to ${next}`;
  for (const name of known) {
    const user = findUser(name);
    if (!user || isBlocked(me, user)) continue;
    user.notices = [...(user.notices || []), { id: newId(), from: old, to: next, text, at: Date.now() }].slice(-20);
    emit(name, 'renamed', { from: old, to: next });
    emit(name, 'refresh');
    sendPush(name, { title: 'Shalba', body: text, url: '/', tag: `rename-${next}` });
  }
}

function closeOpenReports(username, note) {
  for (const report of db.reports) {
    if (report.target === username && report.status === 'open') Object.assign(report, { status: 'resolved', note });
  }
}

const refreshEveryone = () => { for (const name of connections.keys()) emit(name, 'refresh'); };

function suspendUser(user) {
  user.suspended = true;
  dropSessions(user.username);
  closeTabs(user.username, 'Your account has been suspended.');
  closeOpenReports(user.username, 'Account suspended.');
  save();
  refreshEveryone();
}

// Removes a person and everything of theirs, including the files in their chats.
function eraseUser(user) {
  const name = user.username;
  db.scheduledMessages = (db.scheduledMessages || []).filter((item) => item.from !== name && item.to !== name);
  delete db.pushSubscriptions?.[name];

  // Leave every group, so a new account with this username can't inherit them.
  for (const group of Object.values(db.groups)) {
    remove(group.members, name);
    if (!group.members.length) {
      for (const m of db.messages) if (m.groupId === group.id) deleteFile(m.file);
      db.messages = db.messages.filter((m) => m.groupId !== group.id);
      db.scheduledMessages = db.scheduledMessages.filter((item) => item.groupId !== group.id);
      delete db.chatPins[`group:${group.id}`];
      delete db.groups[group.id];
    } else if (group.owner === name) {
      group.owner = group.members[0];
    }
  }
  delete db.chatSettings[name];
  for (const store of [db.chatPins, db.chatBackgrounds, db.chatBackgroundRequests]) {
    for (const key of Object.keys(store)) if (key.split(':').includes(name)) delete store[key];
  }

  const kept = [];
  for (const m of db.messages) {
    if (m.from === name || m.to === name) deleteFile(m.file);
    else kept.push(m);
  }
  db.messages = kept;

  for (const story of db.stories) if (story.owner === name) { deleteFile(story.file); deleteFile(story.voice); }
  db.stories = db.stories.filter((story) => story.owner !== name);
  deleteFile(user.avatar);
  user.gallery.forEach((item) => deleteFile(item.id));
  for (const [id, file] of Object.entries(db.files)) if (file.owner === name) deleteFile(id);

  for (const key of Object.keys(db.streaks)) if (key.split(':').includes(name)) delete db.streaks[key];

  for (const other of Object.values(db.users)) {
    if (other === user) continue;
    remove(other.friends, name);
    remove(other.incoming, name);
    remove(other.blocked, name);
    remove(other.importantFriends || [], name);
    other.gallery.forEach((item) => remove(item.likes, name));
  }
  dropSessions(name);
  for (const other of Object.values(db.users)) if (other.passed) remove(other.passed, name);
  closeOpenReports(name, 'Account deleted.');

  closeTabs(name, 'Your account was deleted.');
  delete db.users[name];
  saveNow();
  refreshEveryone();
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

// Addresses a phone uses to connect a call. The relay (TURN) is needed when two networks cannot reach each other directly.
async function iceServers() {
  const list = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
  const { TURN_KEY_ID, TURN_API_TOKEN, TURN_URL, TURN_USERNAME, TURN_CREDENTIAL } = process.env;
  let relay = false;
  if (TURN_URL) {
    list.push({ urls: TURN_URL.split(','), username: TURN_USERNAME || '', credential: TURN_CREDENTIAL || '' });
    relay = true;
  }
  if (TURN_KEY_ID && TURN_API_TOKEN) {
    try {
      const reply = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${TURN_KEY_ID}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 86400 }),
        signal: AbortSignal.timeout(8000),
      });
      if (!reply.ok) throw new Error(`status ${reply.status}`);
      for (const entry of [(await reply.json()).iceServers].flat()) {
        // Browsers block port 53.
        const urls = [entry.urls].flat().filter((u) => !/:53(\?|$)/.test(u));
        if (urls.length) list.push({ ...entry, urls });
        if (entry.credential) relay = true;
      }
    } catch (error) {
      console.error('Call relay unavailable:', error.message);
    }
  }
  return { iceServers: list, relay };
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').slice(2); // drop "" and "api"
  const [first, second, third] = parts;
  const method = req.method;
  // Behind Render everyone arrives from the same proxy, which would make all
  // visitors share one sign-up and password-reset limit.
  const ip = (process.env.RENDER && req.headers['cf-connecting-ip']) || req.socket.remoteAddress;

  // A custom header other websites cannot add without our permission.
  if (method !== 'GET' && req.headers['x-shalba'] !== '1') fail(403, 'Request refused.');

  if (method === 'POST' && first === 'register') {
    rateLimit(`register:${ip}`, 30, 60 * 60 * 1000);
    const body = await readJson(req);
    const username = cleanText(body.username, 40).toLowerCase().replace(/^@/, '');
    const name = cleanText(body.name, 40) || username;
    const password = typeof body.password === 'string' ? body.password : '';
    if (!/^(?=.*[a-z0-9])[a-z0-9_.]{3,20}$/.test(username)) {
      fail(400, 'Usernames are 3 to 20 letters, numbers, dots or underscores.');
    }
    if (password.length < 8 || password.length > 200) fail(400, 'Use a password of at least 8 characters.');
    if (body.adult !== true) fail(400, 'Shalba is only for people aged 18 and over.');
    if (RESERVED_NAMES.includes(username)) fail(409, 'That username is taken.');
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = await scrypt(password, salt);
    // Checked after the await so two people can't grab the same name at once.
    if (usernameInUse(username)) fail(409, 'That username is taken.');
    db.users[username] = {
      username, name, salt, hash, keyHash: null, discoverable: false, passed: [], bio: '', avatar: null, gallery: [], createdAt: Date.now(),
      friends: [], incoming: [], blocked: [], importantFriends: [],
      aboutVisibility: 'friends', locationSharing: 'off', location: null,
      lastSeen: Date.now(),
    };
    const secretKey = newSecretKey();
    db.users[username].keyHash = keyFingerprint(secretKey);
    save();
    startSession(req, res, username);
    return sendJson(res, 200, { secretKey });
  }

  if (method === 'POST' && first === 'login') {
    const body = await readJson(req);
    const username = cleanText(body.username, 40).toLowerCase().replace(/^@/, '');
    rateLimit(`login:${ip}:${username}`, 10, 10 * 60 * 1000);
    const user = findUser(username);
    const hash = await scrypt(String(body.password || '').slice(0, 200), user ? user.salt : 'nobody');
    if (!user || !crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(user.hash))) {
      fail(401, 'Wrong username or password.');
    }
    if (user.suspended) fail(403, 'This account has been suspended.');
    startSession(req, res, username);
    return sendJson(res, 200, {});
  }

  if (method === 'POST' && first === 'reset-password') {
    const body = await readJson(req);
    const username = cleanText(body.username, 40).toLowerCase().replace(/^@/, '');
    rateLimit(`reset:${ip}`, 20, 60 * 60 * 1000);
    rateLimit(`reset-user:${ip}:${username}`, 8, 60 * 60 * 1000);
    const password = typeof body.password === 'string' ? body.password : '';
    const wrong = 'That username and secret key do not match.';
    const given = keyFingerprint(body.key);
    const matches = (user) => Boolean(user && user.keyHash && !user.suspended
      && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(user.keyHash)));
    if (!matches(findUser(username))) fail(400, wrong);
    if (password.length < 8 || password.length > 200) fail(400, 'Use a password of at least 8 characters.');
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = await scrypt(password, salt);
    // Checked again after the await, so one key cannot be used twice at once.
    const user = findUser(username);
    if (!matches(user)) fail(400, wrong);
    const secretKey = newSecretKey();
    Object.assign(user, { salt, hash, keyHash: keyFingerprint(secretKey) });
    dropSessions(username);
    save();
    return sendJson(res, 200, { secretKey });
  }

  const me = currentUser(req);
  if (!me) fail(401, 'Please sign in.');

  const session = currentSession(req);
  if (first === 'lock') return handleLock(req, res, me, session, second);
  if (session.locked && first !== 'logout') fail(423, 'Shalba is locked.');

  if (method === 'GET') {
    if (first === 'events') return openStream(req, res, me, cleanText(url.searchParams.get('client'), 64) || newId());
    if (first === 'state') {
      expireMessages();
      // Stay signed in: every visit starts the year again.
      if (session.expires < Date.now() + (SESSION_DAYS - 1) * DAY) {
        session.expires = Date.now() + SESSION_DAYS * DAY;
        res.setHeader('Set-Cookie', sessionCookie(req, readCookie(req, 'sid'), SESSION_DAYS * 86400));
        save();
      }
      return sendJson(res, 200, {
        ...appState(me),
        notices: me.notices || [],
        frontUrl: (process.env.FRONT_URL || '').replace(/\/+$/, ''),
        groups: Object.values(db.groups).filter((g) => g.members.includes(me.username)).map((group) => publicGroupFor(me, group)),
      });
    }
    if (first === 'groups' && !second) return sendJson(res, 200, {
      groups: Object.values(db.groups).filter((g) => g.members.includes(me.username)).map((group) => publicGroupFor(me, group)),
    });
    if (first === 'groups' && second === 'discover') return sendJson(res, 200, { groups: Object.values(db.groups).filter((g) => g.kind === 'community' && !g.members.includes(me.username)).slice(0, 100).map(publicGroup) });
    if (first === 'groups' && second && third === 'messages') {
      expireMessages();
      const group = groupFor(me, second);
      const key = groupChatKey(group.id);
      const settings = chatSettingsFor(me, key);
      const now = Date.now();
      const messages = db.messages.filter((m) => m.groupId === group.id && m.at > settings.clearedAt && (!m.expiresAt || m.expiresAt > now));
      const pinnedMessage = messages.find((m) => m.id === settings.pinnedMessageId);
      return sendJson(res, 200, {
        messages: messages.slice(-300).map(publicMessage),
        group: publicGroupFor(me, group),
        settings,
        pinnedMessage: pinnedMessage ? publicMessage(pinnedMessage) : null,
      });
    }
    if (first === 'admin') {
      requireAdmin(me);
      if (second === 'reports') return sendJson(res, 200, { reports: adminReports() });
      if (second === 'users') {
        const q = cleanText(url.searchParams.get('q'), 20).toLowerCase().replace(/^@/, '');
        const people = !q ? [] : Object.values(db.users).filter((u) => u.username.includes(q)).slice(0, 30).map(adminRow);
        return sendJson(res, 200, { people });
      }
    }
    if (first === 'discover') return sendJson(res, 200, { people: discover(me) });
    if (first === 'nearby') return sendJson(res, 200, { people: nearby(me) });
    if (first === 'users' && second === 'search') {
      const q = cleanText(url.searchParams.get('q'), 20).toLowerCase().replace(/^@/, '');
      const people = q.length < 2 ? [] : Object.values(db.users)
        .filter((u) => u !== me && !u.suspended && !isBlocked(me, u) && u.username.includes(q))
        .slice(0, 20)
        .map((u) => ({ ...card(u, me), relationship: relationship(me, u) }));
      return sendJson(res, 200, { people });
    }
    if (first === 'users' && second === 'online') {
      const people = Object.values(db.users)
        .filter((user) => user !== me && !user.suspended && isOnline(user.username) && seesOnline(me, user))
        .map((user) => ({ ...card(user, me), relationship: relationship(me, user) }));
      return sendJson(res, 200, { people });
    }
    if (first === 'users' && second) return sendJson(res, 200, profile(me, otherUser(me, second)));
    if (first === 'messages' && second) {
      expireMessages();
      const friend = requireFriend(me, second);
      const key = directChatKey(me.username, friend.username);
      const settings = chatSettingsFor(me, key);
      const now = Date.now();
      const list = db.messages.filter((m) => between(m, me.username, friend.username) && m.at > settings.clearedAt && (!m.expiresAt || m.expiresAt > now));
      const backgroundKey = chatKey(me.username, friend.username);
      const request = db.chatBackgroundRequests[backgroundKey];
      const pinnedMessage = list.find((m) => m.id === settings.pinnedMessageId);
      return sendJson(res, 200, {
        messages: list.slice(-200).map(publicMessage),
        background: db.chatBackgrounds[backgroundKey] || null,
        backgroundRequest: request?.to === me.username ? { from: request.from, color: request.color } : null,
        settings,
        pinnedMessage: pinnedMessage ? publicMessage(pinnedMessage) : null,
      });
    }
  }

  if (method === 'POST' && first === 'upload') {
    return sendJson(res, 200, await handleUpload(req, me, url.searchParams));
  }

  // View-once media: handed over a single time, then erased from the server.
  if (method === 'POST' && first === 'message' && third === 'open') {
    const m = myMessage(me, second);
    if ((m.groupId ? m.from === me.username || m.openedBy?.includes(me.username) : m.to !== me.username) || !m.viewOnce || m.opened || m.deleted) fail(410, 'This one can no longer be opened.');
    const bytes = m.file ? fs.readFileSync(filePath(m.file)) : Buffer.from(m.text);
    res.writeHead(200, { 'Content-Type': m.file ? m.type : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(bytes);
    if (m.groupId) m.openedBy = [...(m.openedBy || []), me.username];
    // A group item is erased only after every other member has opened it.
    if (!m.groupId || db.groups[m.groupId].members.every((n) => n === m.from || m.openedBy.includes(n))) {
      m.opened = true;
      if (m.file) deleteFile(m.file);
      m.file = null;
      m.text = '';
    }
    save();
    return messageChanged(m);
  }

  const body = await readJson(req);

  if (method === 'POST' && first === 'live-media' && second === 'link') {
    if (!Array.isArray(me.liveMedia)) me.liveMedia = [];
    if (me.liveMedia.length >= 100) fail(409, 'Your Live Media library holds 100 items. Remove one first.');
    const raw = cleanText(body.url, 2048);
    let link;
    try { link = new URL(raw); } catch { fail(400, 'Enter a valid web link.'); }
    if (!['http:', 'https:'].includes(link.protocol) || link.username || link.password) {
      fail(400, 'Enter a valid http or https link.');
    }
    const item = {
      id: newId(), kind: 'link',
      title: cleanText(body.title, 100) || link.hostname,
      url: link.href, at: Date.now(),
    };
    me.liveMedia.unshift(item);
    save();
    me.friends.forEach((name) => emit(name, 'refresh'));
    return sendJson(res, 200, { item });
  }

  if (method === 'POST' && first === 'live-media' && second === 'save' && third) {
    const m = myMessage(me, third);
    if (m.viewOnce || m.deleted) fail(403, 'This one cannot be saved.');
    if ((me.liveMedia || []).length >= 100) fail(409, 'Your Live Media library holds 100 items. Remove one first.');
    saveKeptMessageMedia(me, m, findUser(m.from), true);
    save();
    return sendJson(res, 200, {});
  }

  if (method === 'POST' && first === 'live-media-settings') {
    me.saveKeptMedia = body.enabled === true;
    save();
    return sendJson(res, 200, { enabled: me.saveKeptMedia });
  }

  if (method === 'DELETE' && first === 'live-media' && second) {
    const items = me.liveMedia || [];
    const item = items.find((entry) => entry.id === second);
    if (!item) fail(404, 'Live Media item not found.');
    remove(items, item);
    if (db.files[item.id]?.purpose === 'live-media') deleteFile(item.id);
    save();
    me.friends.forEach((name) => emit(name, 'refresh'));
    return sendJson(res, 200, {});
  }

  if (method === 'POST' && first === 'chat-settings' && second && third) {
    let key;
    let recipients;
    if (second === 'direct') {
      const friend = requireFriend(me, third);
      key = directChatKey(me.username, friend.username);
      recipients = [me.username, friend.username];
    } else if (second === 'group') {
      const group = groupFor(me, third);
      key = groupChatKey(group.id);
      recipients = group.members;
    } else {
      fail(404, 'Chat not found.');
    }

    if (body.action === 'pin') {
      const message = body.messageId ? db.messages.find((item) => item.id === body.messageId) : null;
      if (body.messageId && (!message || message.deleted || (message.expiresAt && message.expiresAt <= Date.now()))) {
        fail(404, 'Message not found in this chat.');
      }
      if (message && (second === 'group' ? message.groupId !== third : !between(message, me.username, third))) {
        fail(404, 'Message not found in this chat.');
      }
      if (!db.chatPins) db.chatPins = {};
      if (message) db.chatPins[key] = message.id;
      else delete db.chatPins[key];
      save();
      recipients.forEach((name) => emit(name, 'refresh'));
      return sendJson(res, 200, { pinnedMessageId: message?.id || null });
    }

    const updates = {};
    if (['archive', 'mute', 'favorite', 'unread'].includes(body.action)) {
      const keyByAction = { archive: 'archived', mute: 'muted', favorite: 'favorite', unread: 'unread' };
      updates[keyByAction[body.action]] = body.value === true;
    } else if (body.action === 'rename') {
      updates.title = cleanText(body.value, 48);
    } else if (body.action === 'clear') {
      updates.clearedAt = Date.now();
    } else {
      fail(400, 'Unknown chat setting.');
    }
    const settings = updateChatSettings(me, key, updates);
    recipients.forEach((name) => emit(name, 'refresh'));
    return sendJson(res, 200, { settings });
  }

  if (method === 'POST' && first === 'chat-background' && second) {
    const friend = requireFriend(me, second);
    const key = chatKey(me.username, friend.username);
    const request = db.chatBackgroundRequests[key];
    if (body.action === 'request') {
      rateLimit(`background:${me.username}`, 10, 60 * 60 * 1000);
      if (!CHAT_BACKGROUNDS.includes(body.color)) fail(400, 'Choose one of the available chat backgrounds.');
      if (request && request.from !== me.username) fail(409, 'The other person already suggested a background. Respond to their request first.');
      db.chatBackgroundRequests[key] = { from: me.username, to: friend.username, color: body.color, at: Date.now() };
      save();
      emit(friend.username, 'background-request', { from: me.username, color: body.color });
      return sendJson(res, 200, { pending: true });
    }
    if (!request || request.to !== me.username || request.from !== friend.username) {
      fail(409, 'There is no pending background request from that person.');
    }
    if (body.action === 'accept') {
      db.chatBackgrounds[key] = request.color;
      delete db.chatBackgroundRequests[key];
      save();
      for (const username of [me.username, friend.username]) {
        emit(username, 'background-changed', { other: username === me.username ? friend.username : me.username, color: request.color });
      }
      return sendJson(res, 200, { background: request.color });
    }
    if (body.action === 'decline') {
      delete db.chatBackgroundRequests[key];
      save();
      emit(friend.username, 'background-declined', { other: me.username });
      return sendJson(res, 200, {});
    }
    fail(400, 'Unknown background action.');
  }

  if (method === 'POST' && first === 'groups' && !second) {
    rateLimit(`group:${me.username}`, 12, 60 * 60 * 1000);
    const name = cleanText(body.name, 48);
    const description = cleanText(body.description, 240);
    const kind = body.kind === 'community' ? 'community' : 'group';
    if (name.length < 2) fail(400, 'Give your group a name.');
    const members = [me.username];
    for (const username of Array.isArray(body.members) ? body.members.slice(0, 40) : []) {
      if (typeof username !== 'string' || username === me.username || members.includes(username)) continue;
      const user = requireFriend(me, username);
      members.push(user.username);
    }
    const group = { id: newId(), name, description, kind, owner: me.username, members, createdAt: Date.now() };
    db.groups[group.id] = group;
    save();
    for (const username of members) emit(username, 'refresh');
    return sendJson(res, 200, { group: publicGroup(group) });
  }

  if (method === 'POST' && first === 'groups' && second && third === 'messages') {
    const group = groupFor(me, second);
    rateLimit(`message:${me.username}`, 120, 60 * 1000);
    const text = cleanText(body.text, 4000);
    const sticker = cleanText(body.sticker, 40);
    const play = playFields(body);
    if (!play && !text && !sticker) fail(400, 'Write a message or choose a sticker.');
    if (play?.buzz) rateLimit(`buzz:${me.username}`, 5, 60 * 1000);
    return sendJson(res, 200, addGroupMessage(me, group, {
      text, sticker: sticker || null, ...play, viewOnce: body.viewOnce === true && Boolean(text) && !play && !sticker, disappearAfter: body.disappearAfter,
      ...replyTarget(body.replyTo, (m) => m.groupId === group.id),
    }));
  }

  if (method === 'POST' && first === 'groups' && second && third === 'schedule') {
    const group = groupFor(me, second);
    rateLimit(`schedule:${me.username}`, 40, 60 * 60 * 1000);
    const text = cleanText(body.text, 4000);
    const scheduledAt = Date.parse(body.scheduledAt);
    if (!text) fail(400, 'Write a message first.');
    if (!Number.isFinite(scheduledAt) || scheduledAt < Date.now() + 60 * 1000
      || scheduledAt > Date.now() + 30 * DAY) fail(400, 'Choose a time between one minute and 30 days from now.');
    db.scheduledMessages.push({
      id: newId(), from: me.username, groupId: group.id,
      text, at: scheduledAt, disappearAfter: body.disappearAfter,
    });
    save();
    return sendJson(res, 200, { scheduledAt });
  }

  if (method === 'POST' && first === 'groups' && second && third === 'join') {
    const group = db.groups[second];
    if (!group) fail(404, 'Group not found.');
    if (!group.members.includes(me.username)) {
      if (group.kind !== 'community') fail(403, 'This group is invite-only.');
      if (group.members.length >= 500) fail(409, 'This community is full.');
      group.members.push(me.username);
      save();
      for (const username of group.members) emit(username, 'refresh');
    }
    return sendJson(res, 200, { group: publicGroup(group) });
  }

  if (method === 'PUT' && first === 'message' && second) {
    const m = myMessage(me, second);
    if (m.from !== me.username || m.deleted || m.viewOnce || m.file || m.sticker || m.poll || m.buzz) fail(403, 'Only your own text messages can be edited.');
    if (Date.now() - m.at > 15 * 60 * 1000) fail(409, 'Messages can only be edited for 15 minutes.');
    const text = cleanText(body.text, 4000);
    if (!text) fail(400, 'A message cannot be empty.');
    m.text = text;
    m.edited = true;
    messageChanged(m);
    return sendJson(res, 200, { message: publicMessage(m) });
  }

  if (method === 'POST' && first === 'reports') {
    rateLimit(`report:${me.username}`, 10, 60 * 60 * 1000);
    const target = findUser(body.username);
    if (!target || target === me) fail(404, 'No one by that username.');
    if (!REPORT_REASONS.includes(body.reason)) fail(400, 'Please choose a reason.');
    let snapshot = null;
    if (body.messageId) {
      // A reported message is copied, so the evidence stays even if they unsend it.
      const m = db.messages.find((x) => x.id === body.messageId);
      if (!m || m.from !== target.username || m.to !== me.username) fail(404, 'Message not found.');
      snapshot = { text: m.text.slice(0, 1000), at: m.at, attachment: Boolean(m.file) || m.viewOnce };
    }
    db.reports.push({
      id: newId(), at: Date.now(), reporter: me.username, target: target.username,
      reason: body.reason, details: cleanText(body.details, 1000), snapshot, status: 'open', note: '',
    });
    save();
    return sendJson(res, 200, {});
  }

  if (method === 'POST' && first === 'privacy') {
    if (!ONLINE_CHOICES.includes(body.onlineVisibility)) fail(400, 'Choose who can see you online.');
    if (!['everyone', 'friends', 'except', 'chosen'].includes(body.momentAudience)) fail(400, 'Choose who can see your moments.');
    me.onlineVisibility = body.onlineVisibility;
    me.onlineList = friendList(me, (body.onlineList || []).join?.(','));
    me.momentAudience = body.momentAudience;
    me.momentList = friendList(me, (body.momentList || []).join?.(','));
    save();
    announcePresence(me.username);
    emit(me.username, 'refresh');
    me.friends.forEach((name) => emit(name, 'refresh'));
    return sendJson(res, 200, {});
  }

  if (method === 'POST' && first === 'username') {
    rateLimit(`rename:${me.username}`, 5, 60 * 60 * 1000);
    const next = cleanText(body.username, 40).toLowerCase().replace(/^@/, '');
    if (!(await passwordMatches(me, body.password))) fail(403, 'That password is not right.');
    // Read after the await, so two requests cannot both rename from the same old name.
    const old = me.username;
    if (!/^(?=.*[a-z0-9])[a-z0-9_.]{3,20}$/.test(next)) fail(400, 'Usernames are 3 to 20 letters, numbers, dots or underscores.');
    if (next === old) fail(400, 'That is already your username.');
    if (isAdmin(me)) fail(409, 'Admin accounts are named in ADMIN_USERS. Change that setting before renaming.');
    const taken = Object.entries(db.users).some(([key, u]) => u !== me && [key, u.username].some((v) => String(v).toLowerCase() === next));
    if (taken || RESERVED_NAMES.includes(next) || ADMINS.includes(next)) fail(409, 'That username is taken.');
    renameUser(me, next);
    await saveNow();
    return sendJson(res, 200, { username: next });
  }

  if (method === 'POST' && first === 'notices') {
    me.notices = [];
    save();
    return sendJson(res, 200, {});
  }

  if (method === 'POST' && first === 'password') {
    rateLimit(`password:${me.username}`, 8, 10 * 60 * 1000);
    const byKey = body.key && me.keyHash && crypto.timingSafeEqual(Buffer.from(keyFingerprint(body.key)), Buffer.from(me.keyHash));
    if (!byKey && !(await passwordMatches(me, body.current))) fail(403, 'That current password or secret key is not right.');
    const next = typeof body.password === 'string' ? body.password : '';
    if (next.length < 8 || next.length > 200) fail(400, 'Use a password of at least 8 characters.');
    const salt = crypto.randomBytes(16).toString('hex');
    Object.assign(me, { salt, hash: await scrypt(next, salt) });
    // Sign out every other device, keep this one.
    for (const [id, other] of Object.entries(db.sessions)) if (other !== session && other.username === me.username) delete db.sessions[id];
    save();
    return sendJson(res, 200, {});
  }

  if (method === 'POST' && first === 'secret-key') {
    rateLimit(`secret-key:${me.username}`, 5, 10 * 60 * 1000);
    if (!(await passwordMatches(me, body.password))) fail(403, 'That password is not right.');
    const secretKey = newSecretKey();
    me.keyHash = keyFingerprint(secretKey);
    save();
    return sendJson(res, 200, { secretKey });
  }

  if (method === 'POST' && first === 'discover' && second === 'reset') {
    me.passed = [];
    save();
    return sendJson(res, 200, {});
  }

  if (method === 'POST' && first === 'discover' && second) {
    rateLimit(`swipe:${me.username}`, 200, 60 * 60 * 1000);
    const other = otherUser(me, second);
    if (other === me || !other.discoverable || !me.discoverable) fail(404, 'No one by that username.');
    if (!Array.isArray(me.passed)) me.passed = [];
    let match = false;
    if (body.like === true) {
      friendAction(me, other.username, 'request');
      match = areFriends(me, other);
    } else {
      addOnce(me.passed, other.username);
      save();
    }
    return sendJson(res, 200, { match });
  }

  if (method === 'POST' && first === 'delete-account') {
    rateLimit(`delete:${me.username}`, 5, 10 * 60 * 1000);
    if (!(await passwordMatches(me, body.password))) fail(403, 'That password is not right.');
    eraseUser(me);
    res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
    return sendJson(res, 200, {});
  }

  if (method === 'POST' && first === 'admin') {
    requireAdmin(me);
    if (second === 'reports') {
      const report = db.reports.find((r) => r.id === third);
      const status = { dismiss: 'dismissed', resolve: 'resolved', reopen: 'open' }[body.action];
      if (!report || !status) fail(404, 'Not found.');
      Object.assign(report, { status, note: status === 'open' ? '' : `Handled by @${me.username}` });
      save();
      return sendJson(res, 200, {});
    }
    if (second === 'users') {
      const target = findUser(third);
      if (!target) fail(404, 'No one by that username.');
      if (isAdmin(target)) fail(409, 'Admins cannot be changed here.');
      if (body.action === 'suspend') suspendUser(target);
      else if (body.action === 'unsuspend') target.suspended = false;
      else if (body.action === 'delete') eraseUser(target);
      else fail(400, 'Unknown action.');
      save();
      return sendJson(res, 200, {});
    }
  }

  if (method === 'POST' && first === 'logout') {
    delete db.sessions[sha256(readCookie(req, 'sid'))];
    save();
    res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
    return sendJson(res, 200, {});
  }

  if (method === 'PATCH' && first === 'me') {
    if (typeof body.discoverable === 'boolean') me.discoverable = body.discoverable;
    const name = cleanText(body.name, 40);
    if (name) me.name = name;
    if (typeof body.bio === 'string') me.bio = cleanText(body.bio, 500);
    if (['friends', 'everyone'].includes(body.aboutVisibility)) me.aboutVisibility = body.aboutVisibility;
    if (['off', 'friends', 'everyone'].includes(body.locationSharing)) {
      me.locationSharing = body.locationSharing;
      if (me.locationSharing === 'off') me.location = null; // forget it at once
    }
    save();
    emit(me.username, 'refresh');
    me.friends.forEach((n) => emit(n, 'refresh'));
    return sendJson(res, 200, {});
  }

  if (method === 'POST' && first === 'location') {
    const { lat, lon } = body;
    if (me.locationSharing === 'off') fail(409, 'Location sharing is off.');
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      fail(400, 'That location does not look right.');
    }
    // Rounded to roughly 1 km before it is ever stored.
    me.location = { lat: Math.round(lat * 100) / 100, lon: Math.round(lon * 100) / 100, at: Date.now() };
    save();
    return sendJson(res, 200, {});
  }

  if (method === 'POST' && first === 'friends' && second) {
    friendAction(me, second, body.action);
    return sendJson(res, 200, {});
  }

  if (method === 'POST' && first === 'push-subscription') {
    if (!PUSH_ENABLED) fail(503, 'Background push is not configured for this site.');
    if (body.action === 'unsubscribe') {
      const endpoint = typeof body.endpoint === 'string' ? body.endpoint : '';
      const subscriptions = db.pushSubscriptions?.[me.username] || [];
      db.pushSubscriptions[me.username] = subscriptions.filter((item) => item.endpoint !== endpoint);
      if (!db.pushSubscriptions[me.username].length) delete db.pushSubscriptions[me.username];
      save();
      return sendJson(res, 200, {});
    }
    if (body.action !== 'subscribe') fail(400, 'Unknown push subscription action.');
    const subscription = body.subscription;
    if (!subscription || typeof subscription.endpoint !== 'string' || subscription.endpoint.length > 2048
      || typeof subscription.keys?.p256dh !== 'string' || subscription.keys.p256dh.length > 256
      || typeof subscription.keys?.auth !== 'string' || subscription.keys.auth.length > 256) {
      fail(400, 'That push subscription is invalid.');
    }
    let endpoint;
    try { endpoint = new URL(subscription.endpoint); } catch { fail(400, 'That push subscription is invalid.'); }
    const host = endpoint.hostname.toLowerCase();
    const supportedPushHost = host === 'fcm.googleapis.com'
      || host.endsWith('.push.services.mozilla.com')
      || host === 'web.push.apple.com'
      || host.endsWith('.notify.windows.com');
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password
      || (endpoint.port && endpoint.port !== '443') || !supportedPushHost) {
      fail(400, 'That push service is not supported.');
    }
    if (!db.pushSubscriptions) db.pushSubscriptions = {};
    const subscriptions = db.pushSubscriptions[me.username] || [];
    db.pushSubscriptions[me.username] = [
      ...subscriptions.filter((item) => item.endpoint !== subscription.endpoint),
      { endpoint: subscription.endpoint, keys: subscription.keys },
    ];
    save();
    return sendJson(res, 200, { enabled: true });
  }

  if (method === 'POST' && first === 'messages' && second) {
    const friend = requireFriend(me, second);
    rateLimit(`message:${me.username}`, 120, 60 * 1000);
    const text = cleanText(body.text, 4000);
    if (third === 'schedule') {
      rateLimit(`schedule:${me.username}`, 40, 60 * 60 * 1000);
      const scheduledAt = Date.parse(body.scheduledAt);
      if (!text) fail(400, 'Write a message first.');
      if (!Number.isFinite(scheduledAt) || scheduledAt < Date.now() + 60 * 1000
        || scheduledAt > Date.now() + 30 * DAY) fail(400, 'Choose a time between one minute and 30 days from now.');
      db.scheduledMessages.push({
        id: newId(), from: me.username, to: friend.username,
        text, at: scheduledAt, disappearAfter: body.disappearAfter,
      });
      save();
      return sendJson(res, 200, { scheduledAt });
    }
    let recommended = null;
    if (body.recommend) {
      const person = otherUser(me, body.recommend);
      if (person === me || person === friend || !isBlocked(friend, person)) recommended = person.username;
      else fail(409, 'That profile cannot be shared with them.');
    }
    const sticker = cleanText(body.sticker, 40);
    const play = playFields(body);
    if (!play && !text && !recommended && !sticker) fail(400, 'Write something first.');
    if (play?.buzz) rateLimit(`buzz:${me.username}`, 5, 60 * 1000);
    return sendJson(res, 200, addMessage(me, friend, {
      text, card: recommended, sticker: sticker || null, ...play, viewOnce: body.viewOnce === true && Boolean(text) && (!play || Boolean(play.buzz)) && !sticker && !recommended, disappearAfter: body.disappearAfter,
      ...replyTarget(body.replyTo, (m) => !m.groupId && between(m, me.username, friend.username)),
    }));
  }

  if (method === 'POST' && first === 'read' && second) {
    const friend = requireFriend(me, second);
    updateChatSettings(me, directChatKey(me.username, friend.username), { unread: false });
    emit(me.username, 'refresh');
    const unread = db.messages.filter((m) => m.from === friend.username && m.to === me.username && !m.read);
    unread.forEach((m) => { m.read = true; messageChanged(m); });
    return sendJson(res, 200, {});
  }

  if (method === 'POST' && first === 'typing' && second) {
    const friend = requireFriend(me, second);
    emit(friend.username, 'typing', { from: me.username });
    return sendJson(res, 200, {});
  }
  if (method === 'POST' && first === 'groupcall' && second) {
    const group = groupFor(me, second);
    const room = groupCalls.get(group.id) || new Set();
    for (const name of room) if (!isOnline(name) || !group.members.includes(name)) room.delete(name);
    const info = { group: group.id, groupName: group.name, from: me.username, name: me.name };
    if (body.kind === 'join') {
      if (room.size >= 8 && !room.has(me.username)) fail(409, 'This call is full (8 people).');
      const peers = [...room].filter((n) => n !== me.username);
      if (!room.size) {
        rateLimit(`call:${me.username}`, 10, 60 * 1000);
        for (const n of group.members.filter((m) => m !== me.username)) {
          emit(n, 'groupcall', { ...info, kind: 'invite' });
          sendPush(n, { title: group.name, body: `${me.name} started a group call`, url: `/#group/${group.id}` });
        }
      }
      room.add(me.username);
      groupCalls.set(group.id, room);
      return sendJson(res, 200, { peers });
    }
    if (body.kind === 'leave') {
      room.delete(me.username);
      if (!room.size) groupCalls.delete(group.id);
      for (const n of room) emit(n, 'groupcall', { ...info, kind: 'left' });
      return sendJson(res, 200, {});
    }
    if (body.kind !== 'signal' || !room.has(me.username) || !room.has(body.to) || JSON.stringify(body.data || {}).length > 20000) fail(400, 'Unknown call signal.');
    emit(body.to, 'groupcall', { ...info, kind: 'signal', data: body.data });
    return sendJson(res, 200, {});
  }

  if (method === 'POST' && first === 'ice-servers') return sendJson(res, 200, await iceServers());
  if (method === 'POST' && first === 'call' && second) {
    const friend = requireFriend(me, second);
    const kinds = ['invite', 'accept', 'decline', 'offer', 'answer', 'ice', 'end'];
    if (!kinds.includes(body.kind)) fail(400, 'Unknown call signal.');
    if (JSON.stringify(body.data || {}).length > 20000) fail(400, 'Call signal too large.');
    if (body.kind === 'invite') rateLimit(`call:${me.username}`, 10, 60 * 1000);
    emit(friend.username, 'call', { from: me.username, name: me.name, kind: body.kind, data: body.data || null });
    if (body.kind === 'invite' && !isOnline(friend.username)) {
      sendPush(friend.username, { title: me.name, body: 'Incoming voice call', url: `/#chat/${encodeURIComponent(me.username)}`, tag: `call-${me.username}` });
    }
    return sendJson(res, 200, { online: isOnline(friend.username) });
  }
  if (method === 'POST' && first === 'message' && third === 'timer') {
    const m = myMessage(me, second);
    if (m.from !== me.username || m.deleted) fail(403, 'You can only set a timer on your own messages.');
    if (m.groupId) groupFor(me, m.groupId);
    else requireFriend(me, m.to);
    const life = lifetimeOf(body.seconds);
    m.expiresAt = life && Date.now() + life;
    messageChanged(m);
    return sendJson(res, 200, {});
  }

  if (method === 'POST' && first === 'message' && third === 'react') {
    const m = myMessage(me, second);
    if (m.groupId) groupFor(me, m.groupId);
    else requireFriend(me, m.from === me.username ? m.to : m.from);
    if (!REACTIONS.includes(body.emoji) || m.deleted) fail(400, 'Cannot react to that.');
    if (m.reactions[me.username] === body.emoji) delete m.reactions[me.username];
    else m.reactions[me.username] = body.emoji;
    messageChanged(m);
    return sendJson(res, 200, {});
  }

  if (method === 'POST' && first === 'message' && third === 'vote') {
    const m = myMessage(me, second);
    if (m.groupId) groupFor(me, m.groupId);
    else requireFriend(me, m.from === me.username ? m.to : m.from);
    if (m.deleted || !m.poll || ![0, 1].includes(body.choice)) fail(400, 'Cannot vote on that.');
    m.poll.votes[me.username] = body.choice;
    messageChanged(m);
    return sendJson(res, 200, {});
  }

  if (method === 'DELETE' && first === 'message' && second) {
    const m = myMessage(me, second);
    if (m.from !== me.username) fail(403, 'You can only unsend your own messages.');
    clearPinIfMessage(m.id);
    deleteFile(m.file);
    Object.assign(m, { deleted: true, text: '', file: null, card: null, poll: null, buzz: false, reactions: {} });
    messageChanged(m);
    return sendJson(res, 200, {});
  }

  if (first === 'gallery' && second) {
    if (method === 'DELETE') {
      const item = me.gallery.find((g) => g.id === second);
      if (!item) fail(404, 'Not found.');
      remove(me.gallery, item);
      deleteFile(item.id);
      return sendJson(res, 200, {});
    }
    if (method === 'POST' && third === 'like') {
      const owner = otherUser(me, body.owner);
      const item = canSeeAbout(me, owner) && owner.gallery.find((g) => g.id === second);
      if (!item) fail(404, 'Not found.');
      if (item.likes.includes(me.username)) remove(item.likes, me.username);
      else item.likes.push(me.username);
      save();
      return sendJson(res, 200, {});
    }
  }

  if (method === 'POST' && first === 'stories' && second && third === 'view') {
    const story = db.stories.find((s) => s.id === second);
    if (!story || !canSeeStory(me, story)) fail(404, 'Not found.');
    if (story.owner !== me.username && !(story.views ||= []).includes(me.username)) {
      story.views.push(me.username);
      save();
      emit(story.owner, 'refresh');
    }
    return sendJson(res, 200, {});
  }

  // Saved stickers are copies, so they stay after the original message disappears.
  const copyFile = (id, purpose) => storeFile(newId(), fs.readFileSync(filePath(id)), { owner: me.username, type: db.files[id].type, purpose });
  if (method === 'POST' && first === 'stickers') {
    me.stickers ||= [];
    if (body.send) {
      if (!me.stickers.some((s) => s.id === body.send)) fail(404, 'That sticker is gone.');
      rateLimit(`message:${me.username}`, 120, 60 * 1000);
      const extra = () => ({ file: copyFile(body.send, 'sticker'), type: db.files[body.send].type, sticker: true, disappearAfter: body.disappearAfter });
      if (body.group) addGroupMessage(me, groupFor(me, body.group), extra());
      else { const friend = requireFriend(me, body.to); addMessage(me, friend, extra()); }
      return sendJson(res, 200, {});
    }
    const m = myMessage(me, body.messageId);
    if (!m.sticker || !m.file || m.viewOnce || m.deleted) fail(400, 'Only picture stickers can be saved.');
    if (me.stickers.some((s) => s.from === m.file || s.id === m.file)) return sendJson(res, 200, { already: true });
    if (me.stickers.length >= 100) fail(409, 'Your collection holds 100 stickers. Remove one first.');
    me.stickers.unshift({ id: copyFile(m.file, 'collection'), from: m.file });
    save();
    return sendJson(res, 200, {});
  }
  if (method === 'DELETE' && first === 'stickers' && second) {
    const found = (me.stickers || []).find((s) => s.id === second);
    if (!found) fail(404, 'That sticker is gone.');
    me.stickers.splice(me.stickers.indexOf(found), 1);
    deleteFile(found.id);
    save();
    return sendJson(res, 200, {});
  }

  if (method === 'DELETE' && first === 'avatar') {
    if (me.avatar) deleteFile(me.avatar);
    me.avatar = null;
    save();
    emit(me.username, 'refresh');
    me.friends.forEach((name) => emit(name, 'refresh'));
    return sendJson(res, 200, {});
  }

  if (method === 'DELETE' && first === 'stories' && second) {
    const story = db.stories.find((s) => s.id === second && s.owner === me.username);
    if (!story) fail(404, 'Not found.');
    remove(db.stories, story);
    deleteFile(story.file);
    deleteFile(story.voice);
    emit(me.username, 'refresh');
    me.friends.forEach((n) => emit(n, 'refresh'));
    return sendJson(res, 200, {});
  }


  fail(404, 'Not found.');
}

// ----------------------------------------------------------- static files ---

// Page shell is built here (not from a separate index.html) so the site always
// opens the same way and search engines get real title, description and text.
function publicOrigin(req) {
  if (APP_URL) return APP_URL;
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (!host) return '';
  const proto = (req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
  return `${proto}://${host}`.replace(/\/+$/, '');
}

function appPageHtml(req) {
  const origin = publicOrigin(req);
  const title = 'Shalba · chat and connect';
  const description = 'Shalba is a private chat app. Message friends, join groups, share moments, and stay in touch in the browser or as an installed app.';
  const canonical = origin ? `${origin}/` : '/';
  const image = origin ? `${origin}/icons/icon-512.png` : '/icons/icon-512.png';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${title}</title>
  <meta name="description" content="${description}">
  <meta name="application-name" content="Shalba">
  <meta name="theme-color" content="#061326">
  <meta name="robots" content="index,follow">
  <link rel="canonical" href="${canonical}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="Shalba">
  <meta property="og:title" content="${title}">
  <meta property="og:description" content="${description}">
  <meta property="og:url" content="${canonical}">
  <meta property="og:image" content="${image}">
  <meta name="twitter:card" content="summary">
  <meta name="twitter:title" content="${title}">
  <meta name="twitter:description" content="${description}">
  <meta name="twitter:image" content="${image}">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-title" content="Shalba">
  <meta name="apple-mobile-web-app-status-bar-style" content="default">
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="icon" href="/icons/icon-192.png" type="image/png">
  <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <div id="root">
    <div class="loader"><h1>Shalba</h1><div class="loader-dots"><i></i><i></i><i></i></div><p>Getting your chats ready…</p></div>
  </div>
  <div id="call-layer" hidden></div>
  <div id="modal-layer" hidden></div>
  <div id="toast" role="status" aria-live="polite" hidden></div>
  <noscript>
    <p style="max-width:28rem;margin:2rem auto;padding:1rem;font-family:system-ui,sans-serif">
      Shalba needs JavaScript to chat and call. Enable JavaScript, then reload this page.
    </p>
  </noscript>
  <script src="/music.js"></script>
  <script src="/app.js"></script>
</body>
</html>`;
}

const STATIC_FILES = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/cloud-pattern.svg': ['cloud-pattern.svg', 'image/svg+xml'],
  '/downloads/shalba-site.zip': ['shalba-site.zip', 'application/zip'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/music.js': ['music.js', 'text/javascript; charset=utf-8'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icons/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/icons/icon-192.png': ['icon-192.png', 'image/png'],
  '/icons/icon-512.png': ['icon-512.png', 'image/png'],
  '/icons/maskable-512.png': ['maskable-512.png', 'image/png'],
  '/icons/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'],
};

async function handleRequest(req, res) {
  // Lets the app tell our replies apart from the host's own "waking up" page.
  res.setHeader('X-Shalba-App', '1');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; frame-ancestors 'none'");
  try {
    const url = new URL(req.url, 'http://localhost');
    // The front door page (a separate static site) asks this before opening the app.
    if (url.pathname === '/api/ping') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      return sendJson(res, 200, { shalba: true });
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method === 'GET' && url.pathname.startsWith('/media/')) {
      const me = currentUser(req);
      if (!me) fail(401, 'Please sign in.');
      if (currentSession(req).locked) fail(423, 'Shalba is locked.');
      return sendMedia(req, res, me, url.pathname.slice('/media/'.length));
    }
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    // App shell (and password-reset URL) — no separate index.html file.
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/reset-password')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      return res.end(appPageHtml(req));
    }
    if (req.method === 'GET' && url.pathname === '/robots.txt') {
      const host = publicOrigin(req);
      const body = [
        'User-agent: *',
        'Allow: /',
        'Disallow: /api/',
        'Disallow: /media/',
        host ? `Sitemap: ${host}/sitemap.xml` : '',
        '',
      ].filter(Boolean).join('\n');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
      return res.end(body);
    }
    if (req.method === 'GET' && url.pathname === '/sitemap.xml') {
      const host = publicOrigin(req);
      const loc = host ? `${host}/` : '/';
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${loc}</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>
</urlset>
`;
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
      return res.end(xml);
    }
    if (req.method === 'GET' && has(STATIC_FILES, url.pathname)) {
      const [file, type] = STATIC_FILES[url.pathname];
      let body = fs.readFileSync(path.join(PUBLIC_DIR, file));
      const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' };
      // Send code and styles compressed, so phones download much less.
      if (!type.startsWith('image/png') && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
        body = zlib.gzipSync(body);
        headers['Content-Encoding'] = 'gzip';
      }
      res.writeHead(200, headers);
      return res.end(body);
    }
    fail(404, 'Not found.');
  } catch (error) {
    if (!(error instanceof HttpError)) console.error(error);
    if (res.headersSent) return res.destroy();
    sendJson(res, error.status || 500, {
      error: error instanceof HttpError ? error.message : 'Something went wrong on our side.',
    });
  }
}

// ------------------------------------------------------------ housekeeping ---

function processScheduledMessages(now = Date.now()) {
  const due = (db.scheduledMessages || []).filter((message) => message.at <= now);
  if (!due.length) return;
  for (const scheduled of due) {
    remove(db.scheduledMessages, scheduled);
    try {
      const sender = findUser(scheduled.from);
      if (!sender || sender.suspended) continue;
      if (scheduled.groupId) {
        const group = groupFor(sender, scheduled.groupId);
        addGroupMessage(sender, group, { text: scheduled.text, disappearAfter: scheduled.disappearAfter });
      } else {
        const friend = requireFriend(sender, scheduled.to);
        addMessage(sender, friend, { text: scheduled.text, disappearAfter: scheduled.disappearAfter });
      }
    } catch (error) {
      console.error('Could not deliver a scheduled message:', error.message);
    }
  }
  save();
}

function tidyUp() {
  const now = Date.now();
  expireMessages(now);
  for (const story of db.stories.filter((s) => s.at < now - DAY)) {
    deleteFile(story.file);
    deleteFile(story.voice);
    remove(db.stories, story);
  }
  for (const [key, session] of Object.entries(db.sessions)) {
    if (session.expires < now) delete db.sessions[key];
  }
  for (const user of Object.values(db.users)) {
    if (user.location && now - user.location.at > LOCATION_LIFETIME) user.location = null;
  }
  for (const [key, entry] of attempts) if (entry.reset < now) attempts.delete(key);
  save();
}
tidyUp();
setInterval(tidyUp, 60 * 1000).unref();
setInterval(processScheduledMessages, 5000).unref();
setInterval(expireMessages, 5000).unref();

// Camera, microphone and GPS need HTTPS everywhere except on localhost.
const { TLS_KEY, TLS_CERT } = process.env;
const server = TLS_KEY && TLS_CERT
  ? https.createServer({ key: fs.readFileSync(TLS_KEY), cert: fs.readFileSync(TLS_CERT) }, handleRequest)
  : http.createServer(handleRequest);

require('./store').ready.then(() => {
  server.listen(PORT, () => {
    console.log(`Shalba is running at ${TLS_KEY && TLS_CERT ? 'https' : 'http'}://localhost:${PORT}`);
  });
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    // Wait (up to 8 seconds) for the last save to reach the database before stopping.
    setTimeout(() => process.exit(0), 8000).unref();
    Promise.resolve(saveNow()).finally(() => process.exit(0));
  });
}
