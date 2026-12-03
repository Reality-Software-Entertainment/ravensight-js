// Game frames on the playtest pause hook (PAUSE_HOOK_CONTRACT.md section 11)
// against the frame section of the shared vectors, plus a real loopback run
// whose hello offers frames and whose runner reads a capture in chunks. Its
// own file because the process wide channel opens once per process.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import {
  FRAME_LIMITS,
  base64Encode,
  frameFromProvider,
  helloCapabilities,
  helloMode,
  createTimeCore,
  setPlaytestTimeHandler,
  setPlaytestFrameProvider,
  startPlaytestControl,
  stopPlaytestControl,
  playtestControlStatus,
} from '../src/playtestControl.js';

const V = JSON.parse(readFileSync(new URL('./fixtures/pause-hook-vectors.json', import.meta.url), 'utf8')).frame;
const require = createRequire(import.meta.url);
const cjs = require('../dist/playtest-control.cjs');

const FRAME_MS = 16;
const MAX_WAIT_MS = 2100;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const turn = () => new Promise((resolve) => setImmediate(resolve));

/** The vectors' image: `length` bytes where byte i is (i * 7 + 3) mod 256. */
function imageBytes(length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 7 + 3) % 256;
  return out;
}

test('frame limits match the vectors', () => {
  assert.equal(FRAME_LIMITS.chunkBytes, V.limits.chunk_bytes);
  assert.equal(FRAME_LIMITS.maxBytes, V.limits.max_bytes);
  assert.equal(FRAME_LIMITS.maxSide, V.limits.max_side);
  assert.equal(FRAME_LIMITS.captureGuardMs, V.limits.capture_guard_ms);
  assert.deepEqual(cjs.FRAME_LIMITS, FRAME_LIMITS);
  // The edges: a side of 16,384 and 16,777,216 bytes are kept, one more is not.
  const big = new Uint8Array(V.limits.max_bytes);
  assert.ok(frameFromProvider({ width: V.limits.max_side, height: 1, png: big }));
  assert.equal(frameFromProvider({ width: V.limits.max_side + 1, height: 1, png: big }), null);
  assert.equal(frameFromProvider({ width: 1, height: 1, png: new Uint8Array(V.limits.max_bytes + 1) }), null);
});

test('frame.base64: every row, ESM and CJS', () => {
  assert.ok(V.base64.length > 0);
  for (const row of V.base64) {
    const bytes = Uint8Array.from(Buffer.from(row.bytes_hex, 'hex'));
    assert.equal(base64Encode(bytes), row.base64, row.bytes_hex);
    assert.equal(cjs.base64Encode(bytes), row.base64, row.bytes_hex + ' (cjs)');
  }
  // A range inside a larger buffer, and a long run checked against Node's own encoder.
  const long = imageBytes(100003);
  assert.equal(base64Encode(long, 5, 36869), Buffer.from(long.subarray(5, 36869)).toString('base64'));
  assert.equal(base64Encode(long), Buffer.from(long).toString('base64'));
});

test('frame.hello: every row, the code first rows through helloMode', () => {
  const engine = { pause_mode: 'engine', capabilities: ['pause', 'resume', 'time_scale', 'advance', 'state'] };
  for (const row of V.hello) {
    const mode = row.engine_clock ? engine : helloMode(row.handler);
    const options = { view3d: row.view3d, frame: row.frame };
    assert.deepEqual(helloCapabilities(mode, options), row.expect.capabilities, row.name);
    assert.deepEqual(cjs.helloCapabilities(mode, options), row.expect.capabilities, row.name + ' (cjs)');
  }
  assert.ok(V.hello.some((r) => !r.engine_clock && r.frame && !r.handler));
});

/**
 * The row's provider. `form` "sync" answers inside the call when the row's
 * delivery is immediate; "promise" always answers through a promise (already
 * settled for immediate). after_frame hands the image back after the next
 * engine frame, through `later`.
 */
