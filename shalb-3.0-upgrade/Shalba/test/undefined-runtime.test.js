'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');

for (const relativePath of ['app.js']) {
  test(`chat event listeners stay in scope in ${relativePath}`, () => {
    const source = fs.readFileSync(path.join(root, relativePath), 'utf8');
    const renderChats = source.match(/async function renderChats\(main\) \{([\s\S]*?)\nfunction updatePinnedBanner/)?.[1];
    const connectStart = source.indexOf('function connect() {');
    const connectEnd = source.indexOf('// ------------------------------------------------------------------ start ---', connectStart);
    const connect = connectStart >= 0 && connectEnd > 1
      ? source.slice(connectStart, connectEnd)
      : null;

    assert.ok(renderChats, 'Chat view should exist');
    assert.ok(connect, 'Event stream setup should exist');
    assert.doesNotMatch(renderChats, /\bon\s*\(/, 'Event listeners must not be registered while rendering a chat');
    for (const match of source.matchAll(/^\s+on\s*\(/gm)) {
      assert.ok(match.index >= connectStart && match.index < connectEnd, 'Event listeners must stay inside connect()');
    }
    assert.match(connect, /\bon\(['"]message-expired['"]/, 'Message expiry listener belongs in the event stream');
  });
}
