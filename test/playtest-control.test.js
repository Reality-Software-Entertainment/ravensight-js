// The playtest pause hook against the shared vectors (PAUSE_HOOK_CONTRACT.md),
// plus the channel's line rules over a fake socket and a real loopback run
// against a small runner written here with node:crypto's own HMAC.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import {
  PROTOCOL,
  MAX_LINE_BYTES,
  CONNECT_ATTEMPTS,
  CONNECT_INTERVAL_MS,
  parseControlString,
  isHex64,
  sameHex,
  handshakeProof,
  verifyRunnerAnswer,
  shouldActivate,
  detectPlatform,
  createTimeCore,
  helloMode,
  createChannel,
  playtestTimeScale,
  setPlaytestTimeHandler,
  startPlaytestControl,
  stopPlaytestControl,
  playtestControlStatus,
} from '../src/playtestControl.js';

const V = JSON.parse(readFileSync(new URL('./fixtures/pause-hook-vectors.json', import.meta.url), 'utf8'));
const SOURCE = readFileSync(new URL('../src/playtestControl.js', import.meta.url), 'utf8');
const require = createRequire(import.meta.url);

/** Every key of `expected` matches in `actual` (deep for objects). */
function partial(actual, expected, where) {
  for (const [key, value] of Object.entries(expected)) {
    if (value && typeof value === 'object') partial(actual[key], value, where + '.' + key);
    else assert.deepEqual(actual[key], value, where + '.' + key);
  }
}

test('limits match the vectors', () => {
  const L = V.limits;
  assert.equal(PROTOCOL, L.protocol);
  assert.equal(MAX_LINE_BYTES, L.max_line_bytes);
  assert.equal(CONNECT_ATTEMPTS, L.connect_attempts);
  assert.equal(CONNECT_INTERVAL_MS, L.connect_interval_ms);
  const pause = (t) => createTimeCore().handle({ jsonrpc: '2.0', id: 1, method: 'pause', params: { timeout_ms: t } });
  assert.ok(pause(L.timeout_ms_min).result);
  assert.equal(pause(L.timeout_ms_min - 1).error.code, -32602);
  assert.ok(pause(L.timeout_ms_max).result);
  assert.equal(pause(L.timeout_ms_max + 1).error.code, -32602);
  const advance = (ms) => createTimeCore().handle({ jsonrpc: '2.0', id: 1, method: 'advance', params: { ms } });
  assert.equal(advance(L.advance_ms_min), null);
  assert.equal(advance(L.advance_ms_min - 1).error.code, -32602);
  assert.equal(advance(L.advance_ms_max), null);
  assert.equal(advance(L.advance_ms_max + 1).error.code, -32602);
  // The default pause timeout.
  const core = createTimeCore();
  core.handle({ jsonrpc: '2.0', id: 1, method: 'pause' });
  core.frame(L.timeout_ms_default - 1, 0);
  assert.equal(core.state().paused, true);
  core.frame(1, 0);
  assert.equal(core.state().paused, false);
  assert.equal(core.take()[0].method, 'auto_resumed');
  // The advance guard: ms / scale + advance_guard_extra_ms of real time.
  const stalled = createTimeCore();
  stalled.handle({ jsonrpc: '2.0', id: 1, method: 'advance', params: { ms: 100 } });
  stalled.frame(100 + L.advance_guard_extra_ms - 1, 0);
  assert.deepEqual(stalled.take(), []);
  stalled.frame(1, 0);
  assert.equal(stalled.take()[0].result.cut_short, true);
});

test('control strings', () => {
  for (const c of V.control_strings) {
    const parsed = parseControlString(c.value);
    if (c.valid) assert.deepEqual(parsed, { port: c.port, nonce: c.nonce }, JSON.stringify(c.value));
    else assert.equal(parsed, null, JSON.stringify(c.value));
  }
  assert.equal(parseControlString(undefined), null);
  assert.equal(parseControlString(47123), null);
});

test('activation', () => {
  for (const a of V.activation) {
    assert.equal(shouldActivate(a.env, { platform: a.platform, switchedOff: a.switched_off }), a.active, a.name);
  }
  assert.equal(shouldActivate(null, { platform: 'desktop' }), false);
  assert.equal(detectPlatform(), ['win32', 'darwin', 'linux'].includes(process.platform) ? 'desktop' : 'other');
});

