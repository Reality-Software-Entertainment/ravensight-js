import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';

import Ravensight, {
  MemoryStorage,
  RavensightError,
  normalizeApiUrl,
  parseRetryAfterMs,
  chooseUnloadTransport,
  FEEDBACK_CATEGORIES,
  RS_KINDS,
  VERSION,
} from '../src/index.js';
import { startMockServer, fakeClock } from './helpers/mock-server.js';

const INGEST_KEY = 'gt_live_test_key';
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

function makeClient(server, overrides = {}) {
  return new Ravensight(
    Object.assign(
      {
        ingestKey: INGEST_KEY,
        apiUrl: server.url,
        gameVersion: '1.2.3',
        platform: 'test',
        autoFlushMs: 0,
        storage: new MemoryStorage(),
        // A fixed random keeps backoff exact: 0.5 is a jitter factor of 1.
        random: () => 0.5,
      },
      overrides,
    ),
  );
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('waitFor timed out');
}

// --- Pure helpers ---------------------------------------------------------

test('normalizeApiUrl always yields a versioned base with no trailing slash', () => {
  assert.equal(normalizeApiUrl('https://api.ravensight.io'), 'https://api.ravensight.io/api/v1');
  assert.equal(normalizeApiUrl('https://api.ravensight.io/'), 'https://api.ravensight.io/api/v1');
  assert.equal(normalizeApiUrl('https://api.ravensight.io/api/v1'), 'https://api.ravensight.io/api/v1');
  assert.equal(normalizeApiUrl('https://api.ravensight.io/api/v1//'), 'https://api.ravensight.io/api/v1');
  assert.equal(normalizeApiUrl(undefined), 'https://api.ravensight.io/api/v1');
});

test('parseRetryAfterMs reads delta seconds and ignores junk', () => {
  assert.equal(parseRetryAfterMs('2'), 2000);
  assert.equal(parseRetryAfterMs(' 30 '), 30000);
  assert.equal(parseRetryAfterMs('0'), 0);
  assert.equal(parseRetryAfterMs(null), 0);
  assert.equal(parseRetryAfterMs('Wed, 21 Oct 2026 07:28:00 GMT'), 0);
});

test('constructor rejects an ingest key that is not a string', () => {
  assert.throws(() => new Ravensight({ ingestKey: 42 }), TypeError);
  assert.throws(() => new Ravensight({ ingestKey: {} }), TypeError);
});

// --- Init and the server kill switch --------------------------------------

test('init honors the server kill switch and stops tracking', async (t) => {
  const server = await startMockServer({ trackingEnabled: false });
  t.after(() => server.close());

  const rs = makeClient(server);
  rs.track('queued_before_init', { a: 1 });
  assert.equal(rs.queue.length, 1);

  const result = await rs.init();

  assert.equal(result.trackingEnabled, false);
  assert.equal(result.reason, 'tracking_disabled');
  assert.equal(rs.isActive, false);
  assert.equal(rs.queue.length, 0, 'pending events are discarded when tracking is off');
  assert.equal(rs.track('after_init'), false);
  assert.equal(server.requestsTo('/api/v1/session').length, 0, 'no session is opened');

  await assert.rejects(() => rs.submitFeedback('hi'), (err) => err.code === 'tracking_disabled');
  rs.dispose();
});

test('init assumes tracking is enabled when settings are unreachable', async (t) => {
  const server = await startMockServer({ settingsStatus: 500 });
  t.after(() => server.close());

  const rs = makeClient(server);
  const result = await rs.init();

  assert.deepEqual(result, { trackingEnabled: true, sessionReady: true, reason: null, ready: true });
  assert.equal(server.requestsTo('/api/v1/session').length, 1);

  const sessionReq = server.requestsTo('/api/v1/session')[0];
  assert.equal(sessionReq.headers['x-api-key'], INGEST_KEY);
  assert.equal(sessionReq.body.gameVersion, '1.2.3');
  assert.equal(sessionReq.body.platform, 'test');
  assert.ok(sessionReq.body.deviceId, 'a device id is sent');
  rs.dispose();
});

// --- Init reasons and lastError ----------------------------------------

function captureConsole(t, method) {
  const calls = [];
  const original = console[method];
  console[method] = (...args) => calls.push(args.join(' '));
  t.after(() => {
    console[method] = original;
  });
  return calls;
}

test('an invalid key on POST /session ends the run: queue cleared, no retry, one warning', async (t) => {
  const refused = { status: 401, body: { error: 'invalid_api_key' } };
  const server = await startMockServer({ sessionOverrides: [refused, refused] });
  t.after(() => server.close());
  const warnings = captureConsole(t, 'warn');

  const rs = makeClient(server, { autoFlushMs: 60000 });
  rs.track('before', { i: 0 });
  const result = await rs.init();
  assert.deepEqual(result, { trackingEnabled: false, sessionReady: false, reason: 'invalid_key', ready: false });
  assert.equal(rs._timer, null, 'the flush timer is stopped');
  assert.equal(rs.retryInMs, 0, 'no backoff is scheduled');
  assert.equal(rs.stats.lastError.code, 'invalid_key');
  assert.equal(rs.stats.lastError.status, 401);
  assert.equal(typeof rs.stats.lastError.at, 'number');
  assert.equal(rs.queue.length, 0, 'the queue is cleared');
  assert.equal(rs.stats.dropped, 1);
  assert.equal(rs.isEnabled(), false);
  assert.equal(warnings.filter((w) => w.includes('invalid_key')).length, 1, 'warns once, without debug');

  for (let i = 0; i < 60; i++) assert.equal(rs.track('e', { i }), false, 'track is a no-op');
  assert.equal(rs.queue.length, 0);
  const flushed = await rs.flush();
  assert.equal(flushed.skipped, 'inactive');
  const again = await rs.init();
  assert.equal(again.reason, 'invalid_key');
  await assert.rejects(rs.session(), (e) => e.code === 'invalid_key');
  assert.equal(server.requestsTo('/api/v1/session').length, 1, 'nothing retries the refused key');
  assert.equal(server.requestsTo('/api/v1/settings').length, 1);
  assert.equal(warnings.filter((w) => w.includes('invalid_key')).length, 1, 'the warning fires once');
  const disposed = await rs.dispose();
  assert.deepEqual(disposed, { sent: 0, dropped: 0, kept: 0 }, 'nothing is left to send at the end');
});

test('a 401 or 403 on the settings check ends the run before any session', async (t) => {
  for (const status of [401, 403]) {
    const server = await startMockServer({ settingsStatus: status });
    t.after(() => server.close());
    captureConsole(t, 'warn');
    const rs = makeClient(server, { autoFlushMs: 60000 });
    rs.track('before');
    const result = await rs.init();
    assert.deepEqual(result, { trackingEnabled: false, sessionReady: false, reason: 'invalid_key', ready: false });
    assert.equal(server.requestsTo('/api/v1/session').length, 0, 'no session is opened');
    assert.equal(rs.queue.length, 0);
    assert.equal(rs._timer, null);
    assert.deepEqual(rs.stats.lastError.code, 'invalid_key');
    assert.equal(rs.stats.lastError.status, status);
    assert.equal(rs.track('after'), false);
    await rs.dispose();
  }
});

test('a 403 tracking_disabled on the settings check is the kill switch, not a refused key', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/settings')) {
      return new Response(JSON.stringify({ error: 'tracking_disabled' }), { status: 403 });
    }
    return fetch(url, init);
  };
  const rs = makeClient(server, { fetch: fetchImpl });
  const result = await rs.init();
  assert.equal(result.reason, 'tracking_disabled');
  assert.equal(rs._invalidKey, false);
  await rs.dispose();
});

test('a batch 401 still refreshes the session and does not end the run', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server);
  await rs.init();
  rs.track('a');
  server.expireSession();
  const res = await rs.flush();
  assert.equal(res.sent, 1);
  assert.equal(server.requestsTo('/api/v1/session').length, 2);
  assert.equal(rs.isEnabled(), true);
  await rs.dispose();
});

test('init reports rate_limited and honors Retry-After on POST /session', async (t) => {
  const server = await startMockServer({
    sessionOverrides: [{ status: 429, body: { error: 'rate_limited' }, headers: { 'Retry-After': '3' } }],
  });
  t.after(() => server.close());

  const clock = fakeClock();
  const rs = makeClient(server, { now: clock });
  const result = await rs.init();
  assert.deepEqual(result, { trackingEnabled: true, sessionReady: false, reason: 'rate_limited', ready: false });
  assert.equal(rs.retryInMs, 3000);
  assert.deepEqual(rs.stats.lastError, { code: 'rate_limited', status: 429, at: clock() });
  await rs.dispose({ flush: false });
});

test('init reports offline when the network is down', async (t) => {
  const rs = new Ravensight({
    ingestKey: INGEST_KEY,
    apiUrl: 'http://127.0.0.1:9',
    autoFlushMs: 0,
    storage: new MemoryStorage(),
    fetch: async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    },
  });
  const result = await rs.init();
  assert.deepEqual(result, { trackingEnabled: true, sessionReady: false, reason: 'offline', ready: false });
  assert.equal(rs.stats.lastError.code, 'offline');
  assert.equal(rs.stats.lastError.status, 0);
  await rs.dispose({ flush: false });
});

test('init reports session_failed for a server error, and invalid_key for another 403', async (t) => {
  const server = await startMockServer({
    sessionOverrides: [
      { status: 500, body: { error: 'internal' } },
      { status: 403, body: { error: 'forbidden' } },
    ],
  });
  t.after(() => server.close());

  const clock = fakeClock();
  const rs = makeClient(server, { now: clock });
  const first = await rs.init();
  assert.equal(first.reason, 'session_failed');
  assert.equal(rs.stats.lastError.status, 500);
  assert.ok(rs.retryInMs > 0, 'a server error backs off');

  clock.advance(60000);
  const other = makeClient(server);
  const second = await other.init();
  assert.equal(second.reason, 'invalid_key');
  await rs.dispose({ flush: false });
  await other.dispose({ flush: false });
});

test('a 403 tracking_disabled on POST /session flips the kill switch locally', async (t) => {
  const server = await startMockServer({
    sessionOverrides: [{ status: 403, body: { error: 'tracking_disabled' } }],
  });
  t.after(() => server.close());

  const rs = makeClient(server, { autoFlushMs: 60000 });
  rs.track('queued');
  const result = await rs.init();
  assert.deepEqual(result, { trackingEnabled: false, sessionReady: false, reason: 'tracking_disabled', ready: false });
  assert.equal(rs.trackingEnabled, false);
  assert.equal(rs.isActive, false);
  assert.equal(rs.queue.length, 0);
  assert.equal(rs.track('after'), false);
  assert.equal(rs._timer, null);
  await rs.dispose();
});

test('stats.lastError records batch and settings failures', async (t) => {
  const server = await startMockServer({ settingsStatus: 500, batchStatus: 503 });
  t.after(() => server.close());

  const rs = makeClient(server);
  assert.equal(rs.stats.lastError, null);
  await rs.init();
  assert.equal(rs.stats.lastError.code, 'boom', 'the settings failure, with the server code');
  assert.equal(rs.stats.lastError.status, 500);

  rs.track('a');
  await rs.flush();
  assert.equal(rs.stats.lastError.code, 'unavailable');
  assert.equal(rs.stats.lastError.status, 503);
  await rs.dispose({ flush: false });
});

// --- Batching -------------------------------------------------------------

test('events are batched at the 50 event server limit', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server);
  await rs.init();

  for (let i = 0; i < 120; i++) rs.track('tick', { i });
  await rs.flush();
  // The mock stores events before it answers, so also wait for the SDK to
  // see the last 202.
  await waitFor(() => server.state.events.length === 120 && rs.queue.length === 0);

  const batches = server.requestsTo('/api/v1/track/batch');
  assert.ok(batches.length >= 3, 'at least three batches were needed');
  for (const batch of batches) {
    assert.ok(batch.body.events.length <= 50, 'no batch exceeds the server limit');
    assert.equal(batch.headers['x-session-token'], server.state.tokens[server.state.tokens.length - 1]);
  }
  assert.equal(batches[0].body.events.length, 50, 'the first batch is a full 50');
  assert.equal(server.state.events.length, 120, 'every event is delivered exactly once');
  assert.equal(server.state.events[0].event, 'tick');
  assert.equal(server.state.events[0].data.i, 0);
  assert.equal(typeof server.state.events[0].timestamp, 'number');
  assert.ok(server.state.events[0].timestamp > 1e11, 'timestamps are unix milliseconds');
  assert.equal(rs.queue.length, 0);
  rs.dispose();
});

