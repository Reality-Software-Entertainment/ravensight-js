// ownSession: false, a server that tracks for many players. No session is
// ever opened for the client itself, every call names its player, no
// automatic error capture is installed, and no error carries a trail.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Ravensight, { MemoryStorage } from '../src/index.js';
import { startMockServer } from './helpers/mock-server.js';

const INGEST_KEY = 'gt_live_test_key';

function server(t, config) {
  return startMockServer(config).then((s) => {
    t.after(() => s.close());
    return s;
  });
}

function makeServerClient(s, overrides = {}) {
  return new Ravensight({
    ingestKey: INGEST_KEY,
    apiUrl: s.url,
    gameVersion: '1.0.0',
    platform: 'server',
    ownSession: false,
    maxSessions: 200,
    autoFlushMs: 0,
    storage: new MemoryStorage(),
    persistQueue: false,
    random: () => 0.5,
    ...overrides,
  });
}

test('init opens no session for the client itself and reports no_own_session', async (t) => {
  const s = await server(t);
  const rs = makeServerClient(s);
  t.after(() => rs.dispose({ flush: false }));
  assert.equal(rs.ownSession, false);
  assert.equal(rs.deviceId, null);
  const result = await rs.init();
  assert.deepEqual(result, { trackingEnabled: true, sessionReady: false, reason: 'no_own_session', ready: true });
  assert.equal(s.state.requests.filter((r) => r.path === '/api/v1/settings').length, 1, 'settings are still checked');
  assert.deepEqual(s.state.sessionDevices, [], 'no session at boot');
  assert.equal(rs._timer === null, true, 'autoFlushMs 0 means no timer');
});

test('the flush timer starts at init without an own session', async (t) => {
  const s = await server(t);
  const rs = makeServerClient(s, { autoFlushMs: 60000 });
  t.after(() => rs.dispose({ flush: false }));
  await rs.init();
  assert.notEqual(rs._timer, null);
  assert.deepEqual(s.state.sessionDevices, []);
});

test('track and joinSession need a per-call deviceId, with a clear error', async (t) => {
  const s = await server(t, { joinTokens: ['browser_token'] });
  const rs = makeServerClient(s);
  t.after(() => rs.dispose({ flush: false }));
  await rs.init();
  assert.throws(() => rs.track('match_finished', { mode: 'duel' }), {
    name: 'TypeError',
    message: /ownSession: false.*track\(\).*deviceId/,
  });
  assert.throws(() => rs.trackAt('died', { x: 1, y: 2 }), /deviceId/);
  assert.throws(() => rs.trackPurchase({ amount: 499, currency: 'USD', sku: 'gold' }), /deviceId/);
  assert.throws(() => rs.joinSession('browser_token'), { name: 'TypeError', message: /joinSession\(\)/ });
  assert.throws(() => rs.track('x', {}, { deviceId: '' }), /non-empty string/);

  assert.equal(rs.track('match_finished', { mode: 'duel' }, { deviceId: 'player-1' }), true);
  const join = await rs.joinSession('browser_token', { deviceId: 'player-2' });
  assert.equal(join.joined, true);
  await rs.flush();
  assert.deepEqual(s.state.sessionDevices.sort(), ['player-1', 'player-2']);
  assert.deepEqual(s.state.batches.map((b) => b.device), ['player-1']);
});

test('a deviceId in the constructor cannot be combined with ownSession false', () => {
  assert.throws(
    () => new Ravensight({ ingestKey: INGEST_KEY, ownSession: false, deviceId: 'snow-api', storage: new MemoryStorage() }),
    { name: 'TypeError', message: /cannot be combined/ },
  );
  assert.throws(() => new Ravensight({ ingestKey: INGEST_KEY, ownSession: 'no', storage: new MemoryStorage() }), /true or false/);
});

test('the default keeps the own session exactly as before', async (t) => {
  const s = await server(t);
  const rs = new Ravensight({ ingestKey: INGEST_KEY, apiUrl: s.url, platform: 'server', deviceId: 'host', autoFlushMs: 0, storage: new MemoryStorage(), persistQueue: false });
  t.after(() => rs.dispose({ flush: false }));
  assert.equal(rs.ownSession, true);
  const result = await rs.init();
  assert.equal(result.sessionReady, true);
  assert.deepEqual(s.state.sessionDevices, ['host']);
  assert.equal(rs.track('own'), true);
});