test('requests', () => {
  for (const r of V.requests) {
    const core = createTimeCore();
    if (r.start === 'paused') assert.ok(core.handle({ jsonrpc: '2.0', id: 1, method: 'pause' }).result);
    const answer = core.handle(r.request);
    if (r.expect.result) {
      assert.ok(answer && answer.result, r.name);
      assert.equal(answer.id, r.request.id, r.name);
      partial(answer.result, r.expect.result, r.name);
    } else {
      assert.equal(answer.error.code, r.expect.error, r.name);
      partial(core.state(), r.expect.after, r.name + ' after');
    }
  }
});

function runSession(session, core, rec = null) {
  let outbox = [];
  const collect = () => { outbox = outbox.concat(core.take()); };
  for (const [i, step] of session.steps.entries()) {
    const where = session.name + ' step ' + i;
    if (step.frame) core.frame(step.frame.real_ms, step.frame.scaled_ms);
    else if (step.request) {
      const answer = core.handle(step.request);
      if (step.expect === 'deferred') assert.equal(answer, null, where);
      else if (step.expect.result) partial(answer.result, step.expect.result, where);
      else assert.equal(answer.error.code, step.expect.error, where);
    } else if (step.disconnect) core.disconnect();
    else if (step.handler_refuses !== undefined) {
      assert.ok(rec, where + ': handler_refuses needs a handler session');
      rec.refuses = step.handler_refuses;
    }
    collect();
    if (step.expect_handler_scale !== undefined) {
      assert.ok(rec, where + ': expect_handler_scale needs a handler session');
      assert.equal(rec.last, step.expect_handler_scale, where);
    }
    if (step.expect_state) partial(core.state(), step.expect_state, where);
    if (step.expect_engine_scale !== undefined) assert.equal(core.engineScale(), step.expect_engine_scale, where);
    if (step.expect_no_answer) assert.equal(outbox.filter((m) => 'id' in m).length, 0, where);
    if (step.expect_notification) {
      const at = outbox.findIndex((m) => m.method === step.expect_notification.method);
      assert.ok(at >= 0, where);
      partial(outbox[at], step.expect_notification, where);
      outbox.splice(at, 1);
    }
    if (step.expect_answer) {
      const at = outbox.findIndex((m) => m.id === step.expect_answer.id);
      assert.ok(at >= 0, where);
      partial(outbox[at], step.expect_answer, where);
      outbox.splice(at, 1);
    }
  }
}

// A session with "handler": true runs with a recording game handler that
// accepts until a handler_refuses step flips it.
function recordingCore() {
  const rec = { refuses: false, last: undefined };
  const core = createTimeCore({ apply: (scale) => { rec.last = scale; return !rec.refuses; } });
  return { core, rec };
}

test('sessions', () => {
  for (const s of V.sessions) {
    if (s.handler) {
      const { core, rec } = recordingCore();
      runSession(s, core, rec);
    } else {
      runSession(s, createTimeCore());
    }
  }
});

test('the handler sessions are in the vectors', () => {
  const names = V.sessions.filter((s) => s.handler).map((s) => s.name);
  assert.ok(names.includes("the watchdog ends a pause even when the game's handler refuses"));
  assert.ok(names.includes("the watchdog ends a pause when the game's handler accepts"));
  assert.ok(names.includes("losing the runner ends a pause even when the game's handler refuses"));
});

test('the watchdog ends a pause when the handler throws', () => {
  const core = createTimeCore({ apply: (scale) => { if (scale !== 0) throw new Error('no'); return true; } });
  assert.ok(core.handle({ jsonrpc: '2.0', id: 1, method: 'pause', params: { timeout_ms: 1000 } }).result);
  core.frame(1000);
  const [note] = core.take();
  assert.deepEqual(note, { jsonrpc: '2.0', method: 'auto_resumed', params: { reason: 'timeout', clock_ms: 0, handler_refused: true } });
  assert.equal(core.state().paused, false);
  assert.equal(core.engineScale(), 1);
  core.frame(1000);
  assert.deepEqual(core.take(), [], 'no retry');
});

