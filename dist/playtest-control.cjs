// The playtest pause hook, game side: lets a Ravensight playtest freeze the
// game's clock between the playtester's decisions. Contract:
// PAUSE_HOOK_CONTRACT.md in the platform repository; vectors in
// test/fixtures/pause-hook-vectors.json (kept byte identical).
//
// Node only (a desktop game in Node or an Electron main process). It starts
// only when the playtest runner launched the game with
// RAVENSIGHT_PLAYTEST_CONTROL, RAVENSIGHT_PLAYTEST_TOKEN and
// RAVENSIGHT_PLAYTEST_RUN_ID set. A player's build never has them, and a
// browser never starts it. It sends nothing to Ravensight.
//
// JavaScript has no global game clock, so the SDK cannot pause a game on its
// own. It keeps the scale the game should run at (playtestTimeScale(): 0
// paused, s slowed, 1 normally) and calls the game's handler when it changes.
// Until the game registers a handler its hello advertises no capabilities and
// the runner plays it in real time.
//
// node:net and node:crypto are loaded with import() when the channel starts,
// so a browser bundle that includes this file never pulls them in. The
// specifier is built, not a string literal, so a browser bundler neither
// resolves nor externalizes it and prints no warning.

const { VERSION } = require('./index.cjs');

const PROTOCOL = 1;
const MAX_LINE_BYTES = 65536;
const CONNECT_ATTEMPTS = 40;
const CONNECT_INTERVAL_MS = 250;
const CAPABILITIES = Object.freeze(['pause', 'resume', 'time_scale', 'advance', 'state']);

const LIMITS = Object.freeze({
  timeoutDefault: 30000,
  timeoutMin: 1000,
  timeoutMax: 300000,
  advanceMin: 1,
  advanceMax: 10000,
  guardExtra: 5000,
});

/** A Node built-in at run time: in Node exactly the built-in `node:<name>`. */
function importNodeBuiltin(name) {
  const specifier = 'node:' + name;
  return import(/* @vite-ignore */ /* webpackIgnore: true */ specifier);
}

const CONTROL_RE = /^tcp:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/([0-9a-f]{64})$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const FRAME_MS = 16;

/**
 * Parses RAVENSIGHT_PLAYTEST_CONTROL. Only exactly
 * tcp://127.0.0.1:<port>/<64 lower case hex> is valid (JavaScript's `$`
 * without the m flag matches only at the very end, so a trailing newline is
 * invalid).
 * @returns {{port: number, nonce: string}|null}
 */
function parseControlString(value) {
  if (typeof value !== 'string') return null;
  const match = CONTROL_RE.exec(value);
  if (!match) return null;
  const port = Number(match[1]);
  if (port < 1 || port > 65535) return null;
  return { port, nonce: match[2] };
}

/** A nonce, a challenge and a proof are all exactly 64 lower case hex characters. */
function isHex64(value) {
  return typeof value === 'string' && HEX64_RE.test(value);
}

