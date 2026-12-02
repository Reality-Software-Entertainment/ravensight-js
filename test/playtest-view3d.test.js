// The playtest pause hook's 3D view (PAUSE_HOOK_CONTRACT.md section 9)
// against the view3d section of the shared vectors, plus a real loopback run
// whose hello offers the view and whose state request answers it. Its own
// file because the process wide channel opens once per process.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import {
  VIEW3D_LIMITS,
  encodeView3d,
  helloCapabilities,
  helloMode,
  createTimeCore,
  setPlaytestTimeHandler,
  setPlaytestViewProvider,
  startPlaytestControl,
  stopPlaytestControl,
  playtestControlStatus,
} from '../src/playtestControl.js';

const V = JSON.parse(readFileSync(new URL('./fixtures/pause-hook-vectors.json', import.meta.url), 'utf8')).view3d;
const require = createRequire(import.meta.url);
const cjs = require('../dist/playtest-control.cjs');

/** A vectors view with the "NaN" and infinity strings as numbers. */
function numbers(value) {
  if (value === 'NaN') return NaN;
  if (value === 'Infinity') return Infinity;
  if (value === '-Infinity') return -Infinity;
  if (Array.isArray(value)) return value.map(numbers);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, numbers(v)]));
  return value;
}

/** Exact key sets, exact booleans and strings, numbers within 0.001. */
function same(actual, expected, where) {
  if (expected === null || typeof expected !== 'object') {
    if (typeof expected === 'number') {
      assert.equal(typeof actual, 'number', where);
      assert.ok(Math.abs(actual - expected) <= 0.001, where + ': ' + actual + ' vs ' + expected);
      assert.ok(!Object.is(actual, -0), where + ' is -0');
    } else {
      assert.equal(actual, expected, where);
    }
    return;
  }
  assert.ok(actual !== null && typeof actual === 'object', where + ' is an object');
  assert.equal(Array.isArray(actual), Array.isArray(expected), where);
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), where + ' keys');
  for (const key of Object.keys(expected)) same(actual[key], expected[key], where + '.' + key);
}

test('view3d limits match the vectors', () => {
  const L = V.limits;
  assert.equal(VIEW3D_LIMITS.maxBytes, L.max_bytes);
  assert.equal(VIEW3D_LIMITS.maxNameChars, L.max_name_chars);
  assert.equal(VIEW3D_LIMITS.maxAbs, L.max_abs);
  assert.equal(VIEW3D_LIMITS.minDirectionLength, L.min_direction_length);
  assert.equal(VIEW3D_LIMITS.decimals, L.decimals);
  const base = numbers(V.encode[0].view);
  // A coordinate at the limit is kept; just above it is no view.
  const at = structuredClone(base);
  at.player.position = [L.max_abs, 0, -L.max_abs];
  assert.deepEqual(encodeView3d(at).player.position, [L.max_abs, 0, -L.max_abs]);
  at.player.position = [L.max_abs + 0.01, 0, 0];
  assert.equal(encodeView3d(at), null);
  // A direction just at the minimum length is scaled to unit; below it is no view.
  const tiny = structuredClone(base);
  tiny.camera.forward = [0, 0, -L.min_direction_length];
  assert.deepEqual(encodeView3d(tiny).camera.forward, [0, 0, -1]);
  tiny.camera.forward = [0, 0, -L.min_direction_length / 2];
  assert.equal(encodeView3d(tiny), null);
  // A name is cut at max_name_chars code points, not UTF-16 units.
  const wide = structuredClone(base);
  wide.player.name = '\u{1F426}'.repeat(L.max_name_chars + 5);
  assert.equal(Array.from(encodeView3d(wide).player.name).length, L.max_name_chars);
});

test('view3d.encode: every row', () => {
  assert.ok(V.encode.length > 0);
  for (const row of V.encode) {
    const got = encodeView3d(numbers(row.view));
    if (row.expect === null) assert.equal(got, null, row.name);
    else same(got, row.expect, row.name);
    const fromCjs = cjs.encodeView3d(numbers(row.view));
    if (row.expect === null) assert.equal(fromCjs, null, row.name + ' (cjs)');
    else same(fromCjs, row.expect, row.name + ' (cjs)');
  }
});

