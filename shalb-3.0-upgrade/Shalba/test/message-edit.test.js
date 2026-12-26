'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');

for (const appFile of [path.join(root, 'app.js')]) {
  test(`editing a message submits and displays the saved text in ${path.relative(root, appFile)}`, () => {
    const source = fs.readFileSync(appFile, 'utf8');
    const edit = source.match(/function editMessage\(message\) \{([\s\S]*?)\n\}/)?.[1];

    assert.ok(edit, 'message edit action should exist');
    assert.match(edit, /body:\s*\{\s*text:\s*field\.value\s*\}/);
    assert.match(edit, /const\s+\{\s*message:\s*updated\s*\}\s*=\s*await api/);
    assert.match(edit, /upsertMessage\(updated\)/);
  });
}