test('hello modes for a code first SDK', () => {
  const rows = V.hello_modes.cases.filter((c) => c.engine_clock === false);
  assert.ok(rows.length > 0);
  for (const c of rows) assert.deepEqual(helloMode(c.handler, c.unscaled_time_stops), c.expect, c.name);
  const cjs = require('../dist/playtest-control.cjs');
  for (const c of rows) assert.deepEqual(cjs.helloMode(c.handler, c.unscaled_time_stops), c.expect, c.name + ' (cjs)');
});

test('sessions with a game handler that accepts every scale', () => {
  for (const s of V.sessions.filter((v) => !v.handler)) {
    const seen = [];
    const core = createTimeCore({ apply: (scale) => { seen.push(scale); return true; } });
    runSession(s, core);
    for (const scale of seen) assert.ok(scale >= 0 && scale <= 1);
  }
  const seen = [];
  const core = createTimeCore({ apply: (scale) => { seen.push(scale); return true; } });
  core.handle({ jsonrpc: '2.0', id: 1, method: 'pause' });
  core.handle({ jsonrpc: '2.0', id: 2, method: 'time_scale', params: { scale: 0.5 } });
  core.handle({ jsonrpc: '2.0', id: 3, method: 'resume' });
  core.disconnect();
  assert.deepEqual(seen, [0, 0.5, 1]);
});

test('a handler that refuses or throws answers -32000 and changes nothing', () => {
  for (const apply of [() => false, () => { throw new Error('no'); }, () => 'yes']) {
    const core = createTimeCore({ apply });
    assert.equal(core.handle({ jsonrpc: '2.0', id: 1, method: 'pause' }).error.code, -32000);
    assert.equal(core.handle({ jsonrpc: '2.0', id: 2, method: 'time_scale', params: { scale: 0.5 } }).error.code, -32000);
    assert.deepEqual(core.state(), { paused: false, scale: 1, clock_ms: 0, frame: 0 });
    // Unchanged scale needs no handler: resume while running and state still answer.
    assert.ok(core.handle({ jsonrpc: '2.0', id: 4, method: 'resume' }).result);
  }
  // Paused, a game that refuses to run again refuses advance and resume.
  const core = createTimeCore({ apply: (scale) => scale === 0 });
  assert.ok(core.handle({ jsonrpc: '2.0', id: 1, method: 'pause' }).result);
  assert.equal(core.handle({ jsonrpc: '2.0', id: 2, method: 'advance', params: { ms: 10 } }).error.code, -32000);
  assert.equal(core.handle({ jsonrpc: '2.0', id: 3, method: 'resume' }).error.code, -32000);
  assert.equal(core.busy(), false);
  assert.equal(core.state().paused, true);
  // A lost runner still gives the clock back even when the handler refuses.
  core.disconnect();
  assert.equal(core.engineScale(), 1);
});

test('handshake proofs', () => {
  for (const p of V.handshake.proofs) {
    assert.equal(handshakeProof(p.nonce, p.label, p.challenge), p.proof);
    assert.equal(createHmac('sha256', Buffer.from(p.nonce, 'hex')).update(p.label + '|' + p.challenge).digest('hex'), p.proof);
  }
  const cjs = require('../dist/playtest-control.cjs');
  for (const p of V.handshake.proofs) assert.equal(cjs.handshakeProof(p.nonce, p.label, p.challenge), p.proof);
});

test('hex shape and constant time compare', () => {
  const a = 'ab'.repeat(32);
  assert.ok(isHex64(a));
  assert.ok(sameHex(a, a));
  assert.ok(!sameHex(a, 'ab'.repeat(31) + 'ac'));
  assert.ok(!sameHex(a.toUpperCase(), a.toUpperCase()));
  assert.ok(!sameHex(a, a.slice(1)));
  assert.ok(!sameHex(12345, a));
  assert.ok(!sameHex('é'.repeat(64), 'é'.repeat(64)));
});

const G = V.handshake.game;

test('game: verifyRunnerAnswer accepts the one answer and refuses every reject', () => {
  assert.equal(verifyRunnerAnswer(G.accept.answer, { nonce: G.nonce, gameChallenge: G.game_challenge }), G.accept.game_proof);
  for (const r of G.rejects) {
    let message;
    try { message = JSON.parse(r.line); } catch (_err) { continue; } // not JSON closes before this check
    assert.equal(verifyRunnerAnswer(message, { nonce: G.nonce, gameChallenge: G.game_challenge }), null, r.name);
  }
});