test('view3d.encode: the byte cap, non objects and odd inputs', () => {
  assert.equal(encodeView3d(null), null);
  assert.equal(encodeView3d(undefined), null);
  assert.equal(encodeView3d('view'), null);
  assert.equal(encodeView3d([]), null);
  assert.equal(encodeView3d({ camera: null }), null);
  const base = numbers(V.encode[0].view);
  const strings = structuredClone(base);
  strings.camera.position = ['0', 1, 2];
  assert.equal(encodeView3d(strings), null, 'a number written as a string is not a number');
  // Every name at 64 characters still fits; the byte cap is checked as UTF-8.
  const big = structuredClone(base);
  big.player.name = '\u{10FFFF}'.repeat(64);
  big.camera.obstructed = true;
  big.camera.obstructed_by = '\u{10FFFF}'.repeat(64);
  const encoded = encodeView3d(big);
  assert.ok(encoded);
  assert.ok(new TextEncoder().encode(JSON.stringify(encoded)).length <= V.limits.max_bytes);
  // Rounding never answers -0 and is half away from zero.
  const half = structuredClone(base);
  half.player.velocity = [-0.0004, 0.0025, -0.0025];
  assert.ok(Object.is(encodeView3d(half).player.velocity[0], 0));
  assert.deepEqual(encodeView3d(half).player.velocity.slice(1), [0.003, -0.003]);
  // Booleans are true only when exactly true.
  const truthy = structuredClone(base);
  truthy.game_paused = 1;
  truthy.player.grounded = 'yes';
  truthy.camera.obstructed = 1;
  truthy.camera.obstructed_by = 'Wall';
  const t = encodeView3d(truthy);
  assert.equal(t.game_paused, false);
  assert.equal(t.player.grounded, false);
  assert.equal(t.camera.obstructed, false);
  assert.ok(!('obstructed_by' in t.camera));
});

test('view3d.hello: the capability helper on every row, the code first rows through helloMode', () => {
  const engine = { pause_mode: 'engine', capabilities: ['pause', 'resume', 'time_scale', 'advance', 'state'] };
  for (const row of V.hello) {
    const mode = row.engine_clock ? engine : helloMode(row.handler);
    assert.deepEqual(helloCapabilities(mode, { view3d: row.view3d }), row.expect.capabilities, row.name);
    assert.deepEqual(cjs.helloCapabilities(mode, { view3d: row.view3d }), row.expect.capabilities, row.name + ' (cjs)');
  }
  assert.ok(V.hello.some((r) => !r.engine_clock));
  // A none hello lists nothing even when asked to offer the view.
  assert.deepEqual(helloCapabilities({ pause_mode: 'none', capabilities: [] }, { view3d: true }), []);
});

/** A fresh core with the row's provider, started running or paused. */
function coreFor(row) {
  const view = row.view ? numbers(row.view) : null;
  const providers = {
    view: () => view,
    no_view: () => null,
    throws: () => { throw new Error('no camera yet'); },
    none: null,
  };
  assert.ok(row.provider in providers, row.name + ': provider ' + row.provider);
  const core = createTimeCore({ view: providers[row.provider] });
  if (row.start === 'paused') {
    const paused = core.handle({ jsonrpc: '2.0', id: 99, method: 'pause' });
    assert.equal(paused.result.paused, true);
  }
  return core;
}

test('view3d.requests: every row', () => {
  assert.ok(V.requests.length > 0);
  for (const row of V.requests) {
    const core = coreFor(row);
    const answer = core.handle(row.request);
    if (row.expect.error !== undefined) {
      assert.equal(answer.error.code, row.expect.error, row.name);
      assert.ok(!('result' in answer), row.name);
      for (const [k, v] of Object.entries(row.expect.after)) assert.deepEqual(core.state()[k], v, row.name + ' after.' + k);
      continue;
    }
    assert.equal(answer.id, row.request.id, row.name);
    for (const [k, v] of Object.entries(row.expect.result)) assert.deepEqual(answer.result[k], v, row.name + ' result.' + k);
    if (row.expect.no_view3d) {
      assert.ok(!('view3d' in answer.result), row.name + ': no view3d key');
    } else {
      assert.ok('view3d' in answer.result, row.name + ': a view3d key');
      if (row.expect.view3d === null) assert.equal(answer.result.view3d, null, row.name);
      else same(answer.result.view3d, row.expect.view3d, row.name);
    }
  }
});

test('a provider that throws never fails the request and still re-arms the watchdog', () => {
  let calls = 0;
  const core = createTimeCore({ view: () => { calls += 1; throw new Error('boom'); } });
  core.handle({ jsonrpc: '2.0', id: 1, method: 'pause', params: { timeout_ms: 1000 } });
  core.frame(800);
  const answer = core.handle({ jsonrpc: '2.0', id: 2, method: 'state', params: { view3d: true } });
  assert.equal(calls, 1);
  assert.equal(answer.result.view3d, null);
  assert.equal(answer.result.paused, true);
  // Re-armed at 800 ms: 800 more ms is still inside the new 1,000 ms window.
  core.frame(800);
  assert.equal(core.state().paused, true);
  assert.deepEqual(core.take(), []);
  core.frame(300);
  assert.equal(core.state().paused, false);
  assert.equal(core.take()[0].params.reason, 'timeout');
  // A provider that returns something that cannot be read answers null too.
  const odd = createTimeCore({ view: () => ({ camera: { get position() { throw new Error('getter'); } } }) });
  assert.equal(odd.handle({ jsonrpc: '2.0', id: 3, method: 'state', params: { view3d: true } }).result.view3d, null);
  // setView clears and sets the provider.
  odd.setView(null);
  assert.equal(odd.hasView(), false);
  assert.ok(!('view3d' in odd.handle({ jsonrpc: '2.0', id: 4, method: 'state', params: { view3d: true } }).result));
});

