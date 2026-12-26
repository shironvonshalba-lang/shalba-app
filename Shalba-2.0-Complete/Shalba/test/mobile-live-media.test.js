'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');

for (const relativePath of ['styles.css']) {
  test(`phone layouts keep tabs and chat controls reachable in ${relativePath}`, () => {
    const css = fs.readFileSync(path.join(root, relativePath), 'utf8');

    assert.match(css, /#root\s*\{[^}]*overflow-y:\s*auto/);
    assert.match(css, /@media\s*\(max-width:\s*720px\)[\s\S]*?grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
    assert.match(css, /\.chat header\s*\{[^}]*flex-wrap:\s*wrap/);
    assert.match(css, /\.composer\s*\{[^}]*flex-wrap:\s*wrap/);
    assert.match(css, /touch-action:\s*pan-x pan-y pinch-zoom/);
  });
}

test('the main app has no in-app zoom control', () => {
  const source = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  assert.doesNotMatch(source, /siteZoomBox|style\.zoom/);
});

for (const relativePath of ['app.js']) {
  test(`kept chat media can be saved and attributed in ${relativePath}`, () => {
    const source = fs.readFileSync(path.join(root, relativePath), 'utf8');

    assert.match(source, /\/api\/live-media-settings/);
    assert.match(source, /Save kept chat media to Live Media/);
    assert.match(source, /Specify selected/);
    assert.match(source, /Sent by \$\{sender\.name\}/);
  });

}