/** A fake socket the test drives by hand. */
function fakeSocket() {
  const handlers = {};
  return {
    written: [],
    destroyed: false,
    write(text) { this.written.push(text); },
    destroy() { this.destroyed = true; },
    on(event, fn) { handlers[event] = fn; },
    emit(event, arg) { if (handlers[event]) handlers[event](arg); },
  };
}

function fakeChannel({ apply } = {}) {
  const sockets = [];
  const scheduled = [];
  const core = createTimeCore({ apply });
  const channel = createChannel({
    nonce: G.nonce,
    core,
    gameChallenge: G.game_challenge,
    hello: (challenge) => ({ jsonrpc: '2.0', id: 0, method: 'hello', params: { protocol: 1, game_challenge: challenge, run_id: G.run_id, capabilities: [] } }),
    connect: () => { const s = fakeSocket(); sockets.push(s); return s; },
    schedule: (fn, ms) => scheduled.push({ fn, ms }),
  });
  channel.start();
  const socket = sockets[0];
  socket.emit('connect');
  return { channel, core, socket, sockets, scheduled };
}

const lines = (socket) => socket.written.map((t) => JSON.parse(t));

test('game: the accepted answer gets hello_proof and the nonce never crosses the socket', () => {
  const { channel, socket } = fakeChannel();
  socket.emit('data', Buffer.from(JSON.stringify(G.accept.answer) + '\n'));
  assert.equal(channel.authenticated, true);
  const sent = lines(socket);
  assert.equal(sent[0].method, 'hello');
  assert.equal(sent[0].params.game_challenge, G.game_challenge);
  assert.deepEqual(sent[1], { jsonrpc: '2.0', method: 'hello_proof', params: { game_proof: G.accept.game_proof } });
  assert.ok(!socket.written.join('').includes(G.nonce));
});

test('game: every reject closes, resumes and never reconnects', () => {
  for (const r of G.rejects) {
    const seen = [];
    const { channel, core, socket, sockets, scheduled } = fakeChannel({ apply: (s) => { seen.push(s); return true; } });
    socket.emit('data', Buffer.from(r.line + '\n'));
    assert.equal(channel.closed, true, r.name);
    assert.equal(channel.authenticated, false, r.name);
    assert.equal(socket.destroyed, true, r.name);
    assert.equal(socket.written.length, 1, r.name + ': nothing after the hello');
    assert.deepEqual(core.state().paused, false, r.name);
    assert.equal(core.engineScale(), 1, r.name);
    socket.emit('close');
    channel.tick(1000);
    assert.equal(sockets.length, 1, r.name);
    assert.equal(scheduled.length, 0, r.name);
    assert.deepEqual(seen, [], r.name);
  }
});

function authed(options) {
  const f = fakeChannel(options);
  f.socket.emit('data', Buffer.from(JSON.stringify(G.accept.answer) + '\n'));
  f.socket.written.length = 0;
  return f;
}

test('channel: requests in order, held during advance, then a lost runner resumes', () => {
  const seen = [];
  const { channel, core, socket } = authed({ apply: (s) => { seen.push(s); return true; } });
  socket.emit('data', Buffer.from(
    '{"jsonrpc":"2.0","id":1,"method":"pause"}\n{"jsonrpc":"2.0","id":2,"method":"advance","params":{"ms":40}}\n' +
    '{"jsonrpc":"2.0","id":3,"method":"state"}\n'));
  assert.deepEqual(lines(socket).map((m) => m.id), [1]);
  channel.tick(20);
  assert.deepEqual(lines(socket).map((m) => m.id), [1]);
  channel.tick(20);
  const sent = lines(socket);
  assert.deepEqual(sent.map((m) => m.id), [1, 2, 3]);
  assert.equal(sent[1].result.advanced_ms, 40);
  assert.equal(sent[2].result.paused, true);
  assert.equal(playtestTimeScale(), 1, 'the process wide scale is untouched by a test core');
  assert.equal(core.engineScale(), 0);
  socket.emit('close');
  assert.equal(channel.closed, true);
  assert.equal(core.engineScale(), 1);
  assert.deepEqual(seen, [0, 1, 0, 1]);
});

