'use strict';

// Simple JSON store, backed by Postgres (Neon) when DATABASE_URL is set,
// so data survives restarts/redeploys on hosts with ephemeral disks.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const FILES_DIR = path.join(DATA_DIR, 'files');
fs.mkdirSync(FILES_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const DEFAULTS = {
  users: {},           // username -> user
  sessions: {},        // hashed token -> { username, expires }
  byUsername: {},      // usernameLower -> id
  byEmail: {},         // emailLower -> id
  chats: {},           // chatId -> chat
  messages: [],        // every chat message
  chatBackgrounds: {},
  chatBackgroundRequests: {},
  chatSettings: {},
  chatPins: {},
  scheduled: [],
  scheduledMessages: [],
  groups: {},
  stories: [],
  calls: {},
  pushSubs: {},
  pushSubscriptions: {},
  reports: [],
  bans: {},
  resetCodes: {},
  verifyCodes: {},
  files: {},           // fileId -> { owner, type, purpose }
  streaks: {},
};

// If the file exists but is broken we stop right here, on purpose.
// Starting fresh would silently overwrite everybody's data.
const db = fs.existsSync(DB_FILE)
  ? { ...structuredClone(DEFAULTS), ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }
  : structuredClone(DEFAULTS);
for (const k of Object.keys(DEFAULTS)) if (db[k] == null) db[k] = structuredClone(DEFAULTS[k]);

// ---- Postgres backing ----
let pool = null;
let pgReady = false;
let writeChain = Promise.resolve();
let saveTimer = null;

if (process.env.DATABASE_URL) {
  try {
    const { Pool } = require('pg');
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 5,
    });
    pool.on('error', (e) => console.error('pg pool error', e.message));
  } catch (e) {
    console.error('pg not available, using local file only:', e.message);
  }
}

async function init() {
  if (!pool) { pgReady = true; return; }
  await pool.query('CREATE TABLE IF NOT EXISTS kv (id INT PRIMARY KEY, data JSONB NOT NULL)');
  await pool.query('CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, data BYTEA NOT NULL)');
  const r = await pool.query('SELECT data FROM kv WHERE id = 1');
  if (r.rows.length) {
    const loaded = r.rows[0].data;
    for (const k of Object.keys(db)) delete db[k];
    Object.assign(db, loaded);
    for (const k of Object.keys(DEFAULTS)) if (db[k] == null) db[k] = structuredClone(DEFAULTS[k]);
    console.log('Loaded database from Postgres');
  } else {
    await pool.query('INSERT INTO kv (id, data) VALUES (1, $1)', [JSON.stringify(db)]);
    console.log('Initialised Postgres database');
  }
  const fr = await pool.query('SELECT id, data FROM files');
  for (const row of fr.rows) {
    try { fs.writeFileSync(path.join(FILES_DIR, path.basename(row.id)), row.data); } catch {}
  }
  if (fr.rows.length) console.log('Restored', fr.rows.length, 'files from Postgres');
  pgReady = true;
}

const ready = init().catch((e) => {
  console.error('Postgres init failed, running on local file only:', e.message);
  pool = null;
  pgReady = true;
});

// Many changes close together become a single write.
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 250);
}

function saveNow() {
  const snapshot = JSON.stringify(db);
  try {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, snapshot);
    fs.renameSync(tmp, DB_FILE);
  } catch (e) { console.error('local save failed', e.message); }
  if (pool && pgReady) {
    writeChain = writeChain
      .then(() => pool.query(
        'INSERT INTO kv (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data = $1',
        [snapshot]))
      .catch((e) => console.error('pg save failed', e.message));
  }
  return writeChain;
}

function newId() { return crypto.randomBytes(9).toString('base64url'); }
function filePath(id) { return path.join(FILES_DIR, path.basename(id)); }

function storeFile(id, buffer, meta) {
  fs.writeFileSync(filePath(id), buffer);
  if (meta) { db.files[id] = meta; save(); }
  if (pool && pgReady) {
    writeChain = writeChain
      .then(() => pool.query(
        'INSERT INTO files (id, data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data = $2',
        [path.basename(id), buffer]))
      .catch((e) => console.error('pg file save failed', e.message));
  }
  return id;
}

function deleteFile(id) {
  try { fs.unlinkSync(filePath(id)); } catch {}
  if (db.files[id]) { delete db.files[id]; save(); }
  if (pool && pgReady) {
    writeChain = writeChain
      .then(() => pool.query('DELETE FROM files WHERE id = $1', [path.basename(id)]))
      .catch((e) => console.error('pg file delete failed', e.message));
  }
}

module.exports = { db, save, saveNow, newId, filePath, storeFile, deleteFile, ready, DATA_DIR };