function providerFor(row, form, later) {
  const image = row.image ? { width: row.image.width, height: row.image.height, png: imageBytes(row.image.length) } : null;
  const deferred = row.delivery === 'after_frame';
  const give = (value) => {
    if (deferred) return new Promise((resolve) => later.push(() => resolve(value)));
    return form === 'promise' ? Promise.resolve(value) : value;
  };
  switch (row.provider) {
    case 'image': return () => give(image);
    case 'nothing': return () => give(null);
    case 'throws':
      if (form === 'promise') return () => Promise.reject(new Error('no frame yet'));
      return () => { throw new Error('no frame yet'); };
    case 'never': return () => new Promise(() => {});
    case 'none': return null;
    default: throw new Error(row.name + ': provider ' + row.provider);
  }
}

/** Sends one request and runs 16 ms frames until it is answered (2,100 ms at most). */
async function exchange(core, later, request, where) {
  const before = core.state();
  let answer = core.handle(request);
  let waited = 0;
  while (!answer) {
    assert.ok(waited < MAX_WAIT_MS, where + ': no answer within ' + MAX_WAIT_MS + ' ms');
    core.frame(FRAME_MS);
    waited += FRAME_MS;
    for (const deliver of later.splice(0)) deliver();
    await turn();
    answer = core.take().find((m) => m.id === request.id) || null;
  }
  // Neither form changes the pause or the scale.
  assert.equal(core.state().paused, before.paused, where + ': paused unchanged');
  assert.equal(core.state().scale, before.scale, where + ': scale unchanged');
  return { answer, waited };
}

function checkFrame(actual, expected, where) {
  if (expected === null) { assert.equal(actual, null, where + ': frame null'); return; }
  assert.ok(actual && typeof actual === 'object', where + ': a frame object');
  // A capture carries the size; a chunk carries only id, offset and data.
  const keys = 'width' in actual ? ['bytes', 'data', 'height', 'id', 'offset', 'width'] : ['data', 'id', 'offset'];
  assert.deepEqual(Object.keys(actual).sort(), keys, where + ': frame keys');
  for (const k of Object.keys(expected)) {
    if (k === 'chunk_length' || k === 'chunk_sha256') continue;
    assert.equal(actual[k], expected[k], where + ': frame.' + k);
  }
  assert.match(actual.data, /^[A-Za-z0-9+/]*={0,2}$/, where + ': standard base64');
  const bytes = Buffer.from(actual.data, 'base64');
  assert.equal(bytes.toString('base64'), actual.data, where + ': canonical, padded base64');
  assert.equal(bytes.length, expected.chunk_length, where + ': chunk length');
  assert.equal(sha256(bytes), expected.chunk_sha256, where + ': chunk sha256');
}

async function runRow(row, form, create) {
  const where = row.name + ' (' + form + ')';
  const later = [];
  const core = create({ frame: providerFor(row, form, later) });
  if (row.start === 'paused') assert.equal(core.handle({ jsonrpc: '2.0', id: 999, method: 'pause' }).result.paused, true);
  let id = 1;
  for (const [i, step] of row.steps.entries()) {
    const request = { jsonrpc: '2.0', id: id++, method: step.request.method };
    if (step.request.params !== undefined) request.params = step.request.params;
    const { answer, waited } = await exchange(core, later, request, where + ' step ' + i);
    assert.equal(answer.id, request.id, where);
    if (step.expect.error !== undefined) {
      assert.equal(answer.error && answer.error.code, step.expect.error, where + ' step ' + i);
      assert.ok(!('result' in answer), where);
      continue;
    }
    assert.ok(answer.result, where + ' step ' + i + ': a result');
    for (const [k, v] of Object.entries(step.expect.result || {})) assert.deepEqual(answer.result[k], v, where + ' result.' + k);
    assert.ok('frame' in answer.result, where + ': a frame key');
    checkFrame(answer.result.frame, step.expect.frame, where + ' step ' + i);
    if (answer.result.frame) assert.equal('width' in answer.result.frame, step.request.params === undefined, where + ': size only on a capture');
    if (row.provider === 'never') assert.ok(waited >= V.limits.capture_guard_ms, where + ': answered at the guard, not before');
  }
}

