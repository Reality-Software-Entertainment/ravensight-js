/**
 * Minimal in process Ravensight API for tests. Speaks the real contract and
 * can be told to misbehave (401, 429 with Retry-After, 400 oversize) so the
 * SDK's retry paths are exercised against actual HTTP.
 */
import http from 'node:http';
import { gunzipSync } from 'node:zlib';

const MAX_BATCH_SIZE = 50;

/** The parsed JSON body (gzip decoded when the request says so) and its exact text. */
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      let buffer = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') buffer = gunzipSync(buffer);
      const raw = buffer.toString('utf8');
      req.rawText = raw;
      if (!raw) return resolve(null);
      try {
        resolve(JSON.parse(raw));
      } catch (_err) {
        resolve(null);
      }
    });
  });
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json' }, headers));
  res.end(body === undefined ? '' : JSON.stringify(body));
}

export async function startMockServer(config = {}) {
  const state = {
    requests: [],
    events: [],
    feedback: [],
    /** Every token issued, in order. */
    tokens: [],
    /** Tokens the server currently accepts. Several are valid at once, one per device. */
    validTokens: new Set(),
    /** token -> the device id its session was opened for. */
    tokenDevices: new Map(),
    /** Device id of every session opened, in order. */
    sessionDevices: [],
    /** Accepted batches with the device their session belongs to. */
    batches: [],
    /** Join tokens the server will honor. Anything else answers 401 invalid_join_token. */
    joinTokens: new Set(config.joinTokens || []),
    trackingEnabled: config.trackingEnabled !== false,
    settingsStatus: config.settingsStatus == null ? 200 : config.settingsStatus,
    sessionStatus: config.sessionStatus == null ? 201 : config.sessionStatus,
    sessionExpiresIn: config.sessionExpiresIn == null ? 86400 : config.sessionExpiresIn,
    suggestions: config.suggestions || [],
    /** Max events the server will accept in one batch (larger => HTTP 400). */
    maxBatchAccept: config.maxBatchAccept == null ? MAX_BATCH_SIZE : config.maxBatchAccept,
    /** Queue of one shot overrides for POST /track/batch. */
    batchOverrides: config.batchOverrides ? config.batchOverrides.slice() : [],
    /** Queue of one shot overrides for POST /session: { status, body, headers }. */
    sessionOverrides: config.sessionOverrides ? config.sessionOverrides.slice() : [],
    /** Status for every POST /track/batch (e.g. 503 for a failing server). */
    batchStatus: config.batchStatus == null ? null : config.batchStatus,
    /** Delay before answering POST /track/batch, to simulate a hung server. */
    batchDelayMs: config.batchDelayMs == null ? 0 : config.batchDelayMs,
    /** Delay before answering POST /session, to hold a session open in flight. */
    sessionDelayMs: config.sessionDelayMs == null ? 0 : config.sessionDelayMs,
    /** When set, a session opened with a join token answers `synthetic` (true|false) and joined: true. */
    joinSynthetic: config.joinSynthetic == null ? null : config.joinSynthetic,
    /** When true, every session answer carries an origin { session, build, platform, stamp }. */
    origins: Boolean(config.origins),
    /** When true, every session answer carries signing { secret, serverTime }. */
    signing: Boolean(config.signing),
    /** When set, `errorCapture` on the settings and session answers. */
    errorCapture: config.errorCapture === undefined ? undefined : config.errorCapture,
    /** When set, `positionSampling` on the settings and session answers. Mutable between requests. */
    positionSampling: config.positionSampling === undefined ? undefined : config.positionSampling,
    /** When a string, every session answer carries identify: { salt }. Null leaves it out (an older server). */
    identifySalt: config.identifySalt == null ? null : config.identifySalt,
    /** Every POST /identify: { token, body, text }. */
    identifies: [],
    /** Queue of one shot answers for POST /identify: { status, body, headers }. */
    identifyOverrides: config.identifyOverrides ? config.identifyOverrides.slice() : [],
    /** Delay before answering POST /identify, to let a test change identity mid-flight. */
    identifyDelayMs: config.identifyDelayMs == null ? 0 : config.identifyDelayMs,
    seq: 0,
  };

  const isValid = (token) => typeof token === 'string' && state.validTokens.has(token);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const body = await readBody(req);
    state.requests.push({
      method: req.method,
      path: url.pathname,
      query: url.searchParams,
      headers: req.headers,
      body,
      text: req.rawText,
    });

    const path = url.pathname;

    if (req.method === 'GET' && path === '/api/v1/settings') {
      if (state.settingsStatus !== 200) return send(res, state.settingsStatus, { error: 'boom' });
      const settings = { trackingEnabled: state.trackingEnabled };
      if (state.errorCapture !== undefined) settings.errorCapture = state.errorCapture;
      if (state.positionSampling !== undefined) settings.positionSampling = state.positionSampling;
      return send(res, 200, settings);
    }

    if (req.method === 'POST' && path === '/api/v1/session') {
      if (state.sessionDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, state.sessionDelayMs).unref());
      }
      const sessionOverride = state.sessionOverrides.shift();
      if (sessionOverride) {
        return send(
          res,
          sessionOverride.status,
          sessionOverride.body || { error: 'forced' },
          sessionOverride.headers || {},
        );
      }
      if (!String(req.headers['x-api-key'] || '').startsWith('gt_live_')) {
        return send(res, 401, { error: 'invalid_api_key' });
      }
      if (state.sessionStatus !== 201) {
        return send(res, state.sessionStatus, { error: 'session_rejected' });
      }
      if (body && body.joinToken != null && !state.joinTokens.has(body.joinToken)) {
        return send(res, 401, { error: 'invalid_join_token' });
      }
      // Like the real server, a playtest header decides the device id.
      const device = req.headers['x-ravensight-playtest'] ? 'pt-run' : body && body.deviceId;
      state.seq += 1;
      const token = 'sess_' + state.seq;
      state.tokens.push(token);
      state.validTokens.add(token);
      state.tokenDevices.set(token, device);
      state.sessionDevices.push(device);
      const created = {
        token,
        expiresIn: state.sessionExpiresIn,
        expiresAt: Math.floor(Date.now() / 1000) + state.sessionExpiresIn,
      };
      if (state.origins) {
        created.origin = { session: 'ses_' + state.seq, build: body && body.gameVersion, platform: body && body.platform, stamp: 'o1.stamp' + state.seq };
      }
      if (state.signing) {
        created.signing = { algorithm: 'HMAC-SHA256', version: 1, secret: 'secret_' + state.seq, serverTime: Math.floor(Date.now() / 1000) };
      }
      if (state.errorCapture !== undefined) created.errorCapture = state.errorCapture;
      if (state.positionSampling !== undefined) created.positionSampling = state.positionSampling;
      if (typeof state.identifySalt === 'string') created.identify = { salt: state.identifySalt };
      if (body && body.joinToken != null && state.joinSynthetic != null) {
        created.joined = true;
        created.synthetic = state.joinSynthetic;
      }
      return send(res, 201, created);
    }

    if (req.method === 'POST' && path === '/api/v1/track/batch') {
      if (state.batchDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, state.batchDelayMs).unref());
      }
      if (state.batchStatus != null) {
        return send(res, state.batchStatus, { error: 'unavailable' });
      }
      const override = state.batchOverrides.shift();
      if (override) {
        return send(res, override.status, override.body || { error: 'forced' }, override.headers || {});
      }
      if (!isValid(req.headers['x-session-token'])) {
        return send(res, 401, { error: 'session_expired' });
      }
      const events = body && Array.isArray(body.events) ? body.events : null;
      if (!events) return send(res, 400, { error: 'invalid_payload' });
      if (events.length > MAX_BATCH_SIZE) return send(res, 400, { error: 'batch_too_large' });
      if (events.length > state.maxBatchAccept) return send(res, 400, { error: 'batch_too_large' });
      state.events.push(...events);
      state.batches.push({
        token: req.headers['x-session-token'],
        device: state.tokenDevices.get(req.headers['x-session-token']),
        events,
      });
      return send(res, 202, { accepted: events.length });
    }

    if (req.method === 'POST' && path === '/api/v1/identify') {
      state.identifies.push({ token: req.headers['x-session-token'], body, text: req.rawText });
      if (state.identifyDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, state.identifyDelayMs).unref());
      }
      const override = state.identifyOverrides.shift();
      if (override) {
        return send(res, override.status, override.body || { error: 'forced' }, override.headers || {});
      }
      if (!String(req.headers['x-api-key'] || '').startsWith('gt_live_')) {
        return send(res, 401, { error: 'invalid_api_key' });
      }
      if (!isValid(req.headers['x-session-token'])) {
        return send(res, 400, { error: 'no_session' });
      }
      const hash = body && typeof body.accountHash === 'string' ? body.accountHash : '';
      if (!/^[0-9a-f]{64}$/.test(hash)) return send(res, 400, { error: 'invalid_account_hash' });
      return send(res, 200, { playerId: 'px_' + hash.slice(0, 32), linked: true, verified: false, repeat: false });
    }

    if (req.method === 'POST' && path === '/api/v1/track') {
      if (!isValid(req.headers['x-session-token'])) {
        return send(res, 401, { error: 'session_expired' });
      }
      state.events.push(body);
      return send(res, 202, { accepted: 1 });
    }

    if (req.method === 'POST' && path === '/api/v1/feedback') {
      if (!isValid(req.headers['x-session-token'])) {
        return send(res, 401, { error: 'session_expired' });
      }
      state.feedback.push(body);
      return send(res, 201, { ok: true });
    }

    if (req.method === 'GET' && path === '/api/v1/agent/suggestions') {
      if (!String(req.headers['x-api-key'] || '').startsWith('gt_live_')) {
        return send(res, 401, { error: 'invalid_api_key' });
      }
      return send(res, 200, { suggestions: state.suggestions });
    }

    return send(res, 404, { error: 'not_found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    state,
    url: 'http://127.0.0.1:' + port + '/api/v1',
    /** Requests seen for a given path, in order. */
    requestsTo(path) {
      return state.requests.filter((r) => r.path === path);
    },
    /**
     * Revokes one session token, or every token when none is named, so the
     * next request carrying it answers 401.
     */
    expireSession(token) {
      if (token === undefined) state.validTokens.clear();
      else state.validTokens.delete(token);
    },
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      // Do not wait on requests a test deliberately left hanging.
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await closed;
    },
  };
}

/** A clock the tests can move by hand so backoff is testable without waiting. */
export function fakeClock(start = Date.now()) {
  let value = start;
  const now = () => value;
  now.advance = (ms) => {
    value += ms;
  };
  return now;
}
