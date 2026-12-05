// A browser bundler must build every entry a web game can import without a
// warning. The SDK loads Node built-ins (fs, path, os, crypto, net) only on
// Node paths, through importNodeBuiltin(), whose specifier is not a string
// literal: a literal `import('node:fs')` made Vite and Rolldown print
// "externalized for browser compatibility" and webpack fail outright.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Every file a browser bundle can reach: the main entry (ESM and CJS), the
// website entry and the playtest pause hook (Node only at run time, but a
// bundle may include it).
const BROWSER_REACHABLE = ['src/index.js', 'dist/index.cjs', 'dist/site.js', 'dist/site.cjs', 'src/playtestControl.js', 'dist/playtest-control.cjs'];

test('no browser-reachable file names a Node built-in in a string literal import', () => {
  for (const file of BROWSER_REACHABLE) {
    const source = readFileSync(join(root, file), 'utf8');
    assert.doesNotMatch(source, /\bimport\s*\(\s*(?:\/\*[\s\S]*?\*\/\s*)*['"`]node:/, file + ' has a literal import() of a node: module');
    assert.doesNotMatch(source, /^\s*import\s[^;]*?from\s*['"]node:/m, file + ' has a static import of a node: module');
    assert.doesNotMatch(source, /\brequire\s*\(\s*['"`](?:node:)?(?:fs|path|os|crypto|net)['"`]\s*\)/, file + ' requires a Node built-in');
  }
});

test('the scan itself catches the old literal form', () => {
  const pattern = /\bimport\s*\(\s*(?:\/\*[\s\S]*?\*\/\s*)*['"`]node:/;
  assert.match("await import('node:fs')", pattern);
  assert.match('import(/* @vite-ignore */ "node:crypto")', pattern);
  assert.doesNotMatch("import(/* @vite-ignore */ /* webpackIgnore: true */ specifier)", pattern);
});

for (const entry of ['src/index.js', 'dist/site.js', 'src/playtestControl.js']) {
  test('a browser bundle of ' + entry + ' builds with zero warnings and no Node built-in', () => {
    const result = buildSync({
      entryPoints: [join(root, entry)],
      bundle: true,
      platform: 'browser',
      format: 'esm',
      write: false,
      logLevel: 'silent',
    });
    assert.deepEqual(result.warnings.map((w) => w.text), []);
    assert.deepEqual(result.errors, []);
    const text = result.outputFiles[0].text;
    assert.doesNotMatch(text, /['"`]node:(?:fs|path|os|crypto|net)['"`]/);
  });
}

// Node behaviour is unchanged: where process.getBuiltinModule is missing
// (Node before 20.16 and 22.3), the disk queue loads fs, path and os through
// importNodeBuiltin() and still reads back what an earlier launch wrote.
for (const build of ['esm', 'cjs']) {
  test('Node (' + build + '): the disk queue opens through the run time import when getBuiltinModule is missing', async (t) => {
    const mod = build === 'esm' ? await import('../src/index.js') : createRequire(import.meta.url)('../dist/index.cjs');
    const dir = mkdtempSync(join(tmpdir(), 'rs-bundle-queue-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const key = 'gt_live_test_key';
    writeFileSync(join(dir, 'queue-' + mod.queueKeyHash(key) + '.json'), JSON.stringify({
      version: 2,
      groups: [{ deviceId: 'player-1', events: [{ event: 'pickup', data: { rs_event_id: 'evt_restored_1' }, timestamp: Date.now() }] }],
    }));
    const saved = process.getBuiltinModule;
    process.getBuiltinModule = undefined;
    let rs;
    try {
      rs = new mod.Ravensight({ ingestKey: key, apiUrl: 'http://127.0.0.1:9', platform: 'test', deviceId: 'player-1', autoFlushMs: 0, autoEvents: false, queueDir: dir, captureErrors: false });
      assert.equal(rs.queue.length, 0, 'no synchronous loader, nothing read yet');
      await rs._openQueueAsync();
    } finally {
      process.getBuiltinModule = saved;
    }
    t.after(() => rs.dispose({ flush: false }));
    assert.equal(rs._queueOpened, true);
    assert.deepEqual(rs.queue.map((item) => item.data.rs_event_id), ['evt_restored_1']);
  });
}
