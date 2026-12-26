'use strict';

// Everything you see on screen. Text from other people is only ever inserted as
// plain text (never as HTML), so nobody can sneak code into your page.

const clientId = Array.from(crypto.getRandomValues(new Uint8Array(12)), (n) => n.toString(16).padStart(2, '0')).join('');

let state = null;      // what the server last told us about "me"
let view = 'chats';    // chats | groups | friends (People) | me (You) | profile | admin
let youTab = 'gallery';    // You page: gallery | settings
let chatWith = null;
let inboxSearch = '';   // what is typed in the inbox search box
let inboxFilter = 'all'; // all | unread
let inboxParts = null;  // inbox pieces we update in place
let replyingTo = null;  // the message being answered
let groupWith = null;   // username of the open conversation
let showArchivedChats = false;
let showArchivedGroups = false;
let profileName = null;
let messages = [];     // messages of the open conversation
let stream = null;     // live event stream
let chatParts = null;  // pieces of the open chat we update in place
let recorder = null;   // active voice-note recording
let shownOnce = null;  // temporary URL of a view-once picture
let drafts = {};       // unsaved edits on the You page, kept across redraws
let installPrompt = null; // the browser's "install this app" offer, when it makes one
let pushReady = false;
let retryTimer = null;
let lockInfo = { enabled: false };
let hiddenAt = 0;
const CHAT_BACKGROUNDS = [
  ['Midnight', '#091b35'], ['Navy', '#102f57'], ['Royal Blue', '#2768a8'],
  ['Azure', '#3979b8'], ['Silver Blue', '#8fa9c5'],
];
let shownBackgroundRequest = null;

// ------------------------------------------------------------ tiny helpers ---

// h('div', { class: 'x', onclick: fn }, 'text', otherNode)
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'class') node.className = value;
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }

  node.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

async function requestMediaPermission(kind) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Camera and microphone access need HTTPS and a supported browser.');
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: kind === 'microphone',
      video: kind === 'camera',
    });
    toast(`${kind === 'camera' ? 'Camera' : 'Microphone'} allowed. Change saved access in your browser or device settings.`);
  } catch (error) {
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
      throw new Error(`Allow ${kind} access in your browser or device settings to use it in Shalba.`);
    }
    throw error;
  } finally {
    stream?.getTracks().forEach((track) => track.stop());
  }
}

function deviceAccessBox() {
  return h('div', { class: 'box' },
    h('h3', {}, 'Microphone and photos'),
    h('p', { class: 'muted' }, 'Shalba asks for the microphone only when you record a voice message. Your browser or device may offer one-time or remembered access; change it later in its site permissions.'),
    h('div', { class: 'row' },
      btn('Check microphone access', () => requestMediaPermission('microphone'))),
    h('p', { class: 'muted' }, 'Photos and videos open in your device’s file/gallery picker when you tap an upload button. Browsers do not let websites keep permanent access to your entire gallery; choose files each time.'));
}

function passwordField(props = {}) {
  const input = h('input', { ...props, type: 'password' });
  const toggle = h('button', {
    type: 'button', class: 'password-toggle',
    'aria-label': 'Show password', title: 'Show password',
  },
    h('span', { class: 'glasses-icon', 'aria-hidden': 'true' },
      h('span', { class: 'glasses-lens' }),
      h('span', { class: 'glasses-lens' })));
  toggle.addEventListener('click', () => {
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    toggle.classList.toggle('password-visible', !showing);
    toggle.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
    toggle.title = showing ? 'Show password' : 'Hide password';
  });
  const field = h('div', { class: 'password-field' }, input, toggle);
  Object.defineProperty(field, 'value', {
    get: () => input.value,
    set: (value) => { input.value = value; },
  });
  return field;
}

function applyViewportFit() {
  const viewport = window.visualViewport;
  // Pinch-zooming must not shrink the layout, so undo the zoom factor.
  const height = viewport ? viewport.height * (viewport.scale || 1) : window.innerHeight;
  document.documentElement.style.setProperty('--app-height', `${Math.round(height)}px`);
}

applyViewportFit();
window.addEventListener('resize', applyViewportFit);
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', applyViewportFit);
  window.visualViewport.addEventListener('scroll', applyViewportFit);
}

async function api(url, { method = 'GET', body, file, retries = 0, timeoutMs = 0 } = {}) {
  const headers = { 'X-Shalba': '1' };
  let payload;
  if (file) {
    const purpose = new URL(url, location.origin).searchParams.get('purpose');
    file = await
    shrinkImage(file, purpose);
    const limit = { avatar: 5, 'chat-image': 5, 'story-voice': 5, sticker: 12 }[purpose] || 40;
    if (file.size > limit * 1024 * 1024) throw new Error(`That file is too big (limit ${limit} MB).`);
    headers['Content-Type'] = file.type || 'application/octet-stream';
    payload = file;
  } else if (body) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let response;
  for (let attempt = 0; ; attempt += 1) {
    try {
      response = await fetch(url, {
        method, headers, body: payload, redirect: 'error',
        ...(timeoutMs && typeof AbortSignal.timeout === 'function' ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      });
    } catch (error) {
      if (attempt < retries && (error instanceof TypeError || error.name === 'TimeoutError')) {
        await new Promise((resolve) => setTimeout(resolve, 500 * (2 ** attempt)));
        continue;
      }
      if (attempt > 0 && (error instanceof TypeError || error.name === 'TimeoutError')) {
        throw new TypeError('Shalba is taking longer than usual to respond. Please try again; you are still on this page.');
      }
      throw error;
    }
    // Anything without our mark came from the host while the server is asleep or down.
    const notOurs = !response.headers.get('x-shalba-app') && (response.ok || [502, 503, 504].includes(response.status));
    if (attempt < retries && (notOurs || [502, 503, 504].includes(response.status))) {
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, 500 * (2 ** attempt)));
      continue;
    }
    if (notOurs) {
      await response.body?.cancel();
      throw new TypeError('Shalba is reconnecting. Please try again in a moment.');
    }
    break;
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (retries && [502, 503, 504].includes(response.status)) {
      throw new TypeError('Shalba is taking longer than usual to respond. Please try again; you are still on this page.');
    }
    if (response.status === 401 && state) signedOut();
    if (response.status === 423) showLock();
    throw Object.assign(new Error(data.error || 'Something went wrong.'), { status: response.status });
  }
  return data;
}

// Waits until our own server answers, calling onWaiting each time it has not.
async function whenAwake(onWaiting) {
  for (let tries = 1; ; tries += 1) {
    try {
      const response = await fetch('/api/state', {
        headers: { 'X-Shalba': '1' },
        ...(typeof AbortSignal.timeout === 'function' ? { signal: AbortSignal.timeout(8000) } : {}),
      });
      await response.body?.cancel();
      if (response.headers.get('x-shalba-app') && ![502, 503, 504].includes(response.status)) return;
    } catch { /* not reachable yet */ }
    onWaiting(tries);
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
}

let toastTimer;
function toast(text) {
  const box = document.getElementById('toast');
  box.textContent = text;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, 4000);
}

// Runs an action and shows any problem to the person instead of failing quietly.
const attempt = (action) => async (...args) => {
  try { await action(...args); } catch (error) { toast(error.message); }
};

const post = (url, body = {}, options = {}) => api(url, { method: 'POST', body, ...options });
const btn = (label, action, cls = '', title = '') =>
  h('button', { type: 'button', class: cls, title, onclick: attempt(action) }, label);

function avatar(person, big = false) {
  const fresh = state?.moments?.some((m) => m.user.username === person.username && (!m.seen || person.username === state.me.username));
  return h('div', { class: `avatar${big ? ' big' : ''}${fresh ? ' has-moment' : ''}` },
    person.avatar
      ? h('img', { src: person.avatar, alt: '' })
      : h('div', { class: 'initial' }, (Array.from(person.name)[0] || '?').toUpperCase()),
    h('span', {
      class: `dot ${person.online ? 'online' : 'offline'}`,
      title: person.online ? 'Online' : 'Offline',
      'data-presence': person.username,
    }));
}

function personRow(person, subtitle, actions = [], onclick = () => openProfile(person.username)) {
  const row = h('div', {
    class: `person clickable${view === 'chats' && chatWith === person.username ? ' selected' : ''}`,
    onclick,
  },
    avatar(person),
    h('div', { class: 'grow' },
      h('div', {}, h('strong', {}, person.name)),
      h('div', { class: 'muted' }, subtitle || `@${person.username}`)),
    h('div', { class: 'row', onclick: (e) => e.stopPropagation() }, actions));
  bindLongPress(row, person);
  return row;
}

function bindLongPress(node, person) {
  let timer = null;
  let origin = null;
  let consumed = false;
  let lastTriggered = 0;
  const clear = () => {
    clearTimeout(timer);
    timer = null;
    origin = null;
  };
  node.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)
      || event.target.closest('button, a, input, textarea, select')) return;
    origin = { x: event.clientX, y: event.clientY };
    timer = setTimeout(() => {
      consumed = true;
      lastTriggered = Date.now();
      openPersonMenu(person);
    }, 550);
  });
  node.addEventListener('pointermove', (event) => {
    if (origin && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 12) clear();
  });
  node.addEventListener('pointerup', clear);
  node.addEventListener('pointercancel', clear);
  node.addEventListener('pointerleave', clear);
  node.addEventListener('click', (event) => {
    if (!consumed) return;
    consumed = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  node.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    if (Date.now() - lastTriggered < 1000) return;
    lastTriggered = Date.now();
    openPersonMenu(person);
  });
}

function openPersonMenu(person) {
  const username = person.username;
  const friend = friendOf(username);
  const setting = async (action, value) => {
    await post(`/api/chat-settings/direct/${encodeURIComponent(username)}`, { action, value });
    closeModal();
    await refresh();
  };
  const actions = [
    btn('View profile', () => { closeModal(); openProfile(username); }),
    friend && btn('Message', () => { closeModal(); openChat(username); }, 'primary'),
    friend && btn(friend.chat?.favorite ? 'Remove from favourites' : 'Add to favourites',
      () => setting('favorite', !friend.chat?.favorite)),
    friend && btn(friend.chat?.archived ? 'Unarchive chat' : 'Archive chat',
      () => setting('archive', !friend.chat?.archived)),
    friend && btn('Mark as unread', () => setting('unread', true)),
    friend && btn(friend.chat?.muted ? 'Unmute notifications' : 'Mute notifications',
      () => setting('mute', !friend.chat?.muted)),
  ].filter(Boolean);
  openModal(
    h('h2', {}, `${person.name} · actions`),
    h('p', { class: 'muted' }, 'Long-press or right-click a person to open these actions.'),
    h('div', { class: 'person-actions-menu' }, actions));
}

async function downloadMedia(url, name, id) {
  const link = h('a', { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  if (!id) return;
  await post(`/api/live-media/save/${id}`);
  await refresh();
}

// Our own menu for videos and voice messages. The browser's menu cannot take extra choices.
function mediaMenuButton(player, url, type, id) {
  const kind = type.startsWith('video/') ? 'video' : 'voice message';
  const ending = type.split(';')[0].split('/')[1].replace('mpeg', 'mp3');
  const name = `shalba-${kind.replace(' ', '-')}.${ending}`;
  const choose = (title, ...choices) => openModal(h('h2', {}, title), h('div', { class: 'person-actions-menu' }, choices));
  const download = () => { closeModal(); return downloadMedia(url, name, id); };
  const speed = () => choose('Playback speed', [0.5, 1, 1.5, 2].map((rate) =>
    btn(`${rate}×${player.playbackRate === rate ? ' ✓' : ''}`, () => { player.defaultPlaybackRate = player.playbackRate = rate; closeModal(); })));
  const send = async (friend, once) => {
    closeModal();
    toast('Sending…');
    const response = await fetch(url);
    if (!response.ok) throw new Error('That file is no longer available.');
    const file = new File([await response.blob()], name, { type });
    await api(`/api/upload?${new URLSearchParams({ purpose: 'message', to: friend.username, name, viewOnce: once ? '1' : '0' })}`, { method: 'POST', file });
    toast(once ? `Sent to ${friend.name} as view once` : `Sent to ${friend.name}`);
    await refresh();
  };
  const share = (once) => choose(once ? 'Share as view once' : 'Share with a friend', state.friends.length
    ? state.friends.map((friend) => btn(friend.name, () => send(friend, once)))
    : h('p', { class: 'muted' }, 'Add a friend first.'));
  // Tap Share to send normally; press and hold it to send as view once.
  const shareButton = () => {
    const button = btn('Share (hold for view once)', () => { if (!held()) share(false); });
    const held = holdForOnce(button, () => share(true));
    return button;
  };
  const more = btn('⋮', () => choose(kind === 'video' ? 'Video' : 'Voice message',
    btn('Download', download), btn('Playback speed', speed), shareButton()), 'media-more', 'More options');
  more.setAttribute('aria-label', 'More options');
  return more;
}

function mediaElement(url, type, { zoom = true, menu = false, id = '' } = {}) {
  if (type.startsWith('video/')) {
    const video = h('video', { src: url, controls: true, playsInline: true, preload: 'metadata' });
    video.setAttribute('controlsList', 'nodownload noplaybackrate noremoteplayback');
    video.setAttribute('disablePictureInPicture', '');
    return menu ? h('div', { class: 'media-wrap' }, video, mediaMenuButton(video, url, type, id)) : video;
  }
if (type.startsWith('audio/')) {
  const audio = h('audio', { src: url, preload: 'metadata' });
  const btn = h('button', { class: 'voice-play', type: 'button', 'aria-label': 'Play voice message' }, icon('play', 20));
  const bars = h('div', { class: 'voice-bars' },
    Array.from({ length: 28 }, (_, i) => {
      const n = url.charCodeAt(i % url.length) + i * 7;
      return h('span', { style: `height:${6 + (n % 18)}px` });
    }));
  const time = h('span', { class: 'voice-time' }, '0:00');
  const fmt = s => isFinite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '0:00';
  const paint = () => {
    const r = audio.duration ? audio.currentTime / audio.duration : 0;
    [...bars.children].forEach((b, i) => b.classList.toggle('played', i / 28 <= r));
    time.textContent = fmt(audio.currentTime || audio.duration || 0);
  };
  // Recorded voice notes often report no length until the player has jumped to the end once.
  audio.onloadedmetadata = () => {
    if (audio.duration !== Infinity) return paint();
    audio.ontimeupdate = () => { audio.ontimeupdate = paint; audio.currentTime = 0; paint(); };
    audio.currentTime = 1e101;
  };
  audio.onplay = () => { const tick = () => { paint(); if (!audio.paused) requestAnimationFrame(tick); }; tick(); };
  audio.onpause = () => btn.replaceChildren(icon('play', 20));
  const seek = (e) => {
    if (!Number.isFinite(audio.duration)) return;
    const box = bars.getBoundingClientRect();
    audio.currentTime = Math.min(1, Math.max(0, (e.clientX - box.left) / box.width)) * audio.duration;
    paint();
  };
  bars.addEventListener('pointerdown', (e) => { bars.setPointerCapture(e.pointerId); seek(e); });
  bars.addEventListener('pointermove', (e) => { if (bars.hasPointerCapture(e.pointerId)) seek(e); });
  audio.ontimeupdate = paint;
  audio.onended = () => { btn.replaceChildren(icon('play', 20)); audio.currentTime = 0; paint(); };
  btn.onclick = () => {
    document.querySelectorAll('.msg-audio audio').forEach(a => { if (a !== audio) a.pause(); });
    if (audio.paused) { audio.play(); btn.replaceChildren(icon('pause', 20)); }
    else { audio.pause(); btn.replaceChildren(icon('play', 20)); }
  };
  return h('div', { class: 'msg-audio' }, btn, bars, time, audio, menu ? mediaMenuButton(audio, url, type, id) : null);
}
  if (!type.startsWith('image/')) return h('a', { class: 'doc-link', href: url, download: '', onclick: attempt(async () => { if (id) await post(`/api/live-media/save/${id}`); }) }, icon('doc'), 'Download document');
  return h('img', {
    src: url, alt: 'Shared picture', class: zoom ? 'zoom' : '',
    onclick: zoom ? () => openModal(h('img', { src: url, alt: 'Shared picture' }), menu ? btn('Download', () => downloadMedia(url, `shalba-picture.${type.split('/')[1]}`, id), 'primary') : null) : () => {},
  });
}

// Opens the file chooser and uploads whatever the person picks.
function pickFile(accept, getParams, sent) {
  const input = h('input', { type: 'file', accept });
  input.onchange = attempt(async () => {
    let file = input.files[0];
    if (!file) return;
       const picked = await waPreview(file);
    if (!picked) return;
    file = picked.file;    const params = getParams(file);
    if (!params) return;
        if (picked.caption) params.caption = picked.caption;
    params.name = params.name || file.name;
    toast('Uploading…');
    await api(`/api/upload?${new URLSearchParams(params)}`, { method: 'POST', file });
    toast('Uploaded');
    sent?.();
    if (params.purpose !== 'message') await refresh();
  });
  input.click();
}
function openModal(...content) {
  const layer = document.getElementById('modal-layer');
  layer.replaceChildren(h('div', { class: 'modal' }, content, h('p', {}), btn('Close', closeModal)));
  layer.hidden = false;
}

function closeModal() {
  const layer = document.getElementById('modal-layer');
  layer.replaceChildren();
  layer.hidden = true;
  if (shownOnce) URL.revokeObjectURL(shownOnce);
  shownOnce = null;
}

const friendOf = (username) => state.friends.find((f) => f.username === username);
const friendDo = async (username, action) => {
  await post(`/api/friends/${username}`, { action });
  if (action === 'request') toast('Friend request sent');
  await refresh();
};

async function toggleImportant(username) {
  await post(`/api/friends/${username}`, { action: 'important' });
  await refresh();
}

async function restorePushSubscription() {
  if (!state?.me.pushEnabled || !('serviceWorker' in navigator) || !('PushManager' in window)
    || !('Notification' in window) || Notification.permission !== 'granted') return;
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  pushReady = Boolean(subscription);
  if (subscription) {
    await post('/api/push-subscription', { action: 'subscribe', subscription: subscription.toJSON() });
  }
  if (view === 'me' && youTab === 'settings') render();
}

async function removePushSubscription() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (subscription) {
    await post('/api/push-subscription', { action: 'unsubscribe', endpoint: subscription.endpoint });
    await subscription.unsubscribe();
  }
  pushReady = false;
}

function importantButton(person) {
  const important = Boolean(person.important);
  return btn(important ? '★' : '☆', () => toggleImportant(person.username), 'quiet priority-star',
    important ? 'Remove from important friends' : 'Mark as an important friend');
}

// ---------------------------------------------------------------- sign in ---

function showCard(...content) {
  document.getElementById('root').replaceChildren(h('div', { class: 'welcome' }, content));
}

function renderWelcome(mode = 'signin') {
  if (mode === 'forgot') return renderForgot();
  const joining = mode === 'join';
  const username = h('input', { name: 'username', required: true, maxLength: 20, autocomplete: 'username' });
  const name = h('input', { name: 'name', maxLength: 40 });
  const password = passwordField({
    required: true, minLength: joining ? 8 : 1,
    autocomplete: joining ? 'new-password' : 'current-password',
  });
  const adult = h('input', { type: 'checkbox', required: joining });

  const form = h('form', {
    onsubmit: attempt(async (event) => {
      event.preventDefault();
      const endpoint = joining ? '/api/register' : '/api/login';
      // If the server dozed off while the form was open, wait here and keep what was typed.
      const submit = event.target.querySelector('button[type=submit]');
      const label = submit.textContent;
      if (submit.disabled) return;
      submit.disabled = true;
      try {
        await whenAwake(() => { submit.textContent = 'Connecting…'; });
      } finally {
        submit.disabled = false;
        submit.textContent = label;
      }
      const result = await post(endpoint, {
        username: username.value, name: name.value,
        password: password.value, adult: adult.checked,
      }, joining ? {} : { retries: 4, timeoutMs: 15000 });
      if (!joining) return start();
      showSecretKey(result.secretKey, 'Save this now. It is shown only once.', start);
    }),
  },
    h('label', {}, joining ? 'Pick a username (others search for this)' : 'Username', username),
    joining && h('label', {}, 'Display name', name),
    h('label', {}, 'Password', password),
    joining && h('label', { class: 'check' }, adult, 'I am 18 or older'),
    h('button', { type: 'submit', class: 'primary' }, joining ? 'Create account' : 'Sign in'));

  showCard(
    h('div', { class: 'welcome-brand' }, logo(), h('h1', {}, 'Shalba')),
    h('p', { class: 'muted' }, 'Chat, share moments and meet your people'),
    form,
    !joining && btn('Forgot your password?', () => renderWelcome('forgot'), 'quiet'),
    btn(joining ? 'I already have an account' : 'New here? Create an account', () => renderWelcome(joining ? 'signin' : 'join'), 'quiet'));
}

function renderForgot() {
  const username = h('input', { required: true, maxLength: 20, autocomplete: 'username' });
  const key = h('input', { required: true, maxLength: 40, autocomplete: 'off', autocapitalize: 'characters', spellcheck: false, placeholder: 'SHLB-XXXX-XXXX-XXXX-XXXX' });
  const password = passwordField({ required: true, minLength: 8, autocomplete: 'new-password' });
  const confirm = passwordField({ required: true, minLength: 8, autocomplete: 'new-password' });
  const form = h('form', {
    onsubmit: attempt(async (event) => {
      event.preventDefault();
      if (password.value !== confirm.value) throw new Error('Passwords do not match.');
      const { secretKey } = await post('/api/reset-password', { username: username.value, key: key.value, password: password.value });
      showSecretKey(secretKey, 'Password changed! Your old key is used up, so save this new one.', () => {
        history.replaceState(null, '', '/');
        renderWelcome();
      });
    }),
  },
    h('label', {}, 'Your username', username),
    h('label', {}, 'Your secret key', key),
    h('label', {}, 'New password (at least 8 characters)', password),
    h('label', {}, 'Confirm new password', confirm),
    h('button', { type: 'submit', class: 'primary' }, 'Reset password'));
  showCard(
    h('h1', {}, 'Reset password'),
    h('p', { class: 'muted' }, 'Enter your username and the secret key you saved when you joined.'),
    form,
    btn('Back to sign in', () => { history.replaceState(null, '', '/'); renderWelcome(); }, 'quiet'));
}

// Shown once: the server keeps only a fingerprint of the key.
function showSecretKey(secretKey, message, done) {
  closeModal();
  const saved = h('input', { type: 'checkbox' });
  const next = btn('Continue', done, 'primary');
  next.disabled = true;
  saved.onchange = () => { next.disabled = !saved.checked; };
  const file = URL.createObjectURL(new Blob([`Shalba secret key\n${secretKey}\n`], { type: 'text/plain' }));
  showCard(
    h('h1', {}, 'Your secret key 🔑'),
    h('p', { class: 'muted' }, message),
    h('code', { class: 'secret-key' }, secretKey),
    h('div', { class: 'row' },
      btn('Copy', async () => { await navigator.clipboard.writeText(secretKey); toast('Key copied'); }),
      h('a', { class: 'link-button', href: file, download: 'shalba-secret-key.txt' }, 'Download')),
    h('p', { class: 'muted' }, 'Without it, a forgotten password cannot be reset. Never share it with anyone.'),
    h('label', { class: 'check' }, saved, 'I have saved my key somewhere safe'),
    next);
}

const logo = () => h('img', { class: 'logo', src: '/icons/icon-192.png', alt: '', width: 88, height: 88 });

// --------------------------------------------------------------- discover ---

function usernameFinder() {
  const field = h('input', { type: 'search', placeholder: 'Type a username', 'aria-label': 'Find by username', maxLength: 20 });
  const find = attempt(async () => {
    const name = field.value.trim().replace(/^@/, '').toLowerCase();
    if (name) await openProfile(name);
  });
  field.onkeydown = (e) => { if (e.key === 'Enter') find(); };
  return h('div', {}, field, btn('View profile', find, 'primary'));
}

async function renderDiscover(main) {
  const page = h('div', { class: 'page discover' });
  main.append(page);
  const suggestion = h('div', {});
  page.append(
    h('h3', {}, 'Find by username'), usernameFinder(),
    h('h3', {}, 'Suggested for you'), suggestion,
    h('h3', {}, 'Friends nearby'), ...nearbyPanel());

  const setDiscoverable = async (on) => {
    await api('/api/me', { method: 'PATCH', body: { discoverable: on } });
    state.me.discoverable = on;
    render();
  };
  if (!state.me.discoverable) {
    suggestion.append(h('div', { class: 'box suggestion' },
      h('h2', {}, 'Meet someone new'),
      h('p', { class: 'muted' }, 'Turn on suggestions and Shalba will pick people who did the same. They see your name, username and picture, plus your About text if it is set to Everyone.'),
      btn('Turn on suggestions', () => setDiscoverable(true), 'primary')));
    return;
  }

  let people = [];
  let last = null;
  // A fresh random pick each time, never the same person twice in a row.
  const suggest = async () => {
    ({ people } = await api('/api/discover'));
    const choices = people.length > 1 ? people.filter((p) => p.username !== last) : people;
    const person = choices[Math.floor(Math.random() * choices.length)];
    if (!person) {
      suggestion.replaceChildren(h('div', { class: 'box suggestion' },
        h('p', { class: 'muted' }, 'No one new to suggest right now.'),
        btn('Invite a friend', () => shareProfile(state.me.username), 'primary'),
        btn('Try again', suggest, 'quiet')));
      return;
    }
    last = person.username;
    suggestion.replaceChildren(h('div', { class: 'box suggestion' },
      avatar(person, true),
      h('h2', {}, person.name),
      h('p', { class: 'muted' }, `@${person.username}`),
      person.bio ? h('p', {}, person.bio) : null,
      h('div', { class: 'suggestion-actions' },
        btn('Add friend', async () => {
          const { match } = await post(`/api/discover/${person.username}`, { like: true });
          toast(match ? `You and ${person.name} are now friends` : `Friend request sent to ${person.name}`);
          await suggest();
        }, 'primary'),
        btn('Suggest someone else', suggest))));
  };
  page.append(btn('Turn off suggestions', () => setDiscoverable(false), 'quiet'));
  await suggest();
}

// Our own waiting screen, shown until the server is ready.
function renderWaking(tries = 0) {
  const tips = ['Getting your chats ready…', 'Tip: double tap a message to love it ❤️', 'Tip: swipe a message to reply ↩', 'Almost there…'];
  document.getElementById('root').replaceChildren(h('div', { class: 'loader' },
    h('h1', {}, 'Shalba'),
    h('div', { class: 'loader-dots', 'aria-hidden': 'true' }, h('i', {}), h('i', {}), h('i', {})),
    h('p', { role: 'status' }, navigator.onLine === false ? 'You’re offline. We’ll carry on when you’re back.' : tips[Math.floor(tries / 3) % tips.length])));
}

function renderOffline() {
  showCard(
    h('h1', {}, 'Shalba'),
    h('p', {}, 'You seem to be offline.'),
    h('p', { class: 'muted' }, 'Check your connection and try again.'),
    btn('Try again', start, 'primary'));
  // Carries on by itself once the connection is back.
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { if (!state) start(); }, 5000);
}