// --- 401 re-session -------------------------------------------------------

test('a 401 on track re creates the session and re sends the queued events', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server);
  await rs.init();
  assert.equal(server.state.tokens.length, 1);

  rs.track('a');
  rs.track('b');
  rs.track('c');

  // Rotate the accepted token behind the SDK's back so the next batch 401s.
  server.expireSession();

  const result = await rs.flush();

  assert.equal(result.sent, 3, 'nothing was lost across the re authentication');
  assert.equal(rs.queue.length, 0);
  assert.equal(server.requestsTo('/api/v1/session').length, 2, 'a second session was opened');
  assert.equal(server.state.events.length, 3);
  assert.deepEqual(
    server.state.events.map((e) => e.event),
    ['a', 'b', 'c'],
  );
  rs.dispose();
});

// --- 429 ------------------------------------------------------------------

test('a 429 honors Retry-After and never drops the queued events', async (t) => {
  const server = await startMockServer({
    batchOverrides: [{ status: 429, body: { error: 'rate_limited' }, headers: { 'Retry-After': '2' } }],
  });
  t.after(() => server.close());

  const clock = fakeClock();
  const rs = makeClient(server, { now: clock });
  await rs.init();

  rs.track('a');
  rs.track('b');

  const first = await rs.flush();
  assert.equal(first.sent, 0);
  assert.equal(rs.queue.length, 2, 'events stay queued through a rate limit');
  assert.equal(rs.retryInMs, 2000, 'Retry-After of 2 seconds is honored exactly');

  const attemptsAfterFirst = server.requestsTo('/api/v1/track/batch').length;
  const blocked = await rs.flush();
  assert.equal(blocked.skipped, 'retry_after', 'an explicit flush never cuts a Retry-After short');
  assert.equal(
    server.requestsTo('/api/v1/track/batch').length,
    attemptsAfterFirst,
    'no request is made inside the Retry-After window',
  );

  clock.advance(2001);
  const second = await rs.flush();
  assert.equal(second.sent, 2);
  assert.equal(server.state.events.length, 2);
  assert.equal(rs.retryInMs, 0, 'backoff is cleared after a success');
  rs.dispose();
});

test('a 429 without Retry-After falls back to exponential backoff', async (t) => {
  const server = await startMockServer({
    batchOverrides: [
      { status: 429, body: { error: 'rate_limited' } },
      { status: 429, body: { error: 'rate_limited' } },
    ],
  });
  t.after(() => server.close());

  const clock = fakeClock();
  const rs = makeClient(server, { now: clock });
  await rs.init();
  rs.track('a');

  await rs.flush();
  assert.equal(rs.retryInMs, 7500, 'first backoff is the 10 second floor times the jitter factor (0.75 here)');

  clock.advance(10001);
  await rs.flush();
  assert.equal(rs.retryInMs, 15000, 'backoff doubles');
  assert.equal(rs.queue.length, 1);
  rs.dispose();
});

// --- 400 oversize ---------------------------------------------------------

test('a 400 oversize response splits the batch until it is accepted', async (t) => {
  const server = await startMockServer({ maxBatchAccept: 10 });
  t.after(() => server.close());

  const rs = makeClient(server);
  await rs.init();

  for (let i = 0; i < 30; i++) rs.track('big', { i });
  await rs.flush();

  const batches = server.requestsTo('/api/v1/track/batch');
  const sizes = batches.map((b) => b.body.events.length);
  assert.ok(sizes.includes(30) || sizes.includes(50), 'the first attempt used the full batch');
  assert.ok(
    sizes.some((n) => n <= 10),
    'the batch was split down to an accepted size',
  );
  assert.equal(server.state.events.length, 30, 'every event still arrived');
  assert.equal(rs.queue.length, 0);
  assert.equal(rs.stats.dropped, 0, 'splitting never drops events');
  rs.dispose();
});

test('an event the server always rejects with 400 is dropped so the queue unblocks', async (t) => {
  const server = await startMockServer({ maxBatchAccept: 0 });
  t.after(() => server.close());

  const rs = makeClient(server);
  await rs.init();

  rs.track('poison_a');
  rs.track('poison_b');
  await rs.flush();

  assert.equal(rs.queue.length, 0, 'the queue is not blocked forever');
  assert.equal(rs.stats.dropped, 2);
  assert.equal(rs.retryInMs, 0, 'a rejected single event is not treated as a network outage');
  rs.dispose();
});

// --- Queue cap ------------------------------------------------------------

test('the offline queue caps at maxQueueSize and drops the oldest events', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server, { maxQueueSize: 5 });
  // No init, so nothing is ever sent. This is the offline path.
  for (let i = 0; i < 8; i++) rs.track('e', { i });

  assert.equal(rs.queue.length, 5);
  assert.deepEqual(
    rs.queue.map((e) => e.data.i),
    [3, 4, 5, 6, 7],
    'the newest events survive, the oldest are dropped',
  );
  assert.equal(rs.stats.dropped, 3);
  await rs.dispose({ flush: false });
});

test('the default queue cap is 500', () => {
  const rs = new Ravensight({ ingestKey: INGEST_KEY, storage: new MemoryStorage(), autoFlushMs: 0 });
  assert.equal(rs.maxQueueSize, 500);
  rs.dispose();
});

// --- Page unload ----------------------------------------------------------

test('the unload request prefers fetch keepalive so the session header survives', () => {
  const rs = new Ravensight({
    ingestKey: INGEST_KEY,
    apiUrl: 'https://api.ravensight.io',
    storage: new MemoryStorage(),
    autoFlushMs: 0,
  });

  assert.equal(chooseUnloadTransport({ hasFetchKeepalive: true, hasBeacon: true }), 'fetch-keepalive');
  assert.equal(chooseUnloadTransport({ hasFetchKeepalive: false, hasBeacon: true }), 'beacon');
  assert.equal(chooseUnloadTransport({ hasFetchKeepalive: false, hasBeacon: false }), 'none');

  const events = [{ event: 'x', data: {}, timestamp: 1 }];

  const keepalive = rs._buildUnloadRequest(events, 'tok_1', { hasFetchKeepalive: true, hasBeacon: true });
  assert.equal(keepalive.transport, 'fetch-keepalive');
  assert.equal(keepalive.url, 'https://api.ravensight.io/api/v1/track/batch');
  assert.equal(keepalive.headers['X-Session-Token'], 'tok_1');
  assert.deepEqual(JSON.parse(keepalive.body).events, events);

  const beacon = rs._buildUnloadRequest(events, 'tok/1', { hasFetchKeepalive: false, hasBeacon: true });
  assert.equal(beacon.transport, 'beacon');
  assert.equal(beacon.headers, null, 'sendBeacon cannot carry headers');
  assert.ok(beacon.url.endsWith('/track/batch'), 'the URL stays clean, no token in it');
  const beaconBody = JSON.parse(beacon.body);
  assert.equal(beaconBody.sessionToken, 'tok/1', 'the token rides inside the JSON body');

  const none = rs._buildUnloadRequest(events, 'tok_1', { hasFetchKeepalive: false, hasBeacon: false });
  assert.equal(none.transport, 'none');
  rs.dispose();
});

test('the hidden page flush sends one batch and clears it from the queue', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server, { env: { hasFetchKeepalive: true, hasBeacon: false } });
  await rs.init();

  rs.track('near_exit_a');
  rs.track('near_exit_b');

  assert.equal(rs._flushOnHidden(), true);
  assert.equal(rs.queue.length, 0);
  await waitFor(() => server.state.events.length === 2);
  assert.deepEqual(
    server.state.events.map((e) => e.event),
    ['near_exit_a', 'near_exit_b'],
  );

  assert.equal(rs._flushOnHidden(), false, 'an empty queue is a no op');
  rs.dispose();
});

// --- Feedback and suggestions --------------------------------------------

test('submitFeedback posts to /feedback with the session token', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server);
  await rs.init();

  const result = await rs.submitFeedback('the boss fight is too long', 'suggestion', 4);
  assert.deepEqual(result, { ok: true });
  assert.equal(server.state.feedback.length, 1);
  assert.deepEqual(server.state.feedback[0], {
    submissionId: server.state.feedback[0].submissionId,
    message: 'the boss fight is too long',
    category: 'suggestion',
    rating: 4,
  });
  assert.match(server.state.feedback[0].submissionId, /^[A-Za-z0-9_-]{8,80}$/);

  const req = server.requestsTo('/api/v1/feedback')[0];
  assert.equal(req.headers['x-session-token'], server.state.tokens[0]);

  await assert.rejects(() => rs.submitFeedback('  '), (err) => err.code === 'empty_message');

  // A 401 on feedback also re authenticates rather than failing outright.
  server.expireSession();
  await rs.submitFeedback('second note');
  assert.equal(server.state.feedback.length, 2);
  const retried = server.requestsTo('/api/v1/feedback').slice(-2);
  assert.equal(retried[0].body.submissionId, retried[1].body.submissionId);
  assert.notEqual(server.state.feedback[0].submissionId, server.state.feedback[1].submissionId);
  rs.dispose();
});

test('fetchSuggestions uses the ingest key and returns the array', async (t) => {
  const server = await startMockServer({ suggestions: [{ id: 1, title: 'Shorten level 3' }] });
  t.after(() => server.close());

  const rs = makeClient(server);
  await rs.init();

  const suggestions = await rs.fetchSuggestions();
  assert.deepEqual(suggestions, [{ id: 1, title: 'Shorten level 3' }]);
  assert.equal(server.requestsTo('/api/v1/agent/suggestions')[0].headers['x-api-key'], INGEST_KEY);

  const bad = makeClient(server, { ingestKey: 'not_a_live_key' });
  await assert.rejects(() => bad.fetchSuggestions(), RavensightError);
  rs.dispose();
  bad.dispose();
});

test('feedback explicit retry identity is stable and invalid IDs make no request', async t => {
  const server = await startMockServer(); t.after(() => server.close());
  const rs = makeClient(server); t.after(() => rs.dispose({ flush: false })); await rs.init();
  await rs.submitFeedback('same text', 'bug', 2, { submissionId: 'caller-retry-001' });
  await rs.submitFeedback('same text', 'bug', 2, { submissionId: 'caller-retry-001' });
  assert.equal(server.state.feedback[0].submissionId, 'caller-retry-001');
  assert.deepEqual(server.state.feedback[0], server.state.feedback[1]);
  for (const submissionId of ['', 'short', 'x'.repeat(81), {}, 'unsafe space']) {
    await assert.rejects(rs.submitFeedback('text', undefined, undefined, { submissionId }), e => e.code === 'invalid_submission_id');
  }
  assert.equal(server.requestsTo('/api/v1/feedback').length, 2);
});

test('feedback refuses to resend under changed identity or consent after an expired response', async t => {
  const server = await startMockServer(); t.after(() => server.close());
  for (const change of ['identity', 'consent']) {
    let rs, seen = 0;
    rs = makeClient(server, { fetch: async (url, init) => {
      if (String(url).endsWith('/feedback')) {
        seen++;
        if (change === 'identity') await rs.setDeviceId('new-player'); else rs.setEnabled(false);
        return new Response(JSON.stringify({ error: 'expired_session' }), { status: 401 });
      }
      return fetch(url, init);
    } });
    await rs.init();
    await assert.rejects(rs.submitFeedback('private message'), e => e.code === 'feedback_context_changed');
    assert.equal(seen, 1); await rs.dispose({ flush: false });
  }
});

test('feedback funding refusal is exposed without queueing or automatic replay', async t => {
  const server = await startMockServer(); t.after(() => server.close());
  let attempts = 0;
  const rs = makeClient(server, { fetch: async (url, init) => {
    if (String(url).endsWith('/feedback')) { attempts++; return new Response(JSON.stringify({ error: 'quota_exceeded', reason: 'needs_funds' }), { status: 429 }); }
    return fetch(url, init);
  } });
  await rs.init(); await assert.rejects(rs.submitFeedback('message'), e => e.code === 'quota_exceeded' && e.status === 429);
  assert.equal(attempts, 1); assert.equal(rs.queue.length, 0); await rs.dispose({ flush: false });
});