test('channel: split lines are joined; bad requests answer and change nothing', () => {
  const { channel, socket } = authed();
  socket.emit('data', Buffer.from('{"jsonrpc":"2.0","id":1,"met'));
  socket.emit('data', Buffer.from('hod":"quit"}\n{"jsonrpc":"2.0","method":"pause"}\n'));
  const sent = lines(socket);
  assert.equal(sent[0].error.code, -32601);
  assert.equal(sent[1].error.code, -32600);
  assert.equal(channel.closed, false);
});

test('channel: an oversized, non UTF-8, non JSON or non object line closes and resumes', () => {
  const cases = [
    Buffer.concat([Buffer.from('"'), Buffer.alloc(MAX_LINE_BYTES, 0x61), Buffer.from('"\n')]),
    Buffer.alloc(MAX_LINE_BYTES + 1, 0x61),
    Buffer.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a]),
    Buffer.from('{nope\n'),
    Buffer.from('[1]\n'),
    Buffer.from('42\n'),
  ];
  for (const bytes of cases) {
    const { channel, core, socket } = authed();
    socket.emit('data', Buffer.from('{"jsonrpc":"2.0","id":1,"method":"pause"}\n'));
    assert.equal(core.state().paused, true);
    socket.emit('data', bytes);
    assert.equal(channel.closed, true);
    assert.equal(core.state().paused, false);
  }
  // A line of exactly the limit is fine.
  const { channel, socket } = authed();
  const pad = MAX_LINE_BYTES - '{"jsonrpc":"2.0","id":1,"method":"state","x":""}'.length;
  socket.emit('data', Buffer.from('{"jsonrpc":"2.0","id":1,"method":"state","x":"' + 'a'.repeat(pad) + '"}\n'));
  assert.equal(channel.closed, false);
  assert.equal(lines(socket)[0].id, 1);
});

test('channel: connect retries every 250 ms, 40 attempts at most', () => {
  const core = createTimeCore();
  const sockets = [];
  const queue = [];
  const channel = createChannel({
    nonce: G.nonce, core, gameChallenge: G.game_challenge, hello: () => ({}),
    connect: () => { const s = fakeSocket(); sockets.push(s); return s; },
    schedule: (fn, ms) => { assert.equal(ms, CONNECT_INTERVAL_MS); queue.push(fn); },
  });
  channel.start();
  while (!channel.closed) {
    sockets[sockets.length - 1].emit('close');
    if (queue.length) queue.shift()();
  }
  assert.equal(sockets.length, CONNECT_ATTEMPTS);
  assert.equal(channel.attempts, CONNECT_ATTEMPTS);
});

test('the module never loads node:net or node:crypto statically', () => {
  assert.ok(!/^import .*node:/m.test(SOURCE));
  assert.ok(!SOURCE.includes('console.'));
});

test('startPlaytestControl stays off without the runner, on the web and when switched off', async () => {
  const env = V.activation[0].env;
  assert.equal(await startPlaytestControl({ env: {}, platform: 'desktop' }), false);
  assert.equal(await startPlaytestControl({ env, platform: 'web' }), false);
  assert.equal(await startPlaytestControl({ env, platform: 'mobile' }), false);
  assert.equal(await startPlaytestControl({ env, platform: 'desktop', playtestControl: false }), false);
  assert.equal(playtestControlStatus().active, false);
  assert.equal(playtestTimeScale(), 1);
});