function signedOut() {
  stream?.close();
  stream = null;
  closeModal();
  stopRecording(false);
  state = null;
  drafts = {};
  chatWith = null;
  groupWith = null;
  chatParts = null;
  view = 'chats';
  renderWelcome();
}

// ------------------------------------------------------------------ icons ---

// Simple line icons. These are fixed drawings of our own, never anything a person typed.
const ICONS = {
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2',
  doc: 'M6 3h8l4 4v14H6zM14 3v4h4M9 13h6M9 17h6',
  camera: 'M4 8h3l2-3h6l2 3h3v11H4zM12 10a3.500 3.500 0 1 0 0 7 3.500 3.500 0 0 0 0-7z',
  gallery: 'M4 4h16v16H4zM4 16l5-5 4 4 2-2 5 5M15 8.500h.01',
    edit: 'M4 20h4L20 8l-4-4L4 16zM14 6l4 4',
  audio: 'M9 18V5l11-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM20 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  pin: 'M12 21s-7-6-7-12a7 7 0 0 1 14 0c0 6-7 12-7 12zM12 7a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
  poll: 'M5 20V10M12 20V4M19 20v-7',
  buzz: 'M13 2L4 14h7l-1 8 9-12h-7z',
  moments: 'M12 3a9 9 0 1 1-6.4 2.6M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
  discover: 'M12 3l2.6 5.6 6.1.7-4.5 4.2 1.2 6-5.4-3-5.4 3 1.2-6-4.5-4.2 6.1-.7z',
  versus: 'M7 4v16M3 8l4-4 4 4M17 20V4M13 16l4 4 4-4',
  sticker: 'M14 3H6a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3h12a3 3 0 0 0 3-3v-8zM14 3v4a3 3 0 0 0 3 3h4M8 14s1.500 2 4 2 4-2 4-2M8.500 9h.01',
  reply: 'M9 14L4 9l5-5M4 9h10a6 6 0 0 1 6 6v5',
  close: 'M6 6l12 12M18 6L6 18',
  chats: 'M21 11.5a8.5 8.5 0 0 1-12.3 7.6L3 21l1.9-5.7A8.5 8.5 0 1 1 21 11.5z',
  groups: 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21v-1a6 6 0 0 1 6-6h2a6 6 0 0 1 6 6v1M16 3.3a4 4 0 0 1 0 7.4M18 14.3a6 6 0 0 1 4 5.7v1',
  you: 'M12 12a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM4 21a8 8 0 0 1 16 0',
  friends: 'M10 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM3 21v-1a6 6 0 0 1 6-6h2a6 6 0 0 1 4 1.5M19 14v6M16 17h6',
  admin: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.500-1-8-4-8-9V6z',
  back: 'M19 12H5M11 18l-6-6 6-6',
  video: 'M3 7a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM16 10l5-3v10l-5-3',
  background: 'M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM4 16l5-5 4 4 2-2 5 5M15 8.500h.01',
  plus: 'M12 5v14M5 12h14',
  mic: 'M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5 11a7 7 0 0 0 14 0M12 18v3',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  play: 'M8 5v14l11-7z',
pause: 'M6 5h4v14H6zM14 5h4v14h-4z',
  stop: 'M7 7h10v10H7z',
   send: 'M4 4l17 8-17 8 3-8zM7 12h14',
};

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}

// A button that shows only an icon, with a spoken name for screen readers.
function iconBtn(name, label, action, cls = '') {
  const button = btn(icon(name), action, `icon-btn ${cls}`, label);
  button.setAttribute('aria-label', label);
  return button;
}

// ------------------------------------------------------------- app frame ---

const TITLES = {
  chats: 'Shalba', moments: 'Moment', discover: 'Discover', groups: 'Groups', friends: 'Mutuals',
  me: 'You', profile: 'Profile', admin: 'Admin',
};

const tabCounts = () => ({
  chats: state.friends.reduce((sum, f) => sum + f.unread, 0),
  groups: (state.groups || []).length,
  friends: state.incoming.length,
  admin: state.me.admin ? state.openReports : 0,
});

const badge = (count) => (count ? h('span', { class: 'badge' }, String(count)) : null);

function goTo(id) {
  view = id;
  chatWith = null;
  groupWith = null;
  render();
}

function render() {
  queueMicrotask(showNotices);
  stopRecording(false); // leaving a screen cancels a recording, so nothing is sent by surprise
  const counts = tabCounts();
  // "long" is the desktop sidebar wording, "short" fits under an icon on a phone.
  const tab = (id, long, short = long, cls = '') => h('button', {
    type: 'button',
    class: `tab ${cls}${view === id ? ' active' : ''}`,
    'data-tab': id,
    onclick: () => goTo(id),
  },
    icon(id === 'me' ? 'you' : id),
    h('span', { class: 'long' }, long),
    h('span', { class: 'short' }, short),
    badge(counts[id]));

  const topbar = h('header', { class: 'topbar' },
    view === 'profile' || view === 'discover' ? iconBtn('back', 'Back', () => goTo('friends')) : null,
    h('strong', { class: 'grow' }, TITLES[view]),
    state.me.admin ? h('button', {
      type: 'button', class: `icon-btn${view === 'admin' ? ' active' : ''}`, 'data-tab': 'admin',
      'aria-label': 'Admin', title: 'Admin', onclick: () => goTo('admin'),
    }, icon('admin'), badge(counts.admin)) : null);

  // An open conversation takes the whole phone screen.
  const inChat = (view === 'chats' && !!chatWith && !!friendOf(chatWith))
    || (view === 'groups' && (state.groups || []).some((g) => g.id === groupWith));

  const main = h('main', {});
  document.getElementById('root').replaceChildren(h('div', { class: inChat ? 'shell in-chat' : 'shell' },
    topbar,
    h('nav', { 'aria-label': 'Main' },
      h('div', { class: 'brand' }, h('img', { src: '/icons/icon-192.png', alt: '', width: 34, height: 34 }), 'Shalba'),
      tab('chats', 'Chats'),
      tab('moments', 'Moment'),
      tab('groups', 'Groups & communities', 'Groups'),
      tab('friends', 'Mutuals'),
      tab('me', 'You'),
      state.me.admin ? tab('admin', 'Admin', 'Admin', 'top-only') : null),
    main));

  chatParts = null;
  replyingTo = null;
  const views = { moments: renderMoments, discover: renderDiscover, chats: renderChats, groups: renderGroups, friends: renderPeople, me: renderYou, profile: renderProfile, admin: renderAdmin };
  attempt(views[view])(main);
}

// Re-reads data and redraws, without wiping a half-typed message.
let refreshCount = 0;
async function refresh() {
  const mine = ++refreshCount;
  const fresh = await api('/api/state');
  if (mine !== refreshCount || !state) return; // a newer refresh is on its way
  state = fresh;
  syncNotifications().catch(() => {});

  if (chatWith && !friendOf(chatWith)) chatWith = null;
  if (view === 'groups' && groupWith && chatParts) { return updateGroupChat(); }
  if (view === 'chats' && chatWith && chatParts) {
    const current = chatParts;
    drawInbox();
    const data = await api(`/api/messages/${chatWith}`);
    if (chatParts !== current) return;
    messages = data.messages;
    chatParts.settings = data.settings || chatParts.settings;
    chatParts.titleNode.textContent = chatParts.settings.title || chatParts.defaultTitle;
    const friend = friendOf(chatWith);
    if (friend) {
      const nextAvatar = avatar({ ...friend, avatar: chatParts.settings.image || friend.avatar });
      chatParts.avatarNode.replaceWith(nextAvatar);
      chatParts.avatarNode = nextAvatar;
    }
    updatePinnedBanner(data.pinnedMessage || null, data.settings?.pinnedMessageId);
    drawMessages();
    return updateBadges();
  }
  if (view === 'chats' && document.activeElement?.matches('.inbox-search')) {
    drawInbox();
    return updateBadges();
  }
  // Don't redraw a page while someone is typing in it.
  if (document.activeElement?.matches('main input, main textarea, main select')) return updateBadges();
  // Leave search results on screen, and don't cut off a video that is playing.
  const playing = [...document.querySelectorAll('main video, main audio')].some((el) => !el.paused);
  if (view === 'discover' || playing) return updateBadges();
  render();
}

// Removes notifications for messages already seen, and keeps the app icon number right.
async function syncNotifications() {
  if (!state || !('serviceWorker' in navigator)) return;
  const unread = new Map(state.friends.map((f) => [`shalba-chat-${f.username}`, f.unread]));
  const askedAt = Date.now();
  const registration = await navigator.serviceWorker.ready;
  const shown = (await registration.getNotifications?.()) || [];
  const openGroupChat = !document.hidden && view === 'groups' && groupWith ? `shalba-chat-group-${groupWith}` : null;
  let groupCount = 0;
  for (const item of shown.sort((a, b) => (b.data?.at || 0) - (a.data?.at || 0))) {
    const chat = item.data?.chat;
    if (item.data?.at > askedAt) continue; // arrived just now
    if (!chat) {
      if (!document.hidden) item.close(); // calls, notices and ones left by the old version
    } else if (chat.startsWith('shalba-chat-group-')) {
      if (chat === openGroupChat) item.close();
      else groupCount++;
    } else if (unread.get(chat) > 0) unread.set(chat, unread.get(chat) - 1);
    else item.close();
  }
  const total = state.friends.reduce((sum, f) => sum + f.unread, 0) + groupCount;
  if (navigator.setAppBadge) await (total ? navigator.setAppBadge(total) : navigator.clearAppBadge());
}

function updateBadges() {
  const counts = tabCounts();
  document.querySelectorAll('[data-tab]').forEach((button) => {
    button.querySelector('.badge')?.remove();
    const count = counts[button.dataset.tab];
    if (count) button.append(badge(count));
  });
}
// ------------------------------------------------------------------ chats ---

function preview(m) {
  if (!m) return 'Say hello';
  if (m.deleted) return 'Message unsent';
  if (m.viewOnce) return m.opened ? 'Opened' : 'View-once message';
  if (m.card) return `Shared @${m.card.username}`;
  if (m.sticker) return 'Sticker';
  if (m.buzz) return '👋 Buzz';
  if (m.media) {
    if (m.media.voice) return 'Voice note';
    return { video: 'Video', image: 'Photo', audio: 'Audio' }[m.media.type.split('/')[0]] || 'Document';
  }
  return m.text;
}

// "14:05" today, "Yesterday", otherwise the date.
function shortTime(at) {
  const then = new Date(at);
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 86400000);
  if (days === 0) return then.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return days === 1 ? 'Yesterday' : then.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

function inboxRow(f) {
  const mine = f.last && f.last.from === state.me.username;
  const row = h('div', {
    class: `person clickable inbox-row${f.unread ? ' unread' : ''}${chatWith === f.username ? ' selected' : ''}`,
    role: 'button', tabIndex: 0,
    onclick: () => openChat(f.username),
    onkeydown: (e) => { if (e.key === 'Enter') openChat(f.username); },
  },
    avatar(f),
    h('div', { class: 'grow' },
      h('div', { class: 'inbox-line' }, h('strong', {}, f.chat?.favorite ? `★ ${f.name}` : f.important ? `☆ ${f.name}` : f.name), streakTag(f.streak),
        f.last ? h('time', {}, shortTime(f.last.at)) : null),
      h('div', { class: 'inbox-line' },
        h('span', { class: 'snippet' }, `${mine ? 'You: ' : ''}${preview(f.last)}`),
        badge(f.unread))));
  bindLongPress(row, f);
  return row;
}

function chatListRows() {
  if (!state.friends.length) {
    return [h('p', { class: 'empty' }, 'No chats yet. Find people under Mutuals, or send them your username.')];
  }
  const wanted = inboxSearch.trim().toLowerCase();
  const shown = state.friends
    .filter((f) => Boolean(f.chat?.archived) === showArchivedChats)
    .filter((f) => !wanted || f.name.toLowerCase().includes(wanted) || f.username.includes(wanted))
    .filter((f) => inboxFilter === 'all' || (inboxFilter === 'unread' ? f.unread : f.chat?.favorite))
    .sort((a, b) => Number(Boolean(b.chat?.favorite)) - Number(Boolean(a.chat?.favorite))
      || Number(Boolean(b.important)) - Number(Boolean(a.important))
      || (b.last?.at || 0) - (a.last?.at || 0));
  if (shown.length) return shown.map(inboxRow);
  return [h('p', { class: 'empty' }, wanted ? 'Nobody by that name.'
    : showArchivedChats ? 'No archived chats.'
      : inboxFilter === 'favorites' ? 'No favourite chats yet.'
        : inboxFilter === 'unread' ? 'All caught up ✨' : 'No chats to show.')];
}

// Fills the parts of the inbox that change, leaving the search box alone.
function drawInbox() {
  if (!inboxParts) return;
  const online = state.friends.filter((f) => f.online);
  inboxParts.active.hidden = !online.length;
  inboxParts.active.replaceChildren(...online.map((f) => {
    const item = h('button', { type: 'button', class: 'story', onclick: () => openChat(f.username) },
      avatar(f), h('span', {}, f.name));
    bindLongPress(item, f);
    return item;
  }));
  inboxParts.rows.replaceChildren(...chatListRows());
}

function inbox() {
  const search = h('input', {
    type: 'search', class: 'inbox-search', placeholder: 'Search chats', 'aria-label': 'Search chats', value: inboxSearch,
    oninput: () => { inboxSearch = search.value; drawInbox(); },
  });
  const chips = [['all', 'All'], ['unread', 'Unread'], ['favorites', 'Favourites']].map(([id, label]) => h('button', {
    type: 'button', class: `chip${inboxFilter === id ? ' active' : ''}`, 'aria-pressed': String(inboxFilter === id),
    onclick: (e) => {
      inboxFilter = id;
      chips.forEach((chip) => {
        const active = chip.dataset.filter === id;
        chip.classList.toggle('active', active);
        chip.setAttribute('aria-pressed', String(active));
      });
      drawInbox();
    },
    'data-filter': id,
  }, label));
  const archived = h('button', {
    type: 'button', class: `chip${showArchivedChats ? ' active' : ''}`, 'aria-pressed': String(showArchivedChats),
    onclick: () => { showArchivedChats = !showArchivedChats; render(); },
  }, 'Archived');
  inboxParts = { active: h('div', { class: 'stories active-now' }), rows: h('div', {}) };
  const list = h('div', { class: 'chat-list' }, search, h('div', { class: 'chips' }, chips, archived), inboxParts.active, inboxParts.rows);
  drawInbox();
  return list;
}

// Opening a conversation adds a step to the history, so Back returns to the list.
function rememberChat() {
  history[history.state?.chat ? 'replaceState' : 'pushState']({ chat: true }, '');
}

function leaveChat() {
  if (history.state?.chat) return history.back(); // popstate does the rest
  closeConversation();
}

function closeConversation() {
  chatWith = null;
  groupWith = null;
  try { localStorage.removeItem('shalba-open'); } catch {}
  render();
}

window.addEventListener('popstate', () => {
  if (!state) return;
  closeModal();
  if (chatWith || groupWith) closeConversation();
});

function openChat(username) {
  rememberChat();
  view = 'chats';
  chatWith = username;
  shownBackgroundRequest = null;
  messages = [];
  try { localStorage.setItem('shalba-open', JSON.stringify({ type: 'direct', id: username })); } catch {}
  render();
}

document.addEventListener('pointerdown', (event) => {
  document.querySelectorAll('.chat-options-menu:not([hidden])').forEach((menu) => {
    if (!menu.parentElement.contains(event.target)) menu.hidden = true;
  });
});

function savedChatOptionOrder() {
  try {
    const saved = JSON.parse(localStorage.getItem('shalba-chat-option-order') || '[]');
    return Array.isArray(saved) ? saved : [];
  } catch { return []; }
}