// --- Local opt out and disposal ------------------------------------------

test('setEnabled(false) is a real opt out: queue cleared, nothing sent', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server);
  await rs.init();
  rs.track('a');
  rs.track('b');

  rs.setEnabled(false);
  assert.equal(rs.queue.length, 0);
  assert.equal(rs.isActive, false);
  assert.equal(rs.track('c'), false);
  assert.deepEqual(await rs.flush(), { sent: 0, queued: 0, skipped: 'inactive' });
  assert.equal(server.state.events.length, 0);

  rs.setEnabled(true);
  assert.equal(rs.track('d'), true);
  await rs.flush();
  assert.deepEqual(
    server.state.events.map((e) => e.event),
    ['d'],
  );

  rs.dispose();
  assert.equal(rs.isActive, false);
  assert.equal(rs.track('after_dispose'), false);
});

test('the device id persists across clients through the injected storage', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const storage = new MemoryStorage();
  const first = makeClient(server, { storage });
  const second = makeClient(server, { storage });
  assert.equal(first.deviceId, second.deviceId);
  assert.ok(first.deviceId.startsWith('dev_'));
  first.dispose();
  second.dispose();
});

// --- Dual build -----------------------------------------------------------

test('the generated CommonJS build exposes the same surface', () => {
  const require = createRequire(import.meta.url);
  const cjs = require(join(ROOT, 'dist', 'index.cjs'));

  assert.equal(typeof cjs, 'function', 'the module itself is the Ravensight class');
  assert.equal(cjs.name, 'Ravensight');
  assert.equal(cjs.Ravensight, cjs);
  assert.equal(cjs.default, cjs);
  assert.equal(cjs.VERSION, PKG.version, 'VERSION tracks package.json');
  assert.deepEqual(cjs.FEEDBACK_CATEGORIES, ['bug', 'suggestion', 'complaint', 'praise', 'playtest', 'other']);
  assert.ok(Object.isFrozen(cjs.FEEDBACK_CATEGORIES));
  assert.equal(typeof cjs.Ravensight.prototype.setDeviceId, 'function');
  assert.equal(typeof cjs.Ravensight.prototype.resetDeviceId, 'function');
  assert.equal(cjs.MAX_BATCH_SIZE, 50);
  assert.deepEqual(cjs.RS_KINDS, ['level_start', 'level_complete', 'death', 'none', 'purchase', 'resource', 'progression', 'error', 'health', 'ad', 'attribution', 'position']);
  assert.equal(typeof cjs.Ravensight.prototype.joinSession, 'function');
  assert.equal(typeof cjs.MemoryStorage, 'function');
  assert.equal(typeof cjs.RavensightError, 'function');
  assert.equal(cjs.normalizeApiUrl('https://x.test'), 'https://x.test/api/v1');

  const rs = new cjs({ ingestKey: INGEST_KEY, storage: new cjs.MemoryStorage(), autoFlushMs: 0 });
  assert.equal(rs.apiUrl, 'https://api.ravensight.io/api/v1');
  rs.dispose();
});

test('the ESM VERSION matches package.json', () => {
  assert.equal(VERSION, PKG.version);
});

// --- Feedback validation --------------------------------------------------

test('FEEDBACK_CATEGORIES is the six server values, frozen', () => {
  assert.deepEqual(FEEDBACK_CATEGORIES, ['bug', 'suggestion', 'complaint', 'praise', 'playtest', 'other']);
  assert.ok(Object.isFrozen(FEEDBACK_CATEGORIES));
});

test('submitFeedback rejects an unknown category or a bad rating before any request', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server);
  await rs.init();
  const before = server.state.requests.length;

  for (const category of ['balance', 'BUG', 7]) {
    await assert.rejects(
      () => rs.submitFeedback('note', category),
      (err) => err instanceof RavensightError && err.code === 'invalid_category',
      'category ' + JSON.stringify(category),
    );
  }
  for (const rating of [0, 6, 3.5, '4', NaN, -1]) {
    await assert.rejects(
      () => rs.submitFeedback('note', 'bug', rating),
      (err) => err instanceof RavensightError && err.code === 'invalid_rating',
      'rating ' + JSON.stringify(rating),
    );
  }
  assert.equal(server.state.requests.length, before, 'no request was made for invalid input');

  for (const category of FEEDBACK_CATEGORIES) {
    await rs.submitFeedback('note', category, 5);
  }
  await rs.submitFeedback('no category or rating');
  await rs.submitFeedback('rating only', undefined, 1);
  assert.deepEqual(server.state.feedback.at(-1), { message: 'rating only', rating: 1, submissionId: server.state.feedback.at(-1).submissionId });
  // An empty string means "not given" for both, and is left out of the payload.
  await rs.submitFeedback('empty category', '', 2);
  assert.deepEqual(server.state.feedback.at(-1), { message: 'empty category', rating: 2, submissionId: server.state.feedback.at(-1).submissionId });
  await rs.submitFeedback('empty rating', 'bug', '');
  assert.deepEqual(server.state.feedback.at(-1), { message: 'empty rating', category: 'bug', submissionId: server.state.feedback.at(-1).submissionId });
  await rs.submitFeedback('null both', null, null);
  assert.deepEqual(server.state.feedback.at(-1), { message: 'null both', submissionId: server.state.feedback.at(-1).submissionId });
  assert.equal(server.state.feedback.length, FEEDBACK_CATEGORIES.length + 5);
  await rs.dispose();
});

// --- dispose --------------------------------------------------------------

test('dispose flushes the queue by default and the server receives the events', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server);
  await rs.init();
  rs.track('a');
  rs.track('b');
  rs.track('c');

  const pending = rs.dispose();
  assert.equal(rs.track('during_dispose'), false, 'track is refused as soon as dispose starts');
  assert.equal(rs.isActive, false);

  const result = await pending;
  assert.deepEqual(result, { sent: 3, dropped: 0, kept: 0 });
  assert.deepEqual(
    server.state.events.map((e) => e.event),
    ['a', 'b', 'c'],
  );
  assert.equal(rs.queue.length, 0);
  assert.equal(rs.sessionToken, null, 'the token is dropped');
  assert.equal(rs.track('after_dispose'), false);
  assert.deepEqual(await rs.dispose(), { sent: 0, dropped: 0 }, 'a second dispose is a no op');
});

test('dispose({ flush: false }) sends nothing and counts the queue as dropped', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server, { persistQueue: false });
  await rs.init();
  rs.track('a');
  rs.track('b');

  const result = await rs.dispose({ flush: false });
  assert.deepEqual(result, { sent: 0, dropped: 2, kept: 0 });
  assert.equal(server.requestsTo('/api/v1/track/batch').length, 0);
  assert.equal(server.state.events.length, 0);
  assert.equal(rs.queue.length, 0);
  assert.equal(rs.stats.dropped, 2);
});

test('dispose against a failing server reports the drop', async (t) => {
  const server = await startMockServer({ batchStatus: 503 });
  t.after(() => server.close());

  const rs = makeClient(server, { persistQueue: false });
  await rs.init();
  rs.track('a');
  rs.track('b');

  const result = await rs.dispose();
  assert.deepEqual(result, { sent: 0, dropped: 2, kept: 0 });
  assert.equal(server.requestsTo('/api/v1/track/batch').length, 1, 'one attempt, no retry loop');
  assert.equal(rs.stats.dropped, 2);
});

test('dispose against a hung server resolves within the timeout', async (t) => {
  const server = await startMockServer({ batchDelayMs: 5000 });
  t.after(() => server.close());

  const rs = makeClient(server, { persistQueue: false });
  await rs.init();
  rs.track('a');
  rs.track('b');
  rs.track('c');

  const started = Date.now();
  const result = await rs.dispose({ timeoutMs: 150 });
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 1000, 'resolved in ' + elapsed + 'ms, not after the server answered');
  assert.deepEqual(result, { sent: 0, dropped: 3, kept: 0 });
  assert.equal(rs.queue.length, 0);
  assert.equal(rs.stats.dropped, 3);
});

test('dispose waits for a flush already in flight before giving up', async (t) => {
  const server = await startMockServer({ batchDelayMs: 100 });
  t.after(() => server.close());

  const rs = makeClient(server);
  await rs.init();
  rs.track('a');
  const inflight = rs.flush();
  rs.track('b');

  const result = await rs.dispose();
  await inflight;
  assert.equal(result.dropped, 0);
  assert.deepEqual(
    server.state.events.map((e) => e.event),
    ['a', 'b'],
  );
});

test('dispose in a browser never re sends the batch a timed out flush still has in flight', async (t) => {
  const server = await startMockServer({ batchDelayMs: 300 });
  t.after(() => server.close());

  const rs = makeClient(server, { env: { hasFetchKeepalive: true, hasBeacon: false }, persistQueue: false });
  await rs.init();
  // The 50th track starts a flush of the first 50, which hangs for 300ms.
  for (let i = 0; i < 70; i++) rs.track('e', { i });

  const result = await rs.dispose({ timeoutMs: 50 });
  assert.deepEqual(
    result,
    { sent: 20, dropped: 50, kept: 0 },
    'the unload request carried only the 20 beyond the in flight batch, whose outcome is unknown',
  );
  assert.equal(rs.stats.dropped, 50);

  // Both requests land late. Every event arrives exactly once.
  await waitFor(() => server.state.events.length >= 70);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const seen = server.state.events.map((e) => e.data.i).sort((x, y) => x - y);
  assert.deepEqual(seen, Array.from({ length: 70 }, (_, i) => i), 'no duplicates');
  const sizes = server.requestsTo('/api/v1/track/batch').map((r) => r.body.events.length).sort((x, y) => x - y);
  assert.deepEqual(sizes, [20, 50]);
});

test('dispose in a browser skips the unload request when the hung batch covers the queue', async (t) => {
  const server = await startMockServer({ batchDelayMs: 300 });
  t.after(() => server.close());

  const rs = makeClient(server, { env: { hasFetchKeepalive: true, hasBeacon: false }, persistQueue: false });
  await rs.init();
  rs.track('a');
  rs.track('b');

  const result = await rs.dispose({ timeoutMs: 50 });
  assert.deepEqual(result, { sent: 0, dropped: 2, kept: 0 }, 'a request that timed out counts as dropped');

  await waitFor(() => server.state.events.length === 2);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(server.state.events.map((e) => e.event), ['a', 'b'], 'sent once, never twice');
  assert.equal(server.requestsTo('/api/v1/track/batch').length, 1);
});

test('a session that opens after dispose timed out is never used', async (t) => {
  const server = await startMockServer({ sessionDelayMs: 200 });
  t.after(() => server.close());

  const rs = makeClient(server, { persistQueue: false });
  rs.track('a');

  const result = await rs.dispose({ timeoutMs: 50 });
  assert.deepEqual(result, { sent: 0, dropped: 1, kept: 0 });

  await waitFor(() => server.state.tokens.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(rs.sessionToken, null, 'the late session is not stored');
  assert.equal(rs.stats.sessions, 0);
  assert.equal(server.requestsTo('/api/v1/track/batch').length, 0, 'no stray batch request');
});

// --- Device id ------------------------------------------------------------

test('setDeviceId switches at once and earlier events keep their own id', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const storage = new MemoryStorage();
  const rs = makeClient(server, { storage });
  await rs.init();
  const oldId = rs.deviceId;
  const oldToken = server.state.tokens[0];

  rs.track('before_switch_a');
  rs.track('before_switch_b');

  const result = await rs.setDeviceId('player_42');
  assert.deepEqual(result, { previousId: oldId, queuedUnderPreviousId: 2 });
  assert.equal(server.requestsTo('/api/v1/track/batch').length, 0, 'nothing is flushed by the switch');
  assert.equal(rs.deviceId, 'player_42');
  assert.equal(rs.sessionToken, null, 'the new id has no session yet');
  assert.equal(rs.isSessionValid(oldId), true, 'the old id keeps its session');
  assert.equal(storage.getItem('ravensight_device_id'), 'player_42', 'the id is persisted');

  rs.track('after_switch');
  await rs.flush();

  const sessions = server.requestsTo('/api/v1/session');
  assert.deepEqual(sessions.map((r) => r.body.deviceId), [oldId, 'player_42']);
  const batches = server.requestsTo('/api/v1/track/batch');
  assert.equal(batches.length, 2);
  assert.equal(batches[0].headers['x-session-token'], oldToken, 'earlier events used the old token');
  assert.deepEqual(batches[0].body.events.map((e) => e.event), ['before_switch_a', 'before_switch_b']);
  assert.equal(batches[1].headers['x-session-token'], server.state.tokens[1]);
  assert.deepEqual(batches[1].body.events.map((e) => e.event), ['after_switch']);
  assert.deepEqual(server.state.batches.map((b) => b.device), [oldId, 'player_42']);

  const second = makeClient(server, { storage });
  assert.equal(second.deviceId, 'player_42', 'a second client on the same storage picks it up');

  await rs.dispose();
  await second.dispose();
});

