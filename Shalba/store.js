'use strict';

// A tiny "database": everything lives in memory and is saved to one JSON file.
// That is plenty for friends and a small community. If the site grows, this is
// the file you would swap for SQLite or Postgres.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const emptyDatabase = () => ({
  users: {},    // username -> user
  sessions: {}, // hashed token -> { username, expires }
  messages: [], // every chat message
  chatBackgrounds: {}, // accepted background color per direct conversation
  chatBackgroundRequests: {}, // pending mutual-consent requests per conversation
  chatSettings: {}, // per-user archive, mute, clear, rename and image preferences
  chatPins: {}, // shared pinned message id per conversation
  scheduledMessages: [],
  groups: {},   // group chats and communities
  stories: [],  // 24-hour "moments"
  files: {},    // fileId -> { owner, type, purpose }
  streaks: {},  // conversation -> glow streak counter
  pushSubscriptions: {}, // username -> browser push subscriptions
  reports: [],  // reports sent in by users, for the admin page
});

// If the file exists but is broken we stop right here, on purpose.
// Starting fresh would silently overwrite everybody's data.
const db = fs.existsSync(DB_FILE)
  ? { ...emptyDatabase(), ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }
  : emptyDatabase();

let saveTimer = null;

function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  // Write to a temporary file first so a crash can't leave half a database.
  const temp = DB_FILE + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(db));
  fs.renameSync(temp, DB_FILE);
}

// Many changes close together become a single write.
function save() {
  if (!saveTimer) saveTimer = setTimeout(saveNow, 200);
}

const newId = () => crypto.randomBytes(16).toString('hex');
const filePath = (fileId) => path.join(UPLOAD_DIR, fileId);

function storeFile(buffer, { owner, type, purpose }) {
  const id = newId();
  fs.writeFileSync(filePath(id), buffer);
  db.files[id] = { owner, type, purpose };
  save();
  return id;
}

function deleteFile(fileId) {
  if (!fileId || !db.files[fileId]) return;
  delete db.files[fileId];
  fs.rm(filePath(fileId), { force: true }, () => {});
  save();
}

module.exports = { db, save, saveNow, newId, filePath, storeFile, deleteFile };