function chatOptionsMenu(scope, id, displayName) {
  const settingsUrl = `/api/chat-settings/${scope}/${encodeURIComponent(id)}`;
  const actions = [
    { id: 'search', label: 'Search in chat', run: () => {
      if (!chatParts?.searchInput) return;
      chatParts.searchInput.hidden = false;
      chatParts.searchInput.focus();
    } },
    ...(scope === 'direct' ? [{ id: 'background', label: 'Suggest a chat background', run: () => suggestChatBackground(id) }] : []),
    { id: 'chat-list', label: 'Chat list settings', run: () => openChatListSettings(settingsUrl, scope) },
    { id: 'rename', label: 'Rename chat', run: () => renameChat(settingsUrl, displayName) },
    { id: 'image', label: 'Set chat image', run: () => pickFile('image/*', (file) => ({
      purpose: 'chat-image', name: file.name, ...(scope === 'group' ? { group: id } : { to: id }),
    })) },
    { id: 'clear', label: 'Clear chat', run: async () => {
      if (!window.confirm('Clear this chat from your view? The other person’s history will not be deleted.')) return;
      await post(settingsUrl, { action: 'clear' });
      messages = [];
      updatePinnedBanner(null, null);
      drawMessages();
      await refresh();
    } },
    { id: 'export', label: 'Export chat', run: exportCurrentChat },
    { id: 'schedule', label: 'Schedule a message', run: () => scheduleChatMessage(scope, id) },
    ...(scope === 'direct' ? [
      { id: 'report', label: 'Report person', run: () => reportDialog(id) },
      { id: 'block', label: 'Block person', run: async () => {
        if (!window.confirm(`Block @${id}? They will not be able to find or reach you.`)) return;
        await post(`/api/friends/${id}`, { action: 'block' });
        chatWith = null;
        view = 'friends';
        await refresh();
      } },
    ] : [
    ]),
  ];
  const menu = h('div', { class: 'chat-options-menu', hidden: true });
  const order = savedChatOptionOrder();
  const sorted = () => actions.slice().sort((a, b) => {
    const ai = order.indexOf(a.id);
    const bi = order.indexOf(b.id);
    return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi);
  });
  const drawMenu = () => {
    const ordered = sorted();
    menu.replaceChildren(...ordered.map((action, index) => h('div', { class: 'chat-option-row' },
      btn(action.label, action.run, 'quiet'),
      h('span', { class: 'chat-option-move' },
        btn('↑', () => moveAction(action.id, -1), 'quiet', 'Move action up'),
        btn('↓', () => moveAction(action.id, 1), 'quiet', 'Move action down')))));
  };
  const moveAction = (idToMove, direction) => {
    const ordered = sorted().map((action) => action.id);
    const index = ordered.indexOf(idToMove);
    const next = index + direction;
    if (next < 0 || next >= ordered.length) return;
    [ordered[index], ordered[next]] = [ordered[next], ordered[index]];
    try { localStorage.setItem('shalba-chat-option-order', JSON.stringify(ordered)); } catch (error) {
      console.warn('Could not save chat menu order:', error.name);
    }
    order.splice(0, order.length, ...ordered);
    drawMenu();
  };
  drawMenu();
  const toggle = h('button', {
    type: 'button', class: 'chat-options-toggle', title: 'Chat options', 'aria-label': 'Chat options',
    onclick: () => { menu.hidden = !menu.hidden; },
  }, '⋯');
  return h('div', { class: 'chat-options' }, toggle, menu);
}

function openChatListSettings(settingsUrl, scope) {
  const update = async (action, value) => {
    await post(settingsUrl, { action, value });
    closeModal();
    await refresh();
  };
  const settings = chatParts?.settings || {};
  openModal(
    h('h2', {}, 'Chat list settings'),
    h('p', { class: 'muted' }, 'Keep this conversation organised in your inbox.'),
    h('div', { class: 'stack' },
    btn(settings.archived ? 'Unarchive chat' : 'Archive chat', () => update('archive', !settings.archived)),
    scope === 'direct' && btn(settings.favorite ? 'Remove from favourites' : 'Add to favourites',
      () => update('favorite', !settings.favorite), 'primary'),
    scope === 'direct' && btn('Mark as unread', () => update('unread', true)),
    btn(settings.muted ? 'Unmute notifications' : 'Mute notifications', () => update('mute', !settings.muted))),
  );
}

function renameChat(settingsUrl, currentName) {
  const title = h('input', { value: currentName || '', maxLength: 48, placeholder: 'Chat name' });
  openModal(
    h('h2', {}, 'Rename chat'),
    h('p', { class: 'muted' }, 'This name is only shown in your account.'),
    h('label', {}, 'Chat name', title),
    btn('Save name', attempt(async () => {
      await post(settingsUrl, { action: 'rename', value: title.value });
      closeModal();
      await refresh();
    }), 'primary'));
}

function scheduleChatMessage(scope, id) {
  const text = h('textarea', { maxLength: 4000, placeholder: 'Message to send later' });
  const when = h('input', { type: 'datetime-local', required: true });
  const minimum = new Date(Date.now() + 60 * 1000);
  minimum.setSeconds(0, 0);
  when.min = new Date(minimum.getTime() - minimum.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  openModal(
    h('h2', {}, 'Schedule message'),
    h('label', {}, 'Message', text),
    h('label', {}, 'Send at', when),
    btn('Schedule', attempt(async () => {
      const url = scope === 'group' ? `/api/groups/${id}/schedule` : `/api/messages/${id}/schedule`;
      await post(url, { text: text.value, scheduledAt: new Date(when.value).toISOString() });
      closeModal();
      toast('Message scheduled');
    }), 'primary'));
}

function exportCurrentChat() {
  const records = messages.map((message) =>
    `${new Date(message.at).toISOString()}  ${message.from === state.me.username ? 'You' : `@${message.from}`}: ${message.text || (message.media ? `[${message.media.type || 'attachment'}]` : '[message]')}`);
  const blob = new Blob([records.join('\n')], { type: 'text/plain;charset=utf-8' });
  const link = h('a', { href: URL.createObjectURL(blob), download: `shalba-chat-${Date.now()}.txt` });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function openShareMenu(who, disappearAfterControl) {
  const once = h('button', { type: 'button', class: 'once-switch', 'aria-pressed': 'false', onclick: () => { once.checked = !once.checked; once.classList.toggle('on', once.checked); once.setAttribute('aria-pressed', String(once.checked)); } }, h('b', {}, '1'), ' View once');
  once.checked = false;
  const timer = () => disappearAfterControl.checked || 0;
  const upload = (accept, capture) => () => {
    closeModal();
    const input = h('input', { type: 'file', accept, ...(capture ? { capture } : {}) });
    input.onchange = attempt(async () => {
      let file = input.files[0];
      if (!file) return;
           const picked = await waPreview(file);
      if (!picked) return;
      file = picked.file;
      const caption = picked.caption;
      toast('Sending…');
           await api(`/api/upload?${new URLSearchParams({ purpose: 'message', to: who, name: file.name, caption, viewOnce: once.checked || picked.viewOnce ? '1' : '0', disappearAfter: String(timer()), ...replyFields() })}`, { method: 'POST', file });
      setReply(null);
      toast('Sent');
    });
    input.click();
  };
  const say = (text) => post(`/api/messages/${who}`, { text, viewOnce: once.checked, disappearAfter: timer() });
  const location_ = async () => {
    closeModal();
    const spot = await getPosition();
    const { latitude, longitude } = spot.coords || spot;
    await say(`📍 My location: https://maps.google.com/?q=${latitude.toFixed(5)},${longitude.toFixed(5)}`);
  };
  const shareUsername = () => openModal(h('h2', {}, 'Share a username'),
    state.friends.filter((f) => f.username !== who).map((f) => btn(f.name, async () => { closeModal(); await say(`👤 ${f.name}: ${inviteLink(f.username)}`); })),
    state.friends.length < 2 ? h('p', { class: 'muted' }, 'Add another friend first.') : null);
  const row = (name, label, action) => h('button', { type: 'button', class: 'attach-tile', onclick: attempt(action) }, h('span', {}, icon(name)), label);
  const tile = (name, label, action) => h('button', { type: 'button', class: 'attach-tile', onclick: attempt(action) }, h('span', {}, icon(name)), label);
  openModal(
    h('div', { class: 'attach-grid' },
      row('gallery', 'Gallery', upload('image/*,video/*')),
      row('camera', 'Camera', upload('image/*', 'environment')),
      row('doc', 'Document', upload('.pdf,.txt,.csv,.zip,.docx,.xlsx,.pptx')),
      row('pin', 'Location', location_),
      row('you', 'Username', shareUsername),
    
      tile('audio', 'Audio', upload('audio/*')),
      tile('buzz', 'Buzz', async () => { closeModal(); await post(`/api/messages/${who}`, { buzz: true, viewOnce: once.checked, disappearAfter: timer() }); })),
    once);
}

// ---------------------------------------------------------------- composer ---

const STICKERS = ['✨', '💙', '😂', '🥹', '🔥', '🌙', '🫶', '💀', '🎉', '🌸', '😍', '🤍', '😎', '👏', '😭', '🥰'];
const WORD_STICKERS = ['slay', 'no cap', 'bet', 'ily', 'rizz', 'its giving', 'delulu', 'gn 🌙'];
const isWordSticker = (value) => typeof value === 'string' && /[a-z]/i.test(value);

const STICKER_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

// Shows a picture from the phone or clipboard before it is sent as a sticker.
function previewSticker(file, onSend) {
  if (!STICKER_TYPES.includes(file.type)) return toast('Stickers can be PNG, JPG, WebP or GIF pictures.');
  if (file.size > 12 * 1024 * 1024) return toast('That picture is over 12 MB.');
  const url = URL.createObjectURL(file);
  openModal(h('h2', {}, 'Send this sticker?'),
    h('img', { src: url, alt: 'Your sticker', class: 'sticker-check' }),
    h('p', {}),
    btn('Send', async () => { await onSend(file); closeModal(); }, 'primary'));
  shownOnce = url; // closing the pop-up frees it
}

const uploadSticker = (file, params) =>
  api(`/api/upload?${new URLSearchParams({ purpose: 'sticker', ...params })}`, { method: 'POST', file });

async function readClipboardPicture() {
  if (!navigator.clipboard?.read) throw new Error('This browser cannot read the clipboard. Press and hold the message box, then Paste.');
  let items;
  try { items = await navigator.clipboard.read(); } catch { throw new Error('Clipboard access was not allowed.'); }
  for (const item of items) {
    const type = item.types.find((t) => STICKER_TYPES.includes(t));
    if (type) return new File([await item.getType(type)], 'sticker', { type });
  }
  throw new Error('There is no picture on your clipboard. Copy one first.');
}

// The tray above the message box. One tap sends.
function stickerTray(url, target, disappearAfter) {
  const tray = h('div', { class: 'sticker-tray', hidden: true });
  const finish = () => { tray.hidden = true; setReply(null); };
  const send = async (sticker) => {
    await post(url, { sticker, disappearAfter: disappearAfter.checked, ...replyFields() });
    finish();
  };
  const params = () => ({ ...target, disappearAfter: String(disappearAfter.checked || 0), ...replyFields() });
  const offer = (file) => previewSticker(file, async (picture) => { await uploadSticker(picture, params()); finish(); });
  tray.offer = offer; // pasting into the message box uses this too
  const collection = h('div', { class: 'collection' });
  const fill = () => {
    const ids = state.stickers || [];
    collection.replaceChildren(h('small', {}, ids.length ? 'My stickers (hold one to remove it)' : 'Double-tap a sticker in a chat to save it here'),
      ...ids.map((id) => h('button', {
        type: 'button', 'aria-label': 'Send sticker',
        onclick: attempt(async () => { await post('/api/stickers', { send: id, ...target, disappearAfter: disappearAfter.checked }); finish(); }),
        oncontextmenu: attempt(async (e) => { e.preventDefault(); await api(`/api/stickers/${id}`, { method: 'DELETE' }); await refresh(); fill(); }),
      }, h('img', { src: `/media/${id}`, alt: 'Saved sticker' }))));
  };
  fill();
  tray.addEventListener('refill', fill);
  tray.append(collection);
  const own = h('div', { class: 'own-stickers' },
    h('button', {
      type: 'button', class: 'own-sticker',
      onclick: () => pickFile(STICKER_TYPES.join(','), () => ({ purpose: 'sticker', ...params() }), finish),
    }, icon('plus'), 'From phone'),
    btn('✂️ Create', () => {
      const input = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp' });
      input.onchange = attempt(async () => {
        const made = input.files[0] && await waPreview(input.files[0], 'Send sticker');
        if (made) { await uploadSticker(made.file, params()); finish(); }
      });
      input.click();
    }, 'own-sticker'),
    btn('📋 Paste', async () => offer(await readClipboardPicture()), 'own-sticker'));
  tray.append(
    h('div', { class: 'tray-words' }, WORD_STICKERS.map((word) => btn(word, () => send(word), 'word-sticker'))),
    h('div', { class: 'tray-grid' }, STICKERS.map((emoji) => btn(emoji, () => send(emoji), 'tray-emoji'))),
    own);
  return tray;
}

const TIMERS = [[0, 'Keep'], [300, '5 min'], [3600, '1 hour'], [28800, '8 hours'], [86400, '24 hours'], [604800, '7 days']];

// Asks for an exact date and time, and hands back that moment.
function pickDeleteTime(done) {
  const when = h('input', { type: 'datetime-local', required: true });
  const soonest = new Date(Date.now() + 2 * 60 * 1000);
  when.min = new Date(soonest.getTime() - soonest.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  openModal(
    h('h2', {}, 'Delete at'),
    h('label', {}, 'Date and time (within 30 days)', when),
    btn('Set timer', () => {
      const at = new Date(when.value).getTime();
      if (!(at > Date.now()) || at > Date.now() + 30 * 86400000) throw new Error('Pick a time within the next 30 days.');
      closeModal();
      done(at);
    }, 'primary'));
}

const secondsUntil = (at) => Math.max(1, Math.round((at - Date.now()) / 1000));
const deleteLabel = (at) => new Date(at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

// The timer beside the message box. "checked" is the number of seconds, or false to keep.
function timerSelect() {
  const select = h('select', { class: 'timer-select', 'aria-label': 'When this message deletes' },
    TIMERS.map(([seconds, label]) => h('option', { value: String(seconds) }, label)),
    h('option', { value: 'pick' }, '📅 Pick a time…'));
  let previous = '0';
  select.addEventListener('change', () => {
    if (select.value !== 'pick') { previous = select.value; return; }
    select.value = previous;
    pickDeleteTime((at) => {
      select.querySelector('[data-at]')?.remove();
      select.append(h('option', { value: `at:${at}`, 'data-at': '1' }, `⏳ ${deleteLabel(at)}`));
      select.value = previous = `at:${at}`;
      select.dispatchEvent(new Event('change'));
    });
  });
  Object.defineProperty(select, 'checked', {
    get: () => (select.value.startsWith('at:') ? secondsUntil(Number(select.value.slice(3))) : Number(select.value) || false),
  });
  return select;
}

// Changes the timer on a message that is already sent.
function messageTimer(message) {
  const set = async (seconds) => {
    await post(`/api/message/${message.id}/timer`, { seconds });
    closeModal();
    toast(seconds ? 'Delete timer set' : 'This message will be kept');
  };
  openModal(
    h('h2', {}, 'Delete this message'),
    h('div', { class: 'timer-choices' },
      TIMERS.map(([seconds, label]) => btn(seconds ? `In ${label}` : 'Never (keep)', () => set(seconds))),
      btn('📅 Pick a time…', () => pickDeleteTime(attempt((at) => set(secondsUntil(at)))), 'primary')));
}

// Message box: one rounded field, with the mic turning into Send once you type.
// Take a photo, look at it, then send it to stay or to be seen once.
function snapPhoto(who, timer) {
  const input = h('input', { type: 'file', accept: 'image/*', capture: 'environment' });
  input.onchange = () => {
    const file = input.files[0];
    if (!file) return;
    const send = (viewOnce) => attempt(async () => {
      closeModal();
      await api(`/api/upload?${new URLSearchParams({ purpose: 'message', to: who, viewOnce, disappearAfter: String(timer?.checked || 0), ...replyFields() })}`, { method: 'POST', file });
      setReply(null);
      toast('Sent');
    });
    openModal(h('img', { src: URL.createObjectURL(file), alt: 'Your photo', class: 'snap-preview' }),
      btn('Send', send('0'), 'primary'), btn('Send to view once', send('1')));
  };
  input.click();
}

function clockButton(select) {
  const box = h('label', { class: 'clock', title: 'Disappearing message timer' }, icon('clock'), select);
  select.addEventListener('change', () => box.classList.toggle('on', Boolean(select.checked)));
  return box;
}

// Press and hold a send button to switch view once on or off; returns a check that swallows the click ending the hold.
function holdForOnce(button, change) {
  let timer = null, held = false;
  button.addEventListener('pointerdown', () => {
    held = false;
    timer = setTimeout(() => { held = true; change(button.classList.toggle('once-armed')); }, 500);
  });
  for (const type of ['pointerup', 'pointerleave', 'pointercancel']) button.addEventListener(type, () => clearTimeout(timer));
  button.addEventListener('contextmenu', (e) => e.preventDefault());
  return () => { const was = held; held = false; return was; };
}

function onceSend(send) {
  let held;
  const button = iconBtn('send', 'Send (hold for view once)', (e) => { if (!held()) send(e); }, 'primary send-action');
  held = holdForOnce(button, () => {});
  return button;
}

function takeOnce(input) {
  const button = input.closest('.composer')?.querySelector('.send-action');
  const armed = Boolean(button?.classList.contains('once-armed'));
  button?.classList.remove('once-armed');
  return armed;
}

function composer({ input, tray, disappearAfter, attach, voice, send }) {
  const box = h('div', { class: 'composer' },
    attach,
    h('div', { class: 'pill' },
      iconBtn('sticker', 'Stickers', () => { tray.hidden = !tray.hidden; if (!tray.hidden) input.blur(); }, 'quiet'),
      input,
          disappearAfter && clockButton(disappearAfter)),
    voice,
    onceSend(send));
  if (!voice) box.classList.add('no-voice');
  const draftKey = `shalba-draft:${state.me.username}:${chatWith || groupWith}`;
  input.addEventListener('input', () => {
    try {
      if (input.value) localStorage.setItem(draftKey, input.value);
      else localStorage.removeItem(draftKey);
    } catch { /* storage is full or blocked */ }
  });
  try { input.value = localStorage.getItem(draftKey) || ''; } catch {}
  box.classList.toggle('has-text', Boolean(input.value.trim()));
  input.addEventListener('input', () => box.classList.toggle('has-text', Boolean(input.value.trim())));
  input.addEventListener('focus', () => { tray.hidden = true; });
    const growInput = () => {
    input.style.height = 'auto';
    const max = Math.round(window.innerHeight * 0.4);
    input.style.maxHeight = `${max}px`;
    input.style.height = `${Math.min(input.scrollHeight, max)}px`;
    input.style.overflowY = input.scrollHeight > max ? 'auto' : 'hidden';
  };
  input.addEventListener('input', growInput);
  requestAnimationFrame(growInput);
  input.addEventListener('paste', (e) => {
    const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith('image/'));
    if (!file) return; // ordinary text pastes as usual
    e.preventDefault();
    tray.offer(file);
  });
  return box;
}

const emptied = (input) => {
  input.value = '';
  input.dispatchEvent(new Event('input'));
};

async function renderChats(main) {
  const list = inbox();
  const chat = h('section', { class: 'chat' });
  main.append(h('div', { class: chatWith ? 'chat-layout open' : 'chat-layout' }, list, chat));

  const friend = chatWith && friendOf(chatWith);
  if (!friend) return chat.append(h('p', { class: 'empty' }, 'Choose a friend to start chatting.'));

  const who = friend.username;
  const feed = h('div', { class: 'messages' });
  const searchInput = h('input', {
    type: 'search', class: 'chat-search', hidden: true, placeholder: 'Search messages…', 'aria-label': 'Search messages',
    oninput: () => drawMessages(),
    onblur: (e) => { if (!e.target.value) e.target.hidden = true; },
  });
  const pinnedBanner = h('div', { class: 'pinned-message', hidden: true });
  const initialSettings = friend.chat || {};
  const chatAvatar = avatar({ ...friend, avatar: initialSettings.image || friend.avatar });
  const chatTitle = h('strong', { class: 'clickable', onclick: () => openProfile(who) }, initialSettings.title || friend.name);
  const typing = h('div', { class: 'typing' });
  const disappearAfter = timerSelect();
  let lastTypingPing = 0;

  const input = h('textarea', {
    placeholder: 'Message…', maxLength: 4000, 'aria-label': 'Message',
    oninput: () => {
      if (input.value && Date.now() - lastTypingPing > 2000) {
        lastTypingPing = Date.now();
        post(`/api/typing/${who}`).catch(() => {});
      }
    },
    onkeydown: (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendText();
      }
    },
  });

  const sendText = attempt(async () => {
    const text = input.value.trim();
    if (!text) return;
    const armed = takeOnce(input);
    emptied(input);
    const answered = replyingTo;
    const fields = replyFields();
    setReply(null);
    try {
      await post(`/api/messages/${who}`, { text, viewOnce: armed, disappearAfter: disappearAfter.checked, ...fields });
    } catch (error) {
      input.value = text; // give the words back if sending failed
      input.dispatchEvent(new Event('input'));
      setReply(answered);
      throw error;
    }
  });

  chat.append(
    h('header', {},
      iconBtn('back', 'Back to chats', leaveChat, 'quiet back'),
      chatAvatar,
      h('div', { class: 'grow chat-name' }, chatTitle,
        h('small', {}, h('span', { 'data-status': who }, friend.online ? 'online' : 'offline'), ' ', streakTag(friend.streak))),
      btn('📞', () => startCall(who, friend.name), 'quiet call-action'),
      chatOptionsMenu('direct', who, initialSettings.title || friend.name)),
    searchInput, pinnedBanner, feed,
    typing,
    replyBar(),
    ...(() => {
      const tray = stickerTray(`/api/messages/${who}`, { to: who }, disappearAfter);
      return [tray, composer({
        input, tray, disappearAfter,
        attach: iconBtn('plus', 'Open sharing options', () => openShareMenu(who, disappearAfter), 'attach-action'),
        voice: iconBtn('mic', 'Record a voice note', (e) => toggleRecording(who, e.currentTarget, disappearAfter.checked), 'voice-action'),
        send: sendText,
      })];
    })());

  chatParts = {
    list, feed, typing, username: who, settings: initialSettings, searchInput, pinnedBanner,
    scope: 'direct', id: who, avatarNode: chatAvatar, titleNode: chatTitle, defaultTitle: friend.name,
  };
  const loaded = await api(`/api/messages/${who}`);
  if (chatParts?.feed !== feed) return; // the person moved on while we loaded
  // Keep anything that arrived live while the history was loading.
  const known = new Set(loaded.messages.map((m) => m.id));
  messages = [...loaded.messages, ...messages.filter((m) => !known.has(m.id))];
  feed.style.backgroundColor = loaded.background ? `${loaded.background}26` : '';
  chatParts.settings = loaded.settings || initialSettings;
  updatePinnedBanner(loaded.pinnedMessage || null, loaded.settings?.pinnedMessageId);
  drawMessages(true);
  if (loaded.backgroundRequest) showBackgroundRequest(loaded.backgroundRequest);
  markRead();
}

function updatePinnedBanner(message, messageId) {
  if (!chatParts?.pinnedBanner) return;
  chatParts.settings.pinnedMessageId = messageId || null;
  chatParts.pinnedMessage = message;
  const banner = chatParts.pinnedBanner;
  banner.hidden = !message;
  if (!message) return banner.replaceChildren();
  banner.replaceChildren(
    h('strong', {}, 'Pinned'),
    h('span', {}, message.text || (message.media ? '[Attachment]' : '[Message]')),
    btn('Unpin', () => pinMessage(message), 'quiet'));
}

async function pinMessage(message) {
  if (!chatParts) return;
  const { scope, id, settings } = chatParts;
  const messageId = settings.pinnedMessageId === message.id ? null : message.id;
  const response = await post(`/api/chat-settings/${scope}/${encodeURIComponent(id)}`, { action: 'pin', messageId });
  const pinned = messageId ? messages.find((item) => item.id === messageId) : null;
  updatePinnedBanner(pinned || null, response.pinnedMessageId);
  drawMessages();
}

function suggestChatBackground(username) {
  const selected = h('select', {}, CHAT_BACKGROUNDS.map(([name, color]) =>
    h('option', { value: color }, name)));
  openModal(
    h('h2', {}, 'Suggest a chat background'),
    h('p', { class: 'muted' }, 'The background changes for both of you only if your friend accepts.'),
    selected,
    btn('Send suggestion', attempt(async () => {
      await post(`/api/chat-background/${username}`, { action: 'request', color: selected.value });
      closeModal();
      toast('Background suggestion sent');
    }), 'primary'));
}

function showBackgroundRequest(request) {
  const person = friendOf(request.from);
  const key = `${request.from}:${request.color}`;
  if (!person || shownBackgroundRequest === key) return;
  shownBackgroundRequest = key;
  const preview = h('div', { class: 'background-preview' });
  preview.style.backgroundColor = request.color;
  openModal(
    h('h2', {}, 'Chat background suggestion'),
    h('p', { class: 'muted' }, `${person.name} wants to change the background for both of you.`),
    preview,
    btn('Accept', attempt(async () => {
      await post(`/api/chat-background/${request.from}`, { action: 'accept' });
      shownBackgroundRequest = null;
      closeModal();
      toast('Shared background updated');
    }), 'primary'),
    btn('Decline', attempt(async () => {
      await post(`/api/chat-background/${request.from}`, { action: 'decline' });
      shownBackgroundRequest = null;
      closeModal();
    }), 'quiet'));
}

function drawMessages(forceBottom = false) {
  const { feed } = chatParts;
  const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
  const query = chatParts.searchInput?.value.trim().toLowerCase() || '';
  const visible = query ? messages.filter((message) =>
    [message.text, message.from, message.media?.type].filter(Boolean).join(' ').toLowerCase().includes(query)) : messages;
  feed.replaceChildren(...visible.flatMap((m, i) => [dayDivider(m, visible[i - 1]), bubble(m)]).filter(Boolean));
  if (!messages.length) feed.append(h('p', { class: 'empty' }, 'No messages yet.'));
  else if (query && !visible.length) feed.append(h('p', { class: 'empty' }, 'No messages match that search.'));
  if (forceBottom || nearBottom) {
    feed.scrollTop = feed.scrollHeight;
    // Pictures change the height once they load.
    feed.querySelectorAll('img').forEach((img) => img.addEventListener('load', () => { feed.scrollTop = feed.scrollHeight; }));
  }
}

// "Today", "Yesterday" or the date, shown once above each day's messages.
function dayDivider(message, previous) {
  const day = new Date(message.at).toDateString();
  if (previous && new Date(previous.at).toDateString() === day) return null;
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(message.at).setHours(0, 0, 0, 0)) / 86400000);
  const label = days === 0 ? 'Today' : days === 1 ? 'Yesterday'
    : new Date(message.at).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  return h('div', { class: 'day' }, label);
}

