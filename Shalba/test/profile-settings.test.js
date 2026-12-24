'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

test('the main app keeps alerts and device access in the Settings part of You', () => {
  const source = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const settings = source.match(/const settings = \(\) => \[([\s\S]*?)\n  \];/)?.[1];

  assert.ok(settings, 'Settings section should exist');
  assert.match(settings, /notificationBox\(\)/);
  assert.match(settings, /keptMediaBox\(\)/);
  assert.match(settings, /deviceAccessBox\(\)/);
  assert.match(source, /\['settings', 'Settings'\]/);
});

