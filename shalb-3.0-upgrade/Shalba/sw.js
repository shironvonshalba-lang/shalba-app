'use strict';

// Lets Shalba install like an app and open its screens even with no signal.
// Only the app's own files are kept. Messages, pictures and everything else
// private always come live from the server and are never stored here.

const CACHE = 'shalba-shell-v38';
const SHARED = 'shalba-shared'; // one picture, waiting for you to pick who gets it
const SHELL = ['/', '/styles.css', '/cloud-pattern.svg', '/app.js', '/music.js', '/icons/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE && key !== SHARED).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Another app shared a picture to Shalba (see share_target in the manifest).
  if (request.method === 'POST' && url.pathname === '/share-target') {
    event.respondWith((async () => {
      const file = (await request.formData()).get('picture');
      if (file && file.type.startsWith('image/')) {
        const box = await caches.open(SHARED);
        await box.put('/shared-picture', new Response(file, { headers: { 'Content-Type': file.type } }));
      }
      return Response.redirect('/?shared=1', 303);
    })());
    return;
  }
  if (request.method !== 'GET') return;
  const appPage = request.mode === 'navigate' && ['/', '/reset-password'].includes(url.pathname);
  if (!appPage && !SHELL.includes(url.pathname) && !url.pathname.startsWith('/icons/')) return; // api and media go straight out
  const key = appPage ? '/' : url.pathname;

  // Newest copy when the server is quick. If it is asleep, down or unreachable, open
  // the saved copy instead, so the app shows its own waiting screen, not the host's.
  const saved = caches.match(key);
  const live = fetch(request).then(async (response) => {
    if (!response.headers.get('X-Shalba-App')) throw new Error('not from Shalba');
    if (response.ok) await (await caches.open(CACHE)).put(key, response.clone());
    return response;
  });
  event.waitUntil(live.catch(() => {})); // still wakes the server and refreshes the saved copy

  event.respondWith(saved.then((copy) => {
    if (!copy) return live.catch(() => fetch(request));
    const slow = new Promise((resolve) => setTimeout(() => resolve(copy), 800));
    return Promise.race([live.catch(() => copy), slow]);
  }));
});

// One notification per unread message, so the number on the app icon matches what is unread.
const replyActions = [{ action: 'reply', type: 'text', title: 'Reply', placeholder: 'Message' }, { action: 'open', title: 'Open' }];

async function updateIconNumber() {
  if (!self.navigator?.setAppBadge) return; // Android draws the number from the notifications themselves
  const count = (await self.registration.getNotifications()).filter((item) => item.data?.chat).length;
  await (count ? self.navigator.setAppBadge(count) : self.navigator.clearAppBadge()).catch(() => {});
}

async function showMessage(message) {
  const chat = message.id && message.tag?.startsWith('shalba-chat-') ? message.tag : null;
  const tag = chat ? `${chat}:${message.id}` : message.tag || 'shalba-message';
  const [shown] = await self.registration.getNotifications({ tag });
  const options = {
    body: message.body || 'You have a new message.',
    icon: message.icon || '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag,
    actions: message.send ? replyActions : [{ action: 'open', title: 'Open' }],
    renotify: !shown && !message.quiet,
    silent: Boolean(message.quiet),
    data: { chat, url: message.url || '/', send: message.send, title: message.title, icon: message.icon, at: Date.now(), important: Boolean(message.important) },
  };
  if (message.buzz) options.vibrate = [400, 150, 400];
  await self.registration.showNotification(message.title || 'Shalba', options);
  await updateIconNumber();
}

self.addEventListener('push', (event) => {
  let message = {};
  try { message = event.data ? event.data.json() : {}; } catch { /* Empty push payloads use the fallback title. */ }
  event.waitUntil(showMessage(message));
});

// The open app asks for the same style of notification.
self.addEventListener('message', (event) => {
  if (event.data?.type === 'notify') event.waitUntil(showMessage(event.data.message));
});

// Replying counts as reading: the whole chat leaves the notification bar.
async function sendReply(notification, text) {
  const { data, tag } = notification;
  const post = async (url, body) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shalba': '1' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error();
  };
  try {
    await post(data.send, { text });
  } catch {
    await self.registration.showNotification(data.title || 'Shalba', {
      body: `Not sent: ${text} (open Shalba to try again)`,
      icon: data.icon || '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag,
      actions: replyActions,
      data,
    });
    return;
  }
  const direct = data.send.match(/^\/api\/messages\/([^/]+)$/);
  if (direct) await post(`/api/read/${direct[1]}`, {}).catch(() => {});
  notification.close();
  const all = await self.registration.getNotifications();
  all.filter((item) => data.chat && item.data?.chat === data.chat).forEach((item) => item.close());
  await updateIconNumber();
}

self.addEventListener('notificationclick', (event) => {
  const text = event.reply?.trim();
  if (event.action === 'reply' && text && event.notification.data?.send?.startsWith('/api/')) {
    event.waitUntil(sendReply(event.notification, text));
    return;
  }
  event.notification.close();
  event.waitUntil(updateIconNumber());
  const destination = new URL(event.notification.data?.url || '/', self.location.origin);
  if (destination.origin !== self.location.origin) return;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
    const open = clients.find((client) => new URL(client.url).origin === self.location.origin);
    if (open) return open.navigate(destination.href).then(() => open.focus());
    return self.clients.openWindow(destination.href);
  }));
});