// Only adds or swaps one bubble, so playing audio and video isn't interrupted.
function upsertMessage(message) {
  const index = messages.findIndex((m) => m.id === message.id);
  if (index === -1) messages.push(message);
  else messages[index] = message;
  if (!chatParts) return;

  const { feed } = chatParts;
  if (chatParts.searchInput?.value) return drawMessages();
  const old = feed.querySelector(`[data-id="${message.id}"]`);
  if (old) return old.replaceWith(bubble(message));
  feed.querySelector('.empty')?.remove();
  const divider = dayDivider(message, messages[messages.indexOf(message) - 1]);
  if (divider) feed.append(divider);
  feed.append(bubble(message));
  feed.scrollTop = feed.scrollHeight;
  feed.lastElementChild.querySelector('img')?.addEventListener('load', () => { feed.scrollTop = feed.scrollHeight; });
}

function bubble(m) {
  const mine = m.from === state.me.username;
  const content = [];

  // In groups, say who is talking.
  if (m.groupId && !mine) content.push(h('strong', { class: 'author' }, authorName(m.from)));

  if (m.reply && !m.deleted) {
    content.push(h('button', { type: 'button', class: 'quote-block', onclick: () => jumpTo(m.reply.id) }, quoteContent(m.reply)));
  }

  if (m.deleted) {
    content.push(h('em', { class: 'muted' }, 'Message unsent'));
  } else if (m.viewOnce) {
    if (m.opened || m.openedBy?.includes(state.me.username)) content.push(h('em', { class: 'muted' }, 'View-once · opened'));
    else if (mine) content.push(h('em', {}, 'View-once · sent'));
    else content.push(btn('👁 Open once', () => openOnce(m.id), 'primary'));
  } else if (m.media && m.sticker) {
    content.push(h('img', { class: 'sticker-message', src: m.media.url, alt: 'Sticker' }));
  } else if (m.media) {
    content.push(mediaElement(m.media.url, m.media.type, { menu: true, id: m.id }));
  }
  if (m.sticker && !m.media && !m.deleted) content.push(h('div', { class: isWordSticker(m.sticker) ? 'word-sticker big' : 'emoji-sticker' }, m.sticker));
  if (m.poll) content.push(pollCard(m));
  else if (m.text) content.push(h('div', { class: 'text' }, m.text));
  if (m.card) {
    content.push(personRow(m.card,
      m.card.username === state.me.username ? 'That is you' : `@${m.card.username} · recommended`));
  }

  const picker = h('span', { class: 'picker', hidden: true },
    state.reactions.map((emoji) => btn(emoji, () => post(`/api/message/${m.id}/react`, { emoji }), 'quiet')));

  const time = new Date(m.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const bare = m.sticker && !m.deleted && !m.reply;
  const reactions = Object.values(m.reactions).join(' ');
  const node = h('div', { class: `bubble${mine ? ' mine' : ''}${bare ? ' bare' : ''}`, 'data-id': m.id, tabIndex: 0 },
    content,
    h('div', { class: 'meta' },
      reactions ? h('span', { class: 'reactions' }, reactions) : null,
      h('span', {}, time),
      m.expiresAt && h('span', { title: 'This message deletes itself then' }, `⏳ ${deleteLabel(m.expiresAt)}`),
      m.edited && h('span', { class: 'edited-tag' }, 'edited'),
      mine && h('span', { class: `ticks${m.read ? ' read' : ''}`, title: m.read ? 'Read' : 'Sent', 'aria-label': m.read ? 'Read' : 'Sent' }, m.read ? '✓✓' : '✓')),
    // Tap a message to show what you can do with it.
    h('div', { class: 'actions' },
      !m.deleted && btn('Reply', () => setReply(m), 'quiet'),
      !m.deleted && m.text && btn('Copy', () => copyMessage(m), 'quiet'),
      !m.deleted && btn('React', () => { picker.hidden = !picker.hidden; }, 'quiet'),
      !m.deleted && btn(chatParts?.settings?.pinnedMessageId === m.id ? 'Unpin' : 'Pin',
        () => pinMessage(m), 'quiet'),
      mine && !m.deleted && !m.media && !m.sticker && !m.poll && !m.buzz && btn('Edit', () => editMessage(m), 'quiet'),
      mine && !m.deleted && btn('Delete timer', () => messageTimer(m), 'quiet'),
      mine && !m.deleted && btn('Unsend', () => api(`/api/message/${m.id}`, { method: 'DELETE' }), 'quiet')),
    picker);
  if (!m.deleted) { swipeToReply(node, m); doubleTapToLove(node, m); }
  return node;
}

function editMessage(message) {
  const field = h('textarea', { value: message.text, maxLength: 4000 });
  openModal(h('h2', {}, 'Edit message'), field,
    btn('Cancel', closeModal, 'quiet'),
    btn('Save changes', attempt(async () => {
      const { message: updated } = await api(`/api/message/${message.id}`, {
        method: 'PUT',
        body: { text: field.value },
      });
      upsertMessage(updated);
      closeModal();
    }), 'primary'));
}

async function openOnce(id) {
  const response = await fetch(`/api/message/${id}/open`, { method: 'POST', headers: { 'X-Shalba': '1' } });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Could not open it.');
  const blob = await response.blob();
  closeModal();
  shownOnce = URL.createObjectURL(blob);
  openModal(!/^(text|image|video|audio)\//.test(blob.type) ? h('a', { href: shownOnce, download: 'view-once', class: 'link-button' }, 'Save document') : blob.type.startsWith('text/') ? h('p', {}, await blob.text()) : h('div', { class: 'once-guard', oncontextmenu: (e) => e.preventDefault() }, mediaElement(shownOnce, blob.type, { zoom: false })),
    h('p', { class: 'muted' }, 'This disappears when you close it.'));
}

function markRead() {
  const friend = chatParts && friendOf(chatParts.username);
  if (!friend || document.hidden) return;
  if (friend.chat?.unread || messages.some((m) => m.from === friend.username && !m.read)) {
    post(`/api/read/${friend.username}`).then(refresh).catch(() => {});
  }
}

// ------------------------------------------------------------------- play ---

const streakTag = (days) => (days ? h('span', { class: 'streak', title: `Glow streak: ${days} day${days > 1 ? 's' : ''} in a row` }, `✨${days}`) : null);

const IDEAS = [
  ['Beach day', 'Mountain cabin'], ['Early bird', 'Night owl'], ['Call', 'Text'],
  ['Cook at home', 'Eat out'], ['Plan everything', 'Just wing it'], ['Sweet', 'Salty'],
  ['Movie night', 'Dance floor'], ['Cats', 'Dogs'], ['Road trip', 'Flight'],
];

function pollCard(m) {
  const votes = Object.values(m.poll.votes);
  const mine = m.poll.votes[state.me.username];
  // Results show once you have voted; whoever asked sees them as they come in.
  const reveal = mine !== undefined || (m.from === state.me.username && votes.length > 0);
  return h('div', { class: 'poll' },
    h('small', {}, 'This or That'),
    m.poll.options.map((label, choice) => {
      const share = votes.length ? Math.round((votes.filter((v) => v === choice).length / votes.length) * 100) : 0;
      const option = btn([h('span', {}, label), reveal ? h('span', {}, `${share}%`) : null],
        () => post(`/api/message/${m.id}/vote`, { choice }), `poll-option${mine === choice ? ' picked' : ''}`);
      if (reveal) option.style.setProperty('--share', `${share}%`);
      return option;
    }));
}

// Tap a message twice to send it a heart.
function closeMessageMenus() {
  document.querySelectorAll('.bubble.show-actions').forEach((bubble_) => {
    bubble_.classList.remove('show-actions');
    const picker = bubble_.querySelector('.picker');
    if (picker) picker.hidden = true;
  });
}
document.addEventListener('pointerdown', (e) => { if (!e.target.closest?.('.bubble.show-actions')) closeMessageMenus(); });

// Like WhatsApp: hold a message for reactions and actions, double tap to love it.
function doubleTapToLove(node, m) {
  let last = 0;
  let hold = null;
  let openedAt = 0;
  let from = null;
  const open = () => {
    clearTimeout(hold);
    closeMessageMenus();
    openedAt = Date.now();
    node.classList.add('show-actions');
    const picker = node.querySelector('.picker');
    if (picker) picker.hidden = false;
  };
  node.addEventListener('pointerdown', (e) => {
    if (e.button || e.target.closest('button, a, audio, video, .person, .voice-bars')) return;
    from = { x: e.clientX, y: e.clientY };
    hold = setTimeout(open, 450);
  });
  node.addEventListener('pointermove', (e) => {
    if (from && Math.hypot(e.clientX - from.x, e.clientY - from.y) > 10) clearTimeout(hold);
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((type) => node.addEventListener(type, () => clearTimeout(hold)));
  node.addEventListener('contextmenu', (e) => { e.preventDefault(); open(); });
  node.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === node) open(); });
  node.addEventListener('click', attempt(async (e) => {
    if (e.target.closest('.actions button, .picker button')) return closeMessageMenus();
    if (m.sticker && m.media && e.target.closest('img')) {
      const now = Date.now();
      const twice = now - last < 350;
      last = twice ? 0 : now;
      if (!twice) return;
      const result = await post('/api/stickers', { messageId: m.id });
      toast(result.already ? 'Already in your stickers' : 'Added to your stickers');
      await refresh();
      document.querySelector('.sticker-tray')?.dispatchEvent(new Event('refill'));
      return;
    }
    if (Date.now() - openedAt < 600 || e.target.closest('button, a, audio, video, img, .person, .voice-bars')) return;
    const now = Date.now();
    const twice = now - last < 350;
    last = twice ? 0 : now;
    if (twice && m.reactions[state.me.username] !== '❤️') await post(`/api/message/${m.id}/react`, { emoji: '❤️' });
  }));
}

// ---------------------------------------------------------------- replies ---

const authorName = (username) => (username === state.me.username ? 'You' : friendOf(username)?.name || `@${username}`);

async function copyMessage(message) {
  if (!navigator.clipboard?.writeText) throw new Error('Copy is not available in this browser.');
  await navigator.clipboard.writeText(message.text);
  toast('Message copied');
}

// Extra fields to send along with whatever is being sent as a reply.
const replyFields = () => (replyingTo ? { replyTo: replyingTo.id } : {});

function quoteContent(quote) {
  if (quote.gone) return [h('span', {}, 'Message no longer available')];
  return [h('strong', {}, authorName(quote.from)), h('span', {}, preview(quote))];
}

function replyBar() {
  return h('div', { class: 'reply-bar', hidden: true },
    h('div', { class: 'quote-block grow' }),
    iconBtn('close', 'Cancel reply', () => setReply(null), 'quiet'));
}

function setReply(message) {
  replyingTo = message;
  const bar = document.querySelector('.reply-bar');
  if (!bar) return;
  bar.hidden = !message;
  if (!message) return;
  bar.firstElementChild.replaceChildren(...quoteContent(message));
  document.querySelector('.composer textarea')?.focus();
}

function jumpTo(id) {
  const target = chatParts?.feed.querySelector(`[data-id="${id}"]`);
  if (!target) return toast('That message is not on screen any more.');
  target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  target.classList.add('flash');
  setTimeout(() => target.classList.remove('flash'), 1200);
}

// Keeps quoted lines honest when the original is edited, unsent or expires.
function updateQuotes(id, quote) {
  if (replyingTo?.id === id) setReply(quote.gone || quote.deleted ? null : quote);
  messages.filter((m) => m.reply?.id === id).forEach((m) => {
    m.reply = quote;
    chatParts?.feed.querySelector(`[data-id="${m.id}"]`)?.replaceWith(bubble(m));
  });
}

// Swipe right anywhere along a message's row to reply, like in other chat apps.
function swipeToReply(node, message) {
  node.replyMessage = message;
}

let swipe = null;
const settleSwipe = () => {
  if (!swipe) return;
  swipe.node.style.transform = '';
  swipe.node.classList.remove('swiping');
  swipe = null;
};
document.addEventListener('touchstart', (e) => {
  settleSwipe();
  const feed = e.target.closest?.('.messages');
  if (!feed || e.touches.length > 1 || e.target.closest('audio, video, input, .actions, .picker, .voice-bars')) return;
  const { clientX: x, clientY: y } = e.touches[0];
  const node = [...feed.querySelectorAll('.bubble')].find((el) => {
    const box = el.getBoundingClientRect();
    return y >= box.top && y <= box.bottom;
  });
  if (node?.replyMessage) swipe = { node, x, y, pulled: 0 };
}, { passive: true });
document.addEventListener('touchmove', (e) => {
  if (!swipe) return;
  const x = e.touches[0].clientX - swipe.x;
  const y = Math.abs(e.touches[0].clientY - swipe.y);
  if (!swipe.pulled && y > 12 && y > x) { swipe = null; return; } // scrolling
  if (!swipe.pulled && (x < 8 || y > x)) return;
  e.preventDefault(); // keep the screen still while swiping
  swipe.pulled = Math.max(1, Math.min(x, 80));
  swipe.node.classList.add('swiping');
  swipe.node.style.transform = `translateX(${swipe.pulled}px)`;
}, { passive: false });
document.addEventListener('touchend', (e) => {
  if (swipe?.pulled > 45) {
    e.preventDefault(); // so the swipe is not also read as a tap
    setReply(swipe.node.replyMessage);
  }
  settleSwipe();
});
document.addEventListener('touchcancel', settleSwipe);

// ------------------------------------------------------------ voice notes ---

// Cleans up the sound where the phone supports it; the others ignore these wishes.
async function openMicrophone(voiceNote = false) {
  try {
         return await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: !voiceNote, noiseSuppression: true, autoGainControl: true, voiceIsolation: true, sampleRate: { ideal: 48000 }, channelCount: 1 }
    });
  } catch (error) {
    if (error.name === 'NotAllowedError') throw new Error('Allow the microphone in your browser settings to record.');
    return navigator.mediaDevices.getUserMedia({ audio: true });
  }
}

// Opus at a higher bitrate where possible; iPhones record MP4 (AAC) instead.
function newRecorder(stream) {
  const mimeType = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4']
    .find((type) => MediaRecorder.isTypeSupported?.(type));
  try {
    return new MediaRecorder(stream, { mimeType: type, audioBitsPerSecond: 96000 });
  } catch {
    return new MediaRecorder(stream);
  }
}

let recTimer = null, recSecs = 0, recBar = null, recAudio = null, recPlaying = false;

function fmtRec(s) { return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }

function showRecBar(chatId) {
  hideRecBar();
  recSecs = 0;
  recBar = document.createElement('div');
  recBar.className = 'rec-bar';
   const trash = document.createElement('button'); trash.append(icon('trash'));
  const time = document.createElement('span'); time.className = 'rec-time'; time.textContent = '0:00';
  const wave = document.createElement('div'); wave.className = 'rec-wave';
  for (let i = 0; i < 28; i++) { const b = document.createElement('i'); b.style.height = (6 + Math.random() * 18) + 'px'; b.style.animationDelay = (i * 0.05) + 's'; wave.append(b); }
  const mid = document.createElement('button'); mid.append(icon('pause'));
  const send = document.createElement('button'); send.className = 'rec-send'; send.append(icon('send'));
  const badge = document.createElement('span'); badge.className = 'once-badge'; badge.textContent = '1'; badge.hidden = true; send.append(badge);
  window.recOnce = false;
  recBar.append(trash, time, wave, mid, send);
  document.body.append(recBar);

  recTimer = setInterval(() => {
    if (recorder && recorder.media.state === 'recording') { recSecs++; time.textContent = fmtRec(recSecs); }
  }, 1000);

  trash.onclick = () => { stopPreview(); stopRecording(false); };
  const held = holdForOnce(send, (on) => { window.recOnce = on; badge.hidden = !on; });
  send.onclick = () => { if (held()) return; stopPreview(); stopRecording(true); };
  mid.onclick = () => {
    if (!recorder) return;
    if (recorder.media.state === 'recording') {
      recorder.media.pause();
      mid.innerHTML = ''; mid.append(icon('play'));
      recBar.classList.add('paused');
      // add resume button
      if (!recBar.querySelector('.rec-resume')) {
        const resume = document.createElement('button');
        resume.className = 'rec-resume'; resume.append(icon('mic'));
        resume.onclick = () => {
          stopPreview();
          recorder.media.resume();
          mid.innerHTML = ''; mid.append(icon('pause'));
          recBar.classList.remove('paused');
          resume.remove();
        };
        recBar.insertBefore(resume, send);
      }
    } else if (recorder.media.state === 'paused') {
      togglePreview(mid);
    }
  };
}

function togglePreview(mid) {
  if (recPlaying) { stopPreview(); mid.innerHTML = ''; mid.append(icon('play')); return; }
  const blob = new Blob(recorder.chunks, { type: recorder.media.mimeType || 'audio/webm' });
  recAudio = new Audio(URL.createObjectURL(blob));
  recPlaying = true;
  mid.innerHTML = ''; mid.append(icon('pause'));
  recAudio.onended = () => { recPlaying = false; mid.innerHTML = ''; mid.append(icon('play')); };
  recAudio.play();
}

function stopPreview() {
  if (recAudio) { recAudio.pause(); recAudio = null; }
  recPlaying = false;
}

function hideRecBar() {
  stopPreview();
  if (recTimer) { clearInterval(recTimer); recTimer = null; }
  if (recBar) { recBar.remove(); recBar = null; }
}