test('setDeviceId validates, and an unchanged id is a no op', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server, { deviceId: 'same' });
  await rs.init();

  for (const bad of ['', '   ', null, undefined, 42, {}]) {
    await assert.rejects(() => rs.setDeviceId(bad), TypeError, 'rejects ' + String(bad));
  }

  const token = rs.sessionToken;
  rs.track('x');
  const result = await rs.setDeviceId('same');
  assert.deepEqual(result, { previousId: 'same', queuedUnderPreviousId: 1 });
  assert.equal(rs.sessionToken, token, 'the session is kept');
  assert.equal(rs.queue.length, 1, 'nothing was flushed');
  assert.equal(server.requestsTo('/api/v1/track/batch').length, 0);
  await rs.dispose({ flush: false });
});

test('setDeviceId does not wait for a session opening under the old id', async (t) => {
  const server = await startMockServer({ sessionDelayMs: 80 });
  t.after(() => server.close());

  const rs = makeClient(server, { deviceId: 'old' });
  const opening = rs._ensureSession();
  let opened = false;
  opening.then(() => {
    opened = true;
  });
  await rs.setDeviceId('new');
  assert.equal(opened, false, 'the switch resolved before the old session answered');
  const oldToken = await opening;
  assert.equal(rs.isSessionValid('old'), true, 'the late session is cached under the old id');
  assert.equal(rs.sessionToken, null, 'and not under the new one');

  rs.track('x');
  await rs.flush();

  const sessions = server.requestsTo('/api/v1/session').map((r) => r.body.deviceId);
  assert.deepEqual(sessions, ['old', 'new'], 'the event opened a session for the new id');
  const batch = server.requestsTo('/api/v1/track/batch').at(-1);
  assert.notEqual(batch.headers['x-session-token'], oldToken);
  assert.equal(server.state.batches.at(-1).device, 'new');
  await rs.dispose();
});

test('setDeviceId on a disposed client throws and stores nothing', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const storage = new MemoryStorage();
  const rs = makeClient(server, { storage });
  const before = rs.deviceId;
  await rs.dispose();
  await assert.rejects(() => rs.setDeviceId('late'), (err) => err instanceof RavensightError && err.code === 'disposed');
  assert.equal(rs.deviceId, before);
  assert.equal(storage.getItem('ravensight_device_id'), before);
});

test('resetDeviceId switches to a fresh random id and keeps the old session', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const storage = new MemoryStorage();
  const rs = makeClient(server, { storage });
  await rs.init();
  const oldId = rs.deviceId;
  const oldToken = rs.sessionToken;
  rs.track('a');

  const next = await rs.resetDeviceId();
  assert.equal(next, rs.deviceId);
  assert.notEqual(next, oldId);
  assert.ok(next.startsWith('dev_'));
  assert.equal(storage.getItem('ravensight_device_id'), next);
  assert.equal(rs.sessionToken, null);
  assert.equal(rs.isSessionValid(oldId), true);

  await rs.flush();
  assert.equal(server.requestsTo('/api/v1/session').length, 1, 'no new session for the old id');
  assert.equal(server.requestsTo('/api/v1/track/batch')[0].headers['x-session-token'], oldToken);
  await rs.dispose();
});

// --- Per-device sessions --------------------------------------------------

test('track takes a per-event device id and each run drains under its own session', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server, { deviceId: 'host' });
  await rs.init();
  rs.track('a');
  rs.track('b');
  rs.track('c', { x: 1 }, { deviceId: 'p2' });
  rs.track('d');
  assert.deepEqual(rs.queue.map((e) => e.deviceId), ['host', 'host', 'p2', 'host']);

  const result = await rs.flush();
  assert.equal(result.sent, 4);

  assert.deepEqual(server.state.sessionDevices, ['host', 'p2']);
  assert.deepEqual(
    server.state.batches.map((b) => [b.device, b.events.map((e) => e.event)]),
    [
      ['host', ['a', 'b']],
      ['p2', ['c']],
      ['host', ['d']],
    ],
  );
  for (const req of server.requestsTo('/api/v1/track/batch')) {
    assert.deepEqual(Object.keys(req.body), ['events'], 'the wire body is only events');
    for (const e of req.body.events) {
      assert.deepEqual(Object.keys(e).sort(), ['data', 'event', 'timestamp'], 'no deviceId on the wire');
    }
  }
  await rs.dispose();
});

test('a run of one device is capped at 50 per batch', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server);
  // The 50th event starts a flush on its own; it drains all 60.
  for (let i = 0; i < 60; i++) rs.track('e', { i }, { deviceId: 'p1' });
  await waitFor(() => server.state.events.length === 60);

  assert.deepEqual(server.state.batches.map((b) => b.events.length), [50, 10]);
  assert.deepEqual(server.state.sessionDevices, ['p1'], 'only p1 needed a session');
  await rs.dispose();
});

test('track rejects a deviceId option that is not a non-empty string', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server);
  for (const bad of ['', '   ', 42, null, {}]) {
    assert.throws(() => rs.track('x', {}, { deviceId: bad }), TypeError, 'rejects ' + String(bad));
  }
  assert.equal(rs.queue.length, 0);
  assert.equal(rs.track('x', {}, {}), true, 'an empty options object is fine');
  assert.equal(rs.track('y', {}, undefined), true);
  await rs.dispose({ flush: false });
});

test('the session cache is bounded by maxSessions and never evicts the current id', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server, { deviceId: 'host', maxSessions: 2 });
  assert.equal(makeClient(server).maxSessions, 64, 'the default is 64');
  await rs.init();
  for (const id of ['p1', 'p2', 'p3']) {
    rs.track('e', {}, { deviceId: id });
    await rs.flush();
  }

  assert.equal(rs._sessions.size, 2);
  assert.ok(rs._sessions.has('host'), 'the current id survives');
  assert.ok(rs._sessions.has('p3'), 'the newest survives');
  assert.equal(rs.stats.sessionsEvicted, 2);
  assert.equal(rs.isSessionValid(), true);

  rs.track('again', {}, { deviceId: 'p1' });
  await rs.flush();
  assert.deepEqual(server.state.sessionDevices, ['host', 'p1', 'p2', 'p3', 'p1'], 'an evicted id reopens');
  await rs.dispose();
});

test('a 401 re opens only the session of the device whose batch was refused', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server, { deviceId: 'host' });
  await rs.init();
  rs.track('warm', {}, { deviceId: 'p2' });
  await rs.flush();
  const p2Token = server.state.tokens[1];
  server.expireSession(p2Token);

  rs.track('a');
  rs.track('b', {}, { deviceId: 'p2' });
  rs.track('c');
  const result = await rs.flush();

  assert.equal(result.sent, 3);
  assert.deepEqual(server.state.sessionDevices, ['host', 'p2', 'p2'], 'host was never re opened');
  assert.deepEqual(
    server.state.batches.map((b) => [b.device, b.events.map((e) => e.event)]),
    [
      ['p2', ['warm']],
      ['host', ['a']],
      ['p2', ['b']],
      ['host', ['c']],
    ],
  );
  await rs.dispose();
});

test('the hidden page flush sends only the head run under its own session', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server, { deviceId: 'host', env: { hasFetchKeepalive: true, hasBeacon: false } });
  await rs.init();
  rs.track('warm', {}, { deviceId: 'p2' });
  await rs.flush();

  rs.track('a');
  rs.track('b', {}, { deviceId: 'p2' });
  rs.track('c');

  assert.equal(rs._flushOnHidden(), true);
  assert.deepEqual(rs.queue.map((e) => e.event), ['b', 'c']);
  assert.equal(rs._flushOnHidden(), true);
  assert.deepEqual(rs.queue.map((e) => e.event), ['c']);
  await waitFor(() => server.state.batches.length === 3);
  // Both keepalive requests are in the air at once, so arrival order is free.
  assert.deepEqual(
    server.state.batches
      .slice(1)
      .map((b) => [b.device, b.events.map((e) => e.event)])
      .sort((x, y) => x[1][0].localeCompare(y[1][0])),
    [
      ['host', ['a']],
      ['p2', ['b']],
    ],
  );
  await rs.dispose({ flush: false });
});

test('the hidden page flush is a no op in Node without an injected browser env', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server);
  await rs.init();
  rs.track('a');
  assert.equal(rs._flushOnHidden(), false);
  assert.equal(rs.queue.length, 1);
  await rs.dispose({ flush: false });
});

test('dispose in a browser sends only the head run in its unload request', async (t) => {
  const server = await startMockServer({ batchStatus: 503 });
  t.after(() => server.close());

  const rs = makeClient(server, { deviceId: 'host', env: { hasFetchKeepalive: true, hasBeacon: false } });
  await rs.init();
  rs.track('a');
  rs.track('b');
  rs.track('c', {}, { deviceId: 'p2' });

  const result = await rs.dispose();
  assert.deepEqual(result, { sent: 2, dropped: 0, kept: 1 }, 'the p2 event had no session and stays stored for the next launch');
  await waitFor(() => server.requestsTo('/api/v1/track/batch').length === 2);
  const sizes = server.requestsTo('/api/v1/track/batch').map((r) => r.body.events.length);
  assert.deepEqual(sizes, [2, 2], 'one failed flush, then one unload request for the host run');
});

test('sessionToken and sessionExpiresAt are read only views of the current id', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server);
  assert.equal(rs.sessionToken, null);
  assert.equal(rs.sessionExpiresAt, 0);
  await rs.init();
  assert.equal(rs.sessionToken, server.state.tokens[0]);
  assert.ok(rs.sessionExpiresAt > Date.now());
  assert.throws(() => {
    rs.sessionToken = 'forged';
  }, TypeError);
  await rs.dispose();
});

// --- Joining a browser session -------------------------------------------

test('joinSession sends the join token on that device id\'s next session, once', async (t) => {
  const server = await startMockServer({ joinTokens: ['join_abc'] });
  t.after(() => server.close());

  const rs = makeClient(server, { deviceId: 'host' });
  await rs.init();
  rs.joinSession('join_abc', { deviceId: 'p7' });
  rs.track('server_side', { gold: 5 }, { deviceId: 'p7' });
  await rs.flush();

  const sessions = server.requestsTo('/api/v1/session');
  const { device: _device, ...joinedBody } = sessions[1].body;
  assert.deepEqual(joinedBody, {
    deviceId: 'p7',
    gameVersion: '1.2.3',
    platform: 'test',
    sdk: 'js/' + VERSION,
    joinToken: 'join_abc',
  });
  assert.equal(sessions[0].body.joinToken, undefined, 'the host session never carried it');
  assert.deepEqual(server.state.batches.at(-1).device, 'p7');

  server.expireSession();
  rs.track('later', {}, { deviceId: 'p7' });
  await rs.flush();
  const reopened = server.requestsTo('/api/v1/session').at(-1);
  assert.equal(reopened.body.deviceId, 'p7');
  assert.equal(reopened.body.joinToken, undefined, 'a join token is used once');
  await rs.dispose();
});

test('joinSession on the current id drops the session already cached for it', async (t) => {
  const server = await startMockServer({ joinTokens: ['join_abc'] });
  t.after(() => server.close());

  const rs = makeClient(server, { deviceId: 'host' });
  await rs.init();
  assert.ok(rs.sessionToken);
  rs.joinSession('join_abc');
  assert.equal(rs.sessionToken, null);

  rs.track('a');
  await rs.flush();
  const last = server.requestsTo('/api/v1/session').at(-1);
  assert.equal(last.body.joinToken, 'join_abc');
  assert.equal(last.body.deviceId, 'host');
  assert.equal(server.requestsTo('/api/v1/track/batch').at(-1).headers['x-session-token'], rs.sessionToken);
  await rs.dispose();
});

