// Sampled positions for Level heatmaps: samplePositions() and the game's
// positionSampling interval from the settings and session answers.
import test from 'node:test';
import assert from 'node:assert/strict';

import Ravensight, { MemoryStorage, MAX_POSITION_SAMPLES, POSITION_SAMPLE_SECONDS, RS_KINDS } from '../src/index.js';
import { startMockServer } from './helpers/mock-server.js';

const INGEST_KEY = 'gt_live_test_key';

function makeClient(server, overrides = {}) {
  return new Ravensight(Object.assign({
    ingestKey: INGEST_KEY,
    apiUrl: server.url,
    autoFlushMs: 0,
    autoEvents: false,
    storage: new MemoryStorage(),
    random: () => 0.5,
  }, overrides));
}

async function started(t, config = {}, overrides = {}) {
  const server = await startMockServer(config);
  t.after(() => server.close());
  const rs = makeClient(server, overrides);
  t.after(() => rs.dispose({ flush: false }));
  await rs.init();
  return { server, rs };
}

function captureWarnings(t) {
  const calls = [];
  const original = console.warn;
  console.warn = (...args) => calls.push(args.map(String).join(' '));
  t.after(() => { console.warn = original; });
  return calls;
}

const samples = (rs) => rs.queue.filter((e) => e.event === 'rs_position');
const here = () => ({ x: 10.5, y: -2, level: 'cave_2' });

test('position is a known rs_kind and the intervals are the contract set', () => {
  assert.ok(RS_KINDS.includes('position'));
  assert.deepEqual([...POSITION_SAMPLE_SECONDS], [1, 2, 5, 10, 30, 60]);
  assert.equal(MAX_POSITION_SAMPLES, 3600);
});

test('off by default: no interval from the server means no timer and no sample', async (t) => {
  const { rs } = await started(t);
  assert.equal(rs.positionSampling.intervalSeconds, 0);
  assert.equal(rs.samplePositions(here), true);
  assert.equal(rs.samplingPositions, false);
  assert.equal(samples(rs).length, 0);
});

test('a settings answer with an interval starts the timer, and a tick sends one rs_position event', async (t) => {
  const { rs } = await started(t, { positionSampling: { intervalSeconds: 5 } });
  assert.equal(rs.positionSampling.intervalSeconds, 5);
  rs.samplePositions(here);
  assert.equal(rs.samplingPositions, true);
  assert.equal(rs._samplePosition(), true);
  const [sample] = samples(rs);
  const { rs_event_id: _id, ...data } = sample.data;
  assert.deepEqual(data, { rs_kind: 'position', rs_x: 10.5, rs_y: -2, level: 'cave_2' });
});

test('the timer fires at the interval from the answer', async (t) => {
  const server = await startMockServer({ positionSampling: { intervalSeconds: 2 } });
  t.after(() => server.close());
  const rs = makeClient(server);
  await rs.init();
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => rs.dispose({ flush: false }));
  rs.samplePositions(here);
  t.mock.timers.tick(1999);
  assert.equal(samples(rs).length, 0);
  t.mock.timers.tick(1);
  assert.equal(samples(rs).length, 1);
  t.mock.timers.tick(4000);
  assert.equal(samples(rs).length, 3);
});

test('a session answer changes the interval: a new value restarts, absent stops', async (t) => {
  const { server, rs } = await started(t, { positionSampling: { intervalSeconds: 10 } });
  rs.samplePositions(here);
  const first = rs._positionTimer;
  assert.equal(rs._positionTimerSeconds, 10);
  server.state.positionSampling = { intervalSeconds: 1 };
  server.expireSession();
  rs.track('opened');
  await rs.flush();
  assert.equal(rs.positionSampling.intervalSeconds, 1);
  assert.notEqual(rs._positionTimer, first);
  assert.equal(rs._positionTimerSeconds, 1);
  server.state.positionSampling = undefined;
  await rs._checkSettings();
  assert.equal(rs.positionSampling.intervalSeconds, 0);
  assert.equal(rs.samplingPositions, false);
});