async function toggleRecording(chatId, button) {
  if (recorder) return;
  let stream;
  try {
stream = await openMicrophone(true);
} catch (err) { toast(err.message); return; }
const media = newRecorder(stream);  const chunks = [];
  media.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  media.onstop = async () => {
    stream.getTracks().forEach(t => t.stop());
    hideRecBar();
    if (!media._send || !chunks.length) return;
    const blob = new Blob(chunks, { type: media.mimeType || 'audio/webm' });
    const ext = blob.type.includes('mp4') ? 'm4a' : blob.type.includes('ogg') ? 'ogg' : 'webm';
    const file = new File([blob], `voice-${Date.now()}.${ext}`, { type: blob.type });
    try {
     await api(`/api/upload?${new URLSearchParams({ purpose: 'message', ...((state.groups || []).some((g) => g.id === chatId) ? { group: chatId } : { to: chatId }), name: file.name, viewOnce: window.recOnce ? '1' : '0', disappearAfter: '0', ...replyFields() })}`, { method: 'POST', file });
    } catch (err) { toast(err.message); }
  };
  recorder = { media, chunks, chatId, get send() { return media._send; }, set send(v) { media._send = v; } };
  media.start(250);
  showRecBar(chatId);
}

function stopRecording(send) {
  if (!recorder) return;
  recorder.send = send;
  if (recorder.media.state !== 'inactive') recorder.media.stop();
  recorder = null;
}

// ---------------------------------------------------------------- friends ---

function inviteLink(username) {
  return `${state.frontUrl || location.origin}/#u/${username}`;
}

async function shareProfile(username) {
  const text = `Find me on Shalba: @${username}`;
  const url = inviteLink(username);
  if (navigator.share) {
    await navigator.share({ title: 'Shalba', text, url }).catch(() => {});
  } else if (navigator.clipboard) {
    await navigator.clipboard.writeText(`${text} ${url}`);
    toast('Copied. Paste it anywhere.');
  } else {
    openModal(h('p', {}, 'Copy this link:'), h('input', { value: url, readOnly: true }));
  }
}

function recommend(username) {
  const others = state.friends.filter((f) => f.username !== username);
  if (!others.length) return toast('Add more friends to recommend this profile to.');
  openModal(h('h3', {}, `Recommend @${username} to…`), others.map((f) => personRow(f, null, [], attempt(async () => {
    await post(`/api/messages/${f.username}`, { recommend: username });
    closeModal();
    toast(`Sent to ${f.name}`);
  }))));
}

function relationButtons(person) {
  const u = person.username;
  const map = {
    none: [btn('Add friend', () => friendDo(u, 'request'), 'primary')],
    outgoing: [btn('Cancel request', () => friendDo(u, 'cancel'))],
    incoming: [btn('Accept', () => friendDo(u, 'accept'), 'primary'), btn('Decline', () => friendDo(u, 'decline'))],
    friend: [btn('Message', () => openChat(u), 'primary')],
    self: [],
  };
  return map[person.relationship];
}

function friendFinder() {
  const results = h('div', {});
  let searchTimer;
  let latest = 0;
  const search = h('input', {
    type: 'search', placeholder: 'Search by username', 'aria-label': 'Search by username',
    oninput: () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(attempt(async () => {
        const mine = ++latest;
        const q = search.value.trim();
        const { people } = await api(`/api/users/search?q=${encodeURIComponent(q)}`);
        if (mine !== latest) return;
        const redraw = (p) => personRow(p, null, p.relationship === 'friend' ? relationButtons(p) : [
          btn('View', () => openProfile(p.username))]);
        results.replaceChildren(...people.map(redraw));
        if (!people.length && q.length >= 2) results.append(h('p', { class: 'muted' }, 'No one found.'));
      }), 250);
    },
  });

  return { search, results };
}

// A row of two buttons that swaps what is shown underneath.
function segmented(current, options, choose) {
  return h('div', { class: 'segmented' }, options.map(([id, label]) => h('button', {
    type: 'button', class: current === id ? 'active' : '', 'aria-pressed': String(current === id),
    onclick: () => { choose(id); render(); },
  }, label)));
}

const card = (title, ...content) => h('div', { class: 'box' }, h('h3', {}, title), content);

function friendsPanel() {
  const { search, results } = friendFinder();
  const online = h('div', {});
  attempt(async () => {
    const { people } = await api('/api/users/online');
    const strangers = people.filter((p) => p.relationship !== 'friend');
    if (strangers.length) {
      online.append(card('Online now', strangers.map((p) => personRow(p, null, relationButtons(p)))));
    }
  })();
  const rows = (people, relationship) => people.map((p) => personRow(p, null, relationButtons({ ...p, relationship })));

  return [
    search, results,
    state.incoming.length ? card('Friend requests', rows(state.incoming, 'incoming')) : null,
    card('Your mutuals', state.friends.length
      ? [...state.friends].sort((a, b) => Number(Boolean(b.important)) - Number(Boolean(a.important)))
        .map((p) => personRow(p, p.important ? 'Important · priority alerts' : null,
          [importantButton(p), ...relationButtons({ ...p, relationship: 'friend' })]))
      : h('p', { class: 'muted' }, 'No mutuals yet. Search above or share your username.')),
    online,
    state.outgoing.length ? card('Sent requests', rows(state.outgoing, 'outgoing')) : null,
    state.blocked.length ? card('Blocked', state.blocked.map((u) =>
      h('div', { class: 'row' }, h('span', { class: 'grow' }, `@${u}`), btn('Unblock', () => friendDo(u, 'unblock'))))) : null,
    h('div', { class: 'invite' },
      h('span', { class: 'muted grow' }, `You are @${state.me.username}`),
      btn('Invite', () => shareProfile(state.me.username), 'primary')),
  ];
}

function renderPeople(main) {
  main.append(h('div', { class: 'page' }, btn('Discover new people', () => goTo('discover'), 'primary discover-link'), friendsPanel()));
}


// ----------------------------------------------------------------- nearby ---

const getPosition = () => new Promise((resolve, reject) => {
  if (!navigator.geolocation || !window.isSecureContext) {
    return reject(new Error('Location needs HTTPS (or localhost).'));
  }
  navigator.geolocation.getCurrentPosition(resolve,
    () => reject(new Error('Could not get your location. Check the browser permission.')),
    { timeout: 15000, maximumAge: 60000 });
});

function nearbyPanel() {
  const results = h('div', {});
  const sharing = h('select', {},
    h('option', { value: 'off' }, 'No one'),
    h('option', { value: 'friends' }, 'Friends only'),
    h('option', { value: 'everyone' }, 'Friends, and others who also chose this'));
  sharing.value = state.me.locationSharing;
  sharing.onchange = attempt(async () => {
    await api('/api/me', { method: 'PATCH', body: { locationSharing: sharing.value } });
    state.me.locationSharing = sharing.value;
    results.replaceChildren();
  });

  const find = btn('Update my location and look around', async () => {
    if (sharing.value === 'off') throw new Error('Choose who may see you first.');
    results.replaceChildren(h('p', { class: 'muted' }, 'Looking…'));
    try {
      const { coords } = await getPosition();
      await post('/api/location', { lat: coords.latitude, lon: coords.longitude });
      const { people } = await api('/api/nearby');
      results.replaceChildren(...people.map((p) => personRow(p, `@${p.username} · ${p.distance}`, relationButtons(p))));
      if (!people.length) results.append(h('p', { class: 'muted' }, 'No one is sharing nearby right now.'));
    } catch (error) {
      results.replaceChildren();
      throw error;
    }
  }, 'primary');

  return [
    h('div', { class: 'box' },
      h('p', { class: 'muted' }, 'Others only see a rough distance, never your exact spot. A shared location expires after one hour. Be careful when meeting someone you only know online.'),
      h('label', {}, 'Who can see that I am near', sharing),
      find),
    results,
  ];
}

// -------------------------------------------------------------------- you ---

// Tick boxes for picking friends. "chosen" returns the ticked usernames.
function friendPicker(selected = []) {
  const boxes = state.friends.map((f) => [f.username, h('input', { type: 'checkbox', checked: selected.includes(f.username) }), f.name]);
  const node = h('div', { class: 'friend-picker' },
    boxes.length ? boxes.map(([, box, name]) => h('label', { class: 'check' }, box, name)) : h('p', { class: 'muted' }, 'Add friends first.'));
  return { node, chosen: () => boxes.filter(([, box]) => box.checked).map(([username]) => username) };
}

// Three choices. "Everyone" and "friends only" include all your friends by themselves;
// "except" is where you tick the people to leave out.
let privacyGroups = 0;
function privacyChoice(label, value, list, offerNoOne = false) {
  let choice = value || 'friends';
  const total = state.friends.length;
  const picker = friendPicker(['except', 'chosen'].includes(choice) ? list : []);
  const everyone = friendPicker(state.friends.map((f) => f.username));
  everyone.node.querySelectorAll('input').forEach((box) => { box.disabled = true; });
  const hint = h('p', { class: 'muted' });
  const show = () => {
    const all = choice === 'everyone' || choice === 'friends';
    everyone.node.hidden = !all;
    picker.node.hidden = all || choice === 'nobody';
    picker.node.classList.toggle('excluding', choice === 'except');
    const out = picker.chosen().length;
    hint.textContent = all ? `All ${total} of your friends are included.`
      : choice === 'except' ? `Tick who should NOT see it. ${out} left out.`
        : choice === 'chosen' ? 'Tick who can see it.' : 'No one will see that you’re online.';
  };
  picker.node.onchange = show;
  const name = `privacy-${++privacyGroups}`;
  const option = (id, title, note) => h('label', { class: 'privacy-row' },
    h('input', { type: 'radio', name, value: id, checked: choice === id, onchange: () => { choice = id; show(); } }),
    h('span', {}, h('strong', {}, title), h('small', {}, note)));
  const node = h('fieldset', { class: 'privacy-choice' }, h('legend', {}, label),
    option('everyone', 'Everyone signed in', 'Anyone on Shalba, friends included'),
    option('friends', 'My friends only', 'All your friends'),
    option('except', 'My friends except…', 'Choose who to leave out'),
    // Older choices stay listed for people already using them.
    value === 'chosen' && option('chosen', 'Only friends I pick', 'Your earlier choice'),
    offerNoOne && option('nobody', 'No one', 'No one sees that you’re online'),
    hint, everyone.node, picker.node);
  show();
  return { node, value: () => choice, chosen: () => (['except', 'chosen'].includes(choice) ? picker.chosen() : []) };
}

// Records a short voice message for a moment.
function voiceRecorder() {
  let media = null;
  let blob = null;
  const player = h('audio', { controls: true, hidden: true });
  const button = btn('', async () => {
    if (media) return media.stop();
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw new Error('Voice notes need HTTPS (or localhost) and a modern browser.');
    const audio = await openMicrophone(true);
    const chunks = [];
    media = newRecorder(audio);
    media.ondataavailable = (e) => chunks.push(e.data);
    const limit = setTimeout(() => media?.stop(), 60 * 1000);
    // Closing the box must also switch the microphone off.
    const watch = setInterval(() => { if (!button.isConnected) media?.stop(); }, 500);
    media.onstop = () => {
      clearTimeout(limit);
      clearInterval(watch);
      audio.getTracks().forEach((t) => t.stop());
      blob = new Blob(chunks, { type: (media.mimeType || 'audio/webm').split(';')[0] });
      media = null;
      player.src = URL.createObjectURL(blob);
      player.hidden = false;
      button.classList.remove('on');
    };
    media.start();
    button.classList.add('on');
  });
  button.className = 'record-circle';
  button.setAttribute('aria-label', 'Record or stop a voice message');
  return { node: h('div', {}, button, player), recording: () => Boolean(media), blob: () => blob };
}

const toPicture = (canvas) => new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));

function textPicture(text) {
  const canvas = h('canvas', { width: 720, height: 1280 });
  const pen = canvas.getContext('2d');
  const fill = pen.createLinearGradient(0, 0, 720, 1280);
  fill.addColorStop(0, '#3979b8');
  fill.addColorStop(1, '#102f57');
  pen.fillStyle = fill;
  pen.fillRect(0, 0, 720, 1280);
  Object.assign(pen, { fillStyle: '#d9ecfb', textAlign: 'center', font: '700 56px system-ui, sans-serif' });
  const lines = [''];
  for (const word of text.split(/\s+/).flatMap((w) => w.match(/.{1,20}/g))) {
    const next = `${lines.at(-1)} ${word}`.trim();
    if (pen.measureText(next).width > 620 && lines.at(-1)) lines.push(word);
    else lines[lines.length - 1] = next;
  }
  lines.forEach((line, i) => pen.fillText(line, 360, 640 + (i - (lines.length - 1) / 2) * 72));
  return toPicture(canvas);
}

function addMoment() {
  const audience = privacyChoice('Who can see it', state.me.momentAudience, state.me.momentList);
  const glowColor = h('select', { 'aria-label': 'Profile glow color' }, ...CHAT_BACKGROUNDS.map(([name, color]) => h('option', { value: color }, name)));
  glowColor.value = CHAT_BACKGROUNDS[1][1];
  const post_ = async (main, caption = '') => {
    await api(`/api/upload?${new URLSearchParams({
      purpose: 'story', caption, color: glowColor.value,
      audience: audience.value(), viewers: audience.chosen().join(','), except: audience.chosen().join(','),
    })}`, { method: 'POST', file: main });
    closeModal();
    toast('Moment shared');
    await refresh();
  };
  const file = h('input', { type: 'file', accept: 'image/*,video/*', class: 'upload-input', 'aria-label': 'Photo or video' });
  file.onchange = attempt(async () => {
    const picked = file.files[0];
    if (!picked) return;
    const settings = [audience.value(), audience.chosen()];
    closeModal();
    const edited = await waPreview(picked, 'Share');
    if (!edited) return;
    audience.value = () => settings[0];
    audience.chosen = () => settings[1];
    await post_(edited.file, edited.caption);
  });
  const words = h('textarea', { placeholder: 'Type a moment', maxLength: 200, rows: 3, class: 'moment-text', 'aria-label': 'Moment text' });
  const voice = voiceRecorder();
  openModal(h('h2', {}, 'Add to moment'),
    h('label', { class: 'discover-link moment-pick' }, file, icon('camera'), ' Photo or video'),
    words,
    btn('Share text', async () => { if (!words.value.trim()) throw new Error('Type something first.'); await post_(await textPicture(words.value.trim())); }, 'primary'),
    voice.node,
    btn('Share voice', async () => { if (voice.recording()) throw new Error('Stop the recording first.'); if (!voice.blob()) throw new Error('Record something first.'); await post_(voice.blob()); }, 'primary'),
    audience.node,
    h('label', {}, 'Profile glow color', glowColor),
    h('p', { class: 'muted' }, 'Your moment disappears after 24 hours.'));
}

// Full-screen status viewer: tap right for next, left for back, hold to pause.
function viewMoments(user, moments) {
  const own = user.username === state.me.username;
  const list = moments.slice().sort((a, b) => a.at - b.at);
  let index = Math.max(0, list.findIndex((m) => !m.seen));
  let elapsed = 0;
  let held = false;
  let media = null;
  const bars = h('div', { class: 'status-bars' }, list.map(() => h('span', {}, h('i', {}))));
  const stage = h('div', { class: 'status-stage' });
  const foot = h('div', { class: 'status-foot' });
  const close = () => {
    clearInterval(clock);
    overlay.remove();
    refresh().catch(() => {});
  };
  const overlay = h('div', { class: 'status-view', role: 'dialog', 'aria-label': `${user.name}'s moments` },
    bars,
    h('header', {}, avatar(user), h('strong', { class: 'grow' }, own ? 'Your moment' : user.name), h('button', { type: 'button', class: 'quiet', 'aria-label': 'Close moment', onclick: close }, '✕')),
    stage, foot);

  const show = () => {
    const m = list[index];
    elapsed = 0;
    [...bars.children].forEach((bar, i) => { bar.firstChild.style.width = i < index ? '100%' : '0'; });
    const video = m.type.startsWith('video/');
    const sound = m.type.startsWith('audio/');
    media = video ? h('video', { src: m.url, autoplay: true, playsInline: true })
      : sound ? h('audio', { src: m.url, autoplay: true })
        : null;
    const voice = m.voiceUrl ? h('audio', { src: m.voiceUrl, autoplay: true }) : null;
    media = media || voice;
    stage.replaceChildren(...[
      video ? media : sound ? h('div', { class: 'status-voice' }, '🎙️', media) : h('img', { src: m.url, alt: m.caption || 'Moment' }),
      voice,
    ].filter(Boolean));
    // Music plays softly when someone is also talking.

    const reply = h('input', { placeholder: `Reply to ${user.name}…`, maxLength: 500, 'aria-label': 'Reply' });
    const send = async (text) => {
      if (!text.trim()) return;
      await post(`/api/messages/${user.username}`, { text });
      reply.value = '';
      reply.blur();
      toast('Sent');
    };
    reply.onkeydown = attempt(async (e) => { if (e.key === 'Enter') await send(reply.value); });
    foot.replaceChildren(...[
      m.caption ? h('p', { class: 'status-caption' }, m.caption) : null,
      m.tags?.length ? h('p', {}, `🏷️ with ${m.tags.map((t) => t.name).join(', ')}`) : null,
      own ? h('div', { class: 'row' },
        h('span', { class: 'grow' }, `👁 ${m.views?.length ? `Seen by ${m.views.join(', ')}` : 'No views yet'} · ${m.audience === 'chosen' ? 'picked friends' : 'all friends'}`),
        btn('Delete', async () => { await api(`/api/stories/${m.id}`, { method: 'DELETE' }); close(); }, 'quiet'))
        : h('div', { class: 'quick-react' }, ['🔥', '😍', '😂', '👏'].map((emoji) => btn(emoji, () => send(`${emoji} to your status`)))),
      own ? null : reply,
    ].filter(Boolean));
    if (!m.seen) { m.seen = true; post(`/api/stories/${m.id}/view`).catch(() => {}); }
  };
  const step = (by) => {
    if (index + by >= list.length) return close();
    index = Math.max(0, index + by);
    show();
  };

  const clock = setInterval(() => {
    if (!overlay.isConnected) return close();
    if (held || foot.contains(document.activeElement) && document.activeElement.matches('input')) return;
    elapsed += .1;
    const length = media && Number.isFinite(media.duration) ? Math.max(3, media.duration) : media ? 30 : 7;
    bars.children[index].firstChild.style.width = `${Math.min(100, (elapsed / length) * 100)}%`;
    if (elapsed >= length) step(1);
  }, 100);

  let pressed = 0;
  stage.onpointerdown = () => { pressed = Date.now(); held = true; media?.pause(); };
  stage.onpointerup = (e) => {
    held = false;
    media?.play().catch(() => {});
    if (Date.now() - pressed < 300) step(e.clientX < window.innerWidth / 3 ? -1 : 1);
  };
  stage.onpointercancel = () => { held = false; };
  document.body.append(overlay);
  show();
}

// The Status page: your upload row first, then friends.
function renderMoments(main) {
  const byPerson = new Map();
  for (const m of state.moments.slice().sort((a, b) => b.at - a.at)) {
    if (!byPerson.has(m.user.username)) byPerson.set(m.user.username, []);
    byPerson.get(m.user.username).push(m);
  }
  const mine = byPerson.get(state.me.username);
  byPerson.delete(state.me.username);
  const row = (person, title, note, action, ring) => {
    const item = h('button', { type: 'button', class: `moment-row story ${ring}`, onclick: action },
      avatar(person), h('span', { class: 'grow' }, h('strong', {}, title), h('small', {}, note)));
    if (person.username !== state.me.username) bindLongPress(item, person);
    return item;
  };

  main.append(h('div', { class: 'page moments-page' },
    h('div', { class: 'page-heading' }, h('h1', {}, 'Moment'), h('p', { class: 'muted' }, 'Share photos, videos, voice notes. Moments disappear after 24 hours.')),
    mine
      ? row(state.me, 'My moment', 'Tap to view your moment', () => viewMoments(state.me, mine), 'ring-seen')
      : row(state.me, 'My moment', 'Tap to add a moment', addMoment, ''),
    [['Recent updates', false], ['Viewed updates', true]].map(([label, seen]) => {
      const lists = [...byPerson.values()].filter((l) => l.every((m) => m.seen) === seen);
      return lists.length ? [h('p', { class: 'muted' }, label), lists.map((l) => row(l[0].user, l[0].user.name, shortTime(l[0].at),
        () => viewMoments(l[0].user, l), seen ? 'ring-seen' : 'ring-new'))] : null;
    }),
    h('button', { type: 'button', class: 'fab', 'aria-label': 'Add a moment', title: 'Add a moment', onclick: addMoment }, icon('plus'))));
}

function galleryGrid(person, own) {
  if (!person.gallery.length) return h('p', { class: 'muted' }, 'No pictures or videos yet.');
  return h('div', { class: 'gallery' }, person.gallery.map((item) => h('figure', { class: 'tile' },
    mediaElement(item.url, item.type),
    h('figcaption', {},
      h('div', {}, item.caption),
      own
        ? h('div', { class: 'row' }, h('span', {}, `♥ ${item.likes}`),
            btn('Remove', async () => { await api(`/api/gallery/${item.id}`, { method: 'DELETE' }); await refresh(); }, 'quiet'))
        : btn(`${item.liked ? '♥' : '♡'} ${item.likes}`, async () => {
            await post(`/api/gallery/${item.id}/like`, { owner: person.username });
            render();
          }, 'quiet')))));
}