/** Constant time comparison, after the shape check, of two hex strings of equal length. */
function sameHex(a, b) {
  if (!isHex64(a) || !isHex64(b)) return false;
  let diff = 0;
  for (let i = 0; i < 64; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// SHA-256 and HMAC-SHA256 in plain script, so the proof is synchronous and
// this file needs no import. Same algorithm as src/index.js.
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256(bytes) {
  const length = bytes.length;
  const padded = new Uint8Array(((length + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[length] = 0x80;
  const bits = length * 8;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bits / 0x100000000));
  view.setUint32(padded.length - 4, bits >>> 0);
  const h = Uint32Array.from([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) outView.setUint32(i * 4, h[i]);
  return out;
}

function hexBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function toHex(bytes) {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

/**
 * proof(label, challenge): HMAC-SHA256 keyed with the nonce's 32 bytes over
 * the UTF-8 bytes of `label|challenge`, as 64 lower case hex characters.
 */
function handshakeProof(nonceHex, label, challenge) {
  const key = hexBytes(nonceHex);
  const inner = new Uint8Array(64);
  const outer = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    inner[i] = (key[i] || 0) ^ 0x36;
    outer[i] = (key[i] || 0) ^ 0x5c;
  }
  const msg = new TextEncoder().encode(label + '|' + challenge);
  const first = new Uint8Array(64 + msg.length);
  first.set(inner);
  first.set(msg, 64);
  const second = new Uint8Array(96);
  second.set(outer);
  second.set(sha256(first), 64);
  return toHex(sha256(second));
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v) => typeof v === 'number' && Number.isInteger(v);

/**
 * Step 3 of the handshake: the game's check of the runner's answer to its
 * hello. Returns the game_proof to send, or null to close and resume.
 */
function verifyRunnerAnswer(message, { nonce, gameChallenge }) {
  if (!isObj(message) || message.jsonrpc !== '2.0' || message.id !== 0 || 'method' in message) return null;
  const r = message.result;
  if (!isObj(r) || r.protocol !== PROTOCOL) return null;
  if (!sameHex(r.runner_proof, handshakeProof(nonce, 'runner', gameChallenge))) return null;
  if (!isHex64(r.runner_challenge) || r.runner_challenge === gameChallenge) return null;
  return handshakeProof(nonce, 'game', r.runner_challenge);
}

/**
 * 'desktop' for Node or an Electron main process on Windows, macOS or Linux;
 * 'web' for a page; 'other' for anything else.
 */
function detectPlatform() {
  const proc = typeof process !== 'undefined' ? process : null;
  const node = proc && proc.versions && proc.versions.node;
  const page = typeof window !== 'undefined' && typeof document !== 'undefined';
  if (!node) return page ? 'web' : 'other';
  if (page && !proc.versions.electron) return 'web';
  return ['win32', 'darwin', 'linux'].includes(proc.platform) ? 'desktop' : 'other';
}

/** Whether the channel may start (contract section 1). */
function shouldActivate(env, { platform = detectPlatform(), switchedOff = false } = {}) {
  if (switchedOff || platform !== 'desktop' || !env) return false;
  if (!env.RAVENSIGHT_PLAYTEST_TOKEN || !env.RAVENSIGHT_PLAYTEST_RUN_ID) return false;
  return parseControlString(env.RAVENSIGHT_PLAYTEST_CONTROL) !== null;
}

/**
 * What the hello says about the hook (contract section 3, vectors
 * hello_modes). JavaScript has no engine clock, so the SDK pauses nothing
 * itself: with a handler the game applies the scale ('callback'); without one
 * nothing would stop ('none', 'unknown', no capabilities), whatever the game
 * declared about unscaled time.
 * @returns {{pause_mode: string, unscaled_time: string, capabilities: string[]}}
 */
function helloMode(hooked, unscaledTimeStops = false) {
  if (!hooked) return { pause_mode: 'none', unscaled_time: 'unknown', capabilities: [] };
  return {
    pause_mode: 'callback',
    unscaled_time: unscaledTimeStops ? 'stops' : 'keeps_running',
    capabilities: CAPABILITIES.slice(),
  };
}

/**
 * The 3D view's limits (contract section 9, vectors view3d.limits).
 */
const VIEW3D_LIMITS = Object.freeze({
  maxBytes: 4096,
  maxNameChars: 64,
  maxAbs: 1000000,
  minDirectionLength: 0.000001,
  decimals: 3,
});

/**
 * The hello's capabilities with the 3D view (contract section 9, vectors
 * view3d.hello): "view3d" after "state" only when the game can answer it and
 * the hook can pause. A pause_mode "none" hello lists nothing.
 */
function helloCapabilities(mode, { view3d = false, frame = false } = {}) {
  if (!mode) return [];
  if (mode.pause_mode === 'none') return mode.capabilities.slice();
  const out = mode.capabilities.slice();
  if (view3d) out.push('view3d');
  // Game frames (section 11, vectors frame.hello): always last.
  if (frame) out.push('frame');
  return out;
}

/**
 * Game frames' limits (contract section 11, vectors frame.limits): the chunk
 * size, the largest PNG, the largest side and the capture guard in real ms.
 */
const FRAME_LIMITS = Object.freeze({
  chunkBytes: 36864,
  maxBytes: 16777216,
  maxSide: 16384,
  captureGuardMs: 2000,
});

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Standard base64 (RFC 4648, `+` and `/`, padded) of bytes[start..end), in
 * plain script so the hook needs no Buffer (vectors frame.base64).
 */
function base64Encode(bytes, start = 0, end = bytes.length) {
  const parts = [];
  let line = '';
  let i = start;
  for (; i + 2 < end; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    line += BASE64[(n >> 18) & 63] + BASE64[(n >> 12) & 63] + BASE64[(n >> 6) & 63] + BASE64[n & 63];
    if (line.length >= 8192) { parts.push(line); line = ''; }
  }
  const left = end - i;
  if (left === 1) {
    const n = bytes[i] << 16;
    line += BASE64[(n >> 18) & 63] + BASE64[(n >> 12) & 63] + '==';
  } else if (left === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    line += BASE64[(n >> 18) & 63] + BASE64[(n >> 12) & 63] + BASE64[(n >> 6) & 63] + '=';
  }
  parts.push(line);
  return parts.join('');
}

/**
 * The frame the SDK may keep from what a provider gave (contract section
 * 11): `{ width, height, png }` with integer sides of 1 to 16,384 and `png`
 * a Uint8Array (a Node Buffer is one) or an ArrayBuffer of 1 to 16,777,216
 * bytes. The bytes are copied, so the game may reuse its buffer. Anything
 * else is null (no frame).
 */
function frameFromProvider(raw) {
  if (!isObj(raw)) return null;
  const { width, height } = raw;
  const sideOk = (n) => isInt(n) && n >= 1 && n <= FRAME_LIMITS.maxSide;
  if (!sideOk(width) || !sideOk(height)) return null;
  let png = raw.png;
  if (png instanceof ArrayBuffer) png = new Uint8Array(png);
  if (!(png instanceof Uint8Array)) return null;
  if (png.length < 1 || png.length > FRAME_LIMITS.maxBytes) return null;
  return { width, height, png: new Uint8Array(png) };
}

const isThenable = (v) => v !== null && (typeof v === 'object' || typeof v === 'function') && typeof v.then === 'function';

// Vectors spell NaN and the infinities as strings inside a view.
const numberOf = (value) => (value === 'NaN' ? NaN : value === 'Infinity' ? Infinity : value === '-Infinity' ? -Infinity : value);
/** Rounded to 3 decimals, half away from zero, never -0. */
const round3 = (value) => (Math.sign(value) * Math.round(Math.abs(value) * 1000)) / 1000 || 0;
const utf8Bytes = (text) => new TextEncoder().encode(text).length;

/**
 * What the SDK sends for the view the game gave (contract section 9, "What
 * an SDK sends"; vectors view3d.encode). `raw` has the wire's keys (camera,
 * player, world, game_paused) with any numbers and names. Returns the view
 * to send, or null when there is none to send: no camera, a number that is
 * not finite or above 1,000,000 in size, a vector that is not 3 numbers, a
 * zero direction, or more than 4,096 bytes as JSON.
 */
function encodeView3d(raw) {
  if (!isObj(raw) || !isObj(raw.camera)) return null;
  let bad = false;
  const vec = (value) => {
    if (!Array.isArray(value) || value.length !== 3) { bad = true; return [0, 0, 0]; }
    const v = value.map(numberOf);
    if (v.some((n) => typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n) > VIEW3D_LIMITS.maxAbs)) bad = true;
    return v;
  };
  const unit = (value) => {
    const v = vec(value);
    const length = Math.hypot(v[0], v[1], v[2]);
    if (bad || !(length >= VIEW3D_LIMITS.minDirectionLength)) { bad = true; return [0, 0, 0]; }
    return v.map((n) => round3(n / length));
  };
  const name = (value) => {
    const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
    // eslint-disable-next-line no-control-regex
    return Array.from(text.replace(/[\u0000-\u001f\u007f]/g, '')).slice(0, VIEW3D_LIMITS.maxNameChars).join('');
  };
  const c = raw.camera;
  const camera = { position: vec(c.position).map(round3), forward: unit(c.forward), up: unit(c.up), obstructed: c.obstructed === true };
  if (camera.obstructed) {
    const by = name(c.obstructed_by);
    if (by) camera.obstructed_by = by;
  }
  const out = { camera };
  if (isObj(raw.player)) {
    const p = raw.player;
    out.player = {
      name: name(p.name) || 'player',
      position: vec(p.position).map(round3),
      velocity: vec(p.velocity).map(round3),
      grounded: p.grounded === true,
      against_wall: p.against_wall === true,
    };
  }
  if (isObj(raw.world)) {
    const min = vec(raw.world.min).map(round3);
    const max = vec(raw.world.max).map(round3);
    if (min.every((n, i) => n <= max[i])) out.world = { min, max };
  }
  out.game_paused = raw.game_paused === true;
  if (bad) return null;
  if (utf8Bytes(JSON.stringify(out)) > VIEW3D_LIMITS.maxBytes) return null;
  return out;
}

/**
 * The 3D view on a web page (contract section 10, vectors web). A browser
 * game has no socket, so during a playtest the SDK publishes its view as a
 * page global the runner reads: `window.__ravensightView3d`, a function of
 * no arguments answering the encoded view or null. It is published only on
 * a page the runner marked as a playtest (`window.__RAVENSIGHT_PLAYTEST__`
 * is an object), only once the game registers a view provider, and it is
 * never sent anywhere.
 */
const WEB_VIEW3D_GLOBAL = '__ravensightView3d';
const WEB_PLAYTEST_MARKER = '__RAVENSIGHT_PLAYTEST__';

/** Whether the page is a playtest: the runner's marker is an object. Never throws. */
function pageIsPlaytest(win) {
  try {
    const marker = win ? win[WEB_PLAYTEST_MARKER] : undefined;
    return marker !== null && typeof marker === 'object';
  } catch (_err) {
    return false;
  }
}

/**
 * Publishes the page global on `win` when it is a marked playtest page and
 * `getProvider()` gives a provider; the global asks `getProvider()` on every
 * read, so a provider set or cleared later is what answers. Returns whether
 * the global is published. A page that is not a playtest gets nothing.
 */
function publishWebView3d(win, getProvider) {
  if (!win || typeof getProvider !== 'function' || typeof getProvider() !== 'function' || !pageIsPlaytest(win)) return false;
  const answer = () => {
    const provider = getProvider();
    if (typeof provider !== 'function') return null;
    let raw;
    try { raw = provider(); } catch (_err) { return null; }
    try { return encodeView3d(raw); } catch (_err) { return null; }
  };
  try {
    Object.defineProperty(win, WEB_VIEW3D_GLOBAL, { value: answer, configurable: true, writable: false, enumerable: false });
    return true;
  } catch (_err) {
    return false;
  }
}

/**
 * The engine neutral state machine. `apply(scale)` gets the scale the game
 * should run at (0 paused) whenever it changes and returns false (or throws)
 * to refuse it; a refused request answers -32000 and changes nothing. The
 * watchdog and a lost runner are the exception: they ask once and resume
 * whatever the handler answers (contract section 4, rules 1 and 2).
 *
 * `view`, when given, is the game's 3D view provider (contract section 9):
 * a `state` request with `view3d: true` adds its encoded answer, or null
 * when it returns nothing, throws or cannot be sent. `setView(fn)` changes it.
 *
 * `frame`, when given, is the game's frame provider (contract section 11):
 * it returns `{ width, height, png }` or null, at once or as a promise. A
 * capture is deferred like `advance` until the frame arrives or 2,000 ms of
 * real time pass. Without one, `frame` is an unknown method. `setFrame(fn)`
 * changes it.
 */
function createTimeCore({ initialScale = 1, apply = null, view = null, frame = null } = {}) {
  let viewProvider = typeof view === 'function' ? view : null;
  let frameProvider = typeof frame === 'function' ? frame : null;
  let capture = null;
  let current = null;
  let frameId = 0;
  let paused = false;
  let scale = initialScale;
  let clock = 0;
  let frames = 0;
  let realNow = 0;
  let watchdogAt = null;
  let timeoutMs = LIMITS.timeoutDefault;
  let advance = null;
  const out = [];
  const engineScale = () => (paused ? 0 : scale);
  const state = () => ({ paused, scale, clock_ms: clock, frame: frames });
  const error = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  const ok = (id) => ({ jsonrpc: '2.0', id, result: state() });
  const arm = (t) => { timeoutMs = t; watchdogAt = realNow + t; };
  const ask = (target) => {
    if (!apply || Math.abs(target - engineScale()) <= 1e-9) return true;
    try { return apply(target) === true; } catch (_err) { return false; }
  };
  const move = (nextPaused, nextScale) => {
    if (!ask(nextPaused ? 0 : nextScale)) return false;
    paused = nextPaused;
    scale = nextScale;
    return true;
  };
  // Unconditional resume: the handler is asked once and the pause ends even
  // if it refuses. Returns whether it refused.
  const forceRun = (nextScale) => {
    const refused = !ask(nextScale);
    paused = false;
    scale = nextScale;
    return refused;
  };
  const timeoutParam = (params, id) => {
    if (params.timeout_ms === undefined) return LIMITS.timeoutDefault;
    const t = params.timeout_ms;
    if (!isInt(t) || t < LIMITS.timeoutMin || t > LIMITS.timeoutMax) return error(id, -32602, 'timeout_ms out of range');
    return t;
  };
  // {id, offset, data} of the current frame from `offset` (width, height and bytes too for a capture).
  const frameChunk = (offset, withSize) => {
    const f = { id: frameId };
    if (withSize) Object.assign(f, { width: current.width, height: current.height, bytes: current.png.length });
    f.offset = offset;
    f.data = base64Encode(current.png, offset, Math.min(current.png.length, offset + FRAME_LIMITS.chunkBytes));
    return f;
  };
  // A capture's answer: a frame in limits becomes the current one, anything else is frame null and changes nothing.
  const captureAnswer = (id, raw) => {
    let image = null;
    try { image = frameFromProvider(raw); } catch (_err) { image = null; }
    const result = state();
    if (image) {
      current = image;
      frameId += 1;
      result.frame = frameChunk(0, true);
    } else {
      result.frame = null;
    }
    return { jsonrpc: '2.0', id, result };
  };
  function finishCapture(raw) {
    const done = capture;
    capture = null;
    done.slot.open = false;
    out.push(captureAnswer(done.id, raw));
  }
  function handleFrame(id, params) {
    const hasId = params.id !== undefined;
    const hasOffset = params.offset !== undefined;
    if (hasId || hasOffset) {
      const n = params.id;
      const k = params.offset;
      if (!hasId || !hasOffset || !isInt(n) || !isInt(k) || frameId === 0 || n !== frameId || k < 0 || k >= current.png.length) {
        return error(id, -32602, 'id must be the current frame and offset inside it');
      }
      if (paused && watchdogAt !== null) arm(timeoutMs);
      const result = state();
      result.frame = frameChunk(k, false);
      return { jsonrpc: '2.0', id, result };
    }
    if (paused && watchdogAt !== null) arm(timeoutMs);
    let raw;
    try { raw = frameProvider(); } catch (_err) { return captureAnswer(id, null); }
    if (!isThenable(raw)) return captureAnswer(id, raw);
    // Later: held like advance until the promise settles or the guard runs out (checked each frame).
    const slot = { open: true, delivered: false, image: null };
    const deliver = (value) => {
      if (!slot.open || slot.delivered) return;
      slot.delivered = true;
      slot.image = value;
    };
    try { raw.then(deliver, () => deliver(null)); } catch (_err) { return captureAnswer(id, null); }
    capture = { id, startReal: realNow, slot };
    return null;
  }
  function finishAdvance(cutShort) {
    const done = advance;
    advance = null;
    move(true, scale);
    arm(done.timeoutMs);
    const result = Object.assign(state(), { advanced_ms: clock - done.startClock });
    if (cutShort) result.cut_short = true;
    out.push({ jsonrpc: '2.0', id: done.id, result });
  }
  return {
    state,
    engineScale,
    /** Sets or clears (null) the 3D view provider. */
    setView(fn) { viewProvider = typeof fn === 'function' ? fn : null; },
    hasView: () => viewProvider !== null,
    /** Sets or clears (null) the frame provider; a capture already waiting still finishes. */
    setFrame(fn) { frameProvider = typeof fn === 'function' ? fn : null; },
    hasFrame: () => frameProvider !== null,
    /** The id of the frame kept for chunks, 0 before the first capture. */
    currentFrameId: () => frameId,
    busy: () => advance !== null || capture !== null,
    take: () => out.splice(0),
    /** Answers one request, or returns null when the answer is deferred (advance). */
    handle(request) {
      if (!isObj(request) || !isInt(request.id) || typeof request.method !== 'string') {
        return error(isObj(request) && request.id !== undefined ? request.id : null, -32600, 'invalid request');
      }
      const { id, method } = request;
      if (request.params !== undefined && !isObj(request.params)) return error(id, -32602, 'params must be an object');
      const params = request.params || {};
      switch (method) {
        case 'pause': {
          const t = timeoutParam(params, id);
          if (typeof t !== 'number') return t;
          if (!move(true, scale)) return error(id, -32000, 'the game refused to pause');
          arm(t);
          return ok(id);
        }
        case 'resume':
          if (!move(false, scale)) return error(id, -32000, 'the game refused to resume');
          watchdogAt = null;
          return ok(id);
        case 'time_scale': {
          const s = params.scale;
          if (typeof s !== 'number' || !Number.isFinite(s) || s <= 0 || s > 1) return error(id, -32602, 'scale must be above 0 and at most 1');
          if (!move(paused, s)) return error(id, -32000, 'the game refused the scale');
          return ok(id);
        }
        case 'advance': {
          const ms = params.ms;
          if (!isInt(ms) || ms < LIMITS.advanceMin || ms > LIMITS.advanceMax) return error(id, -32602, 'ms out of range');
          const t = timeoutParam(params, id);
          if (typeof t !== 'number') return t;
          if (!move(false, scale)) return error(id, -32000, 'the game refused to run');
          watchdogAt = null;
          advance = { id, ms, timeoutMs: t, startClock: clock, startReal: realNow, guard: ms / scale + LIMITS.guardExtra };
          return null;
        }
        case 'state': {
          if (params.view3d !== undefined && typeof params.view3d !== 'boolean') return error(id, -32602, 'view3d must be true or false');
          if (paused && watchdogAt !== null) arm(timeoutMs);
          const result = state();
          // The 3D view (section 9): only from a game with a view provider; a provider that fails answers null.
          if (params.view3d === true && viewProvider) {
            let raw = null;
            try { raw = viewProvider(); } catch (_err) { raw = null; }
            let encoded = null;
            try { encoded = encodeView3d(raw); } catch (_err) { encoded = null; }
            result.view3d = encoded;
          }
          return { jsonrpc: '2.0', id, result };
        }
        case 'frame':
          // Game frames (section 11): only from a game with a frame provider.
          if (!frameProvider) return error(id, -32601, 'unknown method');
          return handleFrame(id, params);
        default:
          return error(id, -32601, 'unknown method');
      }
    },
    /** One frame: real milliseconds, and the game milliseconds run (worked out from the scale when absent). */
    frame(realMs, scaledMs) {
      realNow += realMs;
      frames += 1;
      clock += scaledMs !== undefined && scaledMs !== null ? scaledMs : (paused ? 0 : realMs * scale);
      if (advance) {
        if (clock - advance.startClock >= advance.ms) finishAdvance(false);
        else if (realNow - advance.startReal >= advance.guard) finishAdvance(true);
        return;
      }
      if (capture) {
        if (capture.slot.delivered) finishCapture(capture.slot.image);
        else if (realNow - capture.startReal >= FRAME_LIMITS.captureGuardMs) finishCapture(null);
      }
      if (paused && watchdogAt !== null && realNow >= watchdogAt) {
        const refused = forceRun(scale);
        watchdogAt = null;
        out.push({ jsonrpc: '2.0', method: 'auto_resumed', params: { reason: 'timeout', clock_ms: clock, handler_refused: refused } });
      }
    },
    /** The runner is gone: the game's own clock comes back. */
    disconnect() {
      advance = null;
      if (capture) { capture.slot.open = false; capture = null; }
      watchdogAt = null;
      forceRun(initialScale);
    },
  };
}

/**
 * The game's end of the channel over a socket-like object. `connect()` must
 * return an object with `write(text)`, `destroy()`, `on('connect'|'data'|
 * 'error'|'close', fn)`. Tests pass a fake; startPlaytestControl passes
 * node:net. Never throws into the game: anything wrong closes the channel and
 * gives the game its clock back.
 */
function createChannel({ nonce, core, hello, connect, gameChallenge, schedule = defaultSchedule }) {
  const challenge = gameChallenge;
  const queue = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let socket = null;
  let attempts = 0;
  let pending = new Uint8Array(0);
  let authenticated = false;
  let closed = false;
  let connected = false;

  function send(message) {
    if (!socket || closed) return;
    try {
      socket.write(JSON.stringify(message) + '\n');
    } catch (_err) {
      close();
    }
  }

  function drain() {
    if (closed) return;
    for (const message of core.take()) send(message);
    while (authenticated && !closed && !core.busy() && queue.length) {
      const answer = core.handle(queue.shift());
      if (answer) send(answer);
    }
  }

  function onLine(bytes) {
    let message;
    try {
      message = JSON.parse(decoder.decode(bytes));
    } catch (_err) {
      close();
      return;
    }
    if (!isObj(message)) { close(); return; }
    if (!authenticated) {
      // Step 3: the runner proves it holds the nonce before anything is obeyed.
      const gameProof = verifyRunnerAnswer(message, { nonce, gameChallenge: challenge });
      if (!gameProof) { close(); return; }
      send({ jsonrpc: '2.0', method: 'hello_proof', params: { game_proof: gameProof } });
      if (!closed) authenticated = true;
      return;
    }
    queue.push(message);
  }

  function onData(chunk) {
    if (closed) return;
    const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk);
    const joined = new Uint8Array(pending.length + bytes.length);
    joined.set(pending);
    joined.set(bytes, pending.length);
    let start = 0;
    for (;;) {
      const end = joined.indexOf(10, start);
      if (end === -1) break;
      if (end - start > MAX_LINE_BYTES) { close(); return; }
      onLine(joined.subarray(start, end));
      if (closed) return;
      start = end + 1;
    }
    pending = joined.slice(start);
    if (pending.length > MAX_LINE_BYTES) { close(); return; }
    drain();
  }

  function attempt() {
    if (closed) return;
    if (attempts >= CONNECT_ATTEMPTS) { close(); return; }
    attempts += 1;
    let s;
    try {
      s = connect();
    } catch (_err) {
      schedule(attempt, CONNECT_INTERVAL_MS);
      return;
    }
    socket = s;
    s.on('connect', () => {
      if (closed || socket !== s) return;
      connected = true;
      send(hello(challenge));
    });
    s.on('data', (chunk) => { if (socket === s) onData(chunk); });
    s.on('error', () => {});
    s.on('close', () => {
      if (socket !== s || closed) return;
      if (connected) { close(); return; }
      // Not connected yet: the runner may still be starting.
      socket = null;
      schedule(attempt, CONNECT_INTERVAL_MS);
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    queue.length = 0;
    core.disconnect();
    if (socket) {
      try { socket.destroy(); } catch (_err) { /* already gone */ }
    }
    socket = null;
  }

  return {
    start: attempt,
    /** One frame of the game. */
    tick(realMs, scaledMs) {
      if (closed) return;
      core.frame(realMs, scaledMs);
      drain();
    },
    close,
    get authenticated() { return authenticated; },
    get closed() { return closed; },
    get attempts() { return attempts; },
  };
}

function defaultSchedule(fn, ms) {
  const timer = setTimeout(fn, ms);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return timer;
}

// The process wide channel. There is one game clock per process.
let handler = null;
let unscaledStops = false;
let viewProvider = null;
let frameProvider = null;
let core = null;
let channel = null;
let frameTimer = null;
let lastFrameAt = 0;
let manualFrames = false;

/**
 * The scale the game should run its own clock at this frame: 0 while a
 * playtest has paused it, a value below 1 while it is slowed, 1 otherwise
 * (and always 1 outside a playtest).
 */
function playtestTimeScale() {
  return core ? core.engineScale() : 1;
}

/**
 * Registers the game's time handler: called with the scale the game should
 * run at (0 paused), it applies it and returns true, or returns false to
 * refuse. Register it before startPlaytestControl() so the hello advertises
 * the hook. `unscaledTimeStops` says nothing in the game runs on real time
 * while paused.
 */
function setPlaytestTimeHandler(fn, unscaledTimeStops = false) {
  handler = typeof fn === 'function' ? fn : null;
  unscaledStops = Boolean(unscaledTimeStops);
}

/**
 * Registers the game's 3D view provider (contract section 9), or clears it
 * with null. Opt-in: without one the runner reads no 3D view. Register it
 * before startPlaytestControl() so the hello offers the view; the hello
 * offers it only when a time handler is registered too.
 *
 * The provider returns the view the player sees right now, in metres with Y
 * up, as a plain object with the wire's keys:
 *   { camera: { position: [x, y, z], forward: [x, y, z], up: [x, y, z],
 *               obstructed: boolean, obstructed_by?: string },
 *     player?: { name: string, position: [x, y, z], velocity: [x, y, z],
 *                grounded: boolean, against_wall: boolean },
 *     world?: { min: [x, y, z], max: [x, y, z] },
 *     game_paused: boolean }
 * or null when there is no 3D view right now. The SDK checks, rounds and
 * caps it before it is sent; a provider that throws answers no view. It is
 * called only when the local runner that launched the game asks, and the
 * view never goes to Ravensight.
 *
 * In a browser, on a page the playtest runner marked, the view is also
 * published as `window.__ravensightView3d` for the runner to read (section
 * 10); a player's page is never marked and gets nothing.
 */
function setPlaytestViewProvider(fn) {
  viewProvider = typeof fn === 'function' ? fn : null;
  if (core) core.setView(viewProvider);
  // In a browser, a marked playtest page also gets the view as a page global (section 10).
  if (viewProvider && typeof window !== 'undefined' && window) publishWebView3d(window, () => viewProvider);
}

/**
 * Registers the game's frame provider (contract section 11), or clears it
 * with null. Opt-in: with one, the playtest runner sees the game through the
 * PNGs the game takes itself, so it needs no permission to capture the
 * screen. Register it before startPlaytestControl() so the hello offers
 * frames; the hello offers them only when a time handler is registered too.
 *
 * The provider takes the whole drawable area of the game's window, at its
 * pixel size, and returns `{ width, height, png }` (the PNG's own size and
 * its bytes as a Uint8Array, a Buffer or an ArrayBuffer), or null when it
 * has no frame. It may return a promise for that. In Electron:
 *
 *   setPlaytestFrameProvider(async () => {
 *     const png = (await win.webContents.capturePage()).toPNG();
 *     return { width: png.readUInt32BE(16), height: png.readUInt32BE(20), png };
 *   });
 *
 * The SDK sends no frame when the provider gives nothing, throws or rejects,
 * gives a side outside 1 to 16,384 or more than 16,777,216 bytes, or has not
 * answered within 2,000 ms of real time. It is called only when the local
 * runner that launched the game asks, and frames never go to Ravensight.
 */
function setPlaytestFrameProvider(fn) {
  frameProvider = typeof fn === 'function' ? fn : null;
  if (core) core.setFrame(frameProvider);
}

/**
 * Starts the channel when, and only when, the playtest runner launched this
 * game (contract section 1). Returns true when it started. Safe to call in a
 * browser or a player's build: it does nothing there.
 *
 * Options: `playtestControl: false` switches it off; `env` and `platform`
 * override process.env and the detected platform (tests);
 * `engine` names the game's runtime in the hello.
 */
async function startPlaytestControl(options = {}) {
  if (channel) return false;
  const env = options.env || (typeof process !== 'undefined' && process.env) || null;
  const platform = options.platform || detectPlatform();
  if (!shouldActivate(env, { platform, switchedOff: options.playtestControl === false })) return false;
  const parsed = parseControlString(env.RAVENSIGHT_PLAYTEST_CONTROL);
  let net;
  let nodeCrypto;
  try {
    [net, nodeCrypto] = await Promise.all([importNodeBuiltin('net'), importNodeBuiltin('crypto')]);
  } catch (_err) {
    return false;
  }
  if (channel) return false;
  const runId = String(env.RAVENSIGHT_PLAYTEST_RUN_ID);
  core = createTimeCore({ initialScale: 1, apply: (scale) => (handler ? handler(scale) === true : true), view: viewProvider, frame: frameProvider });
  const hello = (gameChallenge) => {
    const mode = helloMode(Boolean(handler), unscaledStops);
    const state = core.state();
    return {
      jsonrpc: '2.0',
      id: 0,
      method: 'hello',
      params: {
        protocol: PROTOCOL,
        game_challenge: gameChallenge,
        run_id: runId,
        sdk: 'js',
        sdk_version: typeof options.sdkVersion === 'string' ? options.sdkVersion : VERSION,
        engine: typeof options.engine === 'string' ? options.engine.slice(0, 64) : nodeEngine(),
        capabilities: helloCapabilities(mode, { view3d: viewProvider !== null, frame: frameProvider !== null }),
        pause_mode: mode.pause_mode,
        unscaled_time: mode.unscaled_time,
        clock_ms: state.clock_ms,
        frame: state.frame,
      },
    };
  };
  channel = createChannel({
    nonce: parsed.nonce,
    core,
    hello,
    gameChallenge: nodeCrypto.randomBytes(32).toString('hex'),
    connect: () => {
      const s = net.connect({ host: '127.0.0.1', port: parsed.port });
      s.setNoDelay(true);
      // Never keep a finished game alive.
      s.unref();
      return s;
    },
  });
  channel.start();
  lastFrameAt = nowMs();
  frameTimer = setInterval(() => {
    if (manualFrames || !channel) return;
    const now = nowMs();
    const real = now - lastFrameAt;
    lastFrameAt = now;
    channel.tick(real);
    if (channel.closed) stopFrameTimer();
  }, FRAME_MS);
  if (typeof frameTimer.unref === 'function') frameTimer.unref();
  return true;
}

/**
 * Optional: a game with its own loop reports each frame (real milliseconds,
 * and the game milliseconds it ran, worked out from the scale when left out).
 * The first call stops the SDK's own timer.
 */
function playtestFrame(realMs, scaledMs) {
  if (!channel || typeof realMs !== 'number' || !(realMs >= 0)) return;
  if (!manualFrames) { manualFrames = true; stopFrameTimer(); }
  channel.tick(realMs, typeof scaledMs === 'number' ? scaledMs : undefined);
}

/** Closes the channel (the game's clock comes back). It never reopens in this process. */
function stopPlaytestControl() {
  if (channel) channel.close();
  stopFrameTimer();
}

/** The channel's state, for diagnostics. Never holds the nonce. */
function playtestControlStatus() {
  return {
    active: Boolean(channel && !channel.closed),
    authenticated: Boolean(channel && channel.authenticated),
    hooked: Boolean(handler),
    view3d: viewProvider !== null,
    frames: frameProvider !== null,
    scale: playtestTimeScale(),
  };
}

function stopFrameTimer() {
  if (frameTimer) clearInterval(frameTimer);
  frameTimer = null;
}

function nowMs() {
  return typeof performance !== 'undefined' && performance && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function nodeEngine() {
  const v = typeof process !== 'undefined' && process.versions ? process.versions : {};
  return v.electron ? 'Electron' : 'Node';
}

// --- CommonJS exports (generated by scripts/build-cjs.mjs) ---
module.exports.PROTOCOL = PROTOCOL;
module.exports.MAX_LINE_BYTES = MAX_LINE_BYTES;
module.exports.CONNECT_ATTEMPTS = CONNECT_ATTEMPTS;
module.exports.CONNECT_INTERVAL_MS = CONNECT_INTERVAL_MS;
module.exports.CAPABILITIES = CAPABILITIES;
module.exports.parseControlString = parseControlString;
module.exports.isHex64 = isHex64;
module.exports.sameHex = sameHex;
module.exports.handshakeProof = handshakeProof;
module.exports.verifyRunnerAnswer = verifyRunnerAnswer;
module.exports.detectPlatform = detectPlatform;
module.exports.shouldActivate = shouldActivate;
module.exports.helloMode = helloMode;
module.exports.VIEW3D_LIMITS = VIEW3D_LIMITS;
module.exports.helloCapabilities = helloCapabilities;
module.exports.FRAME_LIMITS = FRAME_LIMITS;
module.exports.base64Encode = base64Encode;
module.exports.frameFromProvider = frameFromProvider;
module.exports.encodeView3d = encodeView3d;
module.exports.WEB_VIEW3D_GLOBAL = WEB_VIEW3D_GLOBAL;
module.exports.WEB_PLAYTEST_MARKER = WEB_PLAYTEST_MARKER;
module.exports.pageIsPlaytest = pageIsPlaytest;
module.exports.publishWebView3d = publishWebView3d;
module.exports.createTimeCore = createTimeCore;
module.exports.createChannel = createChannel;
module.exports.playtestTimeScale = playtestTimeScale;
module.exports.setPlaytestTimeHandler = setPlaytestTimeHandler;
module.exports.setPlaytestViewProvider = setPlaytestViewProvider;
module.exports.setPlaytestFrameProvider = setPlaytestFrameProvider;
module.exports.startPlaytestControl = startPlaytestControl;
module.exports.playtestFrame = playtestFrame;
module.exports.stopPlaytestControl = stopPlaytestControl;
module.exports.playtestControlStatus = playtestControlStatus;