test('a refused join token falls back to a plain session and is recorded', async (t) => {
  const server = await startMockServer({ joinTokens: ['good'] });
  t.after(() => server.close());

  const rs = makeClient(server, { autoFlushMs: 60000 });
  rs.joinSession('stale', { deviceId: 'p7' });
  rs.track('e', {}, { deviceId: 'p7' });
  const result = await rs.flush();

  assert.equal(result.sent, 1);
  const sessions = server.requestsTo('/api/v1/session').map((r) => r.body.joinToken);
  assert.deepEqual(sessions, ['stale', undefined]);
  assert.equal(rs.stats.lastError.code, 'invalid_join_token');
  assert.equal(rs.stats.lastError.status, 401);
  assert.equal(rs._invalidKey, false, 'a refused join token is not a refused key');
  await rs.dispose();
});

test('joinSession validates its arguments and refuses after dispose', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());

  const rs = makeClient(server);
  for (const bad of ['', '  ', null, 42]) {
    assert.throws(() => rs.joinSession(bad), TypeError);
  }
  assert.throws(() => rs.joinSession('tok', { deviceId: '' }), TypeError);
  await rs.dispose();
  assert.throws(() => rs.joinSession('tok'), (err) => err instanceof RavensightError && err.code === 'disposed');
});

test('joinSession is idempotent per device id and a different token replaces the join', async (t) => {
  const server = await startMockServer({ joinTokens: ['join_a', 'join_b'] });
  t.after(() => server.close());

  const rs = makeClient(server, { autoFlushMs: 60000 });
  const first = await rs.joinSession('join_a', { deviceId: 'p7' });
  assert.equal(first.joined, true);
  const before = server.requestsTo('/api/v1/session').length;
  const tokenBefore = rs.sessionTokenFor('p7');

  const repeat = await rs.joinSession('join_a', { deviceId: 'p7' });
  assert.deepEqual(repeat, { joined: false, reason: 'already_joined' });
  assert.equal(server.requestsTo('/api/v1/session').length, before, 'no new session');
  assert.equal(rs.sessionTokenFor('p7'), tokenBefore, 'the session was not dropped');

  const other = await rs.joinSession('join_a', { deviceId: 'p8' });
  assert.equal(other.joined, true, 'another id may join the same token');

  const replaced = await rs.joinSession('join_b', { deviceId: 'p7' });
  assert.equal(replaced.joined, true);
  const bodies = server.requestsTo('/api/v1/session').map((r) => r.body.joinToken);
  assert.deepEqual(bodies, ['join_a', 'join_a', 'join_b']);
  assert.notEqual(rs.sessionTokenFor('p7'), tokenBefore);
  await rs.dispose();
});

test('a repeat joinSession while the first is opening shares its pending answer', async (t) => {
  const server = await startMockServer({ joinTokens: ['join_s'], joinSynthetic: true, sessionDelayMs: 50 });
  t.after(() => server.close());
  const rs = makeClient(server, { autoFlushMs: 60000, deviceId: 'host' });
  const a = rs.joinSession('join_s');
  const b = rs.joinSession('join_s');
  assert.equal(a, b, 'the same pending promise');
  assert.deepEqual(await a, { joined: true, synthetic: true });
  assert.equal(server.requestsTo('/api/v1/session').length, 1);
  assert.equal(rs.isSynthetic(), true, 'no argument reads the current device id');
  assert.deepEqual(await rs.joinSession('join_s'), { joined: false, reason: 'already_joined' });
  await rs.dispose();
});

test('a join after a plain open in flight waits, then really joins', async (t) => {
  const server = await startMockServer({ joinTokens: ['join_s'], joinSynthetic: false, sessionDelayMs: 40 });
  t.after(() => server.close());
  const rs = makeClient(server, { autoFlushMs: 60000, deviceId: 'host' });
  const plain = rs.session('p7');
  const join = rs.joinSession('join_s', { deviceId: 'p7' });
  await plain.catch(() => {});
  assert.deepEqual(await join, { joined: true, synthetic: false });
  const bodies = server.requestsTo('/api/v1/session').map((r) => r.body.joinToken);
  assert.deepEqual(bodies, [undefined, 'join_s']);
  await rs.dispose();
});

test('a join displaced by a newer token for the same id resolves replaced', async (t) => {
  const server = await startMockServer({ joinTokens: ['join_a', 'join_b'], joinSynthetic: true, sessionDelayMs: 40 });
  t.after(() => server.close());
  const rs = makeClient(server, { autoFlushMs: 60000, deviceId: 'host' });
  const a = rs.joinSession('join_a', { deviceId: 'p7' });
  const b = rs.joinSession('join_b', { deviceId: 'p7' });
  assert.deepEqual(await a, { joined: false, reason: 'replaced' });
  assert.deepEqual(await b, { joined: true, synthetic: true });
  assert.ok(rs.sessionTokenFor('p7'));
  await rs.dispose();
});

test('a join during backoff resolves offline at once, sending nothing', async (t) => {
  const server = await startMockServer({ joinTokens: ['join_s'] });
  t.after(() => server.close());
  const rs = makeClient(server, { autoFlushMs: 60000, deviceId: 'host' });
  rs._scheduleBackoff();
  const until = rs._nextAttemptAt;
  assert.deepEqual(await rs.joinSession('join_s', { deviceId: 'p7' }), { joined: false, reason: 'offline' });
  assert.equal(server.requestsTo('/api/v1/session').length, 0);
  assert.equal(rs._nextAttemptAt, until, 'backoff not extended');
  await rs.dispose();
});

test('join then an immediate track makes one session request; a replacement drains the queue', async (t) => {
  const server = await startMockServer({ joinTokens: ['join_a', 'join_b'], sessionDelayMs: 30 });
  t.after(() => server.close());
  const rs = makeClient(server, { autoFlushMs: 60000, deviceId: 'host' });
  const a = rs.joinSession('join_a', { deviceId: 'p7' });
  rs.track('e1', {}, { deviceId: 'p7' });
  await rs.flush();
  assert.equal((await a).joined, true);
  assert.equal(server.requestsTo('/api/v1/session').length, 1);

  rs.track('e2', {}, { deviceId: 'p7' });
  rs.track('e3', {}, { deviceId: 'p7' });
  const b = rs.joinSession('join_b', { deviceId: 'p7' });
  await rs.flush();
  assert.equal((await b).joined, true);
  assert.equal(rs.stats.dropped, 0);
  const sent = server.state.batches.flatMap((x) => (x.events || x.body?.events || []).map((e) => e.name || e.event));
  assert.deepEqual(sent.filter((n) => /^e\d$/.test(n)).sort(), ['e1', 'e2', 'e3']);
  const lastBatch = server.requestsTo('/api/v1/track/batch').at(-1);
  assert.equal(lastBatch.headers['x-session-token'], rs.sessionTokenFor('p7'));
  await rs.dispose();
});

test('after LRU eviction the same token joins again', async (t) => {
  const server = await startMockServer({ joinTokens: ['join_s'] });
  t.after(() => server.close());
  const rs = makeClient(server, { autoFlushMs: 60000, deviceId: 'host', maxSessions: 1 });
  assert.equal((await rs.joinSession('join_s', { deviceId: 'p7' })).joined, true);
  assert.equal((await rs.joinSession('join_s', { deviceId: 'p8' })).joined, true);
  assert.equal(rs._sessions.has('p7'), false, 'p7 was evicted');
  assert.equal((await rs.joinSession('join_s', { deviceId: 'p7' })).joined, true);
  await rs.dispose();
});

test('joinSession resolves the synthetic answer and isSynthetic reads it', async (t) => {
  for (const flag of [true, false]) {
    const server = await startMockServer({ joinTokens: ['join_s'], joinSynthetic: flag });
    t.after(() => server.close());
    const rs = makeClient(server, { autoFlushMs: 60000 });
    assert.equal(rs.isSynthetic('p7'), null, 'unknown before a join');
    const result = await rs.joinSession('join_s', { deviceId: 'p7' });
    assert.deepEqual(result, { joined: true, synthetic: flag });
    assert.equal(rs.isSynthetic('p7'), flag);
    assert.equal(rs.isSynthetic('other'), null);
    await rs.dispose();
  }
});

test('joinSession resolves synthetic null when the server did not say', async (t) => {
  const server = await startMockServer({ joinTokens: ['join_s'] });
  t.after(() => server.close());
  const rs = makeClient(server, { autoFlushMs: 60000 });
  assert.deepEqual(await rs.joinSession('join_s', { deviceId: 'p7' }), { joined: true, synthetic: null });
  assert.equal(rs.isSynthetic('p7'), null);
  await rs.dispose();
});

test('joinSession resolves a reason, never rejects, when the token is refused or the open fails', async (t) => {
  const server = await startMockServer({ joinTokens: ['good'], joinSynthetic: true });
  t.after(() => server.close());
  const rs = makeClient(server, { autoFlushMs: 60000 });
  assert.deepEqual(await rs.joinSession('stale', { deviceId: 'p7' }), {
    joined: false,
    reason: 'invalid_join_token',
  });
  assert.equal(rs.isSynthetic('p7'), null);
  assert.ok(rs.sessionTokenFor('p7'), 'the plain fallback session is open');
  // A refused join may be tried again.
  assert.equal((await rs.joinSession('good', { deviceId: 'p7' })).joined, true);

  server.state.sessionStatus = 500;
  const failed = await rs.joinSession('good2', { deviceId: 'p9' });
  assert.deepEqual(failed, { joined: false, reason: 'session_failed' });
  await rs.dispose();
});

// --- Playtest token -------------------------------------------------------

function withWindow(t, value) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const previous = globalThis.window;
  globalThis.window = value;
  t.after(() => {
    if (had) globalThis.window = previous;
    else delete globalThis.window;
  });
}

async function assertPlaytestSession(t, server, storage, expectedToken) {
  const rs = makeClient(server, { storage });
  assert.equal(rs.isPlaytest, true);
  await rs.init();
  rs.track('a');
  await rs.flush();
  await rs.setDeviceId('someone');

  const req = server.requestsTo('/api/v1/session')[0];
  assert.equal(req.headers['x-ravensight-playtest'], 'Bearer ' + expectedToken);
  assert.equal(
    server.requestsTo('/api/v1/track/batch')[0].headers['x-ravensight-playtest'],
    undefined,
    'only POST /session carries the playtest token',
  );
  assert.equal(storage.getItem('ravensight_device_id'), null, 'a playtest client persists no device id');
  await rs.dispose();
}

test('the playtest token is read from window.__RAVENSIGHT_PLAYTEST__ first', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  withWindow(t, {
    __RAVENSIGHT_PLAYTEST__: { token: 'pt_tok_1', runId: 'r1', jobId: 'j1', persona: 'speedrunner' },
  });
  const storage = new MemoryStorage();
  storage.setItem('ravensight.playtest', JSON.stringify({ token: 'pt_tok_stored' }));
  await assertPlaytestSession(t, server, storage, 'pt_tok_1');
});

test('a playtest token in the URL query string is ignored', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  withWindow(t, { location: { search: '?level=2&rs_playtest=pt_tok_query' } });
  const storage = new MemoryStorage();
  const rs = makeClient(server, { storage });
  assert.equal(rs.isPlaytest, false, 'a link can never make a visitor a playtest');
  await rs.init();
  assert.equal(server.requestsTo('/api/v1/session')[0].headers['x-ravensight-playtest'], undefined);
  assert.equal(storage.getItem('ravensight_device_id'), rs.deviceId);
  await rs.dispose();
});

test('the playtest token is read from localStorage ravensight.playtest second', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const storage = new MemoryStorage();
  storage.setItem('ravensight.playtest', JSON.stringify({ token: 'pt_tok_3', runId: 'r3' }));
  await assertPlaytestSession(t, server, storage, 'pt_tok_3');
});