function liveMediaGrid(person, own) {
  const items = person.liveMedia || [];
  let selectedItem = null;
  let selectedButton = null;
  const specify = btn('Specify selected', () => {
    if (!selectedItem) return;
    const sender = selectedItem.sender;
    openModal(
      h('h2', {}, 'Media details'),
      h('p', {}, selectedItem.title),
      h('p', { class: 'muted' }, sender ? `Sent by ${sender.name} (@${sender.username})` : 'Added directly to Live Media'),
      selectedItem.at && h('p', { class: 'muted' }, new Date(selectedItem.at).toLocaleString()));
  }, 'quiet');
  specify.disabled = true;
  const categories = [
    ['Pictures', (item) => item.kind === 'image'],
    ['Videos', (item) => item.kind === 'video'],
    ['Voice & audio', (item) => item.kind === 'audio'],
    ['Links', (item) => item.kind === 'link' && !item.url.includes('maps.google.')],
    ['Locations', (item) => item.kind === 'link' && item.url.includes('maps.google.')],
    ['Documents & files', (item) => item.kind === 'file'],
  ];
  const content = categories.map(([title, matches]) => {
    const selected = items.filter(matches);
    if (!selected.length) return null;
    return h('section', { class: 'live-media-category' },
      h('h4', {}, title),
      h('div', { class: 'live-media-grid' }, selected.map((item) => {
        let preview;
        if (item.kind === 'link' || item.kind === 'file') {
          preview = h('a', {
            class: 'live-media-file',
            href: item.url,
            target: '_blank',
            rel: 'noopener noreferrer',
            ...(item.kind === 'file' ? { download: item.title } : {}),
          }, h('span', { 'aria-hidden': 'true' }, item.kind === 'link' ? '↗' : '▤'), item.title);
        } else {
          preview = mediaElement(item.url, item.type, { zoom: false });
        }
        return h('article', { class: 'live-media-item' },
          preview,
          h('div', { class: 'live-media-caption' },
            h('span', {}, item.title),
            own && h('button', {
              type: 'button',
              class: 'quiet live-media-select',
              'aria-pressed': false,
              onclick: (event) => {
                if (selectedButton) {
                  selectedButton.setAttribute('aria-pressed', 'false');
                  selectedButton.textContent = 'Select';
                  selectedButton.closest('.live-media-item')?.classList.remove('selected');
                }
                selectedItem = selectedItem === item ? null : item;
                selectedButton = selectedItem ? event.currentTarget : null;
                const active = Boolean(selectedItem);
                event.currentTarget.setAttribute('aria-pressed', String(active));
                event.currentTarget.textContent = active ? 'Selected' : 'Select';
                event.currentTarget.closest('.live-media-item')?.classList.toggle('selected', active);
                specify.disabled = !selectedItem;
              },
            }, 'Select'),
            own && btn('Remove', async () => {
              await api(`/api/live-media/${item.id}`, { method: 'DELETE' });
              await refresh();
            }, 'quiet')));
      })));
  });
  // One menu button per kind; only the chosen kind is shown.
  const shown = content.filter(Boolean);
  const tabs = h('div', { class: 'live-media-tabs' }, shown.map((part, i) => {
    const tab = btn(part.querySelector('h4').textContent, () => {
      shown.forEach((other) => { other.hidden = other !== part; });
      [...tabs.children].forEach((b) => b.classList.toggle('primary', b === tab));
    }, i ? '' : 'primary');
    part.hidden = i > 0;
    return tab;
  }));
  content.unshift(tabs);
  const section = h('div', { class: 'box live-media' },
    h('h3', {}, 'Live Media'),
    h('p', { class: 'muted' }, own
      ? 'Keep your videos, links, documents and files together on your profile.'
      : `Videos, links, documents and files shared on ${person.name}'s profile.`),
    own && h('div', { class: 'row' },
      specify,
      btn('＋ Add files', () => pickFile('*/*', (file) => ({ purpose: 'live-media', name: file.name })), 'primary'),
      btn('＋ Add link', () => addLiveMediaLink())),
    ...content.filter(Boolean));
  if (!content.some(Boolean)) section.append(h('p', { class: 'muted' }, 'Nothing in Live Media yet.'));
  return section;
}

function addLiveMediaLink() {
  const title = h('input', { maxLength: 100, placeholder: 'A name for this link (optional)' });
  const url = h('input', { type: 'url', maxLength: 2048, placeholder: 'https://…', required: true });
  openModal(
    h('h2', {}, 'Add a link to Live Media'),
    h('label', {}, 'Link name', title),
    h('label', {}, 'Web address', url),
    btn('Save link', attempt(async () => {
      await post('/api/live-media/link', { title: title.value, url: url.value });
      closeModal();
      await refresh();
    }), 'primary'));
}

let myPage = null; // last copy of your own gallery, so the You tab opens at once

function renderYou(main) {
  const page = h('div', { class: 'page' });
  main.append(page);
  const saved = myPage?.username === state.me.username ? myPage : null;
  const mine = saved || { username: state.me.username, gallery: [] };
  api(`/api/users/${state.me.username}`).then((fresh) => {
    const changed = !saved || JSON.stringify(fresh.gallery) !== JSON.stringify(saved.gallery);
    myPage = fresh;
    if (changed && view === 'me' && youTab === 'gallery') render();
  }).catch((error) => toast(error.message));

  const name = h('input', {
    value: drafts.name ?? state.me.name, maxLength: 40,
    oninput: () => { drafts.name = name.value; },
  });
  const bio = h('textarea', {
    value: drafts.bio ?? state.me.bio, maxLength: 500, rows: 4, placeholder: 'Tell people a little about yourself',
    oninput: () => { drafts.bio = bio.value; },
  });
  const visibility = h('select', {},
    h('option', { value: 'friends' }, 'Friends only'),
    h('option', { value: 'everyone' }, 'Everyone signed in'));
  visibility.value = drafts.visibility ?? state.me.aboutVisibility;
  visibility.onchange = () => { drafts.visibility = visibility.value; };
  const caption = h('input', { placeholder: 'Caption for your next upload (optional)', maxLength: 200, 'aria-label': 'Caption' });

  const changePicture = h('button', {
    type: 'button', class: 'change-picture', title: 'Change profile picture', 'aria-label': 'Change profile picture',
    onclick: attempt(() => pickFile('image/*', () => ({ purpose: 'avatar' }))),
  }, avatar(state.me, true), h('span', { class: 'change-badge' }, icon('plus')));

  const removePicture = state.me.avatar ? btn('Remove profile picture', async () => {
    await api('/api/avatar', { method: 'DELETE' });
    toast('Profile picture removed');
    await refresh();
    render();
  }, 'quiet') : null;

  const gallery = () => [
    h('div', { class: 'box' },
      caption,
      h('p', {}),
      btn('Add picture or video', () => pickFile('image/*,video/*', () => ({ purpose: 'gallery', caption: caption.value })), 'primary')),
    saved ? galleryGrid(mine, true) : h('p', { class: 'muted' }, 'Loading your pictures…'),
    liveMediaGrid(state.me, true),
  ];

  const settings = () => [
    usernameBox(), passwordBox(), secretKeyBox(), lockBox(),
    h('div', { class: 'box' },
      h('h3', {}, 'About me'),
      h('label', {}, 'Display name', name),
      h('label', {}, 'A little about yourself', bio),
      h('label', {}, 'Who can see my About page', visibility),
      btn('Save', async () => {
        await api('/api/me', { method: 'PATCH', body: { name: name.value, bio: bio.value, aboutVisibility: visibility.value } });
        drafts = {};
        document.activeElement.blur();
        toast('Saved');
        await refresh();
      }, 'primary')),
    privacyBox(), installBox(), notificationBox(),
    h('div', { class: 'box' },
      btn('Sign out', async () => {
        await removePushSubscription();
        await post('/api/logout');
        Object.keys(localStorage).filter((key) => key.startsWith('shalba-draft:') || key === 'shalba-open')
          .forEach((key) => localStorage.removeItem(key));
        signedOut();
      })),
    keptMediaBox(),
    deviceAccessBox(),
    deleteBox(),
  ];

  page.append(
    h('div', { class: 'profile-head' },
      changePicture,
      removePicture,
      h('h2', {}, state.me.name),
      h('p', { class: 'muted' }, `@${state.me.username}`),
      btn('Share my username', () => shareProfile(state.me.username))),
    segmented(youTab, [['gallery', 'My gallery'], ['settings', 'Settings']], (id) => { youTab = id; }),
    ...(youTab === 'settings' ? settings() : gallery()).filter(Boolean));
}

function keptMediaBox() {
  const enabled = h('input', {
    type: 'checkbox',
    checked: Boolean(state.me.saveKeptMedia),
    onchange: async () => {
      await post('/api/live-media-settings', { enabled: enabled.checked });
      await refresh();
    },
  });
  return h('div', { class: 'box' },
    h('h3', {}, 'Live Media'),
    h('p', { class: 'muted' }, 'Automatically save pictures, videos, files, and links from chats when you choose to keep them (set the timer to Keep).'),
    h('label', { class: 'check' }, enabled, 'Save kept chat media to Live Media'));
}

function privacyBox() {
  const online = privacyChoice('Who can see that I’m online', state.me.onlineVisibility, state.me.onlineList, true);
  const moments = privacyChoice('Who can see my moments', state.me.momentAudience, state.me.momentList);
  return h('div', { class: 'box' },
    h('h3', {}, 'Privacy'),
    online.node,
    moments.node,
    btn('Save privacy', async () => {
      await post('/api/privacy', {
        onlineVisibility: online.value(), onlineList: online.chosen(),
        momentAudience: moments.value(), momentList: moments.chosen(),
      });
      document.activeElement.blur();
      toast('Privacy saved');
      await refresh();
    }, 'primary'));
}

function usernameBox() {
  const username = h('input', { placeholder: 'New username', autocomplete: 'off', autocapitalize: 'none', maxLength: 20, 'aria-label': 'New username' });
  const password = passwordField({ autocomplete: 'current-password', placeholder: 'Current password' });
  return h('div', { class: 'box' },
    h('h3', {}, 'Change username'),
    h('p', { class: 'muted' }, `You are @${state.me.username}. Your friends will be told about the change.`),
    username, h('p', {}), password, h('p', {}),
    btn('Change username', async () => {
      const old = state.me.username;
      const done = await post('/api/username', { username: username.value, password: password.value });
      // Unsent words were saved under the old name.
      try {
        for (const key of Object.keys(localStorage)) {
          if (!key.startsWith(`shalba-draft:${old}:`)) continue;
          localStorage.setItem(key.replace(`:${old}:`, `:${done.username}:`), localStorage.getItem(key));
          localStorage.removeItem(key);
        }
      } catch { /* storage is blocked */ }
      location.reload();
    }, 'primary'));
}

// "Someone changed their username", shown once, including to people who were away.
function showNotices() {
  const layer = document.getElementById('modal-layer');
  if (!state?.notices?.length || !layer.hidden || document.getElementById('lock')) return;
  const notices = state.notices;
  state.notices = [];
  openModal(h('h2', {}, 'Username changed'), notices.map((n) => h('p', {}, n.text)),
    btn('OK', async () => { closeModal(); await post('/api/notices'); }, 'primary'));
}

function passwordBox() {
  const current = passwordField({ autocomplete: 'current-password', placeholder: 'Current password' });
  const key = h('input', { placeholder: 'Or your secret key, if you forgot it', autocomplete: 'off', 'aria-label': 'Secret key' });
  const next = passwordField({ autocomplete: 'new-password', placeholder: 'New password (8 or more characters)' });
  return h('div', { class: 'box' },
    h('h3', {}, 'Password reset'),
    current, h('p', {}), key, h('p', {}), next, h('p', {}),
    btn('Change password', async () => {
      await post('/api/password', { current: current.value, key: key.value, password: next.value });
      current.value = next.value = key.value = '';
      toast('Password changed');
    }, 'primary'));
}

function secretKeyBox() {
  const password = passwordField({ autocomplete: 'current-password', placeholder: 'Your current password' });
  return h('div', { class: 'box' },
    h('h3', {}, 'Pass key (secret key)'),
    h('p', { class: 'muted' }, 'You need it with your username to reset a forgotten password. Lost it? Make a new one here; the old one stops working.'),
    password,
    h('p', {}),
    btn('Make a new secret key', async () => {
      const { secretKey } = await post('/api/secret-key', { password: password.value });
      showSecretKey(secretKey, 'Your old key no longer works. Save this new one.', render);
    }, 'primary'));
}

function installBox() {
  if (matchMedia('(display-mode: standalone)').matches || navigator.standalone) return null;
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  return h('div', { class: 'box' },
    h('h3', {}, 'Get the app'),
    installPrompt
      ? [h('p', { class: 'muted' }, 'Put Shalba on your home screen or desktop. It opens full screen like any other app.'),
         btn('Install Shalba', async () => {
           const offer = installPrompt;
           installPrompt = null;
           await offer.prompt();
           render();
         }, 'primary')]
      : h('p', { class: 'muted' }, ios
          ? 'On iPhone or iPad: open this site in Safari, tap the Share button, then "Add to Home Screen".'
          : 'In Chrome or Edge, open the browser menu and choose "Install app" or "Add to Home screen".'));
}

async function enableNotifications() {
  if (!('Notification' in window)) throw new Error('This browser does not support notifications.');
  if (Notification.permission === 'denied') throw new Error('Notifications are blocked in your browser settings.');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return toast('Notifications were not enabled');
  if (state.me.pushEnabled) return enableBackgroundPush();
  toast('Notifications enabled while Shalba is open. Background delivery is not configured on this site yet.');
  await refresh();
}

function pushApplicationServerKey(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64 + '='.repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

async function enableBackgroundPush() {
  if (!state.me.pushEnabled || !state.me.pushPublicKey) {
    throw new Error('Background notifications are not configured on this site yet.');
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    throw new Error('This browser does not support locked-screen notifications. Install Shalba and try a supported browser.');
  }
  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: pushApplicationServerKey(state.me.pushPublicKey),
    });
  }
  await post('/api/push-subscription', { action: 'subscribe', subscription: subscription.toJSON() });
  pushReady = true;
  toast('Background alerts enabled');
  await refresh();
}

async function disableBackgroundPush() {
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (subscription) {
    await post('/api/push-subscription', { action: 'unsubscribe', endpoint: subscription.endpoint });
    await subscription.unsubscribe();
  }
  pushReady = false;
  toast('Background alerts disabled');
  await refresh();
}

let askedToNotify = false;
document.addEventListener('click', () => {
  if (askedToNotify || !state || !('Notification' in window) || Notification.permission !== 'default') return;
  askedToNotify = true;
  enableNotifications().catch(() => {});
}, true);

function notificationBox() {
  const supported = 'Notification' in window;
  const permission = supported ? Notification.permission : 'unsupported';
  const pushSupported = state.me.pushEnabled && 'serviceWorker' in navigator && 'PushManager' in window;
  const description = !supported
    ? 'This browser does not support notifications.'
    : permission === 'granted'
      ? pushSupported
        ? 'Alerts can reach this device while Shalba is closed when background push is enabled below. Lock-screen display follows your device settings.'
        : 'You will see alerts while Shalba is open. Background push is not configured for this site yet.'
      : permission === 'denied'
        ? 'Notifications are blocked. Change this site permission in your browser settings.'
        : 'Allow message alerts. Background push can also reach supported devices when Shalba is closed.';
  return h('div', { class: 'box' },
    h('h3', {}, 'Notifications'),
    h('p', { class: 'muted' }, description),
    permission === 'default' && btn('Enable notifications', enableNotifications, 'primary'),
    permission === 'granted' && pushSupported && btn(pushReady ? 'Disable background alerts' : 'Enable locked-screen alerts',
      pushReady ? disableBackgroundPush : enableBackgroundPush, 'primary'));
}

function maybePromptForNotifications() {
  if (!('Notification' in window) || Notification.permission !== 'default') return;
  const key = 'shalba-notification-prompt-v1';
  try {
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, 'shown');
  } catch (error) {
    console.warn('Could not save the notification prompt preference:', error.name);
  }
  openModal(
    h('h2', {}, 'Enable notifications?'),
    h('p', { class: 'muted' }, 'Get message alerts. If your browser and device support it, background push can show notifications while Shalba is closed. You can change this later under You, then Settings.'),
    btn('Enable notifications', async () => { closeModal(); await enableNotifications(); }, 'primary'),
    btn('Not now', closeModal, 'quiet'));
}

function notifyMessage(message, groupTitle = null, target = {}) {
  if (message.from === state.me.username) return;
  const sender = message.from === state.me.username ? message.to : message.from;
  const friend = friendOf(sender);
  const group = target.groupId && state.groups?.find((item) => item.id === target.groupId);
  if (target.groupId ? group?.chat?.muted : friend?.chat?.muted) return;
  const important = Boolean(friend?.important);
  const reading = !document.hidden && (target.groupId ? chatParts?.groupId === target.groupId : view === 'chats' && chatWith === sender);
  if (reading || !('Notification' in window) || Notification.permission !== 'granted') return;
  const title = `${important ? '★ ' : ''}${groupTitle || friend?.name || `@${sender}`}`;
  const destination = target.groupId
    ? `/#group/${encodeURIComponent(target.groupId)}`
    : `/#chat/${encodeURIComponent(sender)}`;
  const type = String(message.media?.type || '');
  const text = message.viewOnce ? 'View-once message' : message.text?.slice(0, 180)
    || (type.startsWith('image/') ? '📷 Photo' : type.startsWith('video/') ? '🎥 Video' : type.startsWith('audio/') ? '🎤 Voice message' : 'New message');
  const chat = target.groupId ? `group-${target.groupId}` : sender;
  const note = {
    id: message.id,
    title,
    body: target.groupId ? `${friendOf(message.from)?.name || message.from}: ${text}` : text,
    icon: friend?.avatar || '',
    url: destination,
    send: target.groupId ? `/api/groups/${encodeURIComponent(target.groupId)}/messages` : `/api/messages/${encodeURIComponent(sender)}`,
    tag: `shalba-chat-${chat}`,
    important,
  };
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.ready
      .then((registration) => registration.active?.postMessage({ type: 'notify', message: note }))
      .catch((error) => console.warn('Could not show a message notification:', error.name));
  } else {
    const notification = new Notification(title, { body: note.body, tag: note.tag });
    notification.onclick = () => { window.focus(); openChat(sender); notification.close(); };
  }
}

function deleteBox() {
  const password = passwordField({ autocomplete: 'current-password', placeholder: 'Your password' });
  return h('div', { class: 'box' },
    h('h3', {}, 'Delete my account'),
    h('p', { class: 'muted' }, 'This permanently removes your profile, pictures, moments and every message you sent or received. It cannot be undone.'),
    password,
    h('p', {}),
    btn('Delete my account forever', async () => {
      if (!password.value) throw new Error('Type your password to confirm.');
      if (!window.confirm('Delete your Shalba account for good? This cannot be undone.')) return;
      await removePushSubscription();
      await post('/api/delete-account', { password: password.value });
      signedOut();
      toast('Your account was deleted.');
    }, 'danger'));
}

// ------------------------------------------------------------------- admin ---

async function renderAdmin(main) {
  const page = h('div', { class: 'page' });
  main.append(page);
  const { reports } = await api('/api/admin/reports');
  const run = (path, action, question) => async () => {
    if (question && !window.confirm(question)) return;
    await post(path, { action });
    await refresh();
  };

  const userButtons = (t) => t.gone ? [] : [
    t.suspended
      ? btn('Unsuspend', run(`/api/admin/users/${t.username}`, 'unsuspend'))
      : btn('Suspend', run(`/api/admin/users/${t.username}`, 'suspend', `Suspend @${t.username}? They are signed out at once.`), 'danger'),
    btn('Delete account', run(`/api/admin/users/${t.username}`, 'delete', `Permanently delete @${t.username} and everything of theirs?`), 'danger'),
  ];

  const reportBox = (r) => h('div', { class: 'box' },
    h('div', { class: 'row' },
      h('strong', { class: 'grow' }, r.reason),
      r.status !== 'open' && h('span', { class: 'status-pill' }, r.status),
      h('span', { class: 'muted' }, new Date(r.at).toLocaleString())),
    h('p', { class: 'muted' },
      `@${r.reporter} reported @${r.target.username}${r.target.gone ? ' (account gone)' : r.target.suspended ? ' (suspended)' : ''}`),
    r.details ? h('p', { class: 'text' }, r.details) : null,
    r.snapshot ? h('div', { class: 'quote' },
      r.snapshot.text || '(no text)',
      r.snapshot.attachment ? '\n[the message also had a photo, video or voice note]' : '') : null,
    r.note ? h('p', { class: 'muted' }, r.note) : null,
    h('div', { class: 'row' },
      r.status === 'open'
        ? [btn('Dismiss', run(`/api/admin/reports/${r.id}`, 'dismiss')), btn('Mark resolved', run(`/api/admin/reports/${r.id}`, 'resolve'))]
        : btn('Reopen', run(`/api/admin/reports/${r.id}`, 'reopen')),
      userButtons(r.target)));

  const results = h('div', {});
  let timer;
  const search = h('input', {
    type: 'search', placeholder: 'Find a user by username', 'aria-label': 'Find a user',
    oninput: () => {
      clearTimeout(timer);
      timer = setTimeout(attempt(async () => {
        const { people } = await api(`/api/admin/users?q=${encodeURIComponent(search.value.trim())}`);
        results.replaceChildren(...people.map((p) => h('div', { class: 'person' },
          avatar(p),
          h('div', { class: 'grow' }, h('strong', {}, p.name), h('div', { class: 'muted' }, `@${p.username}${p.suspended ? ' · suspended' : ''}`)),
          h('div', { class: 'row' }, userButtons(p)))));
      }), 250);
    },
  });

  const open = reports.filter((r) => r.status === 'open');
  const closed = reports.filter((r) => r.status !== 'open');
  page.append(...[
    h('div', { class: 'box' }, h('h2', {}, 'Admin'), h('p', { class: 'muted' }, 'Only you and the other admins can see this page.'), search, results),
    h('h3', {}, `Open reports (${open.length})`),
    open.length ? open.map(reportBox) : h('p', { class: 'muted' }, 'Nothing waiting. Nice.'),
    closed.length ? [h('h3', {}, 'Handled'), closed.map(reportBox)] : null,
  ].flat(Infinity).filter(Boolean));
}