test('frame.requests: every row, a provider that answers at once and one that answers by promise', async () => {
  assert.ok(V.requests.length > 0);
  for (const row of V.requests) {
    await runRow(row, 'sync', createTimeCore);
    if (row.provider !== 'none') await runRow(row, 'promise', createTimeCore);
  }
});

test('frame.requests: every row through the CommonJS build', async () => {
  for (const row of V.requests) await runRow(row, 'sync', cjs.createTimeCore);
});

test('a capture holds later requests and re-arms the watchdog; a late answer is ignored', async () => {
  let resolveLate;
  const core = createTimeCore({ frame: () => new Promise((resolve) => { resolveLate = resolve; }) });
  core.handle({ jsonrpc: '2.0', id: 1, method: 'pause', params: { timeout_ms: 2500 } });
  core.frame(800);
  assert.equal(core.handle({ jsonrpc: '2.0', id: 2, method: 'frame' }), null);
  assert.equal(core.busy(), true);
  // Re-armed at 800 ms of real time, so the watchdog is due at 3,300 and the guard (2,000 ms) comes first.
  for (let t = 0; t < 1900; t += 100) core.frame(100);
  assert.deepEqual(core.take(), [], 'still waiting at 1,900 ms');
  core.frame(100);
  const out = core.take();
  assert.deepEqual(out.map((m) => m.id), [2]);
  assert.equal(out[0].result.frame, null);
  assert.equal(out[0].result.paused, true, 'the capture changed nothing; without the re-arm the watchdog would have resumed at 2,500');
  assert.equal(core.busy(), false);
  resolveLate({ width: 1, height: 1, png: new Uint8Array([1]) });
  await turn();
  core.frame(16);
  assert.ok(!core.take().some((m) => m.id === 2), 'a late frame is not answered twice');
  assert.equal(core.currentFrameId(), 0, 'a late frame is not kept');
  // A chunk re-arms the watchdog too.
  const quick = createTimeCore({ frame: () => ({ width: 1, height: 1, png: new Uint8Array([9]) }) });
  quick.handle({ jsonrpc: '2.0', id: 1, method: 'frame' });
  quick.handle({ jsonrpc: '2.0', id: 2, method: 'pause', params: { timeout_ms: 1000 } });
  quick.frame(800);
  assert.equal(quick.handle({ jsonrpc: '2.0', id: 3, method: 'frame', params: { id: 1, offset: 0 } }).result.frame.data, 'CQ==');
  quick.frame(800);
  assert.equal(quick.state().paused, true);
  quick.frame(300);
  assert.equal(quick.state().paused, false);
  assert.equal(quick.take()[0].params.reason, 'timeout');
});

test('a refused chunk changes nothing, even with a pending watchdog', () => {
  const core = createTimeCore({ frame: () => ({ width: 1, height: 1, png: new Uint8Array([9]) }) });
  core.handle({ jsonrpc: '2.0', id: 1, method: 'pause', params: { timeout_ms: 1000 } });
  core.frame(800);
  for (const params of [{ id: 1, offset: 0 }, { id: 1 }, { offset: 0 }, { id: null, offset: 0 }]) {
    assert.equal(core.handle({ jsonrpc: '2.0', id: 2, method: 'frame', params }).error.code, -32602);
  }
  core.frame(300);
  assert.equal(core.state().paused, false, 'the refused requests did not re-arm the watchdog');
});

