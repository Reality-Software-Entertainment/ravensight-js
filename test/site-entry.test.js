// The `ravensight/site` entry: the website tracker alone, with no game client
// code loaded, through the package's own exports in ESM and CommonJS.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
function run(args, env = {}) {
  // A nested test run must report to us as text, not to the outer runner.
  const base = { ...process.env };
  delete base.NODE_TEST_CONTEXT;
  return execFileSync(process.execPath, args, { cwd: root, encoding: 'utf8', env: { ...base, ...env }, timeout: 60000 });
}

test('package exports map ravensight/site to the generated website files and types', () => {
  assert.deepEqual(pkg.exports['./site'], {
    types: './src/site.d.ts',
    import: './dist/site.js',
    require: './dist/site.cjs',
    default: './dist/site.js',
  });
});

test('ESM: ravensight/site exports SiteTracker and createSiteTracker only', async () => {
  const site = await import('ravensight/site');
  assert.deepEqual(Object.keys(site).sort(), ['SiteTracker', 'createSiteTracker']);
  assert.equal(typeof site.createSiteTracker, 'function');
  assert.throws(() => site.createSiteTracker({ key: 'bad' }), TypeError);
});

test('CommonJS: require("ravensight/site") loads no game client module', () => {
  const out = run(['-e', `
    const site = require('ravensight/site');
    const loaded = Object.keys(require.cache).map((p) => require('path').relative(process.cwd(), p));
    console.log(JSON.stringify({ keys: Object.keys(site).sort(), loaded }));
  `]);
  const { keys, loaded } = JSON.parse(out);
  assert.deepEqual(keys, ['SiteTracker', 'createSiteTracker']);
  assert.deepEqual(loaded, ['dist/site.cjs']);
});

test('ESM: importing ravensight/site loads one file and never the game client', (t) => {
  const out = run(['--input-type=module', '-e', `
    import module from 'node:module';
    const seen = [];
    if (typeof module.registerHooks !== 'function') { console.log('null'); process.exit(0); }
    module.registerHooks({ resolve(specifier, context, next) { const r = next(specifier, context); seen.push(r.url); return r; } });
    await import('ravensight/site');
    const { fileURLToPath } = await import('node:url');
    const { relative } = await import('node:path');
    console.log(JSON.stringify(seen.filter((u) => u.startsWith('file:')).map((u) => relative(process.cwd(), fileURLToPath(u)))));
  `]);
  const loaded = JSON.parse(out);
  if (loaded === null) return t.skip('module.registerHooks needs Node 22.15 or newer');
  assert.deepEqual(loaded, ['dist/site.js'], 'exactly one module file, the website tracker');
});

test('the website files hold no game client code and stay small', () => {
  const esm = readFileSync(new URL('../dist/site.js', import.meta.url), 'utf8');
  const cjs = readFileSync(new URL('../dist/site.cjs', import.meta.url), 'utf8');
  for (const text of [esm, cjs]) {
    assert.doesNotMatch(text, /^\s*import\s/m, 'no imports');
    assert.doesNotMatch(text, /\brequire\(/, 'no requires');
    assert.doesNotMatch(text, /class Ravensight\b/, 'no game client');
    assert.doesNotMatch(text, /installErrorHooks|_ensureSession|playtest/i, 'no error capture, sessions or playtest code');
  }
  const siteBytes = statSync(new URL('../dist/site.js', import.meta.url)).size;
  const mainBytes = statSync(new URL('../dist/index.cjs', import.meta.url)).size;
  assert.ok(siteBytes < 48 * 1024, 'dist/site.js is ' + siteBytes + ' bytes, over 48 KB');
  assert.ok(siteBytes < mainBytes / 4, 'dist/site.js should be under a quarter of the full client');
});

test('every website case passes against the ravensight/site entry too', () => {
  const out = run(['--test', '--test-reporter=tap', 'test/site.test.js'], { SITE_TEST_BUNDLE: '1' });
  assert.match(out, /^# fail 0$/m);
  assert.match(out, /^# pass [1-9]\d*$/m);
});