test('own-player calls are refused with no_own_session, and nothing opens a session for nobody', async (t) => {
  const s = await server(t);
  const rs = makeServerClient(s);
  t.after(() => rs.dispose({ flush: false }));
  await rs.init();
  await assert.rejects(rs.identify('acct_5f2c9a1e7b'), { code: 'no_own_session' });
  await assert.rejects(rs.setDeviceId('other'), { code: 'no_own_session' });
  await assert.rejects(rs.resetDeviceId(), { code: 'no_own_session' });
  await rs.resetIdentity(); // no account of its own: nothing to do, no throw
  await assert.rejects(rs.submitFeedback('great game'), { code: 'no_own_session' });
  await assert.rejects(rs.session(), { name: 'TypeError' });
  assert.equal(rs.samplePositions(() => ({ x: 1, y: 2, level: 'a' })), false);
  assert.equal(rs.deviceId, null);
  assert.deepEqual(s.state.sessionDevices, []);
});

test('no automatic capture hook is installed, so nothing is captured or sent for nobody', async (t) => {
  const s = await server(t, { errorCapture: { enabled: true, trail: true } });
  const monitorsBefore = process.listenerCount('uncaughtExceptionMonitor');
  const rs = makeServerClient(s);
  t.after(() => rs.dispose({ flush: false }));
  assert.equal(rs.capturingErrors, false, 'not even before init');
  await rs.init();
  assert.equal(rs.capturingErrors, false);
  assert.equal(process.listenerCount('uncaughtExceptionMonitor'), monitorsBefore);
  process.emit('uncaughtExceptionMonitor', new Error('db down'), 'uncaughtException');
  assert.equal(rs.stats.errorsCaptured, 0);
  assert.equal(rs.queue.length, 0);
  await rs.flush();
  assert.deepEqual(s.state.sessionDevices, []);
  assert.equal(s.state.events.length, 0);
});

test("trail on: one player's events never reach another player's error", async (t) => {
  const s = await server(t, { errorCapture: { enabled: true, trail: true } });
  const rs = makeServerClient(s);
  t.after(() => rs.dispose({ flush: false }));
  await rs.init();
  assert.equal(rs.errorCapture.trail, true, 'the game has the trail switched on');
  rs.track('bought_item', { sku: 'secret_b' }, { deviceId: 'player-b' });
  rs.track('opened_chest', {}, { deviceId: 'player-b' });
  const originalError = console.error;
  console.error = () => {};
  try {
    console.error('player b failed to load a save');
  } finally {
    console.error = originalError;
  }
  assert.equal(rs.trackError({ severity: 'error', message: 'save failed' }, { deviceId: 'player-a' }), true);
  // A trail the game passes itself is not kept either.
  rs.trackError({ severity: 'error', message: 'again', data: { rs_trail: 'x' } }, { deviceId: 'player-a' });
  const errors = rs.queue.filter((item) => item.event === 'error');
  assert.equal(errors.length, 2);
  for (const error of errors) {
    assert.equal(error.deviceId, 'player-a');
    assert.equal('rs_trail' in error.data, false);
  }
  assert.deepEqual(rs._trail, [], 'no trail line was recorded');
  await rs.flush();
  const sent = s.state.events.filter((e) => e.event === 'error');
  assert.equal(sent.length, 2);
  for (const e of sent) assert.equal(JSON.stringify(e).includes('rs_trail'), false);
});

test("one player's error loop never silences another player's errors", async (t) => {
  const s = await server(t);
  const rs = makeServerClient(s, { maxQueueSize: 500 });
  t.after(() => rs.dispose({ flush: false }));
  await rs.init();
  for (let i = 0; i < 31; i++) {
    assert.equal(rs.trackError({ severity: 'error', message: 'loop ' + i }, { deviceId: 'player-a' }), true);
  }
  assert.equal(rs.trackError({ severity: 'error', message: 'b failed' }, { deviceId: 'player-b' }), true);
  await rs.flush();
  const sent = s.state.batches.filter((b) => b.device === 'player-b').flatMap((b) => b.events);
  assert.equal(sent.length, 1);
  assert.equal(rs.stats.errorsCapped, 0);
});