test('without a playtest token there is no header and the device id persists', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const storage = new MemoryStorage();
  const rs = makeClient(server, { storage });
  assert.equal(rs.isPlaytest, false);
  await rs.init();
  assert.equal(server.requestsTo('/api/v1/session')[0].headers['x-ravensight-playtest'], undefined);
  assert.equal(storage.getItem('ravensight_device_id'), rs.deviceId);
  await rs.dispose();
});

test('a 403 playtest_job_closed is fatal: tracking stops and the timer with it', async (t) => {
  const server = await startMockServer({
    sessionOverrides: [{ status: 403, body: { error: 'playtest_job_closed' } }],
  });
  t.after(() => server.close());
  const storage = new MemoryStorage();
  storage.setItem('ravensight.playtest', JSON.stringify({ token: 'pt_closed' }));

  const rs = makeClient(server, { storage, autoFlushMs: 60000 });
  rs.track('queued');
  const result = await rs.init();
  assert.deepEqual(result, { trackingEnabled: false, sessionReady: false, reason: 'tracking_disabled', ready: false });
  assert.equal(rs.stats.lastError.code, 'playtest_job_closed');
  assert.equal(rs._timer, null);
  assert.equal(rs.queue.length, 0);
  assert.equal(rs.track('after'), false);
  assert.deepEqual(await rs.flush(), { sent: 0, queued: 0, skipped: 'inactive' });
  assert.equal(server.requestsTo('/api/v1/session').length, 1, 'never retried');
  const again = await rs.init();
  assert.equal(again.trackingEnabled, false, 'a later init() does not revive a closed playtest');
  assert.equal(server.requestsTo('/api/v1/session').length, 1);
  await rs.dispose();
});

// --- Reserved rs_ keys ----------------------------------------------------

test('RS_KINDS is every rs_kind value, frozen', () => {
  assert.deepEqual(RS_KINDS, ['level_start', 'level_complete', 'death', 'none', 'purchase', 'resource', 'progression', 'error', 'health', 'ad', 'attribution', 'position']);
  assert.ok(Object.isFrozen(RS_KINDS));
});

test('debug mode warns once per event and key about reserved rs_ keys, and never throws', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const warnings = captureConsole(t, 'warn');

  const rs = makeClient(server, { debug: true });
  assert.equal(rs.track('lvl', { rs_kind: 'level_begin' }), true, 'the event is still queued');
  rs.track('lvl', { rs_kind: 'level_begin' });
  assert.equal(warnings.length, 1, 'once per event and key');
  assert.ok(warnings[0].includes('rs_kind') && warnings[0].includes('level_begin') && warnings[0].includes('lvl'));

  rs.track('other', { rs_kind: 'level_begin' });
  assert.equal(warnings.length, 2, 'another event warns again');

  for (const kind of RS_KINDS) rs.track('lvl2', { rs_kind: kind });
  rs.track('probe', { rs_doctor: 'abc' });
  rs.track('plain', { level: 3, rs: 1, rsx: 2 });
  assert.equal(warnings.length, 2, 'known kinds, rs_doctor and non reserved keys are silent');

  rs.track('lvl', { rs_colour: 'red' });
  rs.track('lvl', { rs_colour: 'blue' });
  assert.equal(warnings.length, 3, 'an unknown rs_ key warns once');
  assert.ok(warnings[2].includes('rs_colour'));

  const hostile = {};
  Object.defineProperty(hostile, 'rs_kind', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  assert.doesNotThrow(() => rs.track('hostile', hostile));
  assert.equal(rs.stats.lastError.code, 'event_not_serializable', 'data that cannot be copied is dropped');
  assert.equal(warnings.length, 4, 'with its one drop warning');

  const quiet = makeClient(server);
  quiet.track('lvl', { rs_kind: 'nope', rs_other: 1 });
  assert.equal(warnings.length, 4, 'nothing without debug');
  await rs.dispose({ flush: false });
  await quiet.dispose({ flush: false });
});

// --- Fix round 1 ------------------------------------------------------------

test('a cache full of pending joins never drops a join token', async (t) => {
  const ids = ['p1', 'p2', 'p3', 'p4'];
  const server = await startMockServer({ joinTokens: ids.map((id) => 'join_' + id).concat(['join_p7']) });
  t.after(() => server.close());

  const rs = makeClient(server, { deviceId: 'host', maxSessions: 3 });
  await rs.init();
  for (const id of ids) rs.joinSession('join_' + id, { deviceId: id });
  for (const id of ids) rs.track('e', {}, { deviceId: id });
  await rs.flush();

  for (const id of ids) {
    const req = server.requestsTo('/api/v1/session').find((r) => r.body.deviceId === id);
    assert.equal(req.body.joinToken, 'join_' + id, id + ' carried its join token');
  }
  assert.equal(server.state.batches.length, 4);

  const tiny = makeClient(server, { deviceId: 'host2', maxSessions: 1 });
  tiny.joinSession('join_p7', { deviceId: 'p7' });
  tiny.track('e', {}, { deviceId: 'p7' });
  await tiny.flush();
  const p7 = server.requestsTo('/api/v1/session').filter((r) => r.body.deviceId === 'p7');
  assert.equal(p7.length, 1);
  assert.equal(p7[0].body.joinToken, 'join_p7');
  await rs.dispose();
  await tiny.dispose();
});

test('concurrent session requests for a new id open one session even when the cache is full', async (t) => {
  const server = await startMockServer({ sessionDelayMs: 50 });
  t.after(() => server.close());

  const rs = makeClient(server, { deviceId: 'host', maxSessions: 1 });
  const first = rs._ensureSession('host');
  const a = rs._ensureSession('p1');
  const b = rs._ensureSession('p1');
  assert.equal(a, b, 'the second call reuses the first one in flight');
  await Promise.all([first, a, b]);
  assert.deepEqual(server.state.sessionDevices.sort(), ['host', 'p1']);
  await rs.dispose({ flush: false });
});

test('events dropped at the queue cap while a session opens never go out under another device', async (t) => {
  const server = await startMockServer({ sessionDelayMs: 100 });
  t.after(() => server.close());

  const rs = makeClient(server, { maxQueueSize: 2 });
  rs.track('a1', { who: 'A' }, { deviceId: 'A' });
  rs.track('b1', { who: 'B' }, { deviceId: 'B' });
  const flushing = rs.flush();
  await new Promise((resolve) => setTimeout(resolve, 20));
  // The session for A is still opening. The cap shifts A's only event out.
  rs.track('b2', { who: 'B' }, { deviceId: 'B' });
  assert.deepEqual(rs.queue.map((e) => e.deviceId), ['B', 'B']);
  await flushing;
  await rs.flush();

  assert.ok(server.state.batches.length >= 1);
  for (const batch of server.state.batches) {
    for (const e of batch.events) assert.equal(e.data.who, batch.device, e.event + ' went out as ' + batch.device);
  }
  assert.deepEqual(server.state.events.map((e) => e.event), ['b1', 'b2']);
  await rs.dispose();
});

// --- Automatic lifecycle events ------------------------------------------

function withBrowser(t) {
  const listeners = new Map();
  const win = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn);
    },
  };
  const doc = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  const saved = {};
  for (const [k, v] of [['window', win], ['document', doc]]) {
    saved[k] = [Object.prototype.hasOwnProperty.call(globalThis, k), globalThis[k]];
    globalThis[k] = v;
  }
  t.after(() => {
    for (const k of Object.keys(saved)) {
      if (saved[k][0]) globalThis[k] = saved[k][1];
      else delete globalThis[k];
    }
  });
  return {
    count: (type) => (listeners.get(type) ? listeners.get(type).size : 0),
    fire: (type, extra) => [...(listeners.get(type) || [])].forEach((fn) => fn(Object.assign({ type }, extra))),
  };
}

const names = (rs) => rs.queue.map((e) => e.event);

test('a browser client queues game_started at construction under the current device id', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  withBrowser(t);
  const rs = makeClient(server);
  assert.deepEqual(names(rs), ['game_started']);
  assert.equal(rs.queue[0].deviceId, rs.deviceId);
  await rs.dispose({ flush: false });
});

test('game_started is not queued from a disabled client, nor sent later by setEnabled(true)', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  withBrowser(t);
  const rs = makeClient(server, { enabled: false });
  rs.setEnabled(true);
  assert.deepEqual(names(rs), []);
  await rs.dispose({ flush: false });
});

test('a Node client sends no automatic events', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server);
  assert.deepEqual(names(rs), []);
  await rs.dispose({ flush: false });
});

test('autoEvents: false sends neither event and binds no listener', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const b = withBrowser(t);
  const rs = makeClient(server, { autoEvents: false });
  assert.deepEqual(names(rs), []);
  assert.equal(b.count('pagehide'), 0);
  b.fire('pagehide');
  assert.deepEqual(names(rs), []);
  await rs.dispose({ flush: false });
});

test('game_exited is sent once on pagehide, even with two pagehide events', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const b = withBrowser(t);
  const rs = makeClient(server);
  await rs.init();
  await rs.flush();
  const fetches = [];
  const realFetch = rs._fetch;
  rs._fetch = (...a) => {
    fetches.push(a);
    return realFetch(...a);
  };
  b.fire('pagehide');
  b.fire('pagehide');
  assert.equal(rs.queue.filter((e) => e.event === 'game_exited').length + fetches.length, 1, 'one exit, synchronously');
  await waitFor(() => server.requestsTo('/api/v1/track/batch').length >= 2);
  const sent = server.requestsTo('/api/v1/track/batch').flatMap((r) => r.body.events.map((e) => e.event));
  assert.deepEqual(sent.filter((n) => n === 'game_started'), ['game_started']);
  assert.deepEqual(sent.filter((n) => n === 'game_exited'), ['game_exited']);
  await rs.dispose({ flush: false });
});

test('a page restored from the back-forward cache starts again, and exits again', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const b = withBrowser(t);
  const rs = makeClient(server);
  await rs.init();
  await rs.flush();
  await waitFor(() => rs.queue.length === 0);
  b.fire('pageshow', { persisted: false });
  b.fire('pageshow', { persisted: true });
  assert.deepEqual(names(rs), [], 'a pageshow before any exit is the first load, not a restore');

  b.fire('pagehide');
  await waitFor(() => server.requestsTo('/api/v1/track/batch').length >= 2);
  b.fire('pageshow', { persisted: false });
  assert.deepEqual(names(rs), [], 'a plain pageshow is not a new start');
  b.fire('pageshow', { persisted: true });
  b.fire('pageshow', { persisted: true });
  assert.deepEqual(names(rs), ['game_started'], 'one start for the restore, however many pageshow events fire');

  b.fire('pagehide');
  b.fire('pagehide');
  await waitFor(() => server.requestsTo('/api/v1/track/batch').flatMap((r) => r.body.events).filter((e) => e.event === 'game_exited').length >= 2);
  const sent = server.requestsTo('/api/v1/track/batch').flatMap((r) => r.body.events.map((e) => e.event));
  assert.deepEqual(sent.filter((n) => n === 'game_started'), ['game_started', 'game_started']);
  assert.deepEqual(sent.filter((n) => n === 'game_exited'), ['game_exited', 'game_exited']);
  await rs.dispose({ flush: false });
});

test('a restored page sends no start after the player opted out, and no exit after that', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const b = withBrowser(t);
  const rs = makeClient(server);
  await rs.init();
  await rs.flush();
  await waitFor(() => rs.queue.length === 0);
  b.fire('pagehide');
  await waitFor(() => server.requestsTo('/api/v1/track/batch').length >= 2);
  rs.setEnabled(false);
  b.fire('pageshow', { persisted: true });
  b.fire('pagehide');
  assert.deepEqual(names(rs), []);
  const sent = server.requestsTo('/api/v1/track/batch').flatMap((r) => r.body.events.map((e) => e.event));
  assert.deepEqual(sent.filter((n) => n === 'game_started' || n === 'game_exited'), ['game_started', 'game_exited']);
  await rs.dispose({ flush: false });
});

test('two init() calls at once share one run: one settings read and one session', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server);
  const first = rs.init();
  const second = rs.init();
  assert.equal(first, second, 'the second call gets the first call\'s promise');
  assert.deepEqual(await first, await second);
  assert.equal(server.requestsTo('/api/v1/session').length, 1);
  assert.equal(server.requestsTo('/api/v1/settings').length, 1);
  await rs.dispose({ flush: false });
});

