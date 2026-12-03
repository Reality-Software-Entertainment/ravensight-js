// The 3D view on a web page (PAUSE_HOOK_CONTRACT.md section 10) against the
// web section of the shared vectors: a marked playtest page gets
// window.__ravensightView3d, a player's page gets nothing. Its own file
// because it sets a global window.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import {
  WEB_VIEW3D_GLOBAL,
  WEB_PLAYTEST_MARKER,
  pageIsPlaytest,
  publishWebView3d,
  setPlaytestViewProvider,
} from '../src/playtestControl.js';

const V = JSON.parse(readFileSync(new URL('./fixtures/pause-hook-vectors.json', import.meta.url), 'utf8')).web;
const require = createRequire(import.meta.url);
const cjs = require('../dist/playtest-control.cjs');

function numbers(value) {
  if (value === 'NaN') return NaN;
  if (value === 'Infinity') return Infinity;
  if (value === '-Infinity') return -Infinity;
  if (Array.isArray(value)) return value.map(numbers);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, numbers(v)]));
  return value;
}

function same(actual, expected, where) {
  if (expected === null || typeof expected !== 'object') {
    if (typeof expected === 'number') assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= 0.001, where);
    else assert.equal(actual, expected, where);
    return;
  }
  assert.ok(actual !== null && typeof actual === 'object', where + ' is an object');
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), where + ' keys');
  for (const key of Object.keys(expected)) same(actual[key], expected[key], where + '.' + key);
}

/** A fresh page for a vectors row, and the provider it names. */
function pageFor(row) {
  const win = {};
  if (Object.hasOwn(row, 'marker')) win[V.marker] = row.marker;
  const provider = row.provider === 'view' ? () => numbers(row.view)
    : row.provider === 'no_view' ? () => null
    : row.provider === 'throws' ? () => { throw new Error('loading'); }
    : null;
  return { win, provider };
}

test('the web globals are the vectors\' names', () => {
  assert.equal(WEB_VIEW3D_GLOBAL, V.global);
  assert.equal(WEB_PLAYTEST_MARKER, V.marker);
  assert.equal(cjs.WEB_VIEW3D_GLOBAL, V.global);
});

for (const mod of [{ name: 'esm', publishWebView3d }, { name: 'cjs', publishWebView3d: cjs.publishWebView3d }]) {
  test(`web.publish (${mod.name}): every row`, () => {
    for (const row of V.publish) {
      const { win, provider } = pageFor(row);
      const published = mod.publishWebView3d(win, () => provider);
      assert.equal(published, row.expect.published, row.name);
      assert.equal(typeof win[V.global] === 'function', row.expect.published, row.name + ': the global');
      if (!row.expect.published) continue;
      same(win[V.global](), row.expect.view3d, row.name);
      // Read-only to the page and left out of a walk over the window.
      assert.ok(!Object.keys(win).includes(V.global), row.name + ': not enumerable');
    }
  });
}

test('a marker the page cannot read is no playtest, and the global answers only plain data', () => {
  const hostile = Object.defineProperty({}, V.marker, { get() { throw new Error('no'); } });
  assert.equal(pageIsPlaytest(hostile), false);
  assert.equal(publishWebView3d(hostile, () => () => ({})), false);
  assert.equal(publishWebView3d(null, () => () => ({})), false);
  // A frozen page cannot take the global: nothing is published and nothing throws.
  assert.equal(publishWebView3d(Object.freeze({ [V.marker]: {} }), () => () => null), false);
  const win = { [V.marker]: {} };
  publishWebView3d(win, () => () => numbers(V.publish[0].view));
  const answer = win[V.global]();
  assert.equal(JSON.stringify(JSON.parse(JSON.stringify(answer))), JSON.stringify(answer));
  assert.ok(Buffer.byteLength(JSON.stringify(answer)) <= 4096);
});

test('setPlaytestViewProvider publishes on a marked page, follows the provider, and leaves a player\'s page alone', () => {
  const had = Object.hasOwn(globalThis, 'window');
  try {
    globalThis.window = {};
    setPlaytestViewProvider(() => numbers(V.publish[0].view));
    assert.equal(WEB_VIEW3D_GLOBAL in globalThis.window, false, 'a player\'s page');

    globalThis.window = { [WEB_PLAYTEST_MARKER]: { runId: 'r1' } };
    let y = 0.9;
    setPlaytestViewProvider(() => ({ ...numbers(V.publish[0].view), player: { ...V.publish[0].view.player, position: [0, y, 4] } }));
    const read = globalThis.window[WEB_VIEW3D_GLOBAL];
    assert.equal(typeof read, 'function');
    assert.deepEqual(read().player.position, [0, 0.9, 4]);
    y = -42.12345;
    assert.deepEqual(read().player.position, [0, -42.123, 4], 'read when asked, not when published');
    setPlaytestViewProvider(() => { throw new Error('loading'); });
    assert.equal(read(), null);
    setPlaytestViewProvider(null);
    assert.equal(read(), null, 'a cleared provider answers no view');
  } finally {
    setPlaytestViewProvider(null);
    if (had) globalThis.window = undefined; else delete globalThis.window;
  }
});