test('the provider is the game\'s own: odd answers are no frame, the bytes are copied, setFrame swaps it', () => {
  for (const raw of [undefined, 7, 'png', [], { width: 1, height: 1 }, { width: 1.5, height: 1, png: new Uint8Array(1) }, { width: 1, height: 1, png: [1, 2] }]) {
    assert.equal(frameFromProvider(raw), null, JSON.stringify(raw));
  }
  const buffer = new Uint8Array([1, 2, 3]);
  const core = createTimeCore({ frame: () => ({ width: 1, height: 1, png: buffer }) });
  assert.equal(core.handle({ jsonrpc: '2.0', id: 1, method: 'frame' }).result.frame.data, 'AQID');
  buffer[0] = 99;
  assert.equal(core.handle({ jsonrpc: '2.0', id: 2, method: 'frame', params: { id: 1, offset: 0 } }).result.frame.data, 'AQID');
  // An ArrayBuffer is taken too.
  core.setFrame(() => ({ width: 2, height: 1, png: new Uint8Array([4, 5]).buffer }));
  assert.equal(core.handle({ jsonrpc: '2.0', id: 3, method: 'frame' }).result.frame.data, 'BAU=');
  core.setFrame(null);
  assert.equal(core.hasFrame(), false);
  assert.equal(core.handle({ jsonrpc: '2.0', id: 4, method: 'frame' }).error.code, -32601);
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
      s.on('data', (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, end);
          assert.ok(Buffer.byteLength(line) <= 65536, 'every line fits the line cap');
          const message = JSON.parse(line);
          buffer = buffer.slice(end + 1);
          events.push(message);
          if (message.method === 'hello') {
            s.write(JSON.stringify({ jsonrpc: '2.0', id: 0, result: { protocol: 1, runner_proof: proof('runner', message.params.game_challenge), runner_challenge: randomBytes(32).toString('hex') } }) + '\n');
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

test('loopback: the hello offers frames last and the runner reads a capture in chunks', async () => {
  const nonce = randomBytes(32).toString('hex');
  const runner = await startRunner(nonce);
  const png = imageBytes(80000);
  setPlaytestTimeHandler(() => true);
  // A promise, as Electron's capturePage gives one.
  setPlaytestFrameProvider(async () => ({ width: 320, height: 200, png }));
  assert.equal(playtestControlStatus().frames, true);
  const started = await startPlaytestControl({
    platform: 'desktop',
    env: {
      RAVENSIGHT_PLAYTEST_CONTROL: 'tcp://127.0.0.1:' + runner.port + '/' + nonce,
      RAVENSIGHT_PLAYTEST_TOKEN: 'pt_x',
      RAVENSIGHT_PLAYTEST_RUN_ID: 'run_frames',
    },
  });
  assert.equal(started, true);
  try {
    await within(runner.helloDone, 5000, 'handshake');
    assert.deepEqual(runner.events[0].params.capabilities, ['pause', 'resume', 'time_scale', 'advance', 'state', 'frame']);
    await within(runner.call('pause', { timeout_ms: 5000 }), 3000, 'pause');
    // A capture answered with the first chunk, then the rest; a state request queued behind it.
    const [first, held] = await within(Promise.all([runner.call('frame'), runner.call('state')]), 4000, 'capture');
    assert.equal(first.result.paused, true);
    assert.equal(held.result.paused, true);
    assert.ok(runner.events.indexOf(first) < runner.events.indexOf(held), 'the state answer waited for the capture');
    const f = first.result.frame;
    assert.deepEqual([f.id, f.width, f.height, f.bytes, f.offset], [1, 320, 200, 80000, 0]);
    const parts = [Buffer.from(f.data, 'base64')];
    for (let offset = FRAME_LIMITS.chunkBytes; offset < f.bytes; offset += FRAME_LIMITS.chunkBytes) {
      const chunk = await within(runner.call('frame', { id: f.id, offset }), 3000, 'chunk ' + offset);
      assert.equal(chunk.result.frame.offset, offset);
      parts.push(Buffer.from(chunk.result.frame.data, 'base64'));
    }
    assert.ok(Buffer.concat(parts).equals(Buffer.from(png)), 'the runner put the same bytes back together');
    const wrong = await within(runner.call('frame', { id: 2, offset: 0 }), 3000, 'a chunk of no frame');
    assert.equal(wrong.error.code, -32602);
    // A provider cleared after the hello: the method is unknown again, and the channel stays up.
    setPlaytestFrameProvider(null);
    const gone = await within(runner.call('frame'), 3000, 'no provider');
    assert.equal(gone.error.code, -32601);
    assert.equal(playtestControlStatus().active, true);
  } finally {
    stopPlaytestControl();
    runner.end();
    setPlaytestTimeHandler(null);
    setPlaytestFrameProvider(null);
  }
});