test('dispose removes the pagehide listener', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const b = withBrowser(t);
  const rs = makeClient(server);
  assert.equal(b.count('pagehide'), 1);
  assert.equal(b.count('pageshow'), 1);
  await rs.dispose({ flush: false });
  assert.equal(b.count('pagehide'), 0);
  assert.equal(b.count('pageshow'), 0);
});

test('a client that starts disabled sends no game_exited after setEnabled(true)', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const b = withBrowser(t);
  const rs = makeClient(server, { enabled: false });
  rs.setEnabled(true);
  b.fire('pagehide');
  assert.deepEqual(names(rs), []);
  await rs.dispose({ flush: false });
});

test('init() on a disabled client makes no network call; setEnabled(true) then init() opens a session', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  let calls = 0;
  const rs = makeClient(server, {
    enabled: false,
    fetch: (...a) => {
      calls++;
      return fetch(...a);
    },
  });
  const res = await rs.init();
  assert.deepEqual(res, { trackingEnabled: false, sessionReady: false, reason: 'disabled', ready: false });
  assert.deepEqual(await rs.flush(), { sent: 0, queued: 0, skipped: 'inactive' });
  assert.equal(calls, 0);
  assert.equal(server.state.requests.length, 0);
  rs.setEnabled(true);
  const again = await rs.init();
  assert.equal(again.sessionReady, true);
  assert.equal(server.requestsTo('/api/v1/session').length, 1);
  await rs.dispose({ flush: false });
});

test('session() resolves after open, and two concurrent calls share one POST /session', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server, { autoFlushMs: 60000 });
  assert.equal(rs.sessionTokenFor(), null);
  const [a, b] = await Promise.all([rs.session(), rs.session()]);
  assert.equal(a.token, b.token);
  assert.equal(a.token, rs.sessionToken);
  assert.equal(rs.sessionTokenFor(), a.token);
  assert.ok(a.expiresAt > 0);
  assert.equal(server.requestsTo('/api/v1/session').length, 1);
  await rs.session();
  assert.equal(server.requestsTo('/api/v1/session').length, 1, 'a valid session resolves from the cache');
  await rs.dispose({ flush: false });
});

test('session() rejects with invalid_key on 401 and with disabled when enabled is false', async (t) => {
  const refused = { status: 401, body: { error: 'invalid_api_key' } };
  const server = await startMockServer({ sessionOverrides: [refused] });
  t.after(() => server.close());
  const rs = makeClient(server, { autoFlushMs: 60000 });
  await assert.rejects(rs.session(), (e) => e.code === 'invalid_key');
  await rs.dispose({ flush: false });

  const off = makeClient(server, { enabled: false });
  await assert.rejects(off.session(), (e) => e.code === 'disabled');
  await off.dispose({ flush: false });
});

test('sessionTokenFor() sees a second device after track({ deviceId }) and a flush', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server, { deviceId: 'host', autoFlushMs: 60000 });
  assert.equal(rs.sessionTokenFor('p9'), null);
  rs.track('x', {}, { deviceId: 'p9' });
  await rs.flush();
  const token = rs.sessionTokenFor('p9');
  assert.equal(typeof token, 'string');
  assert.notEqual(token, rs.sessionTokenFor('host'));
  assert.equal((await rs.session('p9')).token, token);
  await rs.dispose({ flush: false });
});

test('dispose() during an in-flight session() rejects with disposed', async (t) => {
  const server = await startMockServer({ sessionDelayMs: 80 });
  t.after(() => server.close());
  const rs = makeClient(server, { autoFlushMs: 60000 });
  const p = rs.session();
  await rs.dispose({ flush: false });
  await assert.rejects(p, (e) => e.code === 'disposed');
});

test('session(other) opens a session for that device id directly', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server, { deviceId: 'host', autoFlushMs: 60000 });
  const { token } = await rs.session('other');
  const posts = server.requestsTo('/api/v1/session');
  assert.equal(posts.length, 1);
  assert.equal(JSON.stringify(posts[0].body).includes('"deviceId":"other"'), true);
  assert.equal(rs.sessionTokenFor('other'), token);
  assert.equal(rs.sessionTokenFor('host'), null);
  await rs.dispose({ flush: false });
});

test('session() racing a flush for the same device makes one POST /session', async (t) => {
  const server = await startMockServer({ sessionDelayMs: 40 });
  t.after(() => server.close());
  const rs = makeClient(server, { autoFlushMs: 60000 });
  rs.track('x');
  const [s] = await Promise.all([rs.session(), rs.flush()]);
  assert.equal(server.requestsTo('/api/v1/session').length, 1);
  assert.equal(s.token, rs.sessionTokenFor());
  await rs.dispose({ flush: false });
});

test('session() rejects with offline and with tracking_disabled', async (t) => {
  const down = new Ravensight({
    ingestKey: INGEST_KEY,
    apiUrl: 'http://127.0.0.1:9',
    autoFlushMs: 0,
    storage: new MemoryStorage(),
    fetch: async () => {
      throw new Error('ENOTFOUND');
    },
  });
  await assert.rejects(down.session(), (e) => e.code === 'offline');
  await down.dispose({ flush: false });

  const server = await startMockServer({ sessionOverrides: [{ status: 403, body: { error: 'tracking_disabled' } }] });
  t.after(() => server.close());
  const rs = makeClient(server, { autoFlushMs: 60000 });
  await assert.rejects(rs.session(), (e) => e.code === 'tracking_disabled');
  await assert.rejects(rs.session(), (e) => e.code === 'tracking_disabled');
  await rs.dispose({ flush: false });
});

// --- Typed events -----------------------------------------------------------

const lastEvent = (rs) => {
  const event = rs.queue[rs.queue.length - 1];
  const { rs_event_id, ...data } = event.data;
  assert.match(rs_event_id, /^[A-Za-z0-9_-]{1,64}$/);
  return { ...event, data };
};

test('RS_KINDS holds the level kinds and the typed kinds and position, frozen', () => {
  assert.deepEqual(RS_KINDS, [
    'level_start', 'level_complete', 'death', 'none',
    'purchase', 'resource', 'progression', 'error', 'health', 'ad', 'attribution', 'position',
  ]);
  assert.ok(Object.isFrozen(RS_KINDS));
});

test('trackPurchase builds the exact property set and upper-cases the currency', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server);
  const result = rs.trackPurchase({
    amount: 499, currency: 'usd', itemType: 'bundle', itemId: 'starter', cart: 'c1', transactionId: 'tx9',
  });
  assert.equal(result, true, 'returns what track returns');
  const e = lastEvent(rs);
  assert.equal(e.event, 'purchase');
  assert.deepEqual(e.data, {
    rs_kind: 'purchase', rs_amount: 499, rs_currency: 'USD', rs_item_type: 'bundle', rs_item_id: 'starter',
    rs_cart: 'c1', rs_transaction_id: 'tx9',
  });
  rs.trackPurchase({ amount: '1299', currency: 'EUR', itemType: 'coin', itemId: 'p' });
  assert.deepEqual(lastEvent(rs).data, {
    rs_kind: 'purchase', rs_amount: '1299', rs_currency: 'EUR', rs_item_type: 'coin', rs_item_id: 'p',
  });
  await rs.dispose({ flush: false });
});

test('trackResource builds the property set and names the event by flow', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server);
  rs.trackResource({ flow: 'source', resource: 'gold', amount: 50, itemType: 'quest', itemId: 'q1' });
  assert.equal(lastEvent(rs).event, 'resource_source');
  assert.deepEqual(lastEvent(rs).data, {
    rs_kind: 'resource', rs_flow: 'source', rs_resource: 'gold', rs_amount: 50, rs_item_type: 'quest', rs_item_id: 'q1',
  });
  rs.trackResource({ flow: 'sink', resource: 'gold', amount: 5 });
  assert.equal(lastEvent(rs).event, 'resource_sink');
  assert.deepEqual(lastEvent(rs).data, { rs_kind: 'resource', rs_flow: 'sink', rs_resource: 'gold', rs_amount: 5 });
  await rs.dispose({ flush: false });
});

test('trackProgression builds the property set and names the event by status', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server);
  rs.trackProgression({ status: 'start', p1: 'world1' });
  assert.equal(lastEvent(rs).event, 'progression_start');
  assert.deepEqual(lastEvent(rs).data, { rs_kind: 'progression', rs_status: 'start', rs_p1: 'world1' });
  rs.trackProgression({ status: 'complete', p1: 'w', p2: 'l', p3: 'boss', score: 1200 });
  assert.equal(lastEvent(rs).event, 'progression_complete');
  assert.deepEqual(lastEvent(rs).data, {
    rs_kind: 'progression', rs_status: 'complete', rs_p1: 'w', rs_p2: 'l', rs_p3: 'boss', rs_score: 1200,
  });
  rs.trackProgression({ status: 'fail', p1: 'w', score: 0 });
  assert.equal(lastEvent(rs).event, 'progression_fail');
  assert.equal(lastEvent(rs).data.rs_score, 0, 'a zero score is kept');
  await rs.dispose({ flush: false });
});

test('trackError builds the property set and cuts message and stack', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server);
  rs.trackError({ severity: 'warning', message: 'boom' });
  assert.equal(lastEvent(rs).event, 'error');
  assert.deepEqual(lastEvent(rs).data, { rs_kind: 'error', rs_severity: 'warning', rs_message: 'boom' });
  rs.trackError({ severity: 'critical', message: 'm'.repeat(300), stack: 's'.repeat(2500) });
  assert.equal(lastEvent(rs).data.rs_message.length, 200);
  assert.equal(lastEvent(rs).data.rs_stack.length, 2000);
  rs.trackError({ severity: 'error', message: '\u{1F600}'.repeat(250) });
  assert.equal(Array.from(lastEvent(rs).data.rs_message).length, 200, 'cut by code point');
  await rs.dispose({ flush: false });
});

test('reserved keys win over caller data, the event name can be overridden, bad input passes through', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server);
  rs.trackPurchase({
    amount: 100, currency: 'usd', itemType: 'a', itemId: 'b', event: 'iap',
    data: { level: 3, rs_amount: 1, rs_kind: 'none' },
  });
  const e = lastEvent(rs);
  assert.equal(e.event, 'iap');
  assert.equal(e.data.level, 3, 'caller keys are kept');
  assert.equal(e.data.rs_amount, 100);
  assert.equal(e.data.rs_kind, 'purchase');
  assert.doesNotThrow(() => rs.trackPurchase({ amount: 4.99, currency: 7 }));
  assert.equal(lastEvent(rs).data.rs_amount, 4.99, 'passed through for the server to flag');
  assert.doesNotThrow(() => rs.trackResource(null));
  rs.trackProgression({ status: 'weird', p1: 'x' });
  assert.equal(lastEvent(rs).event, 'progression_weird');
  rs.trackResource({ event: 'loot', flow: 'source', resource: 'g', amount: 1 });
  assert.equal(lastEvent(rs).event, 'loot');
  assert.doesNotThrow(() => rs.trackError());
  await rs.dispose({ flush: false });
});

test('helpers go through track: deviceId option and opt out', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server);
  rs.trackError({ severity: 'info', message: 'x' }, { deviceId: 'p1' });
  assert.equal(lastEvent(rs).deviceId, 'p1');
  rs.setEnabled(false);
  assert.equal(rs.trackError({ severity: 'info', message: 'y' }), false);
  await rs.dispose({ flush: false });
});

test('debug reserved-key check accepts every typed key and kind, still warns on rs_invalid', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const warnings = captureConsole(t, 'warn');
  const rs = makeClient(server, { debug: true });
  rs.trackPurchase({ amount: 1, currency: 'usd', itemType: 'a', itemId: 'b', cart: 'c', transactionId: 't' });
  rs.trackResource({ flow: 'sink', resource: 'g', amount: 1, itemType: 'a', itemId: 'b' });
  rs.trackProgression({ status: 'start', p1: 'a', p2: 'b', p3: 'c', score: 1 });
  rs.trackError({ severity: 'error', message: 'm', stack: 's' });
  rs.track('health', { rs_kind: 'health', rs_fps_median: 60, rs_fps_p10: 50, rs_memory_mb: 10, rs_boot_ms: 5 });
  assert.deepEqual(warnings, []);
  rs.track('x', { rs_kind: 'purchase', rs_invalid: 'purchase_amount' });
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('rs_invalid'));
  await rs.dispose({ flush: false });
});

