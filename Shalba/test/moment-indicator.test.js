'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');

for (const relativePath of ['app.js']) {
  test(`moments choose original glow colors and show on profiles in ${relativePath}`, () => {
    const source = fs.readFileSync(path.join(root, relativePath), 'utf8');
    // The main app picks the colour in its "New moment" box; the older copy has a Moments page.
    const moments = source.match(/function (?:renderMoments\(main|addMoment\()\) \{([\s\S]*?)\n\}/)?.[1];
    const profile = source.match(/async function renderProfile\(main\) \{([\s\S]*?)\n\}/)?.[1];

    assert.ok(moments, 'Moments view should exist');
    assert.ok(profile, 'Profile view should exist');
    assert.match(moments, /CHAT_BACKGROUNDS\.map/);
    assert.match(moments, /color:\s*glowColor\.value/);
    assert.match(profile, /state\.moments\s*\.filter/);
    assert.match(profile, /moment-profile-indicator/);
    assert.match(profile, /latestMoment\.color/);
  });
}

for (const relativePath of ['styles.css']) {
  test(`moment profile indicators glow in ${relativePath}`, () => {
    const css = fs.readFileSync(path.join(root, relativePath), 'utf8');

    assert.match(css, /\.moment-glow-dot\s*\{[^}]*box-shadow/);
    assert.match(css, /\.moment-profile-indicator\s*\{/);
  });
}