function reportDialog(username, messageId = null) {
  const reason = h('select', {}, state.reportReasons.map((r) => h('option', { value: r }, r)));
  const details = h('textarea', { rows: 3, maxLength: 1000, placeholder: 'What happened? (optional)' });
  openModal(
    h('h3', {}, `Report @${username}`),
    messageId && h('p', { class: 'muted' }, 'The message you picked is sent to the moderators with your report.'),
    h('label', {}, 'Reason', reason),
    h('label', {}, 'Details', details),
    btn('Send report', async () => {
      await post('/api/reports', { username, reason: reason.value, details: details.value, messageId });
      closeModal();
      toast('Thank you. A moderator will take a look.');
    }, 'primary'));
}

function openProfile(username) {
  closeModal();
  if (username === state.me.username) {
    view = 'me';
  } else {
    view = 'profile';
    profileName = username;
  }
  chatWith = null;
  render();
}

async function renderProfile(main) {
  const page = h('div', { class: 'page' });
  main.append(page);
  const person = await api(`/api/users/${profileName}`);
  const u = person.username;
  const latestMoment = state.moments
    .filter((moment) => moment.user.username === u)
    .sort((a, b) => b.at - a.at)[0];

  const confirmThen = (question, action) => async () => {
    if (!window.confirm(question)) return;
    await friendDo(u, action);
  };

  const status = person.online ? 'Online now'
    : person.lastSeen ? `Offline · last seen ${new Date(person.lastSeen).toLocaleString()}` : 'Offline';

  page.append(
    h('div', { class: 'box row' },
      avatar(person, true),
      h('div', { class: 'grow' },
        h('h2', {}, person.name),
        h('p', { class: 'muted' }, `@${u} · ${status}`),
        h('div', { class: 'row' },
          relationButtons(person),
          btn('Recommend', () => recommend(u)),
          btn('Report', () => reportDialog(u), 'quiet'),
          person.relationship === 'friend' && btn('Remove friend', confirmThen(`Remove @${u}?`, 'remove'), 'quiet'),
          btn('Block', async () => {
            if (!window.confirm(`Block @${u}? They will not be able to find or reach you.`)) return;
            await post(`/api/friends/${u}`, { action: 'block' });
            view = 'friends';
            await refresh();
          }, 'quiet')))),
    person.aboutHidden
      ? h('div', { class: 'box muted' }, 'This About page is only visible to friends.')
      : h('div', { class: 'box' },
          h('h3', {}, 'About'),
          h('p', { class: 'text' }, person.bio || 'Nothing written yet.'),
          galleryGrid(person, false)));

  if (latestMoment) {
    const dot = h('span', { class: 'moment-glow-dot', 'aria-hidden': 'true' });
    dot.style.setProperty('--moment-color', latestMoment.color || CHAT_BACKGROUNDS[1][1]);
    page.append(h('div', { class: 'moment-profile-indicator', role: 'status' },
      dot, `${person.name} has a new status`));
  }
}

// ------------------------------------------------------------ live events ---

function connect() {
  stream?.close();
  stream = new EventSource(`/api/events?client=${clientId}`);
  const on = (name, handler) => stream.addEventListener(name, (e) => handler(JSON.parse(e.data)));

  // After a dropped connection, catch up on anything we missed.
  on('ready', attempt(async () => {
    await refresh();
    if (chatParts?.groupId) return updateGroupChat();
    if (chatParts) {
      const { username } = chatParts;
      const data = await api(`/api/messages/${username}`);
      if (chatParts?.username !== username) return;
      data.messages.forEach((m) => {
        const old = messages.find((x) => x.id === m.id);
        if (!old || JSON.stringify(old) !== JSON.stringify(m)) upsertMessage(m);
      });
      markRead();
    }
  }));

  on('message', (m) => {
    const other = m.from === state.me.username ? m.to : m.from;
    if (m.from !== state.me.username) notifyMessage(m);
    if (m.buzz && m.from !== state.me.username && Date.now() - m.at < 15000) navigator.vibrate?.([400, 150, 400]);
    if (view === 'chats' && chatWith === other) {
      if (m.from === other) chatParts && (chatParts.typing.textContent = '');
      upsertMessage(m);
      const friend = friendOf(other);
      if (friend && m.from === other && !document.hidden) {
        post(`/api/read/${other}`).then(refresh).catch(() => {});
        return;
      }
    }
    refresh().catch(() => {});
  });

  on('group-message', (m) => {
    const group = (state.groups || []).find((item) => item.id === m.groupId);
    if (m.from !== state.me.username) notifyMessage(m, group?.name, { groupId: m.groupId });
    if (chatParts?.groupId === m.groupId) upsertMessage(m);
    refresh().catch(() => {});
  });

  on('background-request', showBackgroundRequest);
  on('background-changed', ({ other, color }) => {
    if (chatParts?.username === other) chatParts.feed.style.backgroundColor = color ? `${color}26` : '';
  });
  on('background-declined', () => toast('Your background suggestion was declined'));

  on('message-update', (m) => {
    if (messages.some((x) => x.id === m.id)) upsertMessage(m);
    updateQuotes(m.id, m);
    refresh().catch(() => {});
  });

  on('message-expired', ({ id }) => {
    updateQuotes(id, { id, gone: true });
    if (!messages.some((message) => message.id === id)) return;
    messages = messages.filter((message) => message.id !== id);
    if (chatParts) drawMessages();
    refresh().catch(() => {});
  });
  on('groupcall', (event) => handleGroupCall(event).catch((e) => toast(e.message)));
  on('call', (signal) => handleCallSignal(signal).catch(() => {}));
  let typingTimer;
  on('typing', ({ from }) => {
    if (chatParts?.username !== from) return;
    chatParts.typing.textContent = `${friendOf(from)?.name || from} is typing`;
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => { if (chatParts) chatParts.typing.textContent = ''; }, 3000);
  });

  // Flip the dots straight away, everywhere that person appears.
  on('presence', ({ username, online }) => {
    for (const person of [state.me, ...state.friends, ...state.incoming, ...state.outgoing]) {
      if (person.username === username) person.online = online;
    }
    document.querySelectorAll(`[data-status="${username}"]`).forEach((label) => { label.textContent = online ? 'online' : 'offline'; });
    document.querySelectorAll(`[data-presence="${username}"]`).forEach((dot) => {
      dot.className = `dot ${online ? 'online' : 'offline'}`;
      dot.title = online ? 'Online' : 'Offline';
    });
  });

  on('signedout', ({ reason }) => {
    signedOut();
    toast(reason || 'You were signed out.');
  });
  on('refresh', () => refresh().catch(() => {}));
  on('renamed', ({ from, to }) => {
    if (chatWith === from) {
      chatWith = to;
      if (chatParts?.username === from) chatParts.username = to;
      try { localStorage.setItem('shalba-open', JSON.stringify({ type: 'direct', id: to })); } catch {}
    }
  });
  stream.onerror = () => {
    // EventSource reconnects on its own. Only check the session after a short
    // pause so a brief network blip does not force a full sign-out loop.
    clearTimeout(stream._sessionCheck);
    stream._sessionCheck = setTimeout(() => {
      if (!stream) return;
      // A closed stream never reopens by itself, so open a new one.
      if (stream.readyState === EventSource.CLOSED) return reconnect();
      api('/api/state').catch(() => {});
    }, 4000);
  };
}

function reconnect() {
  if (!state || document.getElementById('lock') || (stream && stream.readyState !== EventSource.CLOSED)) return;
  api('/api/state').then(() => { if (state) connect(); }).catch(() => setTimeout(reconnect, 5000));
}
window.addEventListener('online', () => (state ? reconnect() : start()));

// --------------------------------------------------------------- chat lock ---

function hideLock() {
  document.getElementById('lock')?.remove();
  document.getElementById('root').inert = false;
}

async function showLock() {
  if (document.getElementById('lock')) return;
  stream?.close();
  stream = null;
  const password = passwordField({ autocomplete: 'current-password', placeholder: 'Your password' });
  const opened = async () => {
    hideLock();
    if (!state) return start(true);
    connect();
    await refresh();
  };
  const form = h('form', {
    onsubmit: attempt(async (event) => {
      event.preventDefault();
      await post('/api/lock/unlock', { password: password.value });
      await opened();
    }),
  }, password, h('button', { type: 'submit', class: 'primary' }, 'Unlock'));
  document.getElementById('root').inert = true;
  document.body.append(h('div', { id: 'lock' }, h('div', { class: 'welcome' }, h('h1', {}, 'Shalba is locked'), form,
    btn('Sign out instead', async () => {
      await post('/api/logout');
      // Stop alerts for this account on this phone too.
      const worker = await navigator.serviceWorker?.getRegistration();
      await (await worker?.pushManager?.getSubscription())?.unsubscribe();
      hideLock();
      signedOut();
    }, 'quiet'))));
}

function lockBox() {
  const password = passwordField({ autocomplete: 'current-password', placeholder: 'Your password' });
  const change = async (action) => {
    lockInfo = await post(`/api/lock/${action}`, { password: password.value });
    render();
  };
  return h('div', { class: 'box' },
    h('h3', {}, 'Chat lock'),
    h('p', { class: 'muted' }, lockInfo.enabled
      ? 'On for this device. Shalba asks for your password when opened.'
      : 'Ask for your password when Shalba is opened on this device.'),
    password,
    h('p', {}),
    h('div', { class: 'row' },
      lockInfo.enabled ? btn('Turn off lock', () => change('off')) : btn('Lock with password', () => change('on'), 'primary')));
}

// Locks again after a minute away (short trips to the photo picker do not count).
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (state && lockInfo.enabled && Date.now() - hiddenAt > 60000) {
    showLock();
    post('/api/lock/now').catch(() => {});
  } else reconnect();
});

// ----------------------------------------------------- shared from apps ---

// sw.js parks a picture shared from another app here until you choose who gets it.
async function receiveShared() {
  if (!new URLSearchParams(location.search).has('shared') || !('caches' in window)) return;
  history.replaceState(null, '', '/');
  const box = await caches.open('shalba-shared');
  const saved = await box.match('/shared-picture');
  if (!saved) return toast('Nothing to share. Try sharing the picture again.');
  await box.delete('/shared-picture');
  const blob = await saved.blob();
  const file = new File([blob], 'sticker', { type: blob.type });
  const sendTo = (label, params, open) => btn(label, () => previewSticker(file, async (picture) => {
    await uploadSticker(picture, params);
    open();
  }), 'share-target');
  const choices = [
    ...state.friends.map((f) => sendTo(f.name, { to: f.username }, () => openChat(f.username))),
    ...(state.groups || []).map((g) => sendTo(g.name, { group: g.id }, () => openGroup(g.id))),
  ];
  openModal(h('h2', {}, 'Send sticker to'),
    choices.length ? h('div', { class: 'share-targets' }, choices) : h('p', { class: 'muted' }, 'Add a mutual first.'));
}

// ------------------------------------------------------------------ start ---

// Invite links look like  https://yoursite/#u/username
function followInviteLink() {
  const chat = /^#chat\/([a-z0-9_.]{3,20})$/.exec(location.hash);
  if (chat && state && friendOf(chat[1])) {
    history.replaceState(null, '', location.pathname);
    return openChat(chat[1]);
  }
  const group = /^#group\/([a-zA-Z0-9_-]{6,80})$/.exec(location.hash);
  if (group && state && (state.groups || []).some((item) => item.id === group[1])) {
    history.replaceState(null, '', location.pathname);
    return openGroup(group[1]);
  }
  const match = /^#u\/([a-z0-9_.]{3,20})$/.exec(location.hash);
  if (!match || !state) return;
  history.replaceState(null, '', location.pathname);
  openProfile(match[1]);
}

async function start(unlocked = false) {
  clearTimeout(retryTimer);
  if (location.pathname === '/reset-password') return renderForgot();
  if (!state) {
    renderWaking();
    await whenAwake(renderWaking);
  }
  try {
    lockInfo = await api('/api/lock', { retries: 4, timeoutMs: 15000 });
    if (lockInfo.enabled && unlocked !== true) {
      await post('/api/lock/now');
      return showLock();
    }
    state = await api('/api/state', { retries: 4, timeoutMs: 15000 });
  } catch (error) {
    // Only the server saying "not signed in" shows the sign-in page. Anything else is retried.
    if (error.status === 401) return renderWelcome();
    return error.status === 423 ? showLock() : renderOffline();
  }
  render();
  connect();
  syncNotifications().catch(() => {});
  restorePushSubscription().catch((error) => console.warn('Could not restore background notifications:', error.name));
  followInviteLink();
  attempt(receiveShared)();
  // After a disconnect or page reload, put the user back in the chat they had open
  // (unless an invite hash already opened one).
  if (!chatWith && !groupWith) {
    try {
      const saved = JSON.parse(localStorage.getItem('shalba-open') || 'null');
      if (saved?.type === 'direct' && friendOf(saved.id)) openChat(saved.id);
      else if (saved?.type === 'group' && (state.groups || []).some((g) => g.id === saved.id)) openGroup(saved.id);
    } catch {}
  }
  if (matchMedia('(display-mode: standalone)').matches || navigator.standalone) {
    setTimeout(maybePromptForNotifications, 0);
  }
}

document.addEventListener('visibilitychange', () => { if (!document.hidden && state) { markRead(); refresh().catch(() => {}); } });
window.addEventListener('hashchange', followInviteLink);

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault(); // we show our own button instead
  installPrompt = event;
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  maybePromptForNotifications();
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

start();
function openGroup(id) {
  rememberChat();
  view = 'groups';
  groupWith = id;
  chatWith = null;
  messages = [];
  try { localStorage.setItem('shalba-open', JSON.stringify({ type: 'group', id })); } catch {}
  render();
  syncNotifications().catch(() => {});
}

async function renderGroups(main) {
  const groups = (state.groups || []).filter((group) => Boolean(group.chat?.archived) === showArchivedGroups);
  const top = h('div', { class: 'groups-heading' },
    h('div', {}, h('h1', {}, 'Your circles'), h('p', { class: 'muted' }, 'Private groups and open communities, all in one place.')),
    btn(showArchivedGroups ? '← Active groups' : 'Archived groups', () => {
      showArchivedGroups = !showArchivedGroups;
      render();
    }, 'quiet'),
    btn('＋ Create', () => createGroup('group'), 'primary'),
    btn('✧ Community', () => createGroup('community')),
    btn('Explore', () => exploreCommunities(), 'quiet'));
  const grid = h('div', { class: 'community-grid' },
    ...groups.map((g) => h('button', { class: 'community-card', onclick: () => openGroup(g.id) },
      h('div', { class: 'community-symbol' }, g.kind === 'community' ? '✧' : '◈'),
      h('strong', {}, g.chat?.title || g.name),
      h('span', {}, `${g.members} members · ${g.kind === 'community' ? 'Community' : 'Group'}`),
      h('small', {}, g.description || 'A space to connect.'))));
  main.append(h('section', { class: 'page groups-page' }, top,
    groups.length ? grid : h('div', { class: 'empty-community' },
      h('div', {}, '◈'),
      h('h2', {}, showArchivedGroups ? 'No archived groups' : 'Your next circle starts here'),
      h('p', {}, showArchivedGroups ? 'Archived circles will appear here.' : 'Create a close friends group or start a community around something you love.'))));
  if (groupWith) await renderGroupChat(main, groupWith);
}

async function exploreCommunities() {
  const result = await api('/api/groups/discover');
  const list = h('div', { class: 'discover-list' }, ...(result.groups.length ? result.groups.map((g) =>
    h('div', { class: 'discover-row' },
      h('div', { class: 'community-symbol small' }, '✧'),
      h('div', { class: 'grow' }, h('strong', {}, g.name), h('small', {}, `${g.members} members · ${g.description || 'Open community'}`)),
      btn('Join', attempt(async () => { await post(`/api/groups/${g.id}/join`, {}); closeModal(); await refresh(); }), 'primary')))
    : [h('p', { class: 'empty' }, 'No public communities yet. Start one and invite people in.')]));
  openModal(h('h2', {}, 'Discover communities'), h('p', { class: 'muted' }, 'Find your people around shared interests.'), list);
}

function createGroup(kind) {
  const name = h('input', { placeholder: kind === 'community' ? 'Community name' : 'Group name', maxLength: 48, required: true });
  const description = h('textarea', { placeholder: 'What brings everyone together?', maxLength: 240 });
  const members = h('div', { class: 'member-select' }, ...state.friends.map((f) => {
    const check = h('input', { type: 'checkbox', value: f.username });
    return h('label', {}, check, avatar(f), h('span', {}, f.name));
  }));
  openModal(h('h2', {}, kind === 'community' ? 'Create a community' : 'Create a group'),
    h('p', { class: 'muted' }, kind === 'community' ? 'Build a home for people who share an interest.' : 'Bring your people into one private space.'),
    h('label', {}, 'Name', name), h('label', {}, 'Description', description),
    h('h3', {}, 'Invite friends'), members,
    btn('Create space', attempt(async () => {
      const selected = [...members.querySelectorAll('input:checked')].map((x) => x.value);
      const result = await post('/api/groups', { name: name.value, description: description.value, kind, members: selected });
      closeModal(); await refresh(); openGroup(result.group.id);
    }), 'primary'));
}

async function renderGroupChat(main, id) {
  const group = (state.groups || []).find((g) => g.id === id);
  if (!group) return;
  const section = h('section', { class: 'group-chat' });
  const feed = h('div', { class: 'messages group-messages' });
  const searchInput = h('input', {
    type: 'search', class: 'chat-search', hidden: true, placeholder: 'Search messages…', 'aria-label': 'Search messages',
    oninput: () => drawMessages(),
    onblur: (e) => { if (!e.target.value) e.target.hidden = true; },
  });
  const pinnedBanner = h('div', { class: 'pinned-message', hidden: true });
  const groupTitle = h('strong', {}, group.chat?.title || group.name);
  let groupImage = group.chat?.image
    ? h('img', { class: 'community-image', src: group.chat.image, alt: '' })
    : h('div', { class: 'community-symbol small' }, group.kind === 'community' ? '✧' : '◈');
  const input = h('textarea', {
    placeholder: 'Message…', maxLength: 4000, 'aria-label': `Message ${group.name}`,
    onkeydown: (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        send();
      }
    },
  });
  const disappearAfter = timerSelect();
  const send = attempt(async () => {
    const text = input.value.trim(); if (!text) return;
    const armed = takeOnce(input);
    emptied(input);
    const answered = replyingTo;
    const fields = replyFields();
    setReply(null);
    try {
      await post(`/api/groups/${id}/messages`, { text, viewOnce: armed, disappearAfter: disappearAfter.checked, ...fields });
    } catch (error) {
      input.value = text;
      input.dispatchEvent(new Event('input'));
      setReply(answered);
      throw error;
    }
  });
  section.append(h('header', {}, iconBtn('back', 'Back to groups', leaveChat, 'quiet'),
    groupImage,
    h('div', { class: 'grow' }, groupTitle, h('small', {}, `${group.members} members`)),
    iconBtn('phone', 'Group call', attempt(() => joinGroupCall(id, group.name)), 'quiet'),
    chatOptionsMenu('group', id, group.chat?.title || group.name)),
    searchInput, pinnedBanner, feed, replyBar());
  const tray = stickerTray(`/api/groups/${id}/messages`, { group: id }, disappearAfter);
  section.append(tray, composer({ input, tray, disappearAfter, send, voice: iconBtn('mic', 'Record a voice note', (e) => toggleRecording(id, e.currentTarget), 'voice-action') }));
  main.append(section);
  chatParts = {
    feed, username: null, groupId: id, id, scope: 'group',
    settings: group.chat || {}, searchInput, pinnedBanner, titleNode: groupTitle,
    imageNode: groupImage, defaultTitle: group.name,
  };
  const loaded = await api(`/api/groups/${id}/messages`);
  if (chatParts?.groupId !== id) return;
  messages = loaded.messages;
  chatParts.settings = loaded.settings || group.chat || {};
  updatePinnedBanner(loaded.pinnedMessage || null, loaded.settings?.pinnedMessageId);
  drawMessages(true);
}

async function updateGroupChat() {
  if (!chatParts?.groupId) return;
  const id = chatParts.groupId;
  const data = await api(`/api/groups/${id}/messages`);
  if (chatParts?.groupId === id) {
    messages = data.messages;
    chatParts.settings = data.settings || chatParts.settings;
    const group = (state.groups || []).find((item) => item.id === id);
    if (group) {
      chatParts.titleNode.textContent = chatParts.settings.title || group.name;
      const nextImage = group.chat?.image
        ? h('img', { class: 'community-image', src: group.chat.image, alt: '' })
        : h('div', { class: 'community-symbol small' }, group.kind === 'community' ? '✧' : '◈');
      chatParts.imageNode.replaceWith(nextImage);
      chatParts.imageNode = nextImage;
    }
    updatePinnedBanner(data.pinnedMessage || null, data.settings?.pinnedMessageId);
    drawMessages();
  }
}

async function shrinkImage(file, purpose) {
  if (!file.type.startsWith('image/') || file.type === 'image/gif' || purpose === 'sticker') return file;
  try {
    const bmp = await createImageBitmap(file);
    const max = purpose === 'avatar' ? 512 : 1280;
    const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size < 500 * 1024) return file;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.82));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.[^.]+$/, '.jpg'), { type: 'image/jpeg' });
  } catch { return file; }
}

// ------------------------------------------------------------ voice calls ---

let call = null;
const callSignal = (to, kind, data = null) => post(`/api/call/${to}`, { kind, data }).catch(() => {});

function showCall(status, buttons) {
  const layer = document.getElementById('call-layer');
  const label = h('p', { class: 'status' }, status);
  call.label = label;
  layer.replaceChildren(h('div', { class: 'call' },
    h('div', { class: 'stage audio-only' }, h('div', { class: 'call-orb' }, (call.name || '?')[0].toUpperCase())),
    h('h2', {}, call.name), label, h('div', { class: 'row' }, buttons)));
  layer.hidden = false;
}