test('the session request names the SDK', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server);
  await rs.init();
  assert.equal(server.requestsTo('/api/v1/session')[0].body.sdk, 'js/' + VERSION);
  await rs.dispose({ flush: false });
});

// --- Positions for Level heatmaps ---------------------------------------------

test('trackAt sets rs_x and rs_y on a copy of data and calls track', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server);
  const data = { level: 'cave_2', rs_kind: 'death' };
  assert.equal(rs.trackAt('player_died', { x: 12.5, y: -3 }, data), true);
  const e = lastEvent(rs);
  assert.equal(e.event, 'player_died');
  assert.deepEqual(e.data, { level: 'cave_2', rs_kind: 'death', rs_x: 12.5, rs_y: -3 });
  assert.deepEqual(data, { level: 'cave_2', rs_kind: 'death' }, 'the caller object is not changed');
  rs.trackAt('spawn', { x: 0, y: 0 });
  assert.deepEqual(lastEvent(rs).data, { rs_x: 0, rs_y: 0 }, 'zero is a position; data is optional');
  await rs.dispose({ flush: false });
});

test('trackAt: the reserved keys win over data', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server);
  rs.trackAt('hit', { x: 4, y: 5 }, { rs_x: 99, rs_y: 98, hp: 3 });
  assert.deepEqual(lastEvent(rs).data, { hp: 3, rs_x: 4, rs_y: 5 });
  await rs.dispose({ flush: false });
});

test('trackAt sends the event without a position when a coordinate is not a finite number', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server);
  const bad = [
    undefined, null, 7, 'here', {}, { x: 1 }, { y: 1 },
    { x: NaN, y: 1 }, { x: 1, y: Infinity }, { x: -Infinity, y: 0 },
    { x: '1', y: '2' }, { x: 1n, y: 2 }, { x: null, y: 0 },
  ];
  for (const [i, position] of bad.entries()) {
    assert.doesNotThrow(() => rs.trackAt('step', position, { level: 'a', rs_x: 1, rs_y: 2 }));
    assert.deepEqual(lastEvent(rs).data, { level: 'a' }, 'no position for bad case ' + i);
  }
  const throwing = { get x() { throw new Error('boom'); }, y: 1 };
  assert.doesNotThrow(() => rs.trackAt('step', throwing));
  assert.deepEqual(lastEvent(rs).data, {});
  assert.equal(rs.queue.length, bad.length + 1, 'every event is still queued');
  await rs.dispose({ flush: false });
});

test('trackAt follows track: event name rules, deviceId option and opt out', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server);
  assert.throws(() => rs.trackAt('', { x: 1, y: 2 }), TypeError);
  assert.throws(() => rs.trackAt('x', { x: 1, y: 2 }, {}, { deviceId: '' }), TypeError);
  rs.trackAt('x', { x: 1, y: 2 }, null, { deviceId: 'p1' });
  assert.equal(lastEvent(rs).deviceId, 'p1');
  assert.deepEqual(lastEvent(rs).data, { rs_x: 1, rs_y: 2 });
  rs.setEnabled(false);
  assert.equal(rs.trackAt('x', { x: 1, y: 2 }), false);
  await rs.dispose({ flush: false });
});

test('debug: rs_x and rs_y are known keys, and a bad position warns once per event name', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const warnings = captureConsole(t, 'warn');
  const rs = makeClient(server, { debug: true });
  rs.trackAt('player_died', { x: 1, y: 2 }, { rs_kind: 'death' });
  rs.track('moved', { rs_x: 3, rs_y: 4 });
  assert.deepEqual(warnings, []);
  rs.trackAt('player_died', { x: NaN, y: 2 });
  rs.trackAt('player_died', null);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('player_died'));
  assert.ok(warnings[0].includes('rs_x'));
  rs.trackAt('fell', { x: 1 });
  assert.equal(warnings.length, 2, 'a different event name warns once more');
  await rs.dispose({ flush: false });
});

test('trackAt without debug never warns', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const warnings = captureConsole(t, 'warn');
  const rs = makeClient(server);
  rs.trackAt('fell', { x: NaN, y: 0 });
  assert.deepEqual(warnings, []);
  await rs.dispose({ flush: false });
});

function withFrames(t) {
  const saved = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame];
  const state = { cb: null, cancelled: 0 };
  globalThis.requestAnimationFrame = (cb) => {
    state.cb = cb;
    return 1;
  };
  globalThis.cancelAnimationFrame = () => {
    state.cancelled += 1;
  };
  t.after(() => {
    globalThis.requestAnimationFrame = saved[0];
    globalThis.cancelAnimationFrame = saved[1];
    if (saved[0] === undefined) delete globalThis.requestAnimationFrame;
    if (saved[1] === undefined) delete globalThis.cancelAnimationFrame;
  });
  return state;
}

const healthEvents = (rs) => rs.queue.filter((e) => e.event === 'health');

test('performance is off by default: no frame loop, nothing sent on pagehide', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const frames = withFrames(t);
  const b = withBrowser(t);
  const rs = makeClient(server);
  assert.equal(frames.cb, null);
  b.fire('pagehide');
  assert.deepEqual(healthEvents(rs), []);
  await rs.dispose({ flush: false });
});

test('health summary: percentiles from known samples, one send per session', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const frames = withFrames(t);
  const b = withBrowser(t);
  const rs = makeClient(server, { performance: true, autoEvents: false });
  assert.equal(b.count('pagehide'), 1, 'performance binds pagehide even with autoEvents off');
  assert.equal(rs._healthSummary(), null, 'no samples, no summary');
  rs._fpsSamples = [];
  for (let i = 1; i <= 11; i += 1) rs._fpsSamples.push(i * 10); // 10..110
  const s = rs._healthSummary();
  assert.equal(s.rs_fps_median, 60);
  assert.equal(s.rs_fps_p10, 20);
  rs._fpsSamples = [30, 60];
  assert.equal(rs._healthSummary().rs_fps_median, 45, 'even count averages the middle two');
  rs._fpsSamples = [30, 60, 90, 120, 150];
  b.fire('pagehide');
  b.fire('pagehide');
  const sent = healthEvents(rs);
  assert.equal(sent.length, 1, 'exactly one health event');
  assert.equal(sent[0].data.rs_kind, 'health');
  assert.equal(sent[0].data.rs_fps_median, 90);
  assert.equal(sent[0].data.rs_fps_p10, 42);
  assert.ok(frames.cancelled >= 1, 'the frame loop stops');
  await rs.dispose({ flush: false });
});

test('the frame hook samples once per second and never sends', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const frames = withFrames(t);
  const b = withBrowser(t);
  const rs = makeClient(server, { performance: true, autoEvents: false });
  assert.equal(typeof frames.cb, 'function');
  let ts = 1000;
  for (let i = 0; i < 130; i += 1) {
    ts += 16.6667;
    frames.cb(ts);
  }
  const n = rs._fpsSamples.length;
  assert.ok(n >= 1 && n <= 3, 'about one sample per second, got ' + n);
  assert.ok(Math.abs(rs._fpsSamples[0] - 60) < 1);
  assert.deepEqual(healthEvents(rs), [], 'nothing sent from the frame hook');
  b.fire('pagehide');
  assert.equal(healthEvents(rs).length, 1);
  assert.equal(healthEvents(rs)[0].data.rs_fps_median > 0, true);
  await rs.dispose({ flush: false });
});

test('the reservoir keeps at most 600 samples', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const frames = withFrames(t);
  withBrowser(t);
  const rs = makeClient(server, { performance: true, autoEvents: false });
  let ts = 0;
  for (let i = 0; i < 700; i += 1) {
    ts += 1000;
    frames.cb(ts);
  }
  assert.equal(rs._fpsSamples.length, 600);
  await rs.dispose({ flush: false });
});

test('no samples, no health event; no requestAnimationFrame, no loop', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  withFrames(t);
  const b = withBrowser(t);
  const rs = makeClient(server, { performance: true, autoEvents: false });
  b.fire('pagehide');
  assert.deepEqual(healthEvents(rs), []);
  await rs.dispose({ flush: false });

  delete globalThis.requestAnimationFrame;
  const rs2 = makeClient(server, { performance: true, autoEvents: false });
  b.fire('pagehide');
  assert.deepEqual(healthEvents(rs2), []);
  await rs2.dispose({ flush: false });
});

test('dispose removes the health pagehide listener and stops the loop', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const frames = withFrames(t);
  const b = withBrowser(t);
  const rs = makeClient(server, { performance: true, autoEvents: false });
  assert.equal(b.count('pagehide'), 1);
  await rs.dispose({ flush: false });
  assert.equal(b.count('pagehide'), 0);
  assert.ok(frames.cancelled >= 1);
});

test('with tracking disabled, every typed helper queues nothing and no request is made', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const rs = makeClient(server, { enabled: false });
  assert.equal(rs.trackPurchase({ amount: 1, currency: 'usd', itemType: 'a', itemId: 'b' }), false);
  assert.equal(rs.trackResource({ flow: 'sink', resource: 'g', amount: 1 }), false);
  assert.equal(rs.trackProgression({ status: 'start', p1: 'a' }), false);
  assert.equal(rs.trackError({ severity: 'error', message: 'm' }), false);
  assert.equal(rs.queue.length, 0);
  await rs.flush();
  assert.equal(server.state.requests.length, 0, 'the server saw nothing');
  await rs.dispose({ flush: false });
});

test('performance with tracking disabled: no frames spent, no health queued or sent', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const frames = withFrames(t);
  const b = withBrowser(t);
  const rs = makeClient(server, { performance: true, autoEvents: false, enabled: false });
  assert.equal(frames.cb, null, 'no frame loop while opted out');
  b.fire('pagehide');
  assert.equal(rs.queue.length, 0);
  await rs.flush();
  assert.equal(server.state.requests.length, 0);

  // Opting in starts sampling; opting out again stops it.
  rs.setEnabled(true);
  assert.equal(typeof frames.cb, 'function');
  frames.cb(1000);
  frames.cb(1016);
  assert.equal(rs._fpsSamples.length, 1);
  rs.setEnabled(false);
  assert.ok(frames.cancelled >= 1, 'the loop stops on opt out');
  frames.cb(2000);
  frames.cb(2016);
  assert.equal(rs._fpsSamples.length, 1, 'no sample is taken while opted out');
  b.fire('pagehide');
  assert.equal(rs.queue.length, 0);
  await rs.dispose({ flush: false });
});

test('health re-arms on a restored page, so it is once per session', async (t) => {
  const server = await startMockServer();
  t.after(() => server.close());
  const frames = withFrames(t);
  const b = withBrowser(t);
  const rs = makeClient(server, { performance: true, autoEvents: false });
  frames.cb(1000);
  frames.cb(1016);
  b.fire('pagehide');
  b.fire('pagehide');
  assert.equal(healthEvents(rs).length, 1);
  b.fire('pageshow', { persisted: false });
  b.fire('pagehide');
  assert.equal(healthEvents(rs).length, 1, 'a plain pageshow is not a new session');
  b.fire('pageshow', { persisted: true });
  assert.deepEqual(rs._fpsSamples, [], 'old samples are forgotten');
  frames.cb(5000);
  frames.cb(5033);
  b.fire('pagehide');
  assert.equal(healthEvents(rs).length, 2, 'the restored session sends its own');
  await rs.dispose({ flush: false });
});


test('performance remains inert without a key or before opt-in consent', async (t) => {
  const frames = withFrames(t);
  withBrowser(t);
  const noKey = new Ravensight({ performance: true, optional: true });
  assert.equal(noKey._healthBound, false);
  assert.equal(frames.cb, null);
  noKey.setEnabled(true);
  assert.equal(noKey._healthBound, false);
  const waiting = new Ravensight({ ingestKey: 'gt_pub_test', performance: true, consent: 'opt_in' });
  assert.equal(waiting._healthBound, false);
  assert.equal(frames.cb, null);
  waiting.setEnabled(true);
  assert.equal(waiting._healthBound, true);
  assert.equal(typeof frames.cb, 'function');
  await waiting.dispose({ flush: false });
  await noKey.dispose({ flush: false });
});