test('an interval outside the set is off', async (t) => {
  for (const intervalSeconds of [0, 3, 0.5, -1, 120, '5', null, Infinity]) {
    const { rs } = await started(t, { positionSampling: { intervalSeconds } });
    assert.equal(rs.positionSampling.intervalSeconds, 0, String(intervalSeconds));
    rs.samplePositions(here);
    assert.equal(rs.samplingPositions, false);
  }
  const { rs } = await started(t, { positionSampling: 'yes' });
  assert.equal(rs.positionSampling.intervalSeconds, 0);
});

test('at most 3,600 samples a session, counted again when a new session opens', async (t) => {
  const { server, rs } = await started(t, { positionSampling: { intervalSeconds: 1 } });
  rs.samplePositions(here);
  rs.track('opened');
  await rs.flush();
  // The cap counts this session's samples; start just below it.
  assert.equal(rs._samplePosition(), true);
  rs._positionSamples.count = MAX_POSITION_SAMPLES - 1;
  assert.equal(rs._samplePosition(), true, 'the 3,600th sample');
  assert.equal(rs._samplePosition(), false, 'none past the cap');
  assert.equal(samples(rs).length, 2);
  server.expireSession();
  rs.track('again');
  await rs.flush();
  assert.equal(rs._samplePosition(), true, 'a new session starts a new count');
});

test('null or undefined from the getter sends nothing and does not warn', async (t) => {
  const warnings = captureWarnings(t);
  const { rs } = await started(t, { positionSampling: { intervalSeconds: 5 } });
  for (const value of [null, undefined]) {
    rs.samplePositions(() => value);
    assert.equal(rs._samplePosition(), false);
  }
  assert.equal(samples(rs).length, 0);
  assert.equal(warnings.length, 0);
});

test('a bad shape sends nothing and warns once', async (t) => {
  const warnings = captureWarnings(t);
  const { rs } = await started(t, { positionSampling: { intervalSeconds: 5 } });
  for (const value of [{ x: 1, y: 2 }, { x: NaN, y: 2, level: 'a' }, { x: 1, y: '2', level: 'a' }, { x: 1, y: 2, level: '' }, 7, 'here']) {
    rs.samplePositions(() => value);
    assert.equal(rs._samplePosition(), false);
  }
  assert.equal(samples(rs).length, 0);
  assert.equal(warnings.filter((w) => w.includes('samplePositions')).length, 1);
});

test('a getter that throws is caught, warns once, and never breaks the game', async (t) => {
  const warnings = captureWarnings(t);
  const { rs } = await started(t, { positionSampling: { intervalSeconds: 5 } });
  rs.samplePositions(() => { throw new Error('no player'); });
  assert.doesNotThrow(() => rs._samplePosition());
  assert.doesNotThrow(() => rs._samplePosition());
  assert.equal(samples(rs).length, 0);
  assert.equal(warnings.filter((w) => w.includes('threw')).length, 1);
});

test('nothing while the page is hidden or the client is inactive', async (t) => {
  const { rs } = await started(t, { positionSampling: { intervalSeconds: 5 } });
  rs.samplePositions(here);
  const saved = [Object.getOwnPropertyDescriptor(globalThis, 'window'), Object.getOwnPropertyDescriptor(globalThis, 'document')];
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.document = { hidden: true, visibilityState: 'hidden', addEventListener() {}, removeEventListener() {} };
  t.after(() => {
    for (const [k, d] of [['window', saved[0]], ['document', saved[1]]]) {
      if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k];
    }
  });
  assert.equal(rs._samplePosition(), false, 'hidden page');
  globalThis.document.hidden = false;
  assert.equal(rs._samplePosition(), true, 'visible again');
  rs.setEnabled(false);
  assert.equal(rs._samplePosition(), false, 'opted out');
});

test('stopSamplingPositions and dispose stop the timer; samplePositions refuses a non-function and after dispose', async (t) => {
  const { rs } = await started(t, { positionSampling: { intervalSeconds: 5 } });
  assert.equal(rs.samplePositions('nope'), false);
  rs.samplePositions(here);
  assert.equal(rs.samplingPositions, true);
  rs.stopSamplingPositions();
  assert.equal(rs.samplingPositions, false);
  rs.samplePositions(here);
  await rs.dispose({ flush: false });
  assert.equal(rs.samplingPositions, false);
  assert.equal(rs.samplePositions(here), false);
});