test('the default client keeps automatic capture and its trail exactly as before', async (t) => {
  const s = await server(t, { errorCapture: { enabled: true, trail: true } });
  const rs = new Ravensight({ ingestKey: INGEST_KEY, apiUrl: s.url, platform: 'server', deviceId: 'host', autoFlushMs: 0, storage: new MemoryStorage(), persistQueue: false });
  t.after(() => rs.dispose({ flush: false }));
  await rs.init();
  assert.equal(rs.capturingErrors, true);
  rs.track('step');
  process.emit('uncaughtExceptionMonitor', new Error('boom'), 'uncaughtException');
  const error = rs.queue.find((item) => item.event === 'error');
  assert.equal(error.deviceId, 'host');
  assert.match(error.data.rs_trail, /track step/);
});

test('ready is true on a healthy server start and false when tracking is off', async (t) => {
  const s = await server(t);
  const rs = makeServerClient(s);
  t.after(() => rs.dispose({ flush: false }));
  const result = await rs.init();
  assert.equal(result.ready, true, 'no_own_session is a healthy start');
  assert.equal(result.sessionReady, false);

  const off = await server(t, { trackingEnabled: false });
  const disabled = makeServerClient(off);
  t.after(() => disabled.dispose({ flush: false }));
  assert.deepEqual(await disabled.init(), { trackingEnabled: false, sessionReady: false, reason: 'tracking_disabled', ready: false });
});

test('persistQueue defaults to false with ownSession: false, and an explicit true still wins', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rs-own-session-queue-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = await server(t, { batchStatus: 503 });
  const base = { ingestKey: INGEST_KEY, apiUrl: s.url, platform: 'server', ownSession: false, autoFlushMs: 0, storage: undefined, queueDir: dir, random: () => 0.5 };

  const memory = new Ravensight(base);
  t.after(() => memory.dispose({ flush: false }));
  assert.equal(memory.persistQueue, false);
  await memory.init();
  memory.track('match_finished', { mode: 'duel' }, { deviceId: 'player-1' });
  await memory.flush();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(readdirSync(dir), [], 'no queue file by default for a server');

  const disk = new Ravensight({ ...base, persistQueue: true });
  t.after(() => disk.dispose({ flush: false }));
  assert.equal(disk.persistQueue, true);
  await disk.init();
  disk.track('match_finished', { mode: 'duel' }, { deviceId: 'player-1' });
  await disk.flush();
  await new Promise((r) => setImmediate(r));
  assert.equal(readdirSync(dir).length, 1, 'an explicit persistQueue: true still writes the queue file');

  // A game client (own session) keeps the old default.
  const game = new Ravensight({ ingestKey: INGEST_KEY, apiUrl: s.url, platform: 'test', autoFlushMs: 0, storage: new MemoryStorage(), autoEvents: false });
  t.after(() => game.dispose({ flush: false }));
  assert.equal(game.persistQueue, true);
  assert.equal(new Ravensight({ ingestKey: INGEST_KEY, ownSession: false, persistQueue: false, storage: new MemoryStorage() }).persistQueue, false);
});

test('a server upgraded from the old default sends its old queue file once and deletes it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rs-own-session-old-queue-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = await server(t, { origins: true });
  // A 0.15.0 server wrote its queue file under the old default.
  const old = new Ravensight({ ingestKey: INGEST_KEY, apiUrl: s.url, platform: 'server', ownSession: false, persistQueue: true, autoFlushMs: 0, queueDir: dir });
  t.after(() => old.dispose({ flush: false }));
  s.state.batchStatus = 503;
  await old.init();
  old.track('match_finished', { mode: 'duel' }, { deviceId: 'player-1' });
  await old.flush();
  await new Promise((r) => setImmediate(r));
  assert.equal(readdirSync(dir).length, 1);

  s.state.batchStatus = null;
  const upgraded = new Ravensight({ ingestKey: INGEST_KEY, apiUrl: s.url, platform: 'server', ownSession: false, autoFlushMs: 0, queueDir: dir });
  t.after(() => upgraded.dispose({ flush: false }));
  assert.equal(upgraded.persistQueue, false);
  assert.equal(upgraded.queue.length, 1, 'read back once');
  assert.deepEqual(readdirSync(dir), [], 'and removed from disk at once');
  await upgraded.init(); // starts the flush of the restored event
  for (let i = 0; i < 50 && upgraded.queue.length > 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.state.batches.flatMap((b) => b.events).filter((e) => e.event === 'match_finished').length, 1);
  upgraded.track('match_finished', { mode: 'duel' }, { deviceId: 'player-2' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(readdirSync(dir), [], 'nothing new is written');
});