test('a view3d that is not a boolean changes nothing, even with a pending watchdog', () => {
  const core = createTimeCore({ view: () => null });
  core.handle({ jsonrpc: '2.0', id: 1, method: 'pause', params: { timeout_ms: 1000 } });
  core.frame(800);
  for (const bad of [null, 'yes', 1, {}, []]) {
    assert.equal(core.handle({ jsonrpc: '2.0', id: 2, method: 'state', params: { view3d: bad } }).error.code, -32602);
  }
  core.frame(300);
  assert.equal(core.state().paused, false, 'the refused requests did not re-arm the watchdog');
});

/** A small runner: listens on loopback, checks the hello and proves itself. */
function startRunner(nonce) {
  const proof = (label, challenge) => createHmac('sha256', Buffer.from(nonce, 'hex')).update(label + '|' + challenge).digest('hex');
  return new Promise((resolve) => {
    const events = [];
    const waiters = new Map();
    let socket;
    let buffer = '';
    let nextId = 1;
    let onHello;
    const helloDone = new Promise((r) => { onHello = r; });
    const server = net.createServer((s) => {
      socket = s;
      s.setEncoding('utf8');
      let runnerChallenge = null;
      s.on('data', (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n')) !== -1) {
          const message = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          events.push(message);
          if (message.method === 'hello') {
            runnerChallenge = randomBytes(32).toString('hex');
            s.write(JSON.stringify({ jsonrpc: '2.0', id: 0, result: { protocol: 1, runner_proof: proof('runner', message.params.game_challenge), runner_challenge: runnerChallenge } }) + '\n');
          } else if (message.method === 'hello_proof') {
            onHello(message);
          } else if (waiters.has(message.id)) {
            waiters.get(message.id)(message);
            waiters.delete(message.id);
          }
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        events,
        helloDone,
        call(method, params) {
          const id = nextId++;
          return new Promise((r) => {
            waiters.set(id, r);
            socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
          });
        },
        end() { if (socket) socket.destroy(); server.close(); },
      });
    });
  });
}

const within = (promise, ms, what) => Promise.race([
  promise,
  new Promise((_r, reject) => setTimeout(() => reject(new Error('timed out: ' + what)), ms).unref()),
]);

test('loopback: the hello offers the view and a state request answers it', async () => {
  const nonce = randomBytes(32).toString('hex');
  const runner = await startRunner(nonce);
  const row = V.encode[0];
  let view = numbers(row.view);
  setPlaytestTimeHandler(() => true);
  setPlaytestViewProvider(() => view);
  assert.equal(playtestControlStatus().view3d, true);
  const started = await startPlaytestControl({
    platform: 'desktop',
    env: {
      RAVENSIGHT_PLAYTEST_CONTROL: 'tcp://127.0.0.1:' + runner.port + '/' + nonce,
      RAVENSIGHT_PLAYTEST_TOKEN: 'pt_x',
      RAVENSIGHT_PLAYTEST_RUN_ID: 'run_view',
    },
  });
  assert.equal(started, true);
  try {
    await within(runner.helloDone, 5000, 'handshake');
    assert.deepEqual(runner.events[0].params.capabilities, ['pause', 'resume', 'time_scale', 'advance', 'state', 'view3d']);
    const plain = await within(runner.call('state'), 3000, 'plain state');
    assert.ok(!('view3d' in plain.result));
    const withView = await within(runner.call('state', { view3d: true }), 3000, 'state with the view');
    same(withView.result.view3d, row.expect, 'loopback view');
    view = null;
    const none = await within(runner.call('state', { view3d: true }), 3000, 'no view');
    assert.equal(none.result.view3d, null);
    setPlaytestViewProvider(() => { throw new Error('loading'); });
    const thrown = await within(runner.call('state', { view3d: true }), 3000, 'a provider that throws');
    assert.equal(thrown.result.view3d, null);
    assert.equal(playtestControlStatus().active, true);
    setPlaytestViewProvider(undefined);
    assert.equal(playtestControlStatus().view3d, false);
    const cleared = await within(runner.call('state', { view3d: true }), 3000, 'cleared provider');
    assert.ok(!('view3d' in cleared.result));
  } finally {
    stopPlaytestControl();
    runner.end();
    setPlaytestTimeHandler(null);
    setPlaytestViewProvider(null);
  }
});