function endCall(notify = true, message = '') {
  if (!call) return;
  const { who } = call;
  clearTimeout(call.timeout); clearInterval(call.timer);
  call.pc?.close();
  call.stream?.getTracks().forEach((t) => t.stop());
  call.audio?.remove();
  call = null;
  const layer = document.getElementById('call-layer');
  layer.replaceChildren(); layer.hidden = true;
  if (notify) callSignal(who, 'end');
  if (message) toast(message);
}

// Moves a call between the phone's speaker, earpiece and headset, where the browser lists them.
function audioRouteButton(stream, senders) {
  let current = '';
  const button = btn('🔊 Audio', async () => {
    const inputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default');
    if (inputs.length < 2) return toast('This phone or browser does not offer another speaker or microphone.');
    const old = stream.getAudioTracks()[0];
    const now = current || old.getSettings().deviceId;
    const next = inputs[(inputs.findIndex((d) => d.deviceId === now) + 1) % inputs.length];
    const track = (await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: next.deviceId }, echoCancellation: true, noiseSuppression: true } })).getAudioTracks()[0];
    track.enabled = old.enabled;
    await Promise.all(senders().filter((s) => s.track?.kind === 'audio').map((s) => s.replaceTrack(track)));
    stream.removeTrack(old);
    old.stop();
    stream.addTrack(track);
    current = next.deviceId;
    button.textContent = `🔊 ${next.label || 'Audio'}`;
  });
  return button;
}

function callButtons() {
  const mute = btn('Mute', () => {
    const track = call.stream?.getAudioTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    mute.textContent = track.enabled ? 'Mute' : 'Unmute';
  });
  const route = call.stream ? audioRouteButton(call.stream, () => call?.pc?.getSenders() || []) : null;
  return [mute, route, btn('End call', () => endCall(true), 'danger')];
}

async function callServers() {
  try { return await post('/api/ice-servers'); } catch { return { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }], relay: false }; }
}

// Gives the two phones time to find each other, then says why if they cannot.
function waitForConnection() {
  clearTimeout(call.timeout);
  call.timeout = setTimeout(() => endCall(true, connectFailure()), 40000);
}
const connectFailure = () => (call?.ice?.relay ? 'Could not connect. Check both phones’ internet and try again.' : 'Could not connect: the call relay is not set up.');

function makePeer() {
  const pc = new RTCPeerConnection({ iceServers: call.ice.iceServers });
  call.pc = pc;
  call.stream.getTracks().forEach((t) => {
    const sender = pc.addTrack(t, call.stream);
    if (t.kind !== 'audio') return;
    const params = sender.getParameters();
    if (params.encodings?.length) { params.encodings[0].maxBitrate = 64000; sender.setParameters(params).catch(() => {}); }
  });
  call.audio = h('audio', { autoplay: true });
  document.body.append(call.audio);
  pc.ontrack = (e) => { call.audio.srcObject = e.streams[0]; call.audio.play().catch(() => {}); };
  pc.onicecandidate = (e) => { if (e.candidate) callSignal(call.who, 'ice', e.candidate.toJSON()); };
  pc.onconnectionstatechange = () => {
    if (!call || call.pc !== pc) return;
    if (pc.connectionState === 'connected') {
      clearTimeout(call.timeout);
      const started = Date.now();
      clearInterval(call.timer);
      call.timer = setInterval(() => {
        if (!call) return;
        const s = Math.floor((Date.now() - started) / 1000);
        call.label.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      }, 500);
    }
    if (pc.connectionState === 'failed') endCall(true, connectFailure());
    if (pc.connectionState === 'closed') endCall(false, 'Call ended');
  };
  return pc;
}

async function flushIce() {
  for (const c of call.pendingIce.splice(0)) await call.pc.addIceCandidate(c).catch(() => {});
}

async function startCall(username, name) {
  if (call) return toast('You are already in a call.');
  const stream = await openMicrophone();
  call = { who: username, name, stream, pc: null, pendingIce: [], state: 'calling' };
  showCall('Calling…', [btn('Cancel', () => endCall(true), 'danger')]);
  call.timeout = setTimeout(() => endCall(true, 'No answer'), 45000);
  const { online } = await post(`/api/call/${username}`, { kind: 'invite' });
  if (call && !online && call.label) call.label.textContent = 'Calling… they may be offline';
}

async function handleCallSignal({ from, name, kind, data }) {
  if (kind === 'invite') {
    if (call) return callSignal(from, 'decline');
    call = { who: from, name: name || friendOf(from)?.name || from, stream: null, pc: null, pendingIce: [], state: 'ringing' };
    showCall('Incoming voice call', [
      btn('Decline', () => { callSignal(from, 'decline'); endCall(false); }, 'danger'),
      btn('Accept', async () => {
        call.stream = await openMicrophone();
        call.state = 'connecting';
        showCall('Connecting…', callButtons());
        waitForConnection();
        await callSignal(from, 'accept');
      }, 'primary'),
    ]);
    call.timeout = setTimeout(() => endCall(false, 'Missed call'), 45000);
    return;
  }
  if (!call || call.who !== from) return;
  if (kind === 'decline') return endCall(false, 'Call declined');
  if (kind === 'end') return endCall(false, 'Call ended');
  if (kind === 'accept' && call.state === 'calling') {
    call.state = 'connecting';
    showCall('Connecting…', callButtons());
    waitForConnection();
    const current = call;
    current.ice = await callServers();
    if (call !== current) return;
    const pc = makePeer();
    await pc.setLocalDescription(await pc.createOffer());
    return callSignal(from, 'offer', pc.localDescription.toJSON());
  }
  if (kind === 'offer' && call.state === 'connecting') {
    const current = call;
    current.ice = await callServers();
    if (call !== current) return;
    const pc = makePeer();
    await pc.setRemoteDescription(data);
    await flushIce();
    await pc.setLocalDescription(await pc.createAnswer());
    return callSignal(from, 'answer', pc.localDescription.toJSON());
  }
  if (kind === 'answer' && call.pc) {
    await call.pc.setRemoteDescription(data);
    return flushIce();
  }
  if (kind === 'ice' && data) {
    if (call.pc?.remoteDescription) await call.pc.addIceCandidate(data).catch(() => {});
    else call.pendingIce.push(data);
  }
}
// WhatsApp-style preview: edit and caption on one page, then send.
// Full-screen photo and video editor, used by chat sharing and Moments.
function waPreview(file, sendLabel = 'Send') {
  const video = file.type.startsWith('video/');
  if (!video && (!file.type.startsWith('image/') || file.type === 'image/gif')) return Promise.resolve({ file, caption: '' });
  return new Promise((resolve) => {
    const layer = document.getElementById('modal-layer');
    const url = URL.createObjectURL(file);
    const source = h(video ? 'video' : 'img', { src: url });
    if (video) Object.assign(source, { playsInline: true, muted: true, preload: 'auto' });
    const canvas = h('canvas', {}), base = document.createElement('canvas');
    let rotation = 0, mode = '', color = '#ffffff', start = 0, end = 0, sound = true, frame = 0, drag = null;
    let crop = { x: 0, y: 0, w: 1, h: 1 };
    const marks = [];
    const finish = (result) => { cancelAnimationFrame(frame); source.pause?.(); URL.revokeObjectURL(url); layer.replaceChildren(); layer.hidden = true; resolve(result); };
    // Draws the turned picture with the drawings and text on top.
    const compose = () => {
      const w = source.videoWidth || source.naturalWidth, hgt = source.videoHeight || source.naturalHeight;
      if (!w) return false;
      const k = Math.min(1, (video ? 960 : 2048) / Math.max(w, hgt)), sw = w * k, sh = hgt * k, side = rotation % 180 !== 0;
      const bw = Math.round(side ? sh : sw), bh = Math.round(side ? sw : sh);
      if (base.width !== bw || base.height !== bh) { base.width = bw; base.height = bh; }
      const c = base.getContext('2d');
      c.save(); c.translate(bw / 2, bh / 2); c.rotate(rotation * Math.PI / 180); c.drawImage(source, -sw / 2, -sh / 2, sw, sh); c.restore();
      for (const m of marks) {
        c.strokeStyle = c.fillStyle = m.color;
        if (m.text) { c.font = `bold ${bw / 14}px sans-serif`; c.textAlign = 'center'; c.fillText(m.text, m.x * bw, m.y * bh); continue; }
        c.lineWidth = bw / 90; c.lineCap = c.lineJoin = 'round'; c.beginPath();
        m.points.forEach(([x, y], i) => c[i ? 'lineTo' : 'moveTo'](x * bw, y * bh)); c.stroke();
      }
      return true;
    };
    const paint = () => {
      if (!compose()) return;
      if (canvas.width !== base.width || canvas.height !== base.height) { canvas.width = base.width; canvas.height = base.height; }
      const c = canvas.getContext('2d'), W = canvas.width, H = canvas.height;
      c.drawImage(base, 0, 0);
      const x = crop.x * W, y = crop.y * H, w = crop.w * W, hgt = crop.h * H;
      c.fillStyle = 'rgba(3,10,22,.65)';
      c.fillRect(0, 0, W, y); c.fillRect(0, y + hgt, W, H - y - hgt); c.fillRect(0, y, x, hgt); c.fillRect(x + w, y, W - x - w, hgt);
      if (mode !== 'crop') return;
      c.strokeStyle = '#fff'; c.lineWidth = W / 200; c.strokeRect(x, y, w, hgt);
      c.lineWidth = W / 500;
      for (const t of [1 / 3, 2 / 3]) { c.strokeRect(x + w * t, y, 0, hgt); c.strokeRect(x, y + hgt * t, w, 0); }
      c.fillStyle = '#fff';
      for (const cx of [x, x + w]) for (const cy of [y, y + hgt]) c.fillRect(cx - W / 50, cy - W / 50, W / 25, W / 25);
    };
    const loop = () => {
      if (video && !source.paused && source.currentTime >= end) source.currentTime = start;
      paint(); frame = requestAnimationFrame(loop);
    };
    const at = (e) => {
      const r = canvas.getBoundingClientRect(), clamp = (v) => Math.min(1, Math.max(0, v));
      return [clamp((e.clientX - r.left) / r.width), clamp((e.clientY - r.top) / r.height)];
    };
    canvas.onpointerdown = (e) => {
      const [x, y] = at(e);
      canvas.setPointerCapture(e.pointerId);
      if (mode === 'crop') {
        // Drag the nearest corner; the opposite corner stays put.
        drag = { ax: x < crop.x + crop.w / 2 ? crop.x + crop.w : crop.x, ay: y < crop.y + crop.h / 2 ? crop.y + crop.h : crop.y };
      } else if (mode === 'draw') { drag = { color, points: [[x, y]] }; marks.push(drag); }
      else if (video) { if (source.paused) { source.muted = !sound; source.play().catch(() => {}); } else source.pause(); }
    };
    canvas.onpointermove = (e) => {
      if (!drag) return;
      const [x, y] = at(e);
      if (mode === 'draw') drag.points.push([x, y]);
      else crop = { x: Math.min(x, drag.ax), y: Math.min(y, drag.ay), w: Math.max(.1, Math.abs(x - drag.ax)), h: Math.max(.1, Math.abs(y - drag.ay)) };
    };
    canvas.onpointerup = canvas.onpointercancel = () => { drag = null; };
    const tool = (label, name, action) => h('button', { type: 'button', 'aria-label': name, title: name, onclick: (e) => action(e.currentTarget) }, label);
    const setMode = (next, button) => {
      mode = mode === next ? '' : next;
      top.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === button && mode !== ''));
      dots.hidden = mode !== 'draw';
    };
    const dots = h('div', { class: 'wa-bar', hidden: true }, ['#ffffff', '#061326', '#4b9de3', '#1766aa', '#8495a9'].map((value) =>
      h('button', { type: 'button', class: 'wa-color', style: `background:${value}`, 'aria-label': 'Colour', onclick: () => { color = value; } })));
    const top = h('div', { class: 'wa-top' }, tool('✕', 'Close', () => finish(null)), h('div', { class: 'tools' },
      video ? tool('🔊', 'Sound on or off', (b) => { sound = !sound; source.muted = !sound; b.textContent = sound ? '🔊' : '🔇'; }) : null,
      tool('⛶', 'Crop', (b) => setMode('crop', b)),
      tool('⟳', 'Rotate', () => { rotation = (rotation + 90) % 360; crop = { x: 0, y: 0, w: 1, h: 1 }; }),
      tool('T', 'Text', () => { const text = prompt('Type your text'); if (text?.trim()) marks.push({ text: text.trim().slice(0, 60), color, x: .5, y: .5 }); }),
      tool('✎', 'Draw', (b) => setMode('draw', b)),
      tool('↶', 'Undo', () => marks.pop())));
    const trim = h('div', { class: 'wa-trim', hidden: true });
    const caption = h('input', { placeholder: 'Add a caption…', maxLength: 200 });
    const send = onceSend(async () => {
      const viewOnce = send.classList.contains('once-armed');
      send.disabled = true;
      try {
        const changed = marks.length || rotation || crop.w < 1 || crop.h < 1 || (video && (!sound || start > .1 || end < source.duration - .1));
        const out = changed ? await exportEdit() : file;
        finish({ file: out, caption: caption.value.trim(), viewOnce });
      } catch (error) { send.disabled = false; toast(error.message); }
    });
    send.title = `${sendLabel} (hold for view once)`;
    async function exportEdit() {
      cancelAnimationFrame(frame);
      const out = document.createElement('canvas');
      const cut = () => {
        compose();
        const w = Math.max(2, Math.round(crop.w * base.width / 2) * 2), hgt = Math.max(2, Math.round(crop.h * base.height / 2) * 2);
        if (out.width !== w || out.height !== hgt) { out.width = w; out.height = hgt; }
        out.getContext('2d').drawImage(base, crop.x * base.width, crop.y * base.height, crop.w * base.width, crop.h * base.height, 0, 0, w, hgt);
      };
      const name = file.name.replace(/\.[^.]+$/, '');
      if (!video) {
        cut();
        const blob = await new Promise((done) => out.toBlob(done, 'image/jpeg', .92));
        return new File([blob], `${name}.jpg`, { type: 'image/jpeg' });
      }
      try {
        // Videos are re-recorded from the canvas, so this takes as long as the clip.
        toast('Preparing video…');
        source.pause();
        await new Promise((done) => { source.onseeked = done; source.currentTime = start || .001; });
        cut();
        const stream = out.captureStream(30);
        source.muted = !sound;
        if (sound) source.captureStream?.().getAudioTracks().forEach((t) => stream.addTrack(t));
        const mime = ['video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
        const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined), chunks = [];
        recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
        const stopped = new Promise((done) => { recorder.onstop = done; });
        recorder.start(250);
        await source.play();
        await new Promise((done) => { const step = () => { cut(); if (source.currentTime >= end || source.ended) done(); else requestAnimationFrame(step); }; step(); });
        source.pause(); recorder.stop(); await stopped;
        const type = (recorder.mimeType || 'video/webm').split(';')[0];
        return new File(chunks, `${name}.${type.includes('mp4') ? 'mp4' : 'webm'}`, { type });
      } catch {
        loop();
        throw new Error('This browser could not edit the video. Try again, or send it unedited.');
      }
    }
    if (video) source.onloadedmetadata = () => {
      end = source.duration; source.currentTime = .001;
      // Play with sound straight away. If the phone blocks that, a tap on the video starts it.
      source.muted = !sound; source.play().catch(() => {});
      if (!Number.isFinite(end)) return;
      const total = source.duration, gap = Math.min(1, total);
      const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
      const frames = h('div', { class: 'trim-frames' }), label = h('span', { class: 'trim-time' });
      const box = h('div', { class: 'trim-box' }, h('i', {}), h('i', {}));
      const strip = h('div', { class: 'trim-strip', 'aria-label': 'Trim video' }, frames, box);
      const update = () => {
        box.style.left = `${start / total * 100}%`;
        box.style.width = `${(end - start) / total * 100}%`;
        label.textContent = `${clock(start)} – ${clock(end)}`;
      };
      let side = null;
      const move = (e) => {
        const r = strip.getBoundingClientRect(), t = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * total;
        side ||= Math.abs(t - start) < Math.abs(t - end) ? 'start' : 'end';
        if (side === 'start') start = Math.max(0, Math.min(t, end - gap));
        else end = Math.min(total, Math.max(t, start + gap));
        source.pause();
        source.currentTime = side === 'start' ? start : end;
        update();
      };
      strip.onpointerdown = (e) => { side = null; strip.setPointerCapture(e.pointerId); move(e); };
      strip.onpointermove = (e) => { if (strip.hasPointerCapture(e.pointerId)) move(e); };
      trim.replaceChildren(strip, label);
      update();
      // Frame pictures come from a second copy, so the preview is not disturbed.
      const copy = h('video', { src: url });
      copy.muted = true;
      copy.preload = 'auto';
      copy.onloadeddata = async () => {
        for (let n = 0; n < 8; n++) {
          await new Promise((done) => { copy.onseeked = done; copy.currentTime = total * (n + .5) / 8; });
          const shot = h('canvas', { width: 60, height: 80 });
          shot.getContext('2d').drawImage(copy, 0, 0, 60, 80);
          frames.append(shot);
        }
      };
      trim.hidden = false;
    };
    layer.replaceChildren(h('div', { class: 'wa-editor' }, top, trim, h('div', { class: 'wa-stage' }, canvas), dots,
      h('div', { class: 'wa-bottom' }, caption, send)));
    layer.hidden = false;
    loop();
  });
}


// Every send button in the app gets the blue oval.
const SEND_LABELS = ['Send', '➤', 'Share moment', 'Post', 'Send to view once'];
new MutationObserver(() => {
  document.querySelectorAll('button:not(.wa-send)').forEach((b) => {
    if (SEND_LABELS.includes(b.textContent.trim())) b.classList.add('wa-send');
  });
}).observe(document.body, { childList: true, subtree: true });

// Group voice calls: everyone in the call connects directly to everyone else.
let groupCall = null;
const groupSignal = (body) => post(`/api/groupcall/${groupCall.id}`, body);

function groupCallScreen(title, ...buttons) {
  const layer = document.getElementById('call-layer');
  layer.replaceChildren(h('div', { class: 'call' }, h('h2', {}, title), h('p', { class: 'status' }, 'Group voice call'), h('div', { class: 'row' }, buttons)));
  layer.hidden = false;
}

function closeGroupCallScreen() {
  const layer = document.getElementById('call-layer');
  layer.replaceChildren();
  layer.hidden = true;
}

function leaveGroupCall() {
  if (!groupCall) return;
  groupSignal({ kind: 'leave' }).catch(() => {});
  groupCall.peers.forEach(({ pc, audio }) => { pc.close(); audio.srcObject = null; });
  groupCall.stream.getTracks().forEach((t) => t.stop());
  groupCall = null;
  closeGroupCallScreen();
}

function groupPeer(name) {
  let peer = groupCall.peers.get(name);
  if (peer) return peer;
  const pc = new RTCPeerConnection({ iceServers: groupCall.ice.iceServers });
  const audio = new Audio();
  audio.autoplay = true;
  peer = { pc, audio, waiting: [] };
  groupCall.peers.set(name, peer);
  groupCall.stream.getTracks().forEach((t) => pc.addTrack(t, groupCall.stream));
  pc.ontrack = (e) => { audio.srcObject = e.streams[0]; audio.play().catch(() => {}); };
  pc.onicecandidate = (e) => { if (e.candidate && groupCall) groupSignal({ kind: 'signal', to: name, data: { ice: e.candidate } }).catch(() => {}); };
  return peer;
}

async function joinGroupCall(id, title) {
  if (groupCall) return;
  const stream = await openMicrophone();
  const ice = await callServers();
  groupCall = { id, stream, ice, peers: new Map() };
  try {
    const { peers } = await groupSignal({ kind: 'join' });
    const mute = btn('Mute', () => {
      const track = stream.getAudioTracks()[0];
      track.enabled = !track.enabled;
      mute.textContent = track.enabled ? 'Mute' : 'Unmute';
    });
    groupCallScreen(title, mute, audioRouteButton(stream, () => [...groupCall.peers.values()].flatMap((p) => p.pc.getSenders())), btn('Leave', leaveGroupCall, 'danger'));
    for (const name of peers) {
      const { pc } = groupPeer(name);
      await pc.setLocalDescription(await pc.createOffer());
      await groupSignal({ kind: 'signal', to: name, data: { sdp: pc.localDescription } });
    }
  } catch (error) {
    leaveGroupCall();
    throw error;
  }
}

async function handleGroupCall({ kind, group, groupName, from, name, data }) {
  if (kind === 'invite') {
    if (groupCall || !document.getElementById('call-layer').hidden) return;
    navigator.vibrate?.([400, 150, 400]);
    groupCallScreen(`${name} is calling ${groupName}`,
      btn('Join', () => { closeGroupCallScreen(); return joinGroupCall(group, groupName); }, 'primary'),
      btn('Decline', closeGroupCallScreen, 'danger'));
    return;
  }
  if (groupCall?.id !== group) return;
  if (kind === 'left') {
    const peer = groupCall.peers.get(from);
    if (peer) { peer.pc.close(); peer.audio.srcObject = null; groupCall.peers.delete(from); }
    return;
  }
  const peer = groupPeer(from);
  if (data.ice) {
    if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(data.ice);
    else peer.waiting.push(data.ice);
    return;
  }
  await peer.pc.setRemoteDescription(data.sdp);
  for (const ice of peer.waiting.splice(0)) await peer.pc.addIceCandidate(ice);
  if (data.sdp.type === 'offer') {
    await peer.pc.setLocalDescription(await peer.pc.createAnswer());
    await groupSignal({ kind: 'signal', to: from, data: { sdp: peer.pc.localDescription } });
  }
}

window.addEventListener('pagehide', leaveGroupCall);