/** A small runner: listens on loopback, checks the hello and proves itself with node:crypto. */
function startRunner({ nonce, runId, badProof = false }) {
  const proof = (label, challenge) => createHmac('sha256', Buffer.from(nonce, 'hex')).update(label + '|' + challenge).digest('hex');
  return new Promise((resolve) => {
    const events = [];
    let socket;
    let buffer = '';
    let nextId = 1;
    const waiters = new Map();
    let onHello;
    const helloDone = new Promise((r) => { onHello = r; });
    let onClose;
    const closed = new Promise((r) => { onClose = r; });
    const server = net.createServer((s) => {
      socket = s;
      s.setEncoding('utf8');
      let runnerChallenge = null;
      s.on('close', () => onClose());
      s.on('data', (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n')) !== -1) {
          const message = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          events.push(message);
          if (message.method === 'hello') {
            assert.equal(message.params.run_id, runId);
            runnerChallenge = randomBytes(32).toString('hex');
            const runnerProof = badProof ? '0'.repeat(64) : proof('runner', message.params.game_challenge);
            s.write(JSON.stringify({ jsonrpc: '2.0', id: 0, result: { protocol: 1, runner_proof: runnerProof, runner_challenge: runnerChallenge } }) + '\n');
          } else if (message.method === 'hello_proof') {
            assert.equal(message.params.game_proof, proof('game', runnerChallenge));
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
        closed,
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

test('loopback: a real runner pauses, advances and loses the game, which resumes', async () => {
  const nonce = randomBytes(32).toString('hex');
  const runner = await startRunner({ nonce, runId: 'run_loop' });
  const seen = [];
  setPlaytestTimeHandler((scale) => { seen.push(scale); return true; }, false);
  const started = await startPlaytestControl({
    platform: 'desktop',
    env: {
      RAVENSIGHT_PLAYTEST_CONTROL: 'tcp://127.0.0.1:' + runner.port + '/' + nonce,
      RAVENSIGHT_PLAYTEST_TOKEN: 'pt_x',
      RAVENSIGHT_PLAYTEST_RUN_ID: 'run_loop',
    },
  });
  assert.equal(started, true);
  try {
    await within(runner.helloDone, 5000, 'handshake');
    const hello = runner.events[0];
    assert.deepEqual(hello.params.capabilities, ['pause', 'resume', 'time_scale', 'advance', 'state']);
    assert.equal(hello.params.pause_mode, 'callback');
    assert.equal(hello.params.unscaled_time, 'keeps_running');
    assert.equal(hello.params.sdk, 'js');
    assert.ok(!JSON.stringify(runner.events).includes(nonce));
    const paused = await within(runner.call('pause', { timeout_ms: 5000 }), 3000, 'pause');
    assert.equal(paused.result.paused, true);
    assert.equal(playtestTimeScale(), 0);
    const frozen = paused.result.clock_ms;
    await new Promise((r) => setTimeout(r, 150));
    const still = await within(runner.call('state'), 3000, 'state');
    assert.equal(still.result.clock_ms, frozen);
    const advanced = await within(runner.call('advance', { ms: 100 }), 6000, 'advance');
    assert.equal(advanced.result.paused, true);
    assert.ok(advanced.result.advanced_ms >= 100);
    assert.ok(advanced.result.clock_ms >= frozen + 100);
    assert.equal(playtestTimeScale(), 0);
    runner.end();
    await within(new Promise((resolve) => {
      const poll = setInterval(() => { if (!playtestControlStatus().active) { clearInterval(poll); resolve(); } }, 10);
    }), 3000, 'resume after the runner left');
    assert.equal(playtestTimeScale(), 1);
    assert.deepEqual(seen, [0, 1, 0, 1]);
    // It never opens again in this process.
    assert.equal(await startPlaytestControl({ platform: 'desktop', env: V.activation[0].env }), false);
  } finally {
    stopPlaytestControl();
    runner.end();
    setPlaytestTimeHandler(null);
  }
});

test('loopback: a runner that cannot prove the nonce is dropped and gets no proof', async () => {
  const nonce = randomBytes(32).toString('hex');
  const runner = await startRunner({ nonce, runId: 'run_bad', badProof: true });
  const core = createTimeCore();
  const channel = createChannel({
    nonce,
    core,
    gameChallenge: randomBytes(32).toString('hex'),
    hello: (challenge) => ({ jsonrpc: '2.0', id: 0, method: 'hello', params: { protocol: 1, game_challenge: challenge, run_id: 'run_bad', capabilities: [] } }),
    connect: () => net.connect({ host: '127.0.0.1', port: runner.port }),
  });
  channel.start();
  try {
    await within(runner.closed, 5000, 'the game closing');
    assert.equal(channel.closed, true);
    assert.equal(channel.authenticated, false);
    assert.deepEqual(runner.events.map((m) => m.method), ['hello']);
  } finally {
    channel.close();
    runner.end();
  }
});
