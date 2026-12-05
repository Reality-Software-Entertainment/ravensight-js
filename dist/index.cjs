/**
 * Ravensight JavaScript SDK
 *
 * Zero dependency client for the hosted Ravensight analytics API.
 * Works in browsers and in Node 18+ (built in global fetch).
 *
 * Docs: https://ravensight.io/docs/
 */

const VERSION = '0.16.0';

const DEFAULT_API_URL = 'https://api.ravensight.io/api/v1';

/** Server hard limit on POST /track/batch. */
const MAX_BATCH_SIZE = 50;

/** Feedback categories the API accepts. Anything else is rejected locally. */
const FEEDBACK_CATEGORIES = Object.freeze(['bug', 'suggestion', 'complaint', 'praise', 'playtest', 'other']);

/**
 * Values the reserved `rs_kind` property accepts: what an event means for the
 * level funnel. Property keys starting with `rs_` are reserved for Ravensight.
 */
const RS_KINDS = Object.freeze([
  'level_start', 'level_complete', 'death', 'none',
  'purchase', 'resource', 'progression', 'error', 'health', 'ad', 'attribution', 'position',
]);

/** The sampling intervals, in seconds, a game's settings may give. Anything else is off. */
const POSITION_SAMPLE_SECONDS = Object.freeze([2, 5, 10, 30, 60]);
/** The most position samples one session sends. */
const MAX_POSITION_SAMPLES = 3600;

/** The reserved keys Ravensight reads. Any other `rs_` key is a typo or a clash. */
// `rs_invalid` is deliberately absent: only the server writes it.
const KNOWN_RS_KEYS = Object.freeze([
  'rs_kind', 'rs_doctor', 'rs_event_id', 'rs_x', 'rs_y',
  'rs_status', 'rs_p1', 'rs_p2', 'rs_p3', 'rs_score',
  'rs_amount', 'rs_currency', 'rs_item_type', 'rs_item_id', 'rs_cart', 'rs_transaction_id',
  'rs_flow', 'rs_resource',
  'rs_severity', 'rs_message', 'rs_stack', 'rs_source', 'rs_error_type', 'rs_trail',
  'rs_fps_median', 'rs_fps_p10', 'rs_memory_mb', 'rs_boot_ms',
  'rs_ad_network', 'rs_ad_format', 'rs_ad_placement', 'rs_ad_result', 'rs_revenue_micros',
  'rs_attr_source', 'rs_attr_network', 'rs_campaign', 'rs_adset', 'rs_creative', 'rs_touch_time',
]);

const MAX_MESSAGE_CHARS = 200;
const MAX_STACK_CHARS = 2000;
const MAX_TRAIL_CHARS = 1500;
const MAX_FPS_SAMPLES = 600;
const SAMPLE_INTERVAL_MS = 1000;

const cutText = (value, max) =>
  typeof value === 'string' && value.length > max ? Array.from(value).slice(0, max).join('') : value;

// --- Delivery contract (docs/sdk/DELIVERY_CONTRACT.md) ----------------------

/** Most events the persisted queue keeps, across every group. */
const MAX_PERSISTED_EVENTS = 500;
/** Events older than this are dropped when the queue is loaded: the server refuses anything past 90 days. */
const MAX_QUEUE_AGE_MS = 89 * 86400 * 1000;
const QUEUE_FORMAT_VERSION = 2;
/** A body this large or larger (before compression) is sent gzip compressed. */
const GZIP_MIN_BYTES = 1024;
/**
 * An unload send (keepalive or beacon) gets no answer the page can act on.
 * Its events stay in the persisted queue marked unconfirmed, and the next
 * launch resends them while the server's 24 hour duplicate window still
 * recognises them; past this age they are presumed delivered and dropped.
 */
const UNCONFIRMED_RESEND_MS = 23 * 3600 * 1000;
const QUEUE_KEY_PREFIX = 'ravensight_queue_';
const ATTRIBUTION_SENT_KEY = 'ravensight_attribution_sent';

/** 64-bit FNV-1a of the UTF-8 bytes of `text`, as 16 lowercase hex characters. Only names a queue; not a secret. */
function queueKeyHash(text) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of utf8Bytes(String(text))) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

/** The UTF-8 bytes of a string, without TextEncoder where it is missing. */
function utf8Bytes(text) {
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(text);
  const out = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  }
  return Uint8Array.from(out);
}

const SHA256_K = Uint32Array.from([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * SHA-256 of a byte array. Synchronous on purpose: a page that is going away
 * must sign its last beacon in the same tick, and Web Crypto is async only.
 */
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
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_K[i] + w[i]) >>> 0;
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

/** HMAC-SHA256 keyed with the UTF-8 bytes of `secret` over the UTF-8 bytes of `message`, as 64 lowercase hex. */
function hmacSha256Hex(secret, message) {
  let key = utf8Bytes(String(secret));
  if (key.length > 64) key = sha256(key);
  const inner = new Uint8Array(64);
  const outer = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    inner[i] = (key[i] || 0) ^ 0x36;
    outer[i] = (key[i] || 0) ^ 0x5c;
  }
  const msg = utf8Bytes(String(message));
  const first = new Uint8Array(64 + msg.length);
  first.set(inner);
  first.set(msg, 64);
  const innerHash = sha256(first);
  const second = new Uint8Array(96);
  second.set(outer);
  second.set(innerHash, 64);
  return Array.from(sha256(second), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Upload host check, version 1: Ravensight's own file host. */
const UPLOAD_ALLOWED_HOSTS = Object.freeze(['files.ravensight.io']);

/**
 * Lower-case hex SHA-256 of each storage host the API signs for today, kept
 * until our own files host is switched on; see the platform's files domain
 * plan. Listed by digest so this public source names no host.
 */
const UPLOAD_LEGACY_HOST_SHA256 = Object.freeze([
  '122a74a5f5c4b2117d5164b9ee95b65acdcf84a07cd7f61f9c7866e77dce5d3b',
  '06c38eaa529f42579c9f1c736ab9dedcb576ed537a927fc107ba49db7ba6e5b6',
  'd6659f726f4a58691c4004f477056bc8ea49bbc3a2e5215b7fea69cb0224a649',
]);

/**
 * Upload host check, version 1 (the shared contract every Ravensight client
 * implements). Pure and synchronous: it opens no connection. True only for an
 * address of 1 to 8192 printable ASCII characters with no `@`, `\` or `#`,
 * starting with exactly `https://`, whose host (up to the first `/` or the
 * end) is only letters, digits, `.` and `-`, and, lower-cased, is exactly one
 * of `allowedHosts` or has its SHA-256 in `legacyHostSha256`.
 */
function isAllowedUploadUrl(url, allowedHosts = UPLOAD_ALLOWED_HOSTS, legacyHostSha256 = UPLOAD_LEGACY_HOST_SHA256) {
  if (typeof url !== 'string' || url.length < 1 || url.length > 8192) return false;
  if (!/^[\x21-\x7e]+$/.test(url)) return false;
  if (/[@\\#]/.test(url)) return false;
  if (!url.startsWith('https://')) return false;
  const rest = url.slice(8);
  const slash = rest.indexOf('/');
  const host = slash < 0 ? rest : rest.slice(0, slash);
  if (!/^[A-Za-z0-9.-]+$/.test(host)) return false;
  const h = host.toLowerCase();
  if (allowedHosts.includes(h)) return true;
  const digest = Array.from(sha256(utf8Bytes(h)), (b) => b.toString(16).padStart(2, '0')).join('');
  return legacyHostSha256.includes(digest);
}

/**
 * The request signature for a signing session (contract section 7.3):
 * `v1=` and the lowercase hex HMAC-SHA256 of `"v1:" + timestamp + ":" + body`,
 * keyed with the secret as text. `body` is the exact text sent, before gzip.
 */
function signRequest(secret, timestamp, body) {
  return 'v1=' + hmacSha256Hex(secret, 'v1:' + timestamp + ':' + body);
}

/**
 * The signed body a beacon carries (section 7.4), for a send that cannot set
 * headers. `body` is the ordinary request body as JSON text.
 */
function signedBeaconBody(sessionToken, secret, timestamp, body) {
  return {
    sessionToken,
    signed: { v: 1, t: timestamp, body, sig: hmacSha256Hex(secret, 'v1:' + timestamp + ':' + body) },
  };
}

/** Typed error text caps the server exempts from the byte ceiling (section 6). */
const TYPED_TEXT_CAPS = Object.freeze({
  rs_message: MAX_MESSAGE_CHARS,
  rs_stack: MAX_STACK_CHARS,
  rs_trail: MAX_TRAIL_CHARS,
});

/**
 * One event's data size as the server measures it: the UTF-8 bytes of its
 * JSON, except that a typed error's `rs_message`, `rs_stack` and `rs_trail`,
 * within their 200, 2,000 and 1,500 character caps, count one byte a
 * character.
 */
function eventDataBytes(data) {
  const json = JSON.stringify(data == null ? {} : data);
  let bytes = utf8Length(json);
  if (data && typeof data === 'object' && data.rs_kind === 'error') {
    for (const key of Object.keys(TYPED_TEXT_CAPS)) {
      const value = data[key];
      if (typeof value === 'string' && value.length <= TYPED_TEXT_CAPS[key]) {
        bytes -= utf8Length(JSON.stringify(value)) - value.length;
      }
    }
  }
  return bytes;
}

// --- Ads and attribution (docs/sdk/ADS_ATTRIBUTION_CONTRACT.md) ------------

const AD_FORMATS = Object.freeze(['banner', 'interstitial', 'rewarded', 'native', 'app_open', 'other']);
const AD_RESULTS = Object.freeze(['shown', 'clicked', 'failed', 'rewarded']);

/**
 * Revenue text in major units as whole micros, a digit string, working on
 * the decimal digits so no float is ever multiplied: "0.0015" is "1500".
 * Past six decimals it rounds half up. Accepts an exponent ("1.5e-3").
 * Returns null for anything that is not a non-negative decimal number or
 * whose micros would not fit in 18 digits.
 */
function microsFromDecimalString(text) {
  if (typeof text !== 'string' && typeof text !== 'number') return null;
  const raw = String(text).trim();
  const match = /^\+?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(raw);
  if (!match || (match[1] === '' && (match[2] || '') === '')) return null;
  let intPart = match[1] || '';
  let frac = match[2] || '';
  const exp = match[3] ? parseInt(match[3], 10) : 0;
  if (!Number.isFinite(exp) || Math.abs(exp) > 400) return null;
  if (exp > 0) {
    const moved = frac.slice(0, exp).padEnd(exp, '0');
    intPart += moved;
    frac = frac.slice(exp);
  } else if (exp < 0) {
    const shift = -exp;
    const padded = intPart.padStart(shift, '0');
    frac = padded.slice(padded.length - shift) + frac;
    intPart = padded.slice(0, padded.length - shift);
  }
  const six = frac.slice(0, 6).padEnd(6, '0');
  const roundUp = frac.length > 6 && frac.charCodeAt(6) >= 53; // '5'
  let digits = ((intPart || '0') + six).replace(/^0+(?=\d)/, '');
  if (roundUp) {
    const chars = digits.split('');
    let i = chars.length - 1;
    while (i >= 0) {
      if (chars[i] === '9') {
        chars[i] = '0';
        i -= 1;
      } else {
        chars[i] = String.fromCharCode(chars[i].charCodeAt(0) + 1);
        break;
      }
    }
    digits = (i < 0 ? '1' : '') + chars.join('');
  }
  digits = digits.replace(/^0+(?=\d)/, '');
  return digits.length <= 18 ? digits : null;
}

/**
 * A mediation callback's revenue (a double in major units) as micros. The
 * double is written with its shortest round-trip text first, then rounded
 * on its digits: 0.0015 is "1500" and 1.23456789 is "1234568".
 */
function microsFromRevenue(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return microsFromDecimalString(String(value));
}

/** A mediation SDK's ad format name mapped onto rs_ad_format. */
function adFormatFrom(name) {
  const key = String(name == null ? '' : name).trim().toUpperCase();
  if (['BANNER', 'MREC', 'LEADER'].includes(key)) return 'banner';
  if (['INTER', 'INTERSTITIAL'].includes(key)) return 'interstitial';
  if (['REWARDED', 'REWARDED_VIDEO', 'REWARDED_INTER'].includes(key)) return 'rewarded';
  if (key === 'NATIVE') return 'native';
  if (key === 'APP_OPEN') return 'app_open';
  return 'other';
}

const textIn = (value, min, max) => typeof value === 'string' && value.length >= min && value.length <= max;

// --- Experiment exposure (docs/sdk/EXPOSURE_CONTRACT.md) -------------------

const EXPERIMENT_KEY = /^[a-z][a-z0-9_]{0,63}$/;
const VARIANT_NAME = /^[a-z][a-z0-9_-]{0,39}$/;

// --- Device fields -----------------------------------------------------------

const MAX_DEVICE_FIELD = 128;

/** A device field as the contract allows it: printable text, trimmed, at most 128 characters, or null. */
function deviceField(value) {
  if (value == null) return null;
  const text = cutText(String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim(), MAX_DEVICE_FIELD);
  return text ? text.trim() || null : null;
}

/**
 * What the platform tells without a prompt and without a hardware id:
 * the WebGL renderer in a browser where the debug extension answers, the
 * OS release in Node. The model is never probed on the web.
 */
function probeDevice() {
  const device = {};
  try {
    if (isBrowser() && typeof document.createElement === 'function') {
      const canvas = document.createElement('canvas');
      const gl = canvas && canvas.getContext ? canvas.getContext('webgl') || canvas.getContext('experimental-webgl') : null;
      const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
      const gpu = ext ? deviceField(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : null;
      if (gpu) device.gpu = gpu;
      const lose = gl && gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
    } else if (typeof process !== 'undefined' && process && typeof process.getBuiltinModule === 'function') {
      const os = process.getBuiltinModule('os');
      const release = os && deviceField(os.release());
      if (release) device.osVersion = release;
    }
  } catch (_err) {
    // Device fields are optional.
  }
  return device;
}

/** A Node built in module, synchronously, where the runtime offers one. */
function nodeBuiltin(name) {
  try {
    if (typeof process !== 'undefined' && process && typeof process.getBuiltinModule === 'function') {
      return process.getBuiltinModule(name);
    }
  } catch (_err) {
    // Not Node.
  }
  return null;
}

/**
 * The persisted queue's backing store: one storage entry per ingest key in
 * a browser (or the injected storage), one file per key in Node, written
 * atomically through a temporary file and a rename. Null when neither exists.
 */
function makeQueueStore(storage, injected, ingestKey, queueDir, modules) {
  const hash = queueKeyHash(ingestKey);
  if (injected || isBrowser()) {
    const key = QUEUE_KEY_PREFIX + hash;
    return {
      kind: 'storage',
      read: () => storage.getItem(key),
      write: (text) => storage.setItem(key, text),
      remove: () => {
        if (typeof storage.removeItem === 'function') storage.removeItem(key);
        else storage.setItem(key, '');
      },
    };
  }
  const fs = (modules && modules.fs) || nodeBuiltin('fs');
  const path = (modules && modules.path) || nodeBuiltin('path');
  const os = (modules && modules.os) || nodeBuiltin('os');
  if (!fs || !path) return null;
  let dir = queueDir;
  if (!dir) {
    if (!os) return null;
    dir = path.join(os.homedir(), '.ravensight');
  }
  const file = path.join(dir, 'queue-' + hash + '.json');
  return {
    kind: 'file',
    file,
    read: () => {
      try {
        return fs.readFileSync(file, 'utf8');
      } catch (_err) {
        return null;
      }
    },
    write: (text) => {
      fs.mkdirSync(dir, { recursive: true });
      const temp = file + '.' + process.pid + '.' + randomHex(4) + '.tmp';
      try {
        fs.writeFileSync(temp, text, 'utf8');
        fs.renameSync(temp, file);
      } catch (err) {
        // A failed write never leaves a temporary file behind.
        try {
          fs.unlinkSync(temp);
        } catch (_err) {
          // Never written.
        }
        throw err;
      }
    },
    remove: () => {
      try {
        fs.unlinkSync(file);
      } catch (_err) {
        // Already gone.
      }
    },
  };
}

/** gzip bytes, or null when no compressor is available. */
async function gzipText(text) {
  const bytes = utf8Bytes(text);
  try {
    if (typeof CompressionStream === 'function' && typeof Response === 'function' && typeof Blob === 'function') {
      const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }
    const zlib = nodeBuiltin('zlib');
    if (zlib) return new Uint8Array(zlib.gzipSync(bytes));
  } catch (_err) {
    // Fall back to a plain body.
  }
  return null;
}

/** The value at fraction `q` of an ascending list, interpolated between neighbours. */
function quantile(sorted, q) {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

const round2 = (n) => Math.round(n * 100) / 100;

const DEFAULT_QUEUE_CAP = 500;
const DEFAULT_RETRY_MS = 10000;
const MAX_BACKOFF_MS = 300000;
const DEFAULT_AUTO_FLUSH_MS = 15000;
const DEFAULT_DISPOSE_TIMEOUT_MS = 2000;
const DEFAULT_MAX_SESSIONS = 64;
const DEVICE_ID_KEY = 'ravensight_device_id';
/** Where the playtest runner leaves its token for the page. */
const PLAYTEST_STORAGE_KEY = 'ravensight.playtest';
const PLAYTEST_GLOBAL = '__RAVENSIGHT_PLAYTEST__';
/** Clock skew allowance so we refresh slightly before the server expires us. */
const EXPIRY_SKEW_MS = 5000;

/**
 * The largest event the API accepts, measured as the server measures it: the
 * UTF-8 bytes of the JSON of the event's data. Bigger events are dropped by
 * track() and never sent.
 */
const MAX_EVENT_BYTES = 8192;
const CAMPAIGN_LINK_PATTERN = /^[a-f0-9]{24}$/i;

/** A campaign link id in the lower case the server stamps, or null for anything else. */
function campaignLinkId(value) {
  return typeof value === 'string' && CAMPAIGN_LINK_PATTERN.test(value) ? value.toLowerCase() : null;
}

/** A campaign link id from a landing query string (`rs_link`), or null. */
function campaignLinkFrom(search) {
  if (!search) return null;
  try {
    return campaignLinkId(new URLSearchParams(search).get('rs_link'));
  } catch (_err) {
    return null;
  }
}

/** Written only with consent 'opt_in', once the player has said yes. */
const OPTIN_KEY = 'ravensight_optin';
/** identify(): { salt, accountHash } as JSON, never the account id. */
const IDENTITY_KEY = 'ravensight_identity';
const IDENTIFY_MAX_BYTES = 256;
const IDENTIFY_TIMEOUT_MS = 10000;
const HEX64 = /^[0-9a-f]{64}$/;

/**
 * The account id identify() hashes, exactly as given: text, or a whole
 * number as its decimal digits. Throws a TypeError whose `code` is the
 * contract's reason.
 */
function identifyAccountText(value) {
  let text;
  if (typeof value === 'string') text = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) text = String(value);
  else if (typeof value === 'bigint') text = value.toString(10);
  else throw identifyRefusal('not_text', 'must be text or a whole number');
  if (text === '') throw identifyRefusal('empty', 'must not be empty');
  if (utf8Length(text) > IDENTIFY_MAX_BYTES) {
    throw identifyRefusal('too_long', 'must be at most ' + IDENTIFY_MAX_BYTES + ' bytes of UTF-8');
  }
  if (text.includes('@')) throw identifyRefusal('looks_like_email', 'must not contain @ (pass an internal id, never an email)');
  return text;
}

function identifyRefusal(code, message) {
  const err = new TypeError('Ravensight: `accountId` ' + message);
  err.code = code;
  return err;
}
const CONSENT_MODES = Object.freeze(['opt_out', 'opt_in']);
const MAX_DISTRIBUTION_LENGTH = 40;

/**
 * Error thrown by the explicit request helpers (submitFeedback,
 * fetchSuggestions). Carries a stable `code` for programmatic handling.
 * Event tracking never throws: it queues and retries instead.
 */
class RavensightError extends Error {
  constructor(message, code = 'request_failed', status = 0) {
    super(message);
    this.name = 'RavensightError';
    this.code = code;
    this.status = status;
  }
}

/** Storage shim used when localStorage is unavailable (Node, private mode). */
class MemoryStorage {
  constructor() {
    this._map = new Map();
  }

  getItem(key) {
    return this._map.has(key) ? this._map.get(key) : null;
  }

  setItem(key, value) {
    this._map.set(key, String(value));
  }

  removeItem(key) {
    this._map.delete(key);
  }
}

/**
 * Accepts either "https://api.ravensight.io" or the full
 * "https://api.ravensight.io/api/v1" and always returns the versioned base
 * with no trailing slash.
 */
function normalizeApiUrl(url) {
  const raw = String(url == null || url === '' ? DEFAULT_API_URL : url).trim();
  const trimmed = raw.replace(/\/+$/, '');
  return /\/api\/v1$/.test(trimmed) ? trimmed : trimmed + '/api/v1';
}

/** Parses a delta seconds Retry-After header. Returns 0 when absent/invalid. */
function parseRetryAfterMs(value) {
  if (value == null) return 0;
  const seconds = Number(String(value).trim());
  if (!Number.isFinite(seconds) || seconds < 0) return 0;
  return Math.round(seconds * 1000);
}

/**
 * Picks the transport used for the final flush when a page is going away.
 *
 * fetch with keepalive is preferred over sendBeacon because sendBeacon cannot
 * set request headers, and the batch endpoint authenticates with the
 * X-Session-Token header. The beacon path therefore moves the token into the
 * JSON body as `sessionToken` (never the URL, where proxies and logs could
 * capture it). It is a best effort fallback for browsers where keepalive is
 * unavailable.
 */
function chooseUnloadTransport(env) {
  if (env && env.hasFetchKeepalive) return 'fetch-keepalive';
  if (env && env.hasBeacon) return 'beacon';
  return 'none';
}

function detectStorage(injected, probe = true) {
  if (injected) return injected;
  try {
    if (typeof localStorage !== 'undefined' && localStorage) {
      // Read only detection where a write is not allowed yet (opt-in before
      // the player's yes). Every later write is wrapped in try/catch anyway.
      if (!probe) {
        localStorage.getItem(DEVICE_ID_KEY);
        return localStorage;
      }
      const probe = '__ravensight_probe__';
      localStorage.setItem(probe, '1');
      localStorage.removeItem(probe);
      return localStorage;
    }
  } catch (_err) {
    // Safari private mode and hardened browsers throw on access. Fall through.
  }
  return new MemoryStorage();
}

function randomId() {
  try {
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function') {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      let out = '';
      for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
      return out;
    }
  } catch (_err) {
    // Fall through to Math.random.
  }
  return 'x' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
}

/** `count` random bytes as hex, from a secure source where one exists. */
function randomHex(count) {
  try {
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function') {
      const bytes = crypto.getRandomValues(new Uint8Array(count));
      let out = '';
      for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
      return out;
    }
  } catch (_err) {
    // Fall through to Math.random.
  }
  let out = '';
  for (let i = 0; i < count; i++) out += Math.floor(Math.random() * 256).toString(16).padStart(2, '0');
  return out;
}

/** UTF-8 byte length of a string, without TextEncoder where it is missing. */
function utf8Length(text) {
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/** The first 16 characters of a device id, limited to the characters an rs_event_id may hold. */
function eventIdPrefix(deviceId) {
  const prefix = String(deviceId == null ? '' : deviceId)
    .slice(0, 16)
    .replace(/[^A-Za-z0-9_-]/g, '_');
  return prefix || 'x';
}

/** Validates the `distribution` option: null when not set, else the label. */
function readDistribution(value) {
  if (value == null || value === '') return null;
  if (
    typeof value !== 'string' ||
    value.length > MAX_DISTRIBUTION_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new TypeError(
      'Ravensight: `distribution` must be a string of at most ' + MAX_DISTRIBUTION_LENGTH +
        ' characters with no control characters',
    );
  }
  return value;
}

function detectPlatform() {
  try {
    if (typeof navigator !== 'undefined' && navigator && navigator.userAgent) return 'web';
  } catch (_err) {
    // ignore
  }
  if (typeof process !== 'undefined' && process && process.platform) return 'node-' + process.platform;
  return 'unknown';
}

function noop() {}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** A token from a string, a JSON string or an object with `token`. */
function playtestTokenFrom(value) {
  if (value == null) return null;
  if (typeof value === 'object') return isNonEmptyString(value.token) ? value.token.trim() : null;
  const text = String(value).trim();
  if (!text) return null;
  if (text[0] === '{') {
    try {
      return playtestTokenFrom(JSON.parse(text));
    } catch (_err) {
      return null;
    }
  }
  return text;
}

/**
 * The Ravensight Playtest runner injects a token into the page, read in this
 * order: `window.__RAVENSIGHT_PLAYTEST__`, then
 * `localStorage['ravensight.playtest']`. Null outside a playtest.
 *
 * Never from the URL: a bearer token in a query string leaks through
 * referrers, history and server logs, and a crafted link could pin a
 * visitor's session to a playtest run.
 */
function readPlaytestToken(storage) {
  try {
    if (typeof window !== 'undefined' && window) {
      const fromGlobal = playtestTokenFrom(window[PLAYTEST_GLOBAL]);
      if (fromGlobal) return fromGlobal;
    }
  } catch (_err) {
    // A hostile or partial window object. Fall through to storage.
  }
  const stores = [storage];
  try {
    // Only in a browser: touching the global in Node 25+ prints a warning.
    if (isBrowser() && typeof localStorage !== 'undefined' && localStorage && localStorage !== storage) {
      stores.push(localStorage);
    }
  } catch (_err) {
    // Blocked storage.
  }
  for (const store of stores) {
    try {
      const fromStorage = playtestTokenFrom(store.getItem(PLAYTEST_STORAGE_KEY));
      if (fromStorage) return fromStorage;
    } catch (_err) {
      // Blocked storage.
    }
  }
  return null;
}

function isBrowser() {
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

// --- Automatic error capture ----------------------------------------------
//
// One set of page hooks shared by every client that has error capture on.
// The hooks only observe: they chain to whatever was there, never swallow an
// error, never read a request or response body, and never change what the
// game's own code sees. Each client applies its own caps.

/** Per-session device caps from the error capture contract. */
const ERROR_CAPS = Object.freeze({
  total: 30,
  perKey: 3,
  trails: 10,
  perMinute: 6,
  console: 5,
  deadClick: 3,
});
const MAX_ERROR_TYPE_CHARS = 100;
const MAX_TRAIL_LINE_CHARS = 120;
const TRAIL_LINES = 20;
const MAX_DEAD_CLICK_NAME_CHARS = 60;
const DEAD_CLICK_MS = 2000;
/** Captures held in memory before the first settings or session answer. */
const MAX_BOOT_ERRORS = 5;
/** After a dead click is reported, no new watch starts for this long. */
const DEAD_CLICK_COOLDOWN_MS = 30000;
/** Marks a wrapper so the SDK can find the function it wraps. */
const WRAPPED = typeof Symbol === 'function' ? Symbol.for('ravensight.wrapped') : '__ravensightWrapped';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BUTTON_SELECTOR =
  'button, [role="button"], input[type="button"], input[type="submit"], input[type="reset"], input[type="image"]';

/** The function a Ravensight wrapper stands in for, else `fn` itself. */
function unwrapFn(fn) {
  return typeof fn === 'function' && typeof fn[WRAPPED] === 'function' ? fn[WRAPPED] : fn;
}

// The parts of a URL after `://`, matched in place (sticky).
const URL_REST = /(?:[^\s/?#'"<>]*@)?([^\s?#'"<>]*)(?:[?#][^\s'"<>]*)?/y;
const USERINFO_REST = /[^\s/?#'"<>]*@/y;
const QUERY_REST = /([^\s?#'"<>]*)(?:[?#][^\s'"<>]*)?/y;

function isAsciiLetter(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

/** Version 7's scheme characters: ASCII letters, digits, '+', '.', '-'. */
function isSchemeChar(c) {
  return isAsciiLetter(c) || (c >= 48 && c <= 57) || c === 43 || c === 46 || c === 45;
}

/** Whitespace outside ASCII, as `\s` has it (the server's set). */
function isWideSpace(c) {
  return c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 ||
    c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
}

/** Contract 8's URL word characters: the scheme characters, '_' and anything outside ASCII but whitespace. */
function isUrlWordChar(c) {
  return isSchemeChar(c) || c === 95 || (c >= 0x80 && !isWideSpace(c));
}

// Contract 8: an address glued right after an `[email]` (`a@b.com_c@d.com`
// is `[email]_c@d.com` after the email rule) becomes `[email]` too, as many
// times in a row as one is found. A pass after the long runs, so it never
// takes text an earlier rule would have scrubbed differently; it starts only
// at an `[email]`, so it is linear.
const EMAIL_AT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/y;

function replaceGluedEmails(text) {
  let out = '';
  let copied = 0;
  for (let at = text.indexOf('[email]'); at !== -1; at = text.indexOf('[email]', at)) {
    let end = at + 7;
    let glued = '';
    for (;;) {
      EMAIL_AT.lastIndex = end;
      if (!EMAIL_AT.exec(text)) break;
      glued += '[email]';
      end = EMAIL_AT.lastIndex;
    }
    if (glued) {
      out += text.slice(copied, at) + '[email]' + glued;
      copied = end;
    }
    at = end;
  }
  return copied === 0 ? text : out + text.slice(copied);
}

// A JWT starts at `eyJ` after an ASCII word boundary. Version 7's pattern,
// tried in place at each start; when it fails, the rest of that
// [A-Za-z0-9_-] segment is skipped (every later start in it fails the same
// way), so `-eyJ-eyJ-eyJ...` is linear (contract 8), with the same output.
const JWT_START = /\beyJ/g;
const JWT_AT = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/y;
const SEGMENT_REST = /[A-Za-z0-9_-]*/y;

function replaceJwts(text) {
  let out = '';
  let copied = 0;
  JWT_START.lastIndex = 0;
  for (let found = JWT_START.exec(text); found; found = JWT_START.exec(text)) {
    JWT_AT.lastIndex = found.index;
    if (JWT_AT.exec(text)) {
      out += text.slice(copied, found.index) + '[token]';
      copied = JWT_START.lastIndex = JWT_AT.lastIndex;
    } else {
      SEGMENT_REST.lastIndex = found.index;
      SEGMENT_REST.exec(text);
      JWT_START.lastIndex = SEGMENT_REST.lastIndex;
    }
  }
  return copied === 0 ? text : out + text.slice(copied);
}

/**
 * One URL rule. For each `://`, the scheme is the run of `isWord`
 * characters before it, and it counts only when the character before the
 * run is not one (the server's lookbehind; it may sit inside an earlier
 * match). `needLetter`: the scheme is not empty and starts with a letter.
 * `rest` is matched right after `://`; `build` gives the replacement.
 */
function urlPass(text, isWord, needLetter, rest, build) {
  let out = '';
  let copied = 0;
  let end = 0;
  let from = 0;
  let at;
  while ((at = text.indexOf('://', from)) !== -1) {
    from = at + 1;
    let start = at;
    while (start > end && isWord(text.charCodeAt(start - 1))) start--;
    if (start > 0 && isWord(text.charCodeAt(start - 1))) continue;
    if (needLetter && (start === at || !isAsciiLetter(text.charCodeAt(start)))) continue;
    rest.lastIndex = at + 3;
    const m = rest.exec(text);
    if (!m) continue;
    out += text.slice(copied, start) + build(text.slice(start, at + 3), m);
    copied = end = from = rest.lastIndex;
  }
  return copied === 0 ? text : out + text.slice(copied);
}

function isHexOrColon(c) {
  return (c >= 48 && c <= 58) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

/** A run of hex digits and colons ending in `:[ip]` is one address when it holds `::`. */
function ipv6Mapped(text) {
  let out = '';
  let copied = 0;
  let from = 0;
  let at;
  while ((at = text.indexOf(':[ip]', from)) !== -1) {
    let start = at;
    while (start > from && isHexOrColon(text.charCodeAt(start - 1))) start--;
    from = at + 5;
    if (text.slice(start, at + 1).includes('::')) {
      out += text.slice(copied, start) + '[ip]';
      copied = from;
    }
  }
  return copied === 0 ? text : out + text.slice(copied);
}

/**
 * The on-device scrub. Same rules as the server's, applied in this order:
 * a URL loses any user:password@, then its query and fragment; bearer tokens, JWT-shaped strings,
 * `gt_` keys become [token]; emails become [email]; home directories become
 * ~; IPv4 and IPv6 addresses become [ip]; a run of 32 or more base64 or hex
 * characters becomes [token] unless it is a name or a path (contract 7).
 * Contract 8: the query through parentheses, IPv4-mapped IPv6, last URL
 * passes with a wider scheme boundary, and every rule linear in its input.
 */
const SCRUB_RULES = [
  // No lookbehind anywhere (older browsers refuse to parse one). The URL
  // rules and the IPv4-mapped rule find their anchor (`://`, `:[ip]`) and
  // walk back over the run before it, which is what the server's lookbehind
  // does, once per run; every other rule that starts with a repeated class
  // captures the one character before the run. Every rule is linear
  // (contract 8). `\s` is the server's set: this engine's.
  // Version 7's URL rule: the scheme starts with an ASCII letter that does
  // not follow a letter, digit, '+', '.' or '-'. It loses any user:password@
  // (up to the LAST '@' before the path), its query and its fragment; a '('
  // or ')' does not end the query (contract 8).
  [(text) => urlPass(text, isSchemeChar, true, URL_REST, (scheme, m) => scheme + m[1])],
  // Every other boundary is an ASCII word boundary, as on the server.
  [/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, '[token]'],
  [replaceJwts],
  [/\bgt_[A-Za-z0-9_]+/g, '[token]'],
  [/(^|[^A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '$1[email]'],
  // A home folder is the whole segment up to the next slash, quote, <, >,
  // ':' or end of line, spaces included (contract 5): a name can be `Jo Ann`.
  // No word boundary before the drive letter: `1C:\\Users\\ann` is a home too.
  [/[A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/][^/\\'"<>:\r\n]*/gi, '~'],
  // A home folder name may be empty (`C:\\Users\\/...`), as on the server.
  [/\/(?:Users|home)\/[^/\\'"<>:\r\n]*/g, '~'],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]'],
  [/\b(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}\b/gi, '[ip]'],
  // A short form (`::1`, `fe80::1`) needs a digit, so a scope like Face::Add is kept.
  [
    /(?:\b[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6}\b)?/gi,
    (match) => (/\d/.test(match) ? '[ip]' : match),
  ],
  // A long run is a token unless it is a name or a path (contract 7, the
  // server's rule 6). Scrubbing wins on doubt: the keep rules only narrow.
  [
    /[A-Za-z0-9+/=_-]{32,}/g,
    (run, offset, whole) =>
      keepRun(run, whole.slice(Math.max(0, offset - 2), offset), whole.slice(offset + run.length, offset + run.length + 8))
        ? run
        : '[token]',
  ],
  [replaceGluedEmails],
  // Contract 8: a short form that ends in an IPv4 address (`::ffff:1.2.3.4`,
  // already `::ffff:[ip]` here) is one address. After the long runs, so it
  // never starts inside a run and leaves a secret's head behind.
  [ipv6Mapped],
  // Contract 8's last URL passes, after the long runs, so they only ever
  // remove more than version 7 did. The scheme is the whole word before
  // '://', possibly empty, from a word boundary where ASCII letters,
  // digits, '_', '+', '.', '-' and every character outside ASCII are word
  // characters: `1.https://`, `9https://`, `éhttps://` and `[token]://` lose
  // their query too, and a URL nested in another's path loses its userinfo.
  [(text) => urlPass(text, isUrlWordChar, false, USERINFO_REST, (scheme) => scheme)],
  [(text) => urlPass(text, isUrlWordChar, false, QUERY_REST, (scheme, m) => scheme + m[1])],
];

/** A thrown error, a rejection or a failed request: never pushed out of the boot hold by a console line. */
function isPriorityCapture(capture) {
  return capture.severity === 'error' && capture.source !== 'console';
}

const WORD_PARTS = [/^[a-z0-9]+$/, /^[A-Z][a-z0-9]*(?:[A-Z][a-z0-9]+)*$/, /^[A-Z0-9]{1,6}$/];
const ACRONYM = WORD_PARTS[2];
const TRAILING_NUMBER = /^[^0-9]*[0-9]{0,4}$/;
const MAX_WORD = 32;
// A real extension: 1 to 6 letters or digits, then the end or a character
// that cannot continue a run, so `.a1b2c3d4e5` and `.gd_<secret>` are not.
const EXTENSION = /^\.[A-Za-z0-9]{1,6}(?![A-Za-z0-9+/=_-])/;

/**
 * A word part: lowercase, CamelCase or an acronym of 1 to 6 capitals or
 * digits, always under 32 characters. Its digits are one run of at most 4
 * at its end (slot2, Level2, 2026), and an acronym with both a capital and
 * a digit is at most 3 characters (UE5, X86), so abc123def456 and AB12 are
 * not words.
 */
function isWordPart(part) {
  return (
    part.length < MAX_WORD &&
    WORD_PARTS.some((word) => word.test(part)) &&
    TRAILING_NUMBER.test(part) &&
    !(ACRONYM.test(part) && /[A-Z]/.test(part) && /\d/.test(part) && part.length > 3)
  );
}

/** True when every '_' or '-' part is empty or a word part (a name). */
function isWords(text) {
  return text.split(/[_-]/).every((part) => part === '' || isWordPart(part));
}

/** A path piece: every '_' or '-' part is a word part, none empty, as in v6. */
function isPathWords(text) {
  return text.split(/[_-]/).every(isWordPart);
}

// A combining mark right after the '(' fails closed: it is not a call.
const COMBINING_MARK = /^[\u0300-\u036F\u1AB0-\u1AFF\u1DC0-\u1DFF\u20D0-\u20FF\uFE20-\uFE2F]/;

/** True when `after` has a '(' at `at` with no combining mark right after it. */
function callAt(after, at) {
  return after.charAt(at) === '(' && !COMBINING_MARK.test(after.slice(at + 1));
}

/**
 * True when a long run is kept. `before` is the two characters before the
 * run, `after` the eight after it. A name (no digit, no '/', made of words)
 * stays only where code names sit: followed by '(' or ' (', or right after
 * '.' or '::'. A path has '/', every piece empty or under 32 and made of
 * words, and starts with '/' or is followed by a real file extension.
 */
function keepRun(run, before, after) {
  if (!/[\d/]/.test(run)) {
    const code = callAt(after, 0) || (after.charAt(0) === ' ' && callAt(after, 1)) || before.endsWith('.') || before === '::';
    if (code && isWords(run)) return true;
  }
  return (
    run.includes('/') &&
    (run.startsWith('/') || EXTENSION.test(after)) &&
    run.split('/').every((piece) => piece === '' || (piece.length < MAX_WORD && isPathWords(piece)))
  );
}

function scrubText(value) {
  let text = String(value == null ? '' : value);
  for (const [pattern, replacement] of SCRUB_RULES) {
    text = typeof pattern === 'function' ? pattern(text) : text.replace(pattern, replacement);
  }
  return text;
}

/** Scrub, then cut to `max` characters. */
/**
 * Cut to 4 times `max`, scrub, then cut to `max`, so a huge line never costs
 * more than a bounded scrub (every rule is linear since contract 8).
 */
function cleanText(value, max) {
  return cutText(scrubText(preCut(value, max * 4)), max);
}

/** At most `max` characters, sliced cheaply first so a huge string is never walked whole. */
function preCut(value, max) {
  const text = String(value == null ? '' : value);
  return cutText(text.length > max * 2 ? text.slice(0, max * 2) : text, max);
}

/** The local dedupe template: numbers, hex runs, UUIDs, URLs and quoted text become placeholders. */
function messageTemplate(message) {
  return String(message)
    .replace(/[a-z][a-z0-9+.-]{0,30}:\/\/\S+/gi, '<url>')
    .replace(/(["'`])[^"'`]{0,200}\1/g, '<str>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b[0-9a-f]{8,}\b/gi, '<hex>')
    .replace(/\d+/g, '<n>');
}

/** The file of the first stack frame, line and column dropped, or ''. */
function firstFrame(stack) {
  if (!stack) return '';
  for (const line of String(stack).split('\n')) {
    const match = /([^\s(@]+):\d+:\d+\)?\s*$/.exec(line);
    if (match) return match[1];
  }
  return '';
}

/** A path with number, long hex and UUID segments replaced by `:id`. */
function templatePath(pathname) {
  return String(pathname || '/')
    .split('/')
    .map((seg) => (/^\d+$/.test(seg) || /^[0-9a-f]{8,}$/i.test(seg) || UUID_RE.test(seg) ? ':id' : seg))
    .join('/');
}

/** The registrable part of a host name, near enough: the last two labels, three for `co.uk` shapes. */
function siteOf(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host.includes('.') || host.includes(':') || /^[\d.]+$/.test(host)) return host;
  const parts = host.split('.');
  const n = parts.length >= 3 && parts[parts.length - 2].length <= 3 && parts[parts.length - 1].length === 2 ? 3 : 2;
  return parts.slice(-n).join('.');
}

/** The class or type of a thrown value, or undefined. */
function errorTypeOf(value) {
  try {
    if (value && typeof value === 'object') {
      if (typeof value.name === 'string' && value.name) return value.name;
      if (value.constructor && typeof value.constructor.name === 'string') return value.constructor.name;
      return undefined;
    }
  } catch (_err) {
    // A hostile getter.
  }
  return undefined;
}

/** A short text for any value, without running the game's own toString. */
function describeValue(value) {
  try {
    if (typeof value === 'string') return value;
    if (value == null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
      return String(value);
    }
    if (typeof value === 'object' && typeof value.message === 'string') {
      const type = errorTypeOf(value);
      return type ? type + ': ' + value.message : value.message;
    }
    if (typeof value === 'function') return '[function]';
    if (typeof value === 'symbol') return '[symbol]';
    const json = JSON.stringify(value);
    return typeof json === 'string' ? json.slice(0, 400) : '[object]';
  } catch (_err) {
    return '[object]';
  }
}

/** The shared hook state. Installed while at least one client has capture on. */
const errorHooks = {
  clients: new Set(),
  installed: false,
  undo: [],
  /** True between pagehide and pageshow: failures then are the page going away. */
  pageHidden: false,
  /** Re-entrancy guard: nothing the SDK does while capturing is captured. */
  capturing: false,
  /** Counts requests, navigations and track calls, for the dead click watcher. */
  activity: 0,
  /** Forms that fired submit, so a submit button is never a dead click. */
  submitted: typeof WeakSet === 'function' ? new WeakSet() : null,
  deadWatch: null,
  deadCooldownUntil: 0,
};
/** API bases of every keyed client: requests to them are the SDK's own. */
const sdkApiUrls = new Set();
/** Storage upload URLs the SDK is sending right now. */
const sdkUploadUrls = new Set();

function isSdkUrl(href) {
  if (sdkUploadUrls.has(href)) return true;
  for (const base of sdkApiUrls) {
    if (href === base || href.startsWith(base + '/') || href.startsWith(base + '?')) return true;
  }
  return false;
}

function eachErrorClient(fn) {
  if (errorHooks.capturing) return;
  errorHooks.capturing = true;
  try {
    for (const client of errorHooks.clients) {
      try {
        fn(client);
      } catch (_err) {
        // One client's failure never reaches the game or another client.
      }
    }
  } finally {
    errorHooks.capturing = false;
  }
}

function noteActivity() {
  errorHooks.activity += 1;
}

/** { url, method, signal } for an http(s) request that is not the SDK's own, else null. */
function describeRequest(input, init) {
  let raw = null;
  let method = null;
  let signal = null;
  if (typeof input === 'string') raw = input;
  else if (input && typeof input === 'object') {
    raw = typeof input.url === 'string' ? input.url : typeof input.href === 'string' ? input.href : null;
    if (typeof input.method === 'string') method = input.method;
    if (input.signal) signal = input.signal;
  }
  if (init && typeof init === 'object') {
    if (typeof init.method === 'string') method = init.method;
    if (init.signal) signal = init.signal;
  }
  if (raw == null) return null;
  let base;
  try {
    if (typeof document !== 'undefined' && document && typeof document.baseURI === 'string' && document.baseURI) {
      base = document.baseURI;
    } else if (typeof location !== 'undefined' && location && location.href) {
      base = location.href;
    }
  } catch (_err) {
    base = undefined;
  }
  const url = new URL(raw, base);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (isSdkUrl(url.href)) return null;
  return { url, method: (method || 'GET').toUpperCase(), signal };
}

/**
 * The init() answer. `ready` is the one flag a caller needs: tracking is on and
 * the client can send, either with its own session open or as a server
 * (`ownSession: false`) that opens one per player on that player's first call.
 */
function initResult(trackingEnabled, sessionReady, reason) {
  return {
    trackingEnabled,
    sessionReady,
    reason,
    ready: trackingEnabled && (sessionReady || reason === 'no_own_session'),
  };
}

/** `ignoreRequestStatuses`: a frozen list of whole numbers from 400 to 499, or a TypeError. */
function readIgnoredStatuses(value) {
  if (value == null) return Object.freeze([]);
  if (!Array.isArray(value) || !value.every((status) => Number.isInteger(status) && status >= 400 && status <= 499)) {
    throw new TypeError('Ravensight: `ignoreRequestStatuses` must be an array of 4xx statuses (400 to 499); 5xx and network failures are always captured');
  }
  return Object.freeze([...new Set(value)]);
}

/**
 * A Node built-in loaded at run time, only on a path a browser never takes.
 * The specifier is built, not a string literal, so a browser bundler (Vite,
 * Rolldown, Rollup, webpack, esbuild) neither resolves nor externalizes it and
 * prints no warning; the comments silence the two that would note a variable
 * import. In Node it loads exactly the built-in `node:<name>`.
 */
function importNodeBuiltin(name) {
  const specifier = 'node:' + name;
  return import(/* @vite-ignore */ /* webpackIgnore: true */ specifier);
}

function isOffline() {
  try {
    return typeof navigator !== 'undefined' && navigator && navigator.onLine === false;
  } catch (_err) {
    return false;
  }
}

/** A finished request: `status` 0 is a network failure. Aborts, unload and offline are not failures. */
function onRequestFinished(info, status, aborted) {
  if (aborted || (info.signal && info.signal.aborted)) return;
  if (errorHooks.pageHidden) return;
  if (status > 0 && status < 400) return;
  if (status === 0 && isOffline()) return;
  eachErrorClient((client) => client._captureRequest(info, status));
}

function wrapFetch(undo) {
  const original = globalThis.fetch;
  if (typeof original !== 'function') return;
  let live = true;
  const wrapper = function fetch(input, init) {
    const result = original.apply(this, arguments);
    if (!live) return result;
    let returned = result;
    try {
      const info = describeRequest(input, init);
      if (info && result && typeof result.then === 'function') {
        noteActivity();
        // The game gets a promise that settles exactly as fetch's does: the
        // same response, or the same error rethrown. Observing never marks
        // a rejection handled, so one the game ignores is still unhandled.
        returned = result.then(
          (res) => {
            try {
              // An opaque (no-cors) answer hides its status: not a failure.
              if (!(res && (res.type === 'opaque' || res.type === 'opaqueredirect'))) {
                onRequestFinished(info, res ? Number(res.status) || 0 : 0, false);
              }
            } catch (_err) {
              // ignore
            }
            return res;
          },
          (err) => {
            try {
              onRequestFinished(info, 0, Boolean(err && err.name === 'AbortError'));
            } catch (_err) {
              // ignore
            }
            throw err;
          },
        );
      }
    } catch (_err) {
      // An unparseable URL: the original fetch has already answered for it.
    }
    return returned;
  };
  wrapper[WRAPPED] = original;
  globalThis.fetch = wrapper;
  undo.push(() => {
    live = false;
    if (globalThis.fetch === wrapper) globalThis.fetch = original;
  });
}

function wrapXhr(undo) {
  const Xhr = globalThis.XMLHttpRequest;
  if (typeof Xhr !== 'function' || !Xhr.prototype) return;
  const proto = Xhr.prototype;
  const originalOpen = proto.open;
  const originalSend = proto.send;
  if (typeof originalOpen !== 'function' || typeof originalSend !== 'function') return;
  let live = true;
  const requests = new WeakMap();
  const open = function open(method, url) {
    try {
      if (live) {
        const info = describeRequest(String(url), { method: String(method) });
        const prior = requests.get(this);
        requests.set(this, { info, aborted: false, watched: prior ? prior.watched : false });
      }
    } catch (_err) {
      requests.delete(this);
    }
    return originalOpen.apply(this, arguments);
  };
  const send = function send() {
    try {
      const state = live ? requests.get(this) : null;
      if (state && state.info) {
        noteActivity();
        state.aborted = false;
        if (!state.watched) {
          state.watched = true;
          const xhr = this;
          xhr.addEventListener('abort', () => {
            const s = requests.get(xhr);
            if (s) s.aborted = true;
          });
          xhr.addEventListener('loadend', () => {
            try {
              const s = requests.get(xhr);
              if (!live || !s || !s.info) return;
              onRequestFinished(s.info, Number(xhr.status) || 0, s.aborted);
            } catch (_err) {
              // ignore
            }
          });
        }
      }
    } catch (_err) {
      // Observing must never stop the request.
    }
    return originalSend.apply(this, arguments);
  };
  open[WRAPPED] = originalOpen;
  send[WRAPPED] = originalSend;
  proto.open = open;
  proto.send = send;
  undo.push(() => {
    live = false;
    if (proto.open === open) proto.open = originalOpen;
    if (proto.send === send) proto.send = originalSend;
  });
}

function wrapConsole(undo) {
  if (typeof console === 'undefined' || !console) return;
  for (const [name, level] of [['error', 'error'], ['warn', 'warn']]) {
    const original = console[name];
    if (typeof original !== 'function') continue;
    let live = true;
    const wrapper = function () {
      const result = original.apply(this, arguments);
      if (live) {
        try {
          onConsole(level, arguments);
        } catch (_err) {
          // ignore
        }
      }
      return result;
    };
    wrapper[WRAPPED] = original;
    console[name] = wrapper;
    undo.push(() => {
      live = false;
      if (console[name] === wrapper) console[name] = original;
    });
  }
}

/** A warning printed by Node itself, such as "(node:123) ExperimentalWarning: ...". */
function isRuntimeWarning(text) {
  return /^\(node:\d*\)/.test(text) || /\b(?:Experimental|Deprecation)Warning\b/.test(text);
}

function onConsole(level, args) {
  if (errorHooks.capturing) return;
  // Nothing is stringified unless a trail or a capture will use it.
  let needed = false;
  for (const client of errorHooks.clients) {
    if (client._wantsConsole(level)) {
      needed = true;
      break;
    }
  }
  if (!needed) return;
  const parts = [];
  let thrown = null;
  for (let i = 0; i < args.length && i < 8; i++) {
    const arg = args[i];
    if (!thrown && arg && typeof arg === 'object' && typeof arg.message === 'string') thrown = arg;
    parts.push(preCut(describeValue(arg), MAX_STACK_CHARS));
  }
  const text = parts.join(' ');
  // The SDK's own log lines are never captured, nor Node's own process
  // warnings, which a game did not write.
  if (text.startsWith('[ravensight]') || isRuntimeWarning(text)) return;
  eachErrorClient((client) => {
    client._trailLine(level, text);
    if (level === 'error') {
      client._captureAuto({
        source: 'console',
        // A log line at error level is an error, as in the Godot SDK (contract 7).
        severity: 'error',
        message: text,
        type: thrown ? errorTypeOf(thrown) : undefined,
        stack: thrown && typeof thrown.stack === 'string' ? thrown.stack : undefined,
      });
    }
  });
}

function onWindowError(event) {
  if (errorHooks.capturing || !event) return;
  const target = event.target;
  const win = typeof window !== 'undefined' ? window : null;
  if (target && target !== win && typeof target.tagName === 'string') {
    onResourceError(target);
    return;
  }
  const err = event.error;
  let message = null;
  let stack;
  try {
    if (err && typeof err === 'object' && typeof err.message === 'string') message = err.message;
    if (err && typeof err === 'object' && typeof err.stack === 'string') stack = err.stack;
  } catch (_err) {
    // A hostile getter.
  }
  if (message == null) message = typeof event.message === 'string' && event.message ? event.message : describeValue(err);
  if (!stack && typeof event.filename === 'string' && event.filename) {
    stack = 'at ' + event.filename + ':' + (event.lineno || 0) + ':' + (event.colno || 0);
  }
  const type = errorTypeOf(err);
  eachErrorClient((client) =>
    client._captureAuto({ source: 'uncaught', severity: 'error', message, type, stack }),
  );
}

function onResourceError(element) {
  let raw = '';
  try {
    raw = element.currentSrc || element.src || element.href || '';
  } catch (_err) {
    return;
  }
  if (typeof raw !== 'string' || !raw) return;
  let info;
  try {
    info = describeRequest(raw, null);
  } catch (_err) {
    return;
  }
  if (!info || errorHooks.pageHidden || isOffline()) return;
  const tag = element.tagName.toLowerCase();
  eachErrorClient((client) => client._captureResource(info, tag));
}

function onUnhandledRejection(event) {
  if (errorHooks.capturing || !event) return;
  const reason = event.reason;
  let message;
  let stack;
  try {
    message =
      reason && typeof reason === 'object' && typeof reason.message === 'string' ? reason.message : describeValue(reason);
    if (reason && typeof reason === 'object' && typeof reason.stack === 'string') stack = reason.stack;
  } catch (_err) {
    message = '[object]';
  }
  const type = errorTypeOf(reason);
  eachErrorClient((client) =>
    client._captureAuto({ source: 'unhandled_rejection', severity: 'error', message, type, stack }),
  );
}

/** Node: observes an uncaught exception without handling it, so exit behaviour is unchanged. */
function onNodeUncaught(err, origin) {
  if (errorHooks.capturing) return;
  let message;
  let stack;
  try {
    message = err && typeof err === 'object' && typeof err.message === 'string' ? err.message : describeValue(err);
    if (err && typeof err === 'object' && typeof err.stack === 'string') stack = err.stack;
  } catch (_err) {
    message = '[object]';
  }
  const source = origin === 'unhandledRejection' ? 'unhandled_rejection' : 'uncaught';
  const type = errorTypeOf(err);
  eachErrorClient((client) => {
    if (client._captureAuto({ source, severity: 'error', message, type, stack })) {
      // Best effort only: the process usually exits before this answers.
      client.flush({ force: true }).catch(noop);
    }
  });
}

function onNavigation() {
  noteActivity();
  let path = '/';
  try {
    path = templatePath(location.pathname);
  } catch (_err) {
    // ignore
  }
  eachErrorClient((client) => client._trailLine('nav', path));
}

function onPageHide() {
  errorHooks.pageHidden = true;
  noteActivity();
}

function onPageShow() {
  errorHooks.pageHidden = false;
}

function onSubmit(event) {
  noteActivity();
  try {
    if (errorHooks.submitted && event && event.target && typeof event.target === 'object') {
      errorHooks.submitted.add(event.target);
    }
  } catch (_err) {
    // ignore
  }
}

/** The element's accessible name, near enough: aria-label, labelledby, value, text, title, else its tag. */
function accessibleName(el) {
  try {
    const attr = (name) => (typeof el.getAttribute === 'function' ? el.getAttribute(name) : null);
    const label = attr('aria-label');
    if (label && label.trim()) return label;
    const labelledBy = attr('aria-labelledby');
    if (labelledBy && typeof document.getElementById === 'function') {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => {
          const node = document.getElementById(id);
          return node && typeof node.textContent === 'string' ? node.textContent : '';
        })
        .join(' ')
        .trim();
      if (text) return text;
    }
    if (String(el.tagName).toLowerCase() === 'input' && typeof el.value === 'string' && el.value.trim()) {
      return el.value;
    }
    const text = typeof el.textContent === 'string' ? el.textContent.replace(/\s+/g, ' ').trim() : '';
    if (text) return text;
    const title = attr('title');
    if (title && title.trim()) return title;
  } catch (_err) {
    // Fall through to the tag.
  }
  return String(el.tagName || 'element').toLowerCase();
}

function isDisabled(el) {
  try {
    if (el.disabled === true) return true;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true') return true;
    if (typeof el.matches === 'function' && el.matches(':disabled')) return true;
  } catch (_err) {
    // ignore
  }
  return false;
}

/**
 * True when a canvas covers more than half the viewport. A canvas UI changes
 * state the watcher cannot see, so dead clicks are off on such a page.
 */
function canvasCoversPage() {
  try {
    if (typeof document.querySelectorAll !== 'function') return false;
    const width = Number(window.innerWidth) || 0;
    const height = Number(window.innerHeight) || 0;
    if (!(width > 0 && height > 0)) return false;
    for (const canvas of document.querySelectorAll('canvas')) {
      const rect = canvas.getBoundingClientRect();
      const visibleW = Math.max(0, Math.min(rect.right, width) - Math.max(rect.left, 0));
      const visibleH = Math.max(0, Math.min(rect.bottom, height) - Math.max(rect.top, 0));
      if (visibleW * visibleH > (width * height) / 2) return true;
    }
  } catch (_err) {
    // Unknown layout: keep watching.
  }
  return false;
}

function onClick(event) {
  if (errorHooks.capturing || !event || event.isTrusted === false) return;
  let watcher = null;
  for (const client of errorHooks.clients) {
    if (client.captureDeadClicks) {
      watcher = client;
      break;
    }
  }
  if (!watcher || errorHooks.deadWatch || typeof MutationObserver !== 'function') return;
  const now = Date.now();
  if (now < errorHooks.deadCooldownUntil) return;
  let el = null;
  try {
    const target = event.target;
    el = target && typeof target.closest === 'function' ? target.closest(BUTTON_SELECTOR) : null;
  } catch (_err) {
    return;
  }
  if (!el || isDisabled(el) || canvasCoversPage()) return;

  const watch = { el, activity: errorHooks.activity, mutated: false, href: null, observer: null, timer: null };
  try {
    watch.href = location.href;
  } catch (_err) {
    // ignore
  }
  try {
    watch.observer = new MutationObserver(() => {
      // The first change settles it: stop observing at once.
      watch.mutated = true;
      try {
        watch.observer.disconnect();
      } catch (_err) {
        // ignore
      }
    });
    watch.observer.observe(document.documentElement || document, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
  } catch (_err) {
    return;
  }
  errorHooks.deadWatch = watch;
  watch.timer = setTimeout(() => finishDeadWatch(watch), watcher._deadClickMs);
  if (watch.timer && typeof watch.timer.unref === 'function') watch.timer.unref();
}

function stopDeadWatch(watch) {
  if (!watch) return;
  try {
    if (watch.observer) watch.observer.disconnect();
  } catch (_err) {
    // ignore
  }
  if (watch.timer) clearTimeout(watch.timer);
  if (errorHooks.deadWatch === watch) errorHooks.deadWatch = null;
}

function finishDeadWatch(watch) {
  // Read any pending records before deciding: a change made just now counts.
  try {
    if (watch.observer && typeof watch.observer.takeRecords === 'function' && watch.observer.takeRecords().length) {
      watch.mutated = true;
    }
  } catch (_err) {
    // ignore
  }
  stopDeadWatch(watch);
  if (watch.mutated || watch.activity !== errorHooks.activity || errorHooks.pageHidden) return;
  try {
    if (watch.href !== null && location.href !== watch.href) return;
  } catch (_err) {
    // ignore
  }
  const el = watch.el;
  try {
    const form = el.form || (typeof el.closest === 'function' ? el.closest('form') : null);
    if (form && errorHooks.submitted && errorHooks.submitted.has(form)) return;
  } catch (_err) {
    // ignore
  }
  const tag = String(el.tagName || 'element').toLowerCase();
  const name = cleanText(preCut(accessibleName(el), MAX_DEAD_CLICK_NAME_CHARS * 4).replace(/\s+/g, ' '), MAX_DEAD_CLICK_NAME_CHARS);
  // No quotes around the name, so the server's template keeps it.
  const message = 'Dead click: ' + tag + ' ' + name;
  let reported = false;
  eachErrorClient((client) => {
    if (!client.captureDeadClicks) return;
    if (client._captureAuto({ source: 'dead_click', severity: 'warning', message, type: 'DeadClick' })) reported = true;
  });
  if (reported) errorHooks.deadCooldownUntil = Date.now() + DEAD_CLICK_COOLDOWN_MS;
}

function installErrorHooks() {
  if (errorHooks.installed) return;
  errorHooks.installed = true;
  errorHooks.pageHidden = false;
  const undo = [];
  errorHooks.undo = undo;
  const listen = (target, type, fn, capture) => {
    try {
      target.addEventListener(type, fn, capture);
      undo.push(() => target.removeEventListener(type, fn, capture));
    } catch (_err) {
      // A partial environment: that hook is skipped.
    }
  };
  if (isBrowser()) {
    listen(window, 'error', onWindowError, true);
    listen(window, 'unhandledrejection', onUnhandledRejection, false);
    listen(window, 'pagehide', onPageHide, false);
    listen(window, 'pageshow', onPageShow, false);
    listen(window, 'popstate', onNavigation, false);
    listen(window, 'hashchange', onNavigation, false);
    listen(document, 'click', onClick, true);
    listen(document, 'submit', onSubmit, true);
    wrapFetch(undo);
    wrapXhr(undo);
    wrapConsole(undo);
  } else if (typeof process !== 'undefined' && process && typeof process.on === 'function') {
    // Monitor only: a monitor never handles the error, so the process exits
    // exactly as it would without the SDK. No unhandledRejection listener,
    // because adding one changes Node's exit behaviour; a rejection that
    // Node raises as uncaught reaches the monitor with that origin.
    process.on('uncaughtExceptionMonitor', onNodeUncaught);
    undo.push(() => process.removeListener('uncaughtExceptionMonitor', onNodeUncaught));
  }
}

function uninstallErrorHooks() {
  if (!errorHooks.installed) return;
  errorHooks.installed = false;
  stopDeadWatch(errorHooks.deadWatch);
  errorHooks.deadCooldownUntil = 0;
  const undo = errorHooks.undo;
  errorHooks.undo = [];
  for (let i = undo.length - 1; i >= 0; i--) {
    try {
      undo[i]();
    } catch (_err) {
      // ignore
    }
  }
}

/**
 * Ravensight analytics client.
 *
 * @example
 * const rs = new Ravensight({ ingestKey: 'gt_live_...' });
 * await rs.init();
 * rs.track('level_started', { level: 3 });
 */
class Ravensight {
  constructor(options = {}) {
    const opts = options || {};

    const rawKey = opts.ingestKey;
    if (rawKey != null && typeof rawKey !== 'string') {
      throw new TypeError('Ravensight: `ingestKey` must be a string (your publishable key)');
    }
    this.ingestKey = rawKey == null ? '' : rawKey.trim();
    /**
     * False with no key: the client is inert. It writes no storage, makes no
     * request, starts no timer and adds no listener, and every call is a no-op.
     */
    this._hasKey = this.ingestKey !== '';
    this.optional = Boolean(opts.optional);

    if (opts.consent != null && !CONSENT_MODES.includes(opts.consent)) {
      throw new TypeError("Ravensight: `consent` must be 'opt_out' or 'opt_in'");
    }
    /** 'opt_out' (default): on until the player opts out. 'opt_in': off until setEnabled(true). */
    this.consent = opts.consent == null ? 'opt_out' : opts.consent;
    /** A short label sent on POST /session, or null. */
    this.distribution = readDistribution(opts.distribution);

    this.apiUrl = normalizeApiUrl(opts.apiUrl);
    this.gameVersion = opts.gameVersion == null ? '1.0.0' : String(opts.gameVersion);
    this.platform = opts.platform == null ? detectPlatform() : String(opts.platform);
    this.autoFlushMs = opts.autoFlushMs == null ? DEFAULT_AUTO_FLUSH_MS : Number(opts.autoFlushMs);
    this.maxQueueSize = opts.maxQueueSize == null ? DEFAULT_QUEUE_CAP : Number(opts.maxQueueSize);
    this.maxSessions =
      opts.maxSessions == null ? DEFAULT_MAX_SESSIONS : Math.max(1, Math.floor(Number(opts.maxSessions)) || 1);
    this.debug = Boolean(opts.debug);
    /**
     * The persisted queue, on by default for a game: events survive a reload,
     * a crash or a lost network and go out on the next launch.
     * `persistQueue: false` keeps them in memory only. A server
     * (`ownSession: false`) keeps them in memory by default, because its
     * processes come and go and should not write a queue file each; an
     * explicit `persistQueue: true` still turns the file on.
     */
    this.persistQueue = opts.persistQueue === undefined ? opts.ownSession !== false : Boolean(opts.persistQueue);
    /**
     * A server that ran 0.15.0 kept a queue file under the old default. With
     * the new default it is read back once, so its events are still sent,
     * and deleted at once, so nothing is left on disk that opt-out or a reset
     * could no longer reach.
     */
    this._drainOldQueue = opts.persistQueue === undefined && opts.ownSession === false;
    this._queueDir = opts.queueDir == null ? null : String(opts.queueDir);
    this._injectedStorage = Boolean(opts.storage);
    /** Device fields the game supplies itself: { model, osVersion, gpu }. Merged over what the SDK finds. */
    this._deviceOverride = opts.device && typeof opts.device === 'object' ? opts.device : null;
    this._device = null;
    this._deviceIdCreated = false;
    /** The landing query string, read once, for the UTM attribution of a new device. */
    this._landingSearch = '';
    try {
      if (isBrowser() && window.location && typeof window.location.search === 'string') {
        this._landingSearch = window.location.search;
      }
    } catch (_err) {
      // No location: no UTM attribution.
    }
    /**
     * The Ravensight campaign link this page was reached by: `rs_link` on the
     * landing address, which a campaign link adds on its redirect. A link id the
     * studio made, nothing personal. Sent once, on the first session this client
     * opens; nothing is stored and the page address is left as it is.
     */
    this._campaignLink = campaignLinkFrom(this._landingSearch);

    // Never the error capture wrapper: the SDK's own requests are not observed.
    const nativeFetch = unwrapFn(opts.fetch || (typeof fetch === 'function' ? fetch : null));
    this._fetch = opts.fetch ? nativeFetch : nativeFetch ? nativeFetch.bind(globalThis) : null;
    if (!this._fetch && this._hasKey) {
      throw new TypeError('Ravensight: no global fetch found. Use Node 18+ or pass `fetch`.');
    }

    this._clock = typeof opts.now === 'function' ? opts.now : () => Date.now();
    this._random = typeof opts.random === 'function' ? opts.random : Math.random;
    this._env = opts.env || null;
    this._startedAt = this._clock();
    /** rs_event_id parts: a per-launch nonce (made on the first event) and a counter. */
    this._eventNonce = null;
    this._eventCounter = 0;
    this._tooLargeWarned = false;

    if (this._hasKey) {
      // Opt-in before the yes: detect storage without the probe write.
      const optIn = this.consent === 'opt_in';
      this._storage = detectStorage(opts.storage, !optIn);
      // Under a playtest the server decides the device id from the token, so
      // nothing is read from or written to the player's own storage.
      this._playtestToken = readPlaytestToken(this._storage);
      /**
       * Whether the player has agreed. Always true with 'opt_out'. With
       * 'opt_in', true once `ravensight_optin` is stored (or under a
       * playtest, where the player is a persona and nothing is stored).
       */
      this._consented = !optIn || Boolean(this._playtestToken) || this._readOptIn(this._storage);
    } else {
      this._storage = opts.storage || new MemoryStorage();
      this._playtestToken = null;
      this._consented = false;
      if (!this.optional && typeof console !== 'undefined') {
        console.warn(
          '[ravensight] no ingestKey, so analytics is off for this client (pass optional: true to silence this line)',
        );
      }
    }
    /** Set by setDeviceId before the opt-in yes: stored once the player agrees. */
    this._deviceIdUnsaved = false;

    // identify(): the game's own account, sent only as a salted hash.
    /** { salt, accountHash } once hashed; stored under `ravensight_identity` when allowed. */
    this._identity = null;
    /** A valid account id waiting for the salt or the player's yes. Memory only, never stored. */
    this._heldAccountId = null;
    /** The game's identify salt: undefined until a session answer, null when the answer had none. */
    this._identifySalt = undefined;
    /** Bumped whenever the identity is replaced or forgotten, so a late answer changes nothing. */
    this._identifyGeneration = 0;
    /** Session tokens identify was sent on for the current identity: never twice on one session. */
    this._identifySentOn = new Set();
    /** Counts identify() calls, so the last of several un-awaited calls wins. */
    this._identifyCalls = 0;
    /** A 404 or invalid_account_hash: no more tries this launch. */
    this._identifyStopped = false;
    /** One no_session answer: the next session tries once more. Cleared by any other answer or a reset. */
    this._identifyNoSessionRetried = false;
    /** A second no_session in a row: no more tries until resetIdentity() (or the identity is forgotten). */
    this._identifyNoSessionStopped = false;
    this._identifyBugWarned = false;
    if (this._hasKey && this._consented && !this._playtestToken && opts.ownSession !== false) this._identity = this._readIdentity();

    if (opts.ownSession !== undefined && typeof opts.ownSession !== 'boolean') {
      throw new TypeError('Ravensight: `ownSession` must be true or false');
    }
    /**
     * False for a server that tracks for many players: no session is ever
     * opened for the client itself, and track() and joinSession() need a
     * per-call `{ deviceId }`. Default true.
     */
    this.ownSession = opts.ownSession !== false;
    if (!this.ownSession && opts.deviceId != null) {
      throw new TypeError(
        'Ravensight: `deviceId` cannot be combined with `ownSession: false`; pass `{ deviceId }` on each call instead',
      );
    }

    if (!this.ownSession) this.deviceId = null;
    else if (opts.deviceId) this.deviceId = String(opts.deviceId);
    else if (!this._hasKey || !this._consented) this.deviceId = null;
    else this.deviceId = this._playtestToken ? 'dev_' + randomId() : this._loadOrCreateDeviceId();

    /** Local opt out. Combined with the server kill switch by `isActive`. */
    this.enabled = this._consented && (opts.enabled === undefined ? true : Boolean(opts.enabled));
    /** Server kill switch from GET /settings. Assumed on until told otherwise. */
    this.trackingEnabled = true;
    this.initialized = false;
    /** init() was called while waiting for the opt-in yes: the yes runs it. */
    this._initRequested = false;
    this._initPromise = null;

    /**
     * One cached session per device id, least recently used first:
     * deviceId -> { token, expiresAt, promise, joinToken }.
     */
    this._sessions = new Map();
    this._configs = new Map();
    this._configRequests = new Map();
    this._configGeneration = 0;
    this.onConfigReady = typeof opts.onConfigReady === 'function' ? opts.onConfigReady : null;

    this.queue = [];
    /** Events handed to a keepalive or beacon send as the page went away: persisted, never resent this page life. */
    this._unconfirmed = [];
    this._queueStore = null;
    this._queueOpened = false;
    this._persistPending = false;
    /** Set by a 403 on a track request: sending stops until the next launch, events stay queued. */
    this._sendBlocked = false;
    /** Until when a server Retry-After holds: never cut short, not even by flush(). */
    this._retryAfterUntil = 0;
    /** deviceId -> { generation, keys } of experiments exposed in that device's session. */
    this._exposures = new Map();
    /** deviceId -> how many sessions have replaced the first one this launch. */
    this._sessionGenerations = new Map();
    this.stats = {
      queued: 0,
      sent: 0,
      dropped: 0,
      flushes: 0,
      sessions: 0,
      sessionsEvicted: 0,
      /** Events read back from the persisted queue at start. */
      restored: 0,
      /** Persisted events dropped at start as older than 89 days. */
      expired: 0,
      /** The last failed request: { code, status, at } with `at` in epoch ms, or null. */
      lastError: null,
      /** Errors captured automatically and queued. */
      errorsCaptured: 0,
      /** Automatic captures dropped on the device by the caps. */
      errorsCapped: 0,
      /** identify(): requests sent and the last refused or failed answer, { code, status, at }. */
      identify: { sent: 0, lastError: null },
    };

    // Automatic error capture. Installed at construction with a key and
    // consent, so boot errors are caught; at most 5 are held in memory until
    // the first settings or session answer says capture is on, and dropped
    // unsent if it says off. Never with the game's errorCapture.enabled false.
    this.captureErrors = opts.captureErrors === undefined ? true : Boolean(opts.captureErrors);
    this.captureDeadClicks = opts.captureDeadClicks === undefined ? true : Boolean(opts.captureDeadClicks);
    if (opts.captureRequestHosts != null && !Array.isArray(opts.captureRequestHosts)) {
      throw new TypeError('Ravensight: `captureRequestHosts` must be an array of host names');
    }
    this.captureRequestHosts = (opts.captureRequestHosts || [])
      .filter(isNonEmptyString)
      .map((host) => host.trim().toLowerCase());
    /**
     * 4xx statuses a game expects as part of its own flow (a REST backend's
     * 401, 402 or 409): never captured, so never sent or billed. Only 400 to
     * 499: a 5xx or a network failure is always a real failure.
     */
    this.ignoreRequestStatuses = readIgnoredStatuses(opts.ignoreRequestStatuses);
    /** The game's switches from the settings and session answers. Absent means enabled, no trail. */
    this.errorCapture = { enabled: true, trail: false };
    this._errorHooked = false;
    /** True once a settings or session answer has been read. */
    this._errorAnswered = false;
    /** Captures waiting for that answer, at most MAX_BOOT_ERRORS. */
    this._bootErrors = [];
    this._trail = [];
    this._errorCaps = { total: 0, perKey: new Map(), trails: 0, console: 0, deadClick: 0, tokens: ERROR_CAPS.perMinute, refilledAt: this._clock() };
    this._deadClickMs = Number(opts._deadClickMs) > 0 ? Number(opts._deadClickMs) : DEAD_CLICK_MS;
    /** Set while the SDK queues its own capture, so it is not a track call or trail line. */
    this._internalTrack = false;
    if (this._hasKey) sdkApiUrls.add(this.apiUrl);

    this._disposed = false;
    this._disposing = false;
    this._disposePromise = null;
    this._flushing = false;
    this._flushPromise = null;
    /** Events in the batch request currently awaiting an answer. */
    this._inflightSize = 0;
    this._timer = null;
    this._nextAttemptAt = 0;
    this._backoffMs = DEFAULT_RETRY_MS;
    this._listenersBound = false;
    this._onVisibilityChange = null;
    this._onPageHide = null;
    this._pageHideBound = false;
    this._exitSent = false;
    this._startSent = false;
    /** Set when the settings check or POST /session refuses the key. Ends the run. */
    this._invalidKey = false;
    this._invalidKeyWarned = false;
    /** event + key pairs already warned about in debug mode. */
    this._reservedWarned = new Set();
    /** Event names already warned about for a trackAt position that is not two finite numbers. */
    this._positionWarned = new Set();
    /** Set by a 403 playtest_job_closed. Permanent for this client. */
    this._playtestClosed = false;

    // Sampled positions: off until a settings or session answer gives an interval
    // and the game calls samplePositions().
    this.positionSampling = { intervalSeconds: 0 };
    this._positionGetter = null;
    this._positionTimer = null;
    this._positionTimerSeconds = 0;
    this._positionSamples = { generation: -1, count: 0 };
    this._positionShapeWarned = false;
    this._positionThrowWarned = false;

    // Read the persisted queue before anything new is queued, so restored
    // events keep their place ahead of this launch's own.
    this._openQueue();

    // Automatic lifecycle events, in a browser only: a Node client serves many
    // players and has no single game to start or exit. Never while inert or
    // before the opt-in yes.
    this.autoEvents = opts.autoEvents === undefined ? true : Boolean(opts.autoEvents);
    if (this.autoEvents && this.ownSession && isBrowser() && this._hasKey && this._consented) {
      this._bindPageHide();
      if (this.enabled) this._startSent = this.track('game_started');
    }

    // Opt-in per-session performance sampling, browser only. One `health`
    // event goes out on the first `pagehide`, never from the frame hook.
    // Per player, so never on a client without its own session.
    this.performance = this.ownSession && Boolean(opts.performance);
    this._fpsSamples = [];
    this._healthSent = false;
    this._healthBound = false;
    this._onHealthHide = null;
    this._onHealthShow = null;
    this._frameHandle = null;
    this._lastFrameTs = null;
    this._nextSampleAt = 0;
    this._bootMs = null;
    if (this.performance && isBrowser()) this._startPerformance();

    if (this._deviceIdCreated) this._captureUtm();
    this._syncErrorCapture();
  }

  /** True only while the client is running and collecting: a key, consent, not opted out, not switched off by the server, the key not refused, not disposed. */
  isEnabled() {
    return this.isActive;
  }

  /** True when events may actually be sent. */
  get isActive() {
    return this._canSend && !this._disposing;
  }

  /** Like isActive, but still true while dispose() delivers the last events. */
  get _canSend() {
    return (
      this._hasKey &&
      this._consented &&
      this.enabled &&
      this.trackingEnabled &&
      !this._invalidKey &&
      !this._playtestClosed &&
      !this._disposed
    );
  }

  /** True when a Ravensight Playtest token was found at construction. */
  get isPlaytest() {
    return Boolean(this._playtestToken);
  }

  /** The current id's session token, or null. Read only. */
  get sessionToken() {
    const entry = this._sessions.get(this.deviceId);
    return entry && entry.token ? entry.token : null;
  }

  /** When the current id's session expires, in epoch ms, or 0. Read only. */
  get sessionExpiresAt() {
    const entry = this._sessions.get(this.deviceId);
    return entry && entry.token ? entry.expiresAt : 0;
  }

  /** Milliseconds until the next allowed network attempt (0 when clear). */
  get retryInMs() {
    return Math.max(0, this._nextAttemptAt - this._clock());
  }

  /**
   * Reads the server kill switch, opens a session, and starts the flush timer.
   * Never throws on network failure: the SDK degrades to queue and retry.
   *
   * With `ownSession: false` it checks the settings and starts the flush
   * timer but opens no session, and resolves `sessionReady: false` with
   * reason `no_own_session`.
   *
   * `reason` says why the session is not ready: `no_key` (inert),
   * `no_consent` (opt-in, no yes yet), `disabled`, `invalid_key` (the run has
   * ended), `tracking_disabled`, `offline`, `rate_limited`, `session_failed`,
   * or null. Concurrent calls share one promise.
   *
   * `ready` is true when tracking is on and the client can send: its own
   * session is open, or it is a server (`ownSession: false`, reason
   * `no_own_session`), which is a healthy start. Check `ready`, not
   * `sessionReady`, to tell a working client from a failed one.
   *
   * @returns {Promise<{trackingEnabled: boolean, sessionReady: boolean, reason: string|null, ready: boolean}>}
   */
  init() {
    if (this._disposed || this._disposing) {
      return Promise.reject(new RavensightError('client disposed', 'disposed'));
    }
    // Concurrent calls (a game and a bridge, or the opt-in yes) share one run.
    if (this._initPromise) return this._initPromise;
    this._initPromise = this._init().finally(() => {
      this._initPromise = null;
    });
    return this._initPromise;
  }

  async _init() {
    // No key: inert. Nothing on the network, nothing stored.
    if (!this._hasKey) {
      return initResult(false, false, 'no_key');
    }

    // Opt-in and no yes yet: the yes (setEnabled(true)) runs init itself.
    if (!this._consented) {
      this._initRequested = true;
      this._log('waiting for the player to opt in, init() does nothing yet');
      return initResult(false, false, 'no_consent');
    }

    // Opted out: no settings check, no session, nothing on the network.
    if (!this.enabled) {
      this._log('client is disabled, init() does nothing');
      return initResult(false, false, 'disabled');
    }

    // The key was refused earlier in this run: the run has ended.
    if (this._invalidKey) {
      return initResult(false, false, 'invalid_key');
    }

    await this._openQueueAsync();
    await this._checkSettings();
    this.initialized = true;
    if (this._playtestClosed) this.trackingEnabled = false;

    if (this._invalidKey) {
      return initResult(false, false, 'invalid_key');
    }

    if (!this.trackingEnabled) {
      this._log('tracking disabled by server kill switch');
      this.queue.length = 0;
      return initResult(false, false, 'tracking_disabled');
    }

    let sessionReady = false;
    let reason = null;
    if (!this.ownSession) {
      // A server for many players: no session for the client itself. Each
      // player's session opens on that player's first call.
      reason = 'no_own_session';
    } else {
      try {
        await this._ensureSession();
        sessionReady = true;
      } catch (err) {
        reason = (err && err.reason) || 'session_failed';
        this._log('session not ready yet: ' + (err && err.message));
      }
    }

    if (this._invalidKey) {
      return initResult(false, false, 'invalid_key');
    }

    if (!this.trackingEnabled) {
      return initResult(false, false, 'tracking_disabled');
    }

    this._startTimer();
    this._bindLifecycle();
    this._syncErrorCapture();

    if ((sessionReady || !this.ownSession) && this.queue.length > 0) this._autoFlush();

    return initResult(true, sessionReady, reason);
  }

  /**
   * Queues an event. Safe to call before init(): events are held and sent once
   * a session exists. Returns false when tracking is off, and when the event
   * is dropped for data over MAX_EVENT_BYTES (one console warning per client,
   * stats.dropped and stats.lastError `event_too_large`). The queued data is
   * a copy of `data` carrying `rs_event_id`.
   *
   * `options.deviceId` sends this one event as another device, so one Node
   * client can serve many players. Each device gets its own session. With
   * `ownSession: false` it is required: a TypeError without it.
   */
  track(event, data, options) {
    if (typeof event !== 'string' || event.trim() === '') {
      throw new TypeError('Ravensight: `event` must be a non-empty string');
    }
    const deviceId = this._callDeviceId(options, 'track()');
    if (!this.isActive) return false;
    if (this.debug && data && typeof data === 'object') this._checkReservedKeys(event, data);

    // A copy, never the caller's own object, carrying the id the server
    // dedupes on. It lives inside the data, so a resend carries the same id.
    // A throwing getter or a cycle cannot be sent either: dropped the same way.
    let payload = null;
    let bytes = Infinity;
    try {
      payload = Object.assign({}, data && typeof data === 'object' ? data : {});
      // Exposure tags are added when the event is queued, so an event sent
      // later from the persisted queue keeps the variant it happened under.
      // A well formed tag of the game's own is left alone.
      for (const [key, variant] of this._exposureTags(deviceId)) {
        const name = 'rs_exp_' + key;
        if (!(typeof payload[name] === 'string' && VARIANT_NAME.test(payload[name]))) payload[name] = variant;
      }
      payload.rs_event_id = this._nextEventId(deviceId);
      bytes = eventDataBytes(payload);
    } catch (_err) {
      payload = null;
    }
    if (!payload || !(bytes <= MAX_EVENT_BYTES)) {
      const code = payload ? 'event_too_large' : 'event_not_serializable';
      this.stats.dropped += 1;
      this._recordError(code, 0);
      if (!this._tooLargeWarned && typeof console !== 'undefined') {
        this._tooLargeWarned = true;
        console.warn(
          '[ravensight] dropped event "' + event + '" (' + code + '): its data must serialize to at most ' +
            MAX_EVENT_BYTES + ' bytes of JSON (further drops are not logged)',
        );
      }
      return false;
    }

    // Unix milliseconds, assigned now and never at send time. The origin is
    // the session this event belongs to; events tracked before the first
    // session opens get it when that session opens.
    const entry = this._sessions.get(deviceId);
    const auto = this._internalTrack;
    const item = {
      event,
      data: payload,
      timestamp: Math.floor(this._clock()),
      deviceId,
      origin: entry && entry.token && entry.origin ? entry.origin : null,
    };
    if (auto) item.auto = true;
    if (!this._enqueue(item)) {
      this.stats.dropped += 1;
      return false;
    }
    this.stats.queued += 1;
    this._schedulePersist();
    if (!auto && this._errorHooked) {
      noteActivity();
      this._trailLine('track', event);
    }

    if (this.queue.length >= MAX_BATCH_SIZE) this._autoFlush();
    return true;
  }

  /**
   * The device a call is about: `options.deviceId` when given (a non-empty
   * string, else a TypeError), otherwise the client's own id. With
   * `ownSession: false` there is no own id, so `options.deviceId` is
   * required.
   */
  _callDeviceId(options, method) {
    if (options && options.deviceId !== undefined) {
      if (!isNonEmptyString(options.deviceId)) {
        throw new TypeError('Ravensight: `deviceId` must be a non-empty string');
      }
      return options.deviceId;
    }
    if (!this.ownSession) {
      throw new TypeError(
        'Ravensight: this client has `ownSession: false`, so ' + method +
          " needs the player's `{ deviceId }`",
      );
    }
    return this.deviceId;
  }

  /** With `ownSession: false`, refuses a call that acts for the client's own player. */
  _requireOwnSession(method) {
    if (!this.ownSession) {
      throw new RavensightError(
        method + ' acts for the client\'s own player, and this client has `ownSession: false`',
        'no_own_session',
      );
    }
  }

  /**
   * track() with a position for Level heatmaps. `position` is `{ x, y }` in the
   * game's own world units, y growing downward; they are sent as the reserved
   * keys rs_x and rs_y on a copy of `data`, and win over the same keys in it.
   * When either coordinate is not a finite number the event is still sent,
   * without rs_x and rs_y (debug mode warns once per event name). Returns what
   * track returns; the event name and options follow track's rules.
   */
  trackAt(event, position, data, options) {
    const props = data && typeof data === 'object' ? { ...data } : {};
    let x;
    let y;
    try {
      if (position && typeof position === 'object') {
        x = position.x;
        y = position.y;
      }
    } catch (_err) {
      x = undefined;
    }
    if (Number.isFinite(x) && Number.isFinite(y)) {
      props.rs_x = x;
      props.rs_y = y;
    } else {
      delete props.rs_x;
      delete props.rs_y;
      if (this.debug && typeof event === 'string' && !this._positionWarned.has(event)) {
        this._positionWarned.add(event);
        if (typeof console !== 'undefined') {
          console.warn(
            '[ravensight] event "' + event + '": trackAt needs { x, y } as finite numbers; ' +
              'sent without rs_x and rs_y (further bad positions for this event are not logged)',
          );
        }
      }
    }
    return this.track(event, props, options);
  }

  // --- Sampled positions --------------------------------------------------

  /**
   * Sample where the player is, at the interval the game's settings give
   * (`positionSampling.intervalSeconds` on the settings and session answers;
   * absent or 0 is off, so nothing is sent until the studio turns it on).
   * `getPosition()` returns `{ x, y, level }`, or null when there is nothing to
   * sample (a menu, a cutscene). Each sample is one `rs_position` event with
   * `rs_kind: 'position'`, sent through track(), so consent, the queue and
   * batching apply. At most MAX_POSITION_SAMPLES a session, none while the
   * client is inactive or a web page is hidden. Calling it again replaces the
   * getter. Returns false when `getPosition` is not a function or after dispose().
   * @param {() => ({x: number, y: number, level: string} | null | undefined)} getPosition
   * @returns {boolean}
   */
  samplePositions(getPosition) {
    if (typeof getPosition !== 'function' || this._disposing || this._disposed || !this.ownSession) return false;
    this._positionGetter = getPosition;
    this._syncPositionTimer();
    return true;
  }

  /** Stops sampling positions. Safe to call at any time. */
  stopSamplingPositions() {
    this._positionGetter = null;
    this._syncPositionTimer();
  }

  /** True while a sampling timer is running. */
  get samplingPositions() {
    return this._positionTimer !== null;
  }

  /** Reads `positionSampling: { intervalSeconds }` from a settings or session answer. Absent or unknown is off. */
  _readPositionSampling(body) {
    const answer = body && body.positionSampling;
    const seconds = answer && typeof answer === 'object' ? answer.intervalSeconds : 0;
    this.positionSampling = { intervalSeconds: POSITION_SAMPLE_SECONDS.includes(seconds) ? seconds : 0 };
    this._syncPositionTimer();
  }

  /** Starts, restarts or stops the sampling timer to match the getter, the interval and the client state. */
  _syncPositionTimer() {
    const seconds = this.positionSampling.intervalSeconds;
    const want = Boolean(this._positionGetter) && seconds > 0 && !this._disposing && !this._disposed;
    if (this._positionTimer !== null && (!want || this._positionTimerSeconds !== seconds)) {
      clearInterval(this._positionTimer);
      this._positionTimer = null;
      this._positionTimerSeconds = 0;
    }
    if (want && this._positionTimer === null) {
      // Never faster than one a second, whatever the answer said.
      this._positionTimer = setInterval(() => this._samplePosition(), Math.max(1, seconds) * 1000);
      if (this._positionTimer && typeof this._positionTimer.unref === 'function') this._positionTimer.unref();
      this._positionTimerSeconds = seconds;
    }
  }

  /** One tick: asks the game where the player is and sends one sample. Never throws. */
  _samplePosition() {
    if (!this._positionGetter || !this.isActive) return false;
    if (isBrowser() && typeof document !== 'undefined' && document.hidden) return false;
    const generation = this._generation(this.deviceId);
    if (this._positionSamples.generation !== generation) this._positionSamples = { generation, count: 0 };
    if (this._positionSamples.count >= MAX_POSITION_SAMPLES) return false;
    let position;
    try {
      position = this._positionGetter();
    } catch (err) {
      if (!this._positionThrowWarned) {
        this._positionThrowWarned = true;
        if (typeof console !== 'undefined') console.warn('[ravensight] samplePositions: getPosition threw; no sample sent (further throws are not logged)', err);
      }
      return false;
    }
    if (position === null || position === undefined) return false;
    let x;
    let y;
    let level;
    try {
      if (typeof position === 'object') ({ x, y, level } = position);
    } catch (_err) {
      x = undefined;
    }
    if (!Number.isFinite(x) || !Number.isFinite(y) || !isNonEmptyString(level)) {
      if (!this._positionShapeWarned) {
        this._positionShapeWarned = true;
        if (typeof console !== 'undefined') {
          console.warn('[ravensight] samplePositions: getPosition must return { x, y, level } with finite numbers and a level name, or null; no sample sent (further bad positions are not logged)');
        }
      }
      return false;
    }
    if (!this.track('rs_position', { rs_kind: 'position', rs_x: x, rs_y: y, level })) return false;
    this._positionSamples.count += 1;
    return true;
  }

  // --- Typed events -------------------------------------------------------
  //
  // Thin builders over track(): they set the reserved rs_ properties and call
  // it, so queueing, batching, retries and opt out are unchanged. They return
  // what track returns and never throw on bad input; the server flags a wrong
  // value with rs_invalid. `data` is merged first, so reserved keys win, and
  // `event` overrides the default event name. The second argument is track's
  // own options ({ deviceId }).

  /** rs_amount is whole minor units (499 is 4.99), an integer or a digit string. */
  trackPurchase(options, trackOptions) {
    const o = options || {};
    const currency = typeof o.currency === 'string' ? o.currency.toUpperCase() : o.currency;
    const props = this._typed('purchase', {
      rs_amount: o.amount,
      rs_currency: currency,
      rs_item_type: o.itemType,
      rs_item_id: o.itemId,
      rs_cart: o.cart,
      rs_transaction_id: o.transactionId,
    }, o.data);
    return this.track(o.event || 'purchase', props, trackOptions);
  }

  /** flow is 'source' or 'sink'; rs_amount is a plain number, not money. */
  trackResource(options, trackOptions) {
    const o = options || {};
    const props = this._typed('resource', {
      rs_flow: o.flow,
      rs_resource: o.resource,
      rs_amount: o.amount,
      rs_item_type: o.itemType,
      rs_item_id: o.itemId,
    }, o.data);
    return this.track(o.event || 'resource_' + o.flow, props, trackOptions);
  }

  /** status is 'start', 'complete' or 'fail'. */
  trackProgression(options, trackOptions) {
    const o = options || {};
    const props = this._typed('progression', {
      rs_status: o.status,
      rs_p1: o.p1,
      rs_p2: o.p2,
      rs_p3: o.p3,
      rs_score: o.score,
    }, o.data);
    return this.track(o.event || 'progression_' + o.status, props, trackOptions);
  }

  /** severity is 'debug', 'info', 'warning', 'error' or 'critical'. Message is cut to 200 characters, stack to 2000, errorType to 100. */
  trackError(options, trackOptions) {
    const o = options || {};
    const props = this._typed('error', {
      rs_severity: o.severity,
      rs_message: cutText(o.message, MAX_MESSAGE_CHARS),
      rs_stack: cutText(o.stack, MAX_STACK_CHARS),
      rs_error_type: cutText(o.errorType, MAX_ERROR_TYPE_CHARS),
    }, o.data);
    // A server for many players never sends a trail: the one ring would mix players.
    if (!this.ownSession && props && typeof props === 'object') delete props.rs_trail;
    return this.track(o.event || 'error', props, trackOptions);
  }

  /**
   * One ad lifecycle step. `format` is one of AD_FORMATS, `result` one of
   * AD_RESULTS. `options.revenueMicros` is whole micros of
   * `options.currency` as a digit string (use microsFromDecimalString or
   * microsFromRevenue, never `value * 1e6`), sent only with `shown`.
   * Returns false, sending nothing, for a value the server would flag:
   * revenue without a currency, revenue on another result, a malformed
   * network, format, result, placement, micros or currency.
   */
  trackAd(network, format, result, options = {}, trackOptions) {
    const o = options || {};
    if (!textIn(network, 1, 64) || !AD_FORMATS.includes(format) || !AD_RESULTS.includes(result)) {
      return this._refuseTyped('ad', 'network, format or result is not valid');
    }
    if (o.placement != null && !textIn(o.placement, 1, 100)) return this._refuseTyped('ad', 'placement must be 1 to 100 characters');
    const hasRevenue = o.revenueMicros != null && o.revenueMicros !== '';
    let micros;
    let currency;
    if (hasRevenue) {
      micros = typeof o.revenueMicros === 'number' && Number.isSafeInteger(o.revenueMicros) && o.revenueMicros >= 0
        ? String(o.revenueMicros) : o.revenueMicros;
      if (typeof micros !== 'string' || !/^\d{1,18}$/.test(micros)) return this._refuseTyped('ad', 'revenueMicros must be a digit string of 1 to 18 digits');
      currency = typeof o.currency === 'string' ? o.currency.toUpperCase() : o.currency;
      if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return this._refuseTyped('ad', 'revenue needs a 3 letter currency');
      if (result !== 'shown') return this._refuseTyped('ad', 'revenue goes on the shown result only');
    } else if (o.currency != null && o.currency !== '') {
      return this._refuseTyped('ad', 'a currency needs a revenue');
    }
    const props = this._typed('ad', {
      rs_ad_network: network,
      rs_ad_format: format,
      rs_ad_placement: o.placement == null ? undefined : o.placement,
      rs_ad_result: result,
      rs_revenue_micros: micros,
      rs_currency: currency,
    }, o.data);
    return this.track(o.event || 'rs_ad', props, trackOptions);
  }

  /** A paid impression: trackAd(network, format, 'shown', { placement, revenueMicros, currency }). */
  trackAdRevenue(network, format, placement, revenueMicros, currency, trackOptions) {
    return this.trackAd(network, format, 'shown', {
      placement: placement == null || placement === '' ? undefined : placement,
      revenueMicros,
      currency,
    }, trackOptions);
  }

  /**
   * Where this install came from: `{ source, network?, campaign?, adset?,
   * creative?, touchTime? }`. Sent once per device id: a flag stored beside
   * the device id makes every later call return false, across restarts.
   * The server keeps the first record per device anyway.
   */
  setAttribution(options) {
    const o = options || {};
    if (!this.isActive || !isNonEmptyString(this.deviceId)) return false;
    if (!textIn(o.source, 1, 64)) return this._refuseTyped('attribution', 'source must be 1 to 64 characters');
    const fields = { rs_attr_source: o.source };
    const limits = { network: ['rs_attr_network', 100], campaign: ['rs_campaign', 200], adset: ['rs_adset', 200], creative: ['rs_creative', 200] };
    for (const [name, [key, max]] of Object.entries(limits)) {
      const value = o[name];
      if (value == null || value === '') continue;
      if (!textIn(value, 1, max)) return this._refuseTyped('attribution', name + ' must be 1 to ' + max + ' characters');
      fields[key] = value;
    }
    if (o.touchTime != null) {
      if (!Number.isSafeInteger(o.touchTime) || o.touchTime < 0) return this._refuseTyped('attribution', 'touchTime must be epoch milliseconds');
      fields.rs_touch_time = o.touchTime;
    }
    if (this._attributionSentFor === this.deviceId || this._readAttributionSent() === this.deviceId) return false;
    if (!this.track(o.event || 'rs_attribution', this._typed('attribution', fields))) return false;
    this._writeAttributionSent(this.deviceId);
    return true;
  }

  _readAttributionSent() {
    if (this._playtestToken) return null;
    try {
      return this._storage.getItem(ATTRIBUTION_SENT_KEY);
    } catch (_err) {
      return null;
    }
  }

  _writeAttributionSent(deviceId) {
    this._attributionSentFor = deviceId;
    if (this._playtestToken) return;
    try {
      this._storage.setItem(ATTRIBUTION_SENT_KEY, deviceId);
    } catch (_err) {
      // Blocked storage: sent once per client instead.
    }
  }

  /** On the first load of a new device id, the landing URL's UTM parameters as one attribution event. Nothing else is read. */
  _captureUtm() {
    if (!isBrowser() || !this._landingSearch || !this.isActive) return false;
    let params;
    try {
      params = new URLSearchParams(this._landingSearch);
    } catch (_err) {
      return false;
    }
    const pick = (name, max) => {
      const value = params.get(name);
      return value == null || value === '' ? undefined : value.slice(0, max);
    };
    const network = pick('utm_source', 100);
    const campaign = pick('utm_campaign', 200);
    const adset = pick('utm_term', 200);
    const creative = pick('utm_content', 200);
    if (network === undefined && campaign === undefined && adset === undefined && creative === undefined && pick('utm_medium', 1) === undefined) {
      return false;
    }
    return this.setAttribution({ source: 'utm', network, campaign, adset, creative, touchTime: Math.floor(this._clock()) });
  }

  _refuseTyped(kind, why) {
    this._log(kind + ' event not sent: ' + why);
    return false;
  }

  // --- Experiment exposure --------------------------------------------------

  /** How many sessions have replaced this device's first one in this launch. */
  _generation(deviceId) {
    return this._sessionGenerations.get(deviceId) || 0;
  }

  /** The experiments exposed in this device's current session that the latest config still runs. */
  _exposureTags(deviceId) {
    const exposure = this._exposures.get(deviceId);
    if (!exposure || exposure.generation !== this._generation(deviceId)) return [];
    const running = this._cachedConfig(deviceId)?.experiments || [];
    const tags = [];
    for (const row of running) {
      if (exposure.keys.has(row.key) && EXPERIMENT_KEY.test(row.key) && VARIANT_NAME.test(row.variant)) {
        tags.push([row.key, row.variant]);
      }
    }
    return tags;
  }

  /**
   * A typed config read: the first one in a session exposes every running
   * experiment (the config answer does not say which key belongs to which),
   * tags this session's later events and sends one `rs_exposure`.
   */
  _markExposed(deviceId, document) {
    const experiments = document && Array.isArray(document.experiments) ? document.experiments : [];
    if (experiments.length === 0 || !this.isActive) return;
    const generation = this._generation(deviceId);
    let exposure = this._exposures.get(deviceId);
    if (!exposure || exposure.generation !== generation) {
      exposure = { generation, keys: new Set() };
      this._exposures.set(deviceId, exposure);
    }
    let added = false;
    for (const row of experiments) {
      if (!exposure.keys.has(row.key)) {
        exposure.keys.add(row.key);
        added = true;
      }
    }
    if (added) this.track('rs_exposure', {}, deviceId === this.deviceId ? undefined : { deviceId });
  }

  // --- Persisted queue ------------------------------------------------------

  /** Whether this client may keep a queue on disk or in storage at all. */
  get _queueAllowed() {
    return this.persistQueue && this._hasKey && this._consented && !this._playtestToken;
  }

  /** Whether a stored queue may be read back: kept ones, and a server's old file once (see _drainOldQueue). */
  get _queueReadable() {
    return (this.persistQueue || this._drainOldQueue) && this._hasKey && this._consented && !this._playtestToken;
  }

  /** Opens the store and reads it back once. A bad file is an empty queue, never a crash. */
  _openQueue(modules) {
    if (this._queueOpened || !this._queueReadable) return;
    const store = makeQueueStore(this._storage, this._injectedStorage, this.ingestKey, this._queueDir, modules);
    if (!store) return;
    this._queueStore = store;
    this._queueOpened = true;
    let text = null;
    try {
      text = store.read();
    } catch (_err) {
      text = null;
    }
    const restored = this._parseQueue(text);
    if (!this.persistQueue) {
      // Read once into memory, then gone from storage: this client keeps no queue there.
      try {
        if (text) store.remove();
      } catch (_err) {
        // Nothing to remove.
      }
      this._queueStore = null;
    }
    if (restored.length > 0) {
      this.queue = restored.concat(this.queue);
      this.stats.restored += restored.length;
      while (this.queue.length > Math.min(this.maxQueueSize, MAX_PERSISTED_EVENTS)) {
        this.queue.shift();
        this.stats.dropped += 1;
      }
    }
  }

  /** Node without process.getBuiltinModule: load the file modules once, then open. */
  async _openQueueAsync() {
    if (this._queueOpened || !this._queueReadable || isBrowser() || this._injectedStorage) return;
    try {
      const loaded = await Promise.all([importNodeBuiltin('fs'), importNodeBuiltin('path'), importNodeBuiltin('os')]);
      this._openQueue({ fs: loaded[0], path: loaded[1], os: loaded[2] });
      this._schedulePersist();
    } catch (_err) {
      // No file system: the queue stays in memory.
    }
  }

  /** Queue items from the stored text: version 1 or 2, oldest first, 89 days, 500 events, unconfirmed past 23 hours dropped. */
  _parseQueue(text) {
    if (!text) return [];
    let doc;
    try {
      doc = JSON.parse(text);
    } catch (_err) {
      return [];
    }
    if (!doc || typeof doc !== 'object' || (doc.version !== 1 && doc.version !== 2) || !Array.isArray(doc.groups)) return [];
    const now = this._clock();
    const items = [];
    for (const group of doc.groups) {
      if (!group || !Array.isArray(group.events)) continue;
      const origin = doc.version === 2 && group.origin && typeof group.origin === 'object' && typeof group.origin.session === 'string'
        ? group.origin : null;
      const deviceId = isNonEmptyString(group.deviceId) ? group.deviceId : this.deviceId;
      // No own session: an event stored without a device has nobody to go as.
      if (!this.ownSession && !isNonEmptyString(deviceId)) continue;
      for (const raw of group.events) {
        if (!raw || !isNonEmptyString(raw.event)) continue;
        // A version 1 queue may hold seconds; read them as milliseconds.
        let timestamp = Number(raw.timestamp);
        if (!Number.isFinite(timestamp) || timestamp <= 0) continue;
        if (timestamp < 1e11) timestamp *= 1000;
        if (now - timestamp > MAX_QUEUE_AGE_MS) {
          this.stats.expired += 1;
          continue;
        }
        const unconfirmedAt = Number(raw.unconfirmedAt);
        if (Number.isFinite(unconfirmedAt) && unconfirmedAt > 0 && now - unconfirmedAt > UNCONFIRMED_RESEND_MS) continue;
        const data = raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data) ? raw.data : {};
        const item = { event: raw.event, data, timestamp, deviceId, origin };
        if (raw.auto === true) item.auto = true;
        // A trail never comes back from storage, even from an older file.
        if ('rs_trail' in data) delete data.rs_trail;
        if (Number.isFinite(unconfirmedAt) && unconfirmedAt > 0) item.unconfirmedAt = unconfirmedAt;
        items.push(item);
      }
    }
    if (items.length > MAX_PERSISTED_EVENTS) {
      this.stats.dropped += items.length - MAX_PERSISTED_EVENTS;
      items.splice(0, items.length - MAX_PERSISTED_EVENTS);
    }
    return items;
  }

  /** The queue as stored text, or '' when empty. Groups by device and origin, keeping order within each. */
  _serializeQueue() {
    const all = this._unconfirmed.concat(this.queue);
    if (all.length === 0) return '';
    const kept = all.slice(Math.max(0, all.length - MAX_PERSISTED_EVENTS));
    const groups = [];
    const byKey = new Map();
    for (const item of kept) {
      const key = item.deviceId + '\u0000' + (item.origin ? item.origin.session : '');
      let group = byKey.get(key);
      if (!group) {
        group = { deviceId: item.deviceId, events: [] };
        if (item.origin) group.origin = item.origin;
        byKey.set(key, group);
        groups.push(group);
      }
      // A trail is never written to storage: it stays in memory only.
      let data = item.data;
      if (data && Object.prototype.hasOwnProperty.call(data, 'rs_trail')) {
        data = Object.assign({}, data);
        delete data.rs_trail;
      }
      const event = { event: item.event, timestamp: item.timestamp, data };
      if (item.unconfirmedAt) event.unconfirmedAt = item.unconfirmedAt;
      if (item.auto) event.auto = true;
      group.events.push(event);
    }
    return JSON.stringify({ version: QUEUE_FORMAT_VERSION, groups });
  }

  /** Writes the queue once after the current burst of changes. */
  _schedulePersist() {
    if (!this._queueStore || this._persistPending) return;
    this._persistPending = true;
    const run = () => {
      this._persistPending = false;
      this._persistNow();
    };
    if (typeof queueMicrotask === 'function') queueMicrotask(run);
    else Promise.resolve().then(run);
  }

  /** Writes the queue now, atomically; an empty queue removes the entry. */
  _persistNow() {
    if (!this._queueStore) return false;
    try {
      const text = this._queueAllowed ? this._serializeQueue() : '';
      if (text) this._queueStore.write(text);
      else this._queueStore.remove();
      return true;
    } catch (_err) {
      // Full or blocked storage: the queue in memory is unaffected.
      return false;
    }
  }

  /** Extra data first, then the kind and every given typed key, so reserved keys win. */
  _typed(kind, fields, extra) {
    const props = extra && typeof extra === 'object' ? { ...extra } : {};
    props.rs_kind = kind;
    for (const key of Object.keys(fields)) {
      if (fields[key] !== undefined) props[key] = fields[key];
    }
    return props;
  }

  // --- Automatic error capture --------------------------------------------

  /** True while this client's error hooks are installed. */
  get capturingErrors() {
    return this._errorHooked;
  }

  /** Reads `errorCapture: { enabled, trail }` from a settings or session answer. Absent keeps what we had. */
  _readErrorCapture(body) {
    const answer = body && body.errorCapture;
    if (answer && typeof answer === 'object') {
      this.errorCapture = { enabled: answer.enabled !== false, trail: answer.trail === true };
      if (!this.errorCapture.trail) this._trail.length = 0;
    }
    this._errorAnswered = true;
    this._readPositionSampling(body);
    this._syncErrorCapture();
    // Boot errors: sent now that capture is known to be on, else already discarded.
    const held = this._bootErrors.splice(0);
    if (this._errorHooked) for (const capture of held) this._captureAuto(capture);
  }

  /** Installs or removes this client's hooks to match its state. */
  _syncErrorCapture() {
    // Never with `ownSession: false`: a hook cannot tell which player an
    // error belongs to, so a server reports errors with trackError(..., { deviceId }).
    const want = this.ownSession && this.captureErrors && this.errorCapture.enabled && this.isActive;
    if (want && !this._errorHooked) {
      this._errorHooked = true;
      errorHooks.clients.add(this);
      installErrorHooks();
    } else if (!want && this._errorHooked) {
      this._errorHooked = false;
      this._trail.length = 0;
      this._bootErrors.length = 0;
      errorHooks.clients.delete(this);
      if (errorHooks.clients.size === 0) uninstallErrorHooks();
    }
  }

  /** Whether a console line at `level` would reach this client's trail or a capture. */
  _wantsConsole(level) {
    if (!this._errorHooked || !this.isActive) return false;
    if (this.errorCapture.trail) return true;
    if (level !== 'error') return false;
    if (!this._errorAnswered) return this._bootErrors.length < MAX_BOOT_ERRORS;
    const caps = this._errorCaps;
    return caps.console < ERROR_CAPS.console && caps.total < ERROR_CAPS.total;
  }

  /** Adds one line to the trail ring, when the game's trail switch is on. */
  _trailLine(level, text) {
    if (!this._errorHooked || !this.errorCapture.trail) return;
    const flat = preCut(text, MAX_TRAIL_LINE_CHARS * 4).replace(/\s+/g, ' ').trim();
    const line = '+' + Math.max(0, this._clock() - this._startedAt) + ' ' + level + ' ' + flat;
    this._trail.push(cleanText(line, MAX_TRAIL_LINE_CHARS));
    if (this._trail.length > TRAIL_LINES) this._trail.shift();
  }

  /** The trail as one string, oldest first, cut from the oldest end to 1,500 characters. */
  _trailText() {
    const lines = this._trail.slice();
    let text = lines.join('\n');
    while (text.length > MAX_TRAIL_CHARS && lines.length > 1) {
      lines.shift();
      text = lines.join('\n');
    }
    return cutText(text, MAX_TRAIL_CHARS);
  }

  /** Whether a request to this host may be captured: the page's own site, or a listed host. */
  _requestHostAllowed(url) {
    const host = String(url.hostname || '').toLowerCase();
    for (const listed of this.captureRequestHosts) {
      if (host === listed) return true;
      if (listed.startsWith('*.') && host.endsWith(listed.slice(1))) return true;
    }
    let pageHost = '';
    try {
      pageHost = location.hostname;
    } catch (_err) {
      return false;
    }
    return Boolean(pageHost) && siteOf(host) === siteOf(pageHost);
  }

  /** A failed request: `status` 0 is a network failure. */
  _captureRequest(info, status) {
    if (status >= 400 && status < 500 && this.ignoreRequestStatuses.includes(status)) return false;
    if (!this._requestHostAllowed(info.url)) return false;
    const message =
      info.method + ' ' + info.url.host + templatePath(info.url.pathname) + ' ' + (status > 0 ? status : 'network');
    return this._captureAuto({
      source: 'request',
      severity: status === 0 || status >= 500 ? 'error' : 'warning',
      message,
    });
  }

  /** A script, image, style or media file that failed to load. */
  _captureResource(info, tag) {
    if (!this._requestHostAllowed(info.url)) return false;
    return this._captureAuto({
      source: 'request',
      severity: 'warning',
      message: tag + ' ' + info.url.host + templatePath(info.url.pathname) + ' failed',
      type: 'ResourceError',
    });
  }

  /**
   * Queues one automatic capture after the device caps and the scrub.
   * Returns true when it was queued. Over a cap it is dropped silently.
   */
  _captureAuto(capture) {
    if (!this._errorHooked || !this.isActive) return false;
    if (!this._errorAnswered) {
      // Before the first answer: hold, unscrubbed caps applied later on release.
      // Console lines, 4xx requests, failed files and dead clicks never push
      // a thrown error or a failed request out: a full hold makes room for
      // one by dropping the oldest of the others. A console line is sent as
      // severity 'error' but keeps its lower place here.
      const held = this._bootErrors;
      if (held.length >= MAX_BOOT_ERRORS) {
        const at = isPriorityCapture(capture) ? held.findIndex((c) => !isPriorityCapture(c)) : -1;
        this.stats.errorsCapped += 1;
        if (at < 0) return false;
        held.splice(at, 1);
      }
      held.push(capture);
      return false;
    }
    const caps = this._errorCaps;
    const now = this._clock();
    // Token bucket: 6 a minute, refilled continuously.
    const perMs = ERROR_CAPS.perMinute / 60000;
    caps.tokens = Math.min(ERROR_CAPS.perMinute, caps.tokens + Math.max(0, now - caps.refilledAt) * perMs);
    caps.refilledAt = now;
    const capped = () => {
      this.stats.errorsCapped += 1;
      return false;
    };
    if (caps.total >= ERROR_CAPS.total || caps.tokens < 1) return capped();
    if (capture.source === 'console' && caps.console >= ERROR_CAPS.console) return capped();
    if (capture.source === 'dead_click' && caps.deadClick >= ERROR_CAPS.deadClick) return capped();

    const message = cleanText(capture.message == null ? '' : capture.message, MAX_MESSAGE_CHARS) || '(no message)';
    const stack = capture.stack ? cleanText(capture.stack, MAX_STACK_CHARS) : '';
    const type = capture.type ? cleanText(capture.type, MAX_ERROR_TYPE_CHARS) : '';
    const key = type + '\u0000' + messageTemplate(message) + '\u0000' + firstFrame(stack);
    const seen = caps.perKey.get(key) || 0;
    if (seen >= ERROR_CAPS.perKey) return capped();

    const props = {
      rs_kind: 'error',
      rs_severity: capture.severity,
      rs_message: message,
      rs_source: capture.source,
    };
    if (type) props.rs_error_type = type;
    if (stack) props.rs_stack = stack;
    const withTrail = this.errorCapture.trail && this._trail.length > 0 && caps.trails < ERROR_CAPS.trails;
    if (withTrail) props.rs_trail = this._trailText();

    this._internalTrack = true;
    let queued = false;
    try {
      queued = this.track('error', props);
    } finally {
      this._internalTrack = false;
    }
    if (!queued) return false;
    caps.total += 1;
    caps.tokens -= 1;
    caps.perKey.set(key, seen + 1);
    if (withTrail) caps.trails += 1;
    if (capture.source === 'console') caps.console += 1;
    if (capture.source === 'dead_click') caps.deadClick += 1;
    this.stats.errorsCaptured += 1;
    // The page or process may be about to end: write the queue now.
    if (this._queueStore) this._persistNow();
    return true;
  }

  // --- Performance sampling (opt in) --------------------------------------

  _startPerformance() {
    if (!this.isActive || this._healthBound) return;
    try {
      if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
        this._bootMs = Math.round(performance.now());
      }
    } catch (_err) {
      // Boot time is optional.
    }
    if (typeof window !== 'undefined' && window && typeof window.addEventListener === 'function') {
      this._onHealthHide = () => this._sendHealth();
      this._onHealthShow = (event) => {
        // A page restored from the back-forward cache is a new session.
        if (event && event.persisted) this._rearmHealth();
      };
      window.addEventListener('pagehide', this._onHealthHide);
      window.addEventListener('pageshow', this._onHealthShow);
      this._healthBound = true;
    }
    this._startFrameLoop();
  }

  /** Starts sampling frames, only while tracking is on and nothing was sent yet this session. */
  _startFrameLoop() {
    if (this._frameHandle !== null || this._healthSent || this._disposed) return;
    if (!this.isActive || typeof requestAnimationFrame !== 'function') return;
    this._lastFrameTs = null;
    this._frameHandle = requestAnimationFrame((ts) => this._onFrame(ts));
  }

  _stopFrameLoop() {
    if (this._frameHandle !== null && typeof cancelAnimationFrame === 'function') {
      try {
        cancelAnimationFrame(this._frameHandle);
      } catch (_err) {
        // ignore
      }
    }
    this._frameHandle = null;
  }

  /** A new session: forget the old samples and sample again. */
  _rearmHealth() {
    if (!this.performance || this._disposed) return;
    this._healthSent = false;
    this._fpsSamples = [];
    this._nextSampleAt = 0;
    this._startFrameLoop();
  }

  /** The frame hook: records one frame rate sample per second and schedules the next frame. Never sends. */
  _onFrame(ts) {
    this._frameHandle = null;
    if (this._healthSent || this._disposed) return;
    // Opted out: stop spending frames. setEnabled(true) starts the loop again.
    if (!this.isActive) return;
    if (this._lastFrameTs !== null) {
      const delta = ts - this._lastFrameTs;
      if (delta > 0 && ts >= this._nextSampleAt) {
        if (this._fpsSamples.length >= MAX_FPS_SAMPLES) this._fpsSamples.shift();
        this._fpsSamples.push(1000 / delta);
        this._nextSampleAt = ts + SAMPLE_INTERVAL_MS;
      }
    }
    this._lastFrameTs = ts;
    if (typeof requestAnimationFrame === 'function') {
      this._frameHandle = requestAnimationFrame((next) => this._onFrame(next));
    }
  }

  /** The rs_ health properties from the samples so far, or null when there are none. */
  _healthSummary() {
    if (this._fpsSamples.length === 0) return null;
    const sorted = this._fpsSamples.slice().sort((a, b) => a - b);
    const summary = {
      rs_kind: 'health',
      rs_fps_median: round2(quantile(sorted, 0.5)),
      rs_fps_p10: round2(quantile(sorted, 0.1)),
    };
    try {
      const mem = typeof performance !== 'undefined' && performance && performance.memory;
      if (mem && Number.isFinite(mem.usedJSHeapSize)) summary.rs_memory_mb = round2(mem.usedJSHeapSize / 1048576);
    } catch (_err) {
      // Memory is only exposed by some browsers.
    }
    if (this._bootMs !== null) summary.rs_boot_ms = this._bootMs;
    return summary;
  }

  /** Sends the one `health` event for this session, on the first pagehide. Nothing when no sample was taken. */
  _sendHealth() {
    if (this._healthSent || !this.isActive) return;
    this._healthSent = true;
    this._stopFrameLoop();
    const summary = this._healthSummary();
    if (!summary) return;
    if (!this.track('health', summary)) return;
    this._flushOnHidden(this._inflightSize);
  }

  _stopPerformance() {
    this._stopFrameLoop();
    if (this._healthBound) {
      try {
        window.removeEventListener('pagehide', this._onHealthHide);
        window.removeEventListener('pageshow', this._onHealthShow);
      } catch (_err) {
        // ignore
      }
      this._healthBound = false;
      this._onHealthHide = null;
      this._onHealthShow = null;
    }
  }

  /**
   * The next rs_event_id: the first 16 characters of the device id, the
   * client's start time in hex, an 8 hex character per-launch nonce and a
   * counter. Matches ^[A-Za-z0-9_-]{1,64}$.
   */
  _nextEventId(deviceId) {
    if (!this._eventNonce) this._eventNonce = randomHex(4);
    this._eventCounter += 1;
    return (
      eventIdPrefix(deviceId) + '-' +
      Math.max(0, Math.floor(this._startedAt / 1000)).toString(16) + '-' +
      this._eventNonce + '-' +
      this._eventCounter
    );
  }

  /**
   * Debug only: warns once per event and key about an `rs_kind` outside
   * RS_KINDS or an `rs_` key Ravensight does not read. Never throws.
   */
  _checkReservedKeys(event, data) {
    try {
      for (const key of Object.keys(data)) {
        if (!key.startsWith('rs_')) continue;
        let problem = null;
        if (key === 'rs_kind') {
          const value = data[key];
          if (!RS_KINDS.includes(value)) {
            problem =
              'rs_kind ' + JSON.stringify(value) + ' is not one of ' + RS_KINDS.join(', ') +
              '; the dashboard falls back to the event name';
          }
        } else if (!KNOWN_RS_KEYS.includes(key) && !key.startsWith('rs_exp_')) {
          problem = key + ' is not a key Ravensight reads; keys starting with rs_ are reserved';
        }
        if (!problem) continue;
        const seen = event + '\u0000' + key;
        if (this._reservedWarned.has(seen)) continue;
        this._reservedWarned.add(seen);
        if (typeof console !== 'undefined') console.warn('[ravensight] event "' + event + '": ' + problem);
      }
    } catch (_err) {
      // A diagnostic must never break tracking.
    }
  }

  /**
   * Sends queued events in batches of at most 50 until the queue drains or the
   * server asks us to back off. Events are only removed once accepted.
   *
   * @returns {Promise<{sent: number, queued: number, skipped?: string}>}
   */
  async flush(options = {}) {
    // An explicit flush cuts a backoff wait short; a server Retry-After is
    // never cut short. Timers and the batch threshold use _autoFlush.
    const respectBackoff = Boolean(options && options.respectBackoff);

    if (!this._canSend) return { sent: 0, queued: this.queue.length, skipped: 'inactive' };
    if (this.queue.length === 0) return { sent: 0, queued: 0 };
    if (this._flushing) return { sent: 0, queued: this.queue.length, skipped: 'in-progress' };
    if (this._sendBlocked) return { sent: 0, queued: this.queue.length, skipped: 'refused' };
    const now = this._clock();
    if (now < this._retryAfterUntil) return { sent: 0, queued: this.queue.length, skipped: 'retry_after' };
    if (now < this._nextAttemptAt) {
      if (respectBackoff) return { sent: 0, queued: this.queue.length, skipped: 'backoff' };
      this._nextAttemptAt = 0;
    }

    this._flushing = true;
    this._flushPromise = this._drain().finally(() => {
      this._flushing = false;
      this._flushPromise = null;
    });
    return this._flushPromise;
  }

  /** Waits out a flush already in flight, then forces one more. */
  async _flushAfterInflight() {
    if (this._flushPromise) await this._flushPromise.catch(noop);
    return this.flush();
  }

  /** A flush from a timer or the batch threshold: it waits out any backoff. */
  _autoFlush() {
    this.flush({ respectBackoff: true }).catch(noop);
  }

  /** Prepare once, then reuse this object for retries. Never captures the screen automatically. */
  async createReport(input = {}) {
    const bad = message => { throw new RavensightError(message, 'invalid_report'); };
    const payload = { clientId: input.clientId || randomId(), capturedAt: input.capturedAt ?? Math.floor(Date.now() / 1000),
      category: input.category || 'other', source: input.source || 'player', context: { ...(input.context || {}) } };
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(payload.clientId)) bad('Use a stable report clientId of 8 to 80 letters, digits, underscores or hyphens.');
    if (!FEEDBACK_CATEGORIES.includes(payload.category)) bad('Unknown report category.');
    if (!['player', 'tester'].includes(payload.source)) bad('Report source must be player or tester.');
    if (!Number.isSafeInteger(payload.capturedAt) || payload.capturedAt < Date.now() / 1000 - 86400 || payload.capturedAt > Date.now() / 1000 + 60) bad('Capture time must be within the last day.');
    for (const [key, max] of Object.entries({ message: 500, level: 100, expected: 500, steps: 1000, frequency: 80 })) {
      const value = input[key] ?? '';
      if (typeof value !== 'string' || value.length > max || (key === 'message' && !value.trim())) bad(`Invalid report ${key} (maximum ${max} characters).`);
      payload[key] = value.trim();
    }
    if (input.context != null && (typeof input.context !== 'object' || Array.isArray(input.context))) bad('Context must be a scalar object.');
    for (const [key, value] of Object.entries(payload.context)) {
      if (!/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(key) || !['string', 'boolean', 'number'].includes(typeof value) || (typeof value === 'number' && !Number.isFinite(value)) || String(value).length > 500) bad('Context must contain short scalar fields.');
    }
    if (new TextEncoder().encode(JSON.stringify(payload.context)).length > 8000) bad('Context exceeds 8 KB.');
    let image = null;
    if (input.screenshot != null) {
      const source = input.screenshot;
      const size = source instanceof Blob ? source.size : source.byteLength;
      if (!(source instanceof Blob || source instanceof Uint8Array || source instanceof ArrayBuffer) || !size || size > 1000000) bad('Screenshot must be a Blob, Uint8Array or ArrayBuffer of at most 1 MB.');
      const bytes = new Uint8Array(source instanceof Blob ? await source.arrayBuffer() : source instanceof ArrayBuffer ? source.slice(0) : source.slice());
      const png = bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71;
      const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
      const webp = String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP';
      if (!png && !jpeg && !webp) bad('Screenshot must be PNG, JPEG or WebP.');
      const subtle = globalThis.crypto?.subtle || (typeof process !== 'undefined' && process.versions?.node ? (await importNodeBuiltin('crypto')).webcrypto.subtle : null);
      if (!subtle) throw new RavensightError('Screenshot hashing needs Web Crypto (HTTPS or localhost in a browser).', 'crypto_unavailable');
      payload.sha256 = Array.from(new Uint8Array(await subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
      payload.image = true; payload.bytes = bytes.length;
      image = new Blob([bytes], { type: 'application/octet-stream' });
    }
    Object.freeze(payload.context);
    const report = Object.freeze({ clientId: payload.clientId, capturedAt: payload.capturedAt, hasScreenshot: !!image });
    this._reports ||= new WeakMap();
    this._reports.set(report, { payload: Object.freeze(payload), image, token: null, id: null, uploaded: false, pending: null });
    return report;
  }

  /** Captures only the supplied game canvas; call after the player's consent and preview before sending. */
  async captureScreenshot(canvas) {
    if (!canvas || !canvas.width || !canvas.height || typeof document === 'undefined') throw new RavensightError('Provide a nonempty game canvas in a browser.', 'invalid_canvas');
    const scale = Math.min(1, 1600 / canvas.width, 1600 / canvas.height);
    const output = document.createElement('canvas');
    output.width = Math.max(1, Math.round(canvas.width * scale));
    output.height = Math.max(1, Math.round(canvas.height * scale));
    const ctx = output.getContext('2d');
    if (!ctx) throw new RavensightError('Canvas capture is unavailable.', 'capture_failed');
    try {
      ctx.drawImage(canvas, 0, 0, output.width, output.height);
      for (const quality of [0.85, 0.7, 0.5]) {
        const blob = await new Promise(resolve => output.toBlob(resolve, 'image/jpeg', quality));
        if (blob?.size && blob.size <= 1000000) return blob;
      }
    } catch (_) { throw new RavensightError('The game canvas could not be captured. Cross-origin images may prevent capture.', 'capture_failed'); }
    throw new RavensightError('Screenshot exceeds 1 MB after encoding.', 'image_too_large');
  }

  _reportState(report) {
    const state = this._reports?.get(report);
    if (!state) throw new RavensightError('Prepare this report with createReport on the same SDK instance.', 'invalid_report');
    if (state.token && state.token !== this.sessionToken) throw new RavensightError('The original report session is no longer active.', 'report_session_changed');
    if (state.deviceId && state.deviceId !== this.deviceId) throw new RavensightError('The report belongs to a different player session.', 'report_session_changed');
    if (!this._hasKey) throw new RavensightError('No ingest key.', 'no_key');
    if (!this.isActive) throw new RavensightError('Tracking is disabled.', 'tracking_disabled');
    return state;
  }

  async _reportRequest(state, method, path, body) {
    this._reportState(state.report);
    const response = await this._request(method, path, { headers: { 'X-Session-Token': state.token }, body, signal: AbortSignal.timeout(30000) });
    if (response.status < 200 || response.status >= 300) throw new RavensightError(response.body?.message || 'Player report request failed.', this._errorCode(response, 'report_failed'), response.status);
    return response.body;
  }

  /** Returns complete or processing; processing is accepted, not yet visible in the inbox. No automatic retries or new session. */
  async submitReport(report) {
    const state = this._reportState(report);
    if (state.pending) return state.pending;
    state.report = report;
    state.pending = this._submitPreparedReport(state).finally(() => { state.pending = null; });
    return state.pending;
  }

  async _submitPreparedReport(state) {
    state.deviceId ||= this.deviceId;
    state.token ||= await this._ensureSession();
    const current = state.id
      ? await this._reportRequest(state, 'GET', `/reports/${encodeURIComponent(state.id)}`)
      : await this._reportRequest(state, 'POST', '/reports', state.payload);
    if (!current?.id || !['pending', 'processing', 'complete', 'canceled'].includes(current.status)) throw new RavensightError('Invalid report response.', 'invalid_response');
    state.id = current.id;
    if (!state.image || current.status !== 'pending') return current;
    if (!state.uploaded) {
      const grant = await this._reportRequest(state, 'POST', `/reports/${encodeURIComponent(state.id)}/upload`, {});
      // Upload host check, version 1, before any connection is opened. A
      // refused address sends nothing. The signed address is never logged.
      if (!isAllowedUploadUrl(grant?.url)) throw new RavensightError('Invalid upload URL.', 'invalid_upload');
      let url;
      try { url = new URL(grant.url); } catch (_) { throw new RavensightError('Invalid upload URL.', 'invalid_upload'); }
      if (url.protocol !== 'https:' || url.username || url.password || !grant.fields || typeof grant.fields !== 'object') throw new RavensightError('Invalid upload authorization.', 'invalid_upload');
      const form = new FormData();
      for (const [key, value] of Object.entries(grant.fields)) form.append(key, value);
      form.append('file', state.image, 'screenshot');
      this._reportState(state.report);
      let response;
      sdkUploadUrls.add(url.href);
      // redirect: 'error' never follows a redirect; a 3xx is a failed upload.
      try { response = await this._fetch(url.href, { method: 'POST', body: form, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(30000) }); }
      catch (_) { throw new RavensightError('Screenshot upload failed. Retry the same prepared report.', 'upload_failed'); }
      finally { sdkUploadUrls.delete(url.href); }
      if (response.status < 200 || response.status >= 300) throw new RavensightError('Screenshot upload failed. Retry the same prepared report.', 'upload_failed', response.status);
      state.uploaded = true;
    }
    return this._reportRequest(state, 'POST', `/reports/${encodeURIComponent(state.id)}/finalize`, {});
  }

  /** Poll explicitly while processing; keep using the same prepared report. */
  async getReportStatus(report) {
    const state = this._reportState(report);
    if (!state.id) throw new RavensightError('Submit the report first.', 'report_not_submitted');
    state.report = report;
    return this._reportRequest(state, 'GET', `/reports/${encodeURIComponent(state.id)}`);
  }

  async cancelReport(report) {
    const state = this._reportState(report);
    if (state.pending) throw new RavensightError('Wait for the current submission request.', 'report_busy');
    if (!state.id) return { canceled: false };
    state.report = report;
    return this._reportRequest(state, 'DELETE', `/reports/${encodeURIComponent(state.id)}`);
  }

  /**
   * Submits player feedback. Requires an active session.
   * @throws {RavensightError}
   */
  async submitFeedback(message, category, rating, options = {}) {
    if (typeof message !== 'string' || message.trim() === '') {
      throw new RavensightError('feedback message is empty', 'empty_message');
    }
    // null, undefined and '' all mean "not given".
    const hasCategory = category != null && category !== '';
    const hasRating = rating != null && rating !== '';
    if (hasCategory && !FEEDBACK_CATEGORIES.includes(category)) {
      throw new RavensightError(
        'feedback category must be one of: ' + FEEDBACK_CATEGORIES.join(', '),
        'invalid_category',
      );
    }
    if (hasRating && !(Number.isInteger(rating) && rating >= 1 && rating <= 5)) {
      throw new RavensightError('feedback rating must be an integer from 1 to 5', 'invalid_rating');
    }
    if (!this._hasKey) throw new RavensightError('no ingest key', 'no_key');
    if (!this.isActive) {
      throw new RavensightError('tracking is disabled', 'tracking_disabled');
    }

    const submissionId = options?.submissionId ?? randomId();
    if (typeof submissionId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(submissionId)) {
      throw new RavensightError('feedback submissionId must contain 8 to 80 letters, digits, underscores or hyphens', 'invalid_submission_id');
    }
    const payload = { message, submissionId };
    if (hasCategory) payload.category = category;
    if (hasRating) payload.rating = rating;

    const deviceId = this.deviceId, generation = this._configGeneration;
    const current = () => {
      if (!this.isActive || this.deviceId !== deviceId || this._configGeneration !== generation) {
        throw new RavensightError('feedback identity or consent changed', 'feedback_context_changed');
      }
    };
    const send = async () => {
      current();
      const token = await this._ensureSession(deviceId);
      current();
      return this._request('POST', '/feedback', {
        headers: { 'X-Session-Token': token },
        body: payload,
      });
    };

    let res = await send();
    if (res.status === 401) {
      current();
      this._invalidateSession(deviceId);
      res = await send();
    }

    if (res.status !== 201) {
      throw new RavensightError(
        'feedback submission failed (HTTP ' + res.status + ')',
        this._errorCode(res, 'feedback_failed'),
        res.status,
      );
    }
    return { ok: true };
  }

  /**
   * EXPERIMENTAL. Fetches AI generated design suggestions for this game.
   * Returns an empty array until the game has enough data. Shape may change.
   * @throws {RavensightError}
   */
  async fetchSuggestions() {
    if (!this._hasKey) throw new RavensightError('no ingest key', 'no_key');
    const res = await this._request('GET', '/agent/suggestions', {
      headers: { 'X-API-Key': this.ingestKey },
    });
    if (res.status !== 200) {
      throw new RavensightError(
        'fetch suggestions failed (HTTP ' + res.status + ')',
        this._errorCode(res, 'suggestions_failed'),
        res.status,
      );
    }
    const body = res.body;
    return body && Array.isArray(body.suggestions) ? body.suggestions : [];
  }

  /**
   * Local opt in/out. Disabling discards anything still queued so an opt out
   * does not leave player data sitting in memory.
   *
   * With consent 'opt_in', `true` is the player's yes: it is stored as
   * `ravensight_optin`, the device id is made, and an init() called before
   * the yes runs now. `false` removes the stored yes and keeps the device id
   * (resetDeviceId() forgets it). With 'opt_out' nothing is stored. Inert
   * (no key), only the flag changes and nothing is stored.
   */
  setEnabled(value) {
    const next = Boolean(value);
    // Opting out, or withdrawing consent, forgets the signed-in account.
    if (!next) this._forgetIdentity();
    if (this._hasKey && this.consent === 'opt_in' && !this._playtestToken) {
      if (next && !this._consented) {
        this._consented = true;
        this._writeOptIn(true);
        if (this.deviceId == null && this.ownSession) this.deviceId = this._loadOrCreateDeviceId();
        else if (this._deviceIdUnsaved) this._persistDeviceId(this.deviceId);
        this._deviceIdUnsaved = false;
        if (!this._identity && this._heldAccountId == null && this.ownSession) this._identity = this._readIdentity();
        this._openQueue();
      } else if (!next && this._consented) {
        this._consented = false;
        this._writeOptIn(false);
      }
    }
    if (next === this.enabled) {
      this._syncErrorCapture();
      return;
    }
    this.enabled = next;
    if (next) {
      this._writeIdentity();
      this._hashHeldAccount();
      this._sendIdentify();
    }
    if (!next) {
      this._configGeneration += 1;
      this._configs.clear();
      this.stats.dropped += this.queue.length;
      this.queue.length = 0;
      this._unconfirmed.length = 0;
      this._persistNow();
      this._stopTimer();
      this._stopFrameLoop();
    } else if (this.initialized && this.trackingEnabled) {
      this._startTimer();
      if (this.performance) this._startFrameLoop();
    } else if (this._initRequested && !this.initialized && !this._disposed && !this._disposing) {
      this._initRequested = false;
      this.init().catch(noop);
    }
    if (next && this.performance && isBrowser()) {
      this._startPerformance();
      this._startFrameLoop();
    }
    if (next && this._deviceIdCreated) this._captureUtm();
    this._syncErrorCapture();
  }

  /** The same as setEnabled, under the name the LÖVE SDK uses. */
  setTrackingEnabled(value) {
    this.setEnabled(value);
  }

  _readOptIn(storage) {
    try {
      return Boolean(storage) && storage.getItem(OPTIN_KEY) === '1';
    } catch (_err) {
      return false;
    }
  }

  _writeOptIn(yes) {
    try {
      if (yes) this._storage.setItem(OPTIN_KEY, '1');
      else if (typeof this._storage.removeItem === 'function') this._storage.removeItem(OPTIN_KEY);
      else this._storage.setItem(OPTIN_KEY, '0');
    } catch (_err) {
      // Blocked storage: the choice holds for this client only.
    }
  }

  /**
   * Changes the device id, for example once a player signs in. The switch is
   * immediate: nothing is flushed or waited for. Events already queued keep
   * the id they were tracked under and drain under that id's own session,
   * which stays cached. The new id is stored under `ravensight_device_id`
   * and its session opens on the next flush.
   *
   * @returns {Promise<{previousId: string, queuedUnderPreviousId: number}>}
   * @throws {TypeError} when `id` is not a non-empty string.
   * @throws {RavensightError} code `disposed` after dispose().
   */
  async setDeviceId(id) {
    if (this._disposed || this._disposing) throw new RavensightError('client disposed', 'disposed');
    this._requireOwnSession('setDeviceId()');
    if (!isNonEmptyString(id)) {
      throw new TypeError('Ravensight: `id` must be a non-empty string');
    }
    const previousId = this.deviceId;
    const queuedUnderPreviousId = this.queue.filter((item) => item.deviceId === previousId).length;
    if (id !== previousId) {
      this.deviceId = id;
      this._persistDeviceId(id);
      // Back on a device whose open session was never identified.
      this._sendIdentify();
    }
    return { previousId, queuedUnderPreviousId };
  }

  /**
   * Switches to a fresh random device id, so nothing links later events to
   * this install's earlier ones. Same semantics as setDeviceId.
   *
   * @returns {Promise<string>} the new id.
   */
  async resetDeviceId() {
    const next = 'dev_' + randomId();
    await this.setDeviceId(next);
    // Captured errors belong to the identity being forgotten: they leave the
    // queue and storage now (never one in a batch awaiting an answer).
    const keep = Math.min(this._inflightSize, this.queue.length);
    this.queue = this.queue.slice(0, keep).concat(this.queue.slice(keep).filter((item) => !item.auto));
    this._unconfirmed = this._unconfirmed.filter((item) => !item.auto);
    if (this._queueStore) this._persistNow();
    return next;
  }

  /**
   * The Ravensight campaign link this player arrived by, for a game that
   * learns it itself: a deep link, a universal link or App Link, or an
   * install referrer it already handles. A link's redirect adds
   * `rs_link=<link id>` to the studio's own https page, so the handler reads
   * `rs_link` from that address and passes it here. In a browser the SDK
   * already reads `rs_link` from the page address on its own.
   *
   * The id goes with the next session the client opens for its own player,
   * exactly as the page's does: once, cleared only when that session is
   * answered, never with a join token or a playtest session, under the same
   * key and consent rules, and never stored. A later call replaces a link
   * not yet sent.
   *
   * @param {string} linkId the link's id, 24 characters 0-9 and a-f.
   * @returns {boolean} true when the id was valid and will be sent; false,
   *   changing nothing, for anything else or after dispose().
   */
  setCampaignLink(linkId) {
    if (this._disposed || this._disposing) return false;
    const id = campaignLinkId(linkId);
    if (!id) return false;
    this._campaignLink = id;
    return true;
  }

  /**
   * Links this device to the game's own account once the player signs in, so
   * one person on two devices, or before and after sign-in, counts as one
   * player. Pass a random, high-entropy id (a random UUID or analytics id
   * stored with the account), never a sequential database key, an email, a
   * name or a handle: the salt reaches every client, so a guessable id can be
   * matched. The hash is a pseudonymous identifier to declare in the game's
   * privacy notice.
   *
   * Only `accountHash`, an HMAC-SHA256 of the id keyed with the game's
   * identify salt from the session answer, ever leaves the device or is
   * stored, beside the device id under `ravensight_identity`. The raw id is
   * held in memory only until that salt is known. Sent once per session with
   * the session token (one event on the usage meter per identified session);
   * the same account again sends nothing. A different account first does
   * resetIdentity(). It never enters the event queue or delays an event.
   * Inert without a key and held in memory before the opt-in yes.
   *
   * @param {string|number} accountId text, or a whole number used as its decimal digits.
   * @returns {Promise<void>} once the identity is set; the request is not awaited.
   * @throws {TypeError} with `code` `not_text`, `empty`, `too_long` (over 256
   *   UTF-8 bytes) or `looks_like_email` (any `@`). Nothing changes.
   * @throws {RavensightError} code `disposed` after dispose().
   */
  async identify(accountId) {
    if (this._disposed || this._disposing) throw new RavensightError('client disposed', 'disposed');
    this._requireOwnSession('identify()');
    const id = identifyAccountText(accountId);
    const call = ++this._identifyCalls;
    // A different account than the one stored or held: a sign-out first.
    if (!this._isSameAccount(id)) {
      await this.resetIdentity();
      // A later identify() ran meanwhile: the last call wins.
      if (call !== this._identifyCalls) return;
    }
    if (this._identifySalt === null) {
      this._log('identify is not offered by this server, nothing is sent this launch');
      return;
    }
    if (this._identifySalt === undefined || !this._identityAllowed) {
      // No salt this launch yet, or no key or consent: hold the id in memory
      // only, and hash it under whichever salt the session answer brings.
      this._heldAccountId = id;
      return;
    }
    if (!this._identity) {
      this._identity = { salt: this._identifySalt, accountHash: hmacSha256Hex(this._identifySalt, id) };
      this._writeIdentity();
    }
    this._heldAccountId = null;
    if (this.sessionTokenFor(this.deviceId)) this._sendIdentify();
    else if (this.initialized && this._canSend && this._mayOpenSessionNow()) this._ensureSession(this.deviceId).catch(noop);
  }

  /** No backoff, no server Retry-After and no blocked send: a session may be opened now. */
  _mayOpenSessionNow() {
    const now = this._clock();
    return !this._sendBlocked && now >= this._nextAttemptAt && now >= this._retryAfterUntil;
  }

  /**
   * For sign-out: forgets the stored or held account and switches to a fresh
   * device id exactly as resetDeviceId() does, so the next session is not
   * linked to the previous account. Sends nothing. With no account stored or
   * held it does nothing and keeps the device id.
   *
   * @returns {Promise<void>}
   * @throws {RavensightError} code `disposed` after dispose().
   */
  async resetIdentity() {
    if (this._disposed || this._disposing) throw new RavensightError('client disposed', 'disposed');
    // No player of its own, so no account to forget: nothing to do.
    if (!this.ownSession) return;
    if (!this._identity && this._heldAccountId == null && !this._hasIdentityOnDisk()) return;
    this._forgetIdentity();
    await this.resetDeviceId();
  }

  /** An identity saved by an earlier launch, read even before the opt-in yes (only to delete it). */
  _hasIdentityOnDisk() {
    if (!this._hasKey || this._playtestToken) return false;
    try {
      return Boolean(this._storage.getItem(IDENTITY_KEY));
    } catch (_err) {
      return false;
    }
  }

  /** True while an account is stored or held by identify(). The account id itself is never readable. */
  get isIdentified() {
    return Boolean(this._identity) || this._heldAccountId != null;
  }

  /** Whether identify may hash and store now: a key, consent, not opted out, not a playtest. */
  get _identityAllowed() {
    return this._hasKey && this._consented && this.enabled && !this._playtestToken;
  }

  /** True when `id` is the account already stored or held, or when none is. */
  _isSameAccount(id) {
    if (this._heldAccountId != null) return this._heldAccountId === id;
    if (this._identity) return hmacSha256Hex(this._identity.salt, id) === this._identity.accountHash;
    return true;
  }

  _forgetIdentity() {
    this._identifyGeneration += 1;
    this._identifySentOn.clear();
    this._identifyNoSessionRetried = false;
    this._identifyNoSessionStopped = false;
    this._heldAccountId = null;
    this._identity = null;
    // Also an identity on disk this launch never loaded (before the opt-in
    // yes). Never the player's storage in a playtest, never while inert.
    if (!this._hasKey || this._playtestToken) return;
    try {
      // Only when there is one: an opt-out with nothing saved writes nothing.
      if (this._storage.getItem(IDENTITY_KEY) == null) return;
      if (typeof this._storage.removeItem === 'function') this._storage.removeItem(IDENTITY_KEY);
      else this._storage.setItem(IDENTITY_KEY, '');
    } catch (_err) {
      // Blocked storage: nothing was kept there either.
    }
  }

  _readIdentity() {
    try {
      const parsed = JSON.parse(this._storage.getItem(IDENTITY_KEY));
      if (parsed && HEX64.test(parsed.salt) && HEX64.test(parsed.accountHash)) {
        return { salt: parsed.salt, accountHash: parsed.accountHash };
      }
    } catch (_err) {
      // Missing or unreadable: no identity.
    }
    return null;
  }

  _writeIdentity() {
    if (!this._identity || !this._identityAllowed) return;
    try {
      this._storage.setItem(IDENTITY_KEY, JSON.stringify(this._identity));
    } catch (_err) {
      // Blocked storage: the identity holds for this launch only.
    }
  }

  /**
   * Reads `identify.salt` from a session answer. The first answer decides
   * whether this server offers identify this launch; a salt other than the
   * stored one (another game's key) deletes the stored identity unsent. A
   * held id is hashed now.
   */
  _readIdentifySalt(body) {
    if (this._identifySalt === null) return;
    const salt = body && body.identify && typeof body.identify === 'object' ? body.identify.salt : null;
    if (!HEX64.test(salt)) {
      if (this._identifySalt === undefined) {
        this._identifySalt = null;
        this._heldAccountId = null;
        this._identifyGeneration += 1;
      }
      return;
    }
    this._identifySalt = salt;
    if (this._identity && this._identity.salt !== salt) {
      const held = this._heldAccountId;
      this._forgetIdentity();
      this._heldAccountId = held;
    }
    this._hashHeldAccount();
  }

  /** Hashes a held account id once the salt is known and storing is allowed. */
  _hashHeldAccount() {
    const salt = this._identifySalt;
    if (this._heldAccountId == null || typeof salt !== 'string' || !this._identityAllowed) return;
    this._identity = { salt, accountHash: hmacSha256Hex(salt, this._heldAccountId) };
    this._heldAccountId = null;
    this._writeIdentity();
  }

  /**
   * Sends the identity on the current device's open session, once per
   * session. Never awaited by a caller, never queued, never throws.
   */
  _sendIdentify(freshToken) {
    const identity = this._identity;
    if (!identity || identity.salt !== this._identifySalt || this._identifyStopped || this._identifyNoSessionStopped) return;
    if (!this._canSend || this._disposing) return;
    // A session that just opened is used as answered, whatever the device
    // clock says about its expiry.
    const token = freshToken || this.sessionTokenFor(this.deviceId);
    if (!token || this._identifySentOn.has(token)) return;
    this._identifySentOn.add(token);
    if (this._identifySentOn.size > 256) this._identifySentOn.delete(this._identifySentOn.values().next().value);
    this.stats.identify.sent += 1;
    const generation = this._identifyGeneration;
    const options = {
      headers: { 'X-API-Key': this.ingestKey, 'X-Session-Token': token },
      body: { accountHash: identity.accountHash },
    };
    try {
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        options.signal = AbortSignal.timeout(IDENTIFY_TIMEOUT_MS);
      }
    } catch (_err) {
      // No timeout signal: the request still ends with the connection.
    }
    this._request('POST', '/identify', options)
      .then((res) => this._identifyAnswered(res, generation))
      .catch(noop);
  }

  _identifyAnswered(res, generation) {
    const code = res.body && typeof res.body.error === 'string' ? res.body.error : null;
    if (res.status !== 200) {
      // Its own stat: never the delivery error in stats.lastError.
      this.stats.identify.lastError = { code: this._failureCode(res, 'identify_failed'), status: res.status, at: this._clock() };
    }
    // The server does not offer identify, or calls the hash malformed (a bug):
    // whatever identity is current, retrying this launch cannot help.
    if (res.status === 404) {
      this._identifyStopped = true;
      this._log('identify is not offered by this server, not retried this launch');
      return;
    }
    if (res.status === 400 && code === 'invalid_account_hash') {
      this._identifyStopped = true;
      if (!this._identifyBugWarned && typeof console !== 'undefined') {
        this._identifyBugWarned = true;
        console.warn('[ravensight] identify was refused as invalid_account_hash; not retried this launch');
      }
      return;
    }
    // A late answer for an identity since replaced or forgotten changes nothing.
    if (generation !== this._identifyGeneration) return;
    if (res.status === 200) {
      this._identifyNoSessionRetried = false;
      return;
    }
    if (res.status === 400 && code === 'no_session') {
      // Again once, when the next session opens; a second no_session in a row
      // stops it until resetIdentity() (a sign-out), not for the whole launch.
      if (this._identifyNoSessionRetried) {
        this._identifyNoSessionStopped = true;
        this._log('identify answered no_session twice in a row; not sent again until resetIdentity()');
      }
      this._identifyNoSessionRetried = true;
      return;
    }
    // 409 session_taken or synthetic_session, 429 identify_limited, rate_limited
    // or needs_funds, 5xx, timeout, offline: the identity is kept and this
    // session is not tried again; the next session tries once more.
    this._identifyNoSessionRetried = false;
  }

  /**
   * Joins a session opened elsewhere, typically the browser's, so server side
   * events for that player share its analytics session. `token` is the
   * browser's `rs.sessionToken`. The next session opened for `deviceId`
   * (default: the current id) carries it once; any session already cached
   * for that id is dropped. A refused join token falls back to a plain
   * session and is recorded as stats.lastError `invalid_join_token`.
   *
   * Idempotent per device id: repeating the token already joined for an id
   * does nothing and resolves `{ joined: false, reason: 'already_joined' }`.
   * A different token for the same id replaces the join. Otherwise the
   * session is opened now, bounded by the request timeout, and the promise
   * resolves `{ joined: true, synthetic }`, where `synthetic` is the server's
   * `true` or `false` (a persona account or not), or `null` when it did not
   * say. When the session cannot open, or the token is refused, it resolves
   * `{ joined: false, reason }` and never rejects. Read the answer later with
   * isSynthetic(deviceId).
   *
   * @returns {Promise<{joined: boolean, synthetic?: boolean|null, reason?: string}>}
   * @throws {TypeError} when `token` or `options.deviceId` is not a non-empty string.
   * @throws {RavensightError} code `disposed` after dispose().
   */
  joinSession(token, options) {
    if (this._disposed || this._disposing) throw new RavensightError('client disposed', 'disposed');
    if (!isNonEmptyString(token)) {
      throw new TypeError('Ravensight: `token` must be a non-empty string');
    }
    const deviceId = this._callDeviceId(options, 'joinSession()');
    if (!this._hasKey) return Promise.resolve({ joined: false, reason: 'no_key' });
    const entry = this._sessionEntry(deviceId);
    if (entry.joinedWith === token) {
      // Still opening: share the pending answer. Settled: nothing to do.
      if (entry.joinPending) return entry.joinPending;
      return Promise.resolve({ joined: false, reason: 'already_joined' });
    }
    entry.joinedWith = token;
    entry.joinToken = token;
    entry.synthetic = null;
    entry.token = null;
    entry.expiresAt = 0;
    const pending = this._awaitJoin(deviceId, entry, token).finally(() => {
      if (entry.joinPending === pending) entry.joinPending = null;
    });
    entry.joinPending = pending;
    return pending;
  }

  async _awaitJoin(deviceId, entry, token) {
    const replaced = { joined: false, reason: 'replaced' };
    const fail = (reason) => {
      if (entry.joinedWith === token) entry.joinedWith = null;
      return { joined: false, reason };
    };
    // In backoff: say so at once, with no request and no longer backoff.
    if (this._clock() < this._nextAttemptAt) return fail('offline');
    // An open already in flight cannot carry this token (it started before
    // the join). Let it finish, then open again with the join.
    if (entry.promise) {
      try {
        await entry.promise;
      } catch (err) {
        // Its failure is not this join's; the open below reports its own.
      }
    }
    if (entry.joinedWith !== token) return replaced;
    if (this._clock() < this._nextAttemptAt) return fail('offline');
    try {
      await this.session(deviceId);
    } catch (err) {
      if (entry.joinedWith !== token) return replaced;
      return fail((err && err.code) || 'session_failed');
    }
    const outcome = entry.joinOutcome;
    if (entry.joinedWith !== token || !outcome || outcome.token !== token) return replaced;
    if (!outcome.joined) return fail(outcome.reason);
    return { joined: true, synthetic: outcome.synthetic };
  }

  /**
   * Whether the server judged the session joined for `deviceId` (default: the
   * current id) to belong to a synthetic (persona) account: `true`, `false`,
   * or `null` when no join has settled or the server did not say.
   */
  isSynthetic(deviceId = this.deviceId) {
    const entry = this._sessions.get(deviceId);
    return entry && typeof entry.synthetic === 'boolean' ? entry.synthetic : null;
  }

  /**
   * Shuts the client down. The timer and page listeners stop at once and
   * track() returns false from the first call. By default the queue is then
   * flushed, bounded by `timeoutMs`, and in a browser one last best effort
   * keepalive or beacon request carries whatever is left. Anything still
   * queued after that is dropped and counted in stats.dropped.
   *
   * @returns {Promise<{sent: number, dropped: number}>}
   */
  dispose(options = {}) {
    if (this._disposePromise) return this._disposePromise.then(() => ({ sent: 0, dropped: 0 }));
    const opts = options || {};
    const flush = opts.flush === undefined ? true : Boolean(opts.flush);
    const timeoutMs = opts.timeoutMs == null ? DEFAULT_DISPOSE_TIMEOUT_MS : Number(opts.timeoutMs);

    this._disposing = true;
    this._stopTimer();
    this._syncPositionTimer();
    this._unbindLifecycle();
    this._syncErrorCapture();

    this._disposePromise = this._finishDispose(flush, timeoutMs);
    return this._disposePromise;
  }

  async _finishDispose(flush, timeoutMs) {
    let sent = 0;

    if (flush && this.queue.length > 0 && this._canSend) {
      const sentBefore = this.stats.sent;
      let timer = null;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs > 0 ? timeoutMs : 0);
      });
      try {
        await Promise.race([this._flushAfterInflight().catch(noop), timeout]);
      } finally {
        clearTimeout(timer);
      }
      sent += this.stats.sent - sentBefore;

      // Events in a batch that is still awaiting an answer stay at the head
      // of the queue. Their outcome is unknown, so they are never re sent
      // (that could deliver them twice) and are counted as dropped below.
      const inflight = this._inflightSize;
      if (this.queue.length > inflight && (this._env || isBrowser())) {
        const before = this.queue.length;
        if (this._flushOnHidden(inflight)) sent += before - this.queue.length;
      }
    }

    // With a persisted queue, what is left stays stored for the next launch
    // and is not lost. Without one it is dropped.
    const left = this.queue.length;
    const kept = this._queueStore && this._queueAllowed && this._persistNow() ? left : 0;
    const dropped = left - kept;
    this.stats.dropped += dropped;
    this.queue.length = 0;
    this._unconfirmed.length = 0;
    this._queueStore = null;
    this._disposed = true;
    this._sessions.clear();
    this._configGeneration += 1;
    this._configs.clear();
    return { sent, dropped, kept };
  }

  // --- Session ------------------------------------------------------------

  /** True when `deviceId` (default: the current id) has a session that has not expired. */
  isSessionValid(deviceId = this.deviceId) {
    const entry = this._sessions.get(deviceId);
    return Boolean(entry && entry.token) && this._clock() < entry.expiresAt - EXPIRY_SKEW_MS;
  }

  /** The cached session token for `deviceId` (default: the current id) while it is valid, else null. */
  sessionTokenFor(deviceId = this.deviceId) {
    return this.isSessionValid(deviceId) ? this._sessions.get(deviceId).token : null;
  }

  /**
   * Resolves with `{ token, expiresAt }` once `deviceId` (default: the current
   * id) has an open session, opening one if needed through the same path the
   * flush uses, so concurrent calls share one request. Rejects, never throws,
   * with a RavensightError whose `code` is the init reason: `no_key`,
   * `no_consent`, `invalid_key`, `tracking_disabled`, `offline`,
   * `rate_limited`, `session_failed`, `disabled` or `disposed` (also when dispose() runs mid-open), or
   * `session_failed` when a joinSession() race replaced the session mid-open.
   *
   * @returns {Promise<{token: string, expiresAt: number}>}
   */
  async session(deviceId = this.deviceId) {
    if (this._disposed || this._disposing) throw new RavensightError('client disposed', 'disposed');
    if (!this._hasKey) throw new RavensightError('no ingest key', 'no_key');
    if (!this._consented) throw new RavensightError('the player has not opted in', 'no_consent');
    if (!this.enabled) throw new RavensightError('client is disabled', 'disabled');
    if (this._invalidKey) throw new RavensightError('the ingest key was refused', 'invalid_key');
    if (!this.trackingEnabled || this._playtestClosed) {
      throw new RavensightError('tracking is disabled', 'tracking_disabled');
    }
    if (!isNonEmptyString(deviceId)) {
      throw new TypeError('Ravensight: `deviceId` must be a non-empty string');
    }
    let token;
    try {
      token = await this._ensureSession(deviceId);
    } catch (err) {
      const reason = (err && err.reason) || 'session_failed';
      throw new RavensightError((err && err.message) || 'session creation failed', reason, err && err.status);
    }
    if (this._disposed || this._disposing) throw new RavensightError('client disposed', 'disposed');
    const entry = this._sessions.get(deviceId);
    // The entry changed while opening (a joinSession race): there is no
    // expiry to report for this token, so say the open did not settle.
    if (!entry || entry.token !== token) {
      throw new RavensightError('session changed while opening', 'session_failed');
    }
    return { token, expiresAt: entry.expiresAt };
  }

  _invalidateSession(deviceId = this.deviceId) {
    const entry = this._sessions.get(deviceId);
    if (!entry) return;
    entry.token = null;
    entry.expiresAt = 0;
  }

  /** The cache entry for `deviceId`, created if absent and marked most recently used. */
  _sessionEntry(deviceId) {
    let entry = this._sessions.get(deviceId);
    if (entry) {
      this._sessions.delete(deviceId);
      this._sessions.set(deviceId, entry);
    } else {
      entry = {
        token: null,
        expiresAt: 0,
        promise: null,
        joinToken: null,
        joinedWith: null,
        joinOutcome: null,
        joinPending: null,
        synthetic: null,
        /** The /session answer's origin, stored with what is queued under it. */
        origin: null,
        /** { secret, offsetSeconds } on a signing session; memory only. */
        signing: null,
        opened: false,
      };
      this._sessions.set(deviceId, entry);
      // Never the entry being created: the caller is about to use it.
      this._evictSessions(deviceId);
    }
    return entry;
  }

  /**
   * Drops least recently used sessions past `maxSessions`. Never `keepId`,
   * the current id, one still opening, or one holding a join token not yet
   * used. When every entry is protected the cache stays over the bound until
   * one frees up, so `maxSessions` is a soft bound.
   */
  _evictSessions(keepId) {
    if (this._sessions.size <= this.maxSessions) return;
    for (const [id, entry] of this._sessions) {
      if (this._sessions.size <= this.maxSessions) break;
      if (id === keepId || id === this.deviceId || entry.promise || entry.joinToken) continue;
      this._sessions.delete(id);
      this.stats.sessionsEvicted += 1;
    }
  }

  /** Returns a valid session token for `deviceId`, creating one if needed. Deduplicated per id. */
  _ensureSession(deviceId = this.deviceId) {
    if (!this.ownSession && !isNonEmptyString(deviceId)) {
      // Never a session for the client itself (feedback, reports and the like).
      const err = new RavensightError('this client has `ownSession: false`: name the player\'s device', 'no_own_session');
      err.reason = 'no_own_session';
      return Promise.reject(err);
    }
    const entry = this._sessionEntry(deviceId);
    if (this.isSessionValid(deviceId)) return Promise.resolve(entry.token);
    if (entry.promise) return entry.promise;

    entry.promise = this._createSession(deviceId, entry).finally(() => {
      entry.promise = null;
    });
    return entry.promise;
  }

  async _createSession(deviceId, entry) {
    const joinToken = entry.joinToken;
    const headers = { 'X-API-Key': this.ingestKey };
    if (this._playtestToken) headers['X-Ravensight-Playtest'] = 'Bearer ' + this._playtestToken;
    const body = { deviceId, gameVersion: this.gameVersion, platform: this.platform, sdk: 'js/' + VERSION };
    if (joinToken) body.joinToken = joinToken;
    if (this.distribution) body.distribution = this.distribution;
    const device = this._deviceFields();
    if (device) body.device = device;
    // The page's own player only, never a playtest run, and once.
    const campaignLink = this._campaignLink && deviceId === this.deviceId && !this._playtestToken && !joinToken ? this._campaignLink : null;
    if (campaignLink) body.campaignLink = campaignLink;

    const res = await this._request('POST', '/session', { headers, body });

    if (res.status === 201 && res.body && res.body.token) {
      // Only the link this request carried: one set while it was in flight goes next.
      if (campaignLink && this._campaignLink === campaignLink) this._campaignLink = null;
      const token = String(res.body.token);
      if (this._disposed) {
        // dispose() finished while this was in flight. Do not store it.
        return token;
      }
      // joinSession() was called again while this was in flight: the next
      // session for this id must carry the newer join token, so keep none.
      if (entry.joinToken !== joinToken) return token;
      if (joinToken) {
        const synthetic = typeof res.body.synthetic === 'boolean' ? res.body.synthetic : null;
        entry.joinOutcome = { token: joinToken, joined: res.body.joined !== false, synthetic };
        entry.synthetic = synthetic;
      }
      entry.joinToken = null;
      if (entry.opened) this._sessionGenerations.set(deviceId, this._generation(deviceId) + 1);
      entry.opened = true;
      entry.token = token;
      entry.expiresAt = this._resolveExpiry(res.body);
      this._adoptSessionAnswer(deviceId, entry, res.body);
      // The entry may have been evicted meanwhile; put it back.
      if (this._sessions.get(deviceId) !== entry) this._sessions.set(deviceId, entry);
      this.stats.sessions += 1;
      this._resetBackoff();
      this._evictSessions(deviceId);
      this._log('session ready');
      this._readErrorCapture(res.body);
      this._readIdentifySalt(res.body);
      // Never awaited: identify does not hold back the session or any event.
      if (deviceId === this.deviceId) this._sendIdentify(token);
      await this.fetchConfig(deviceId);
      return token;
    }

    const code = res.body && typeof res.body.error === 'string' ? res.body.error : null;

    // A stale or foreign join token. Forget it and open a plain session.
    if (res.status === 401 && joinToken && code === 'invalid_join_token') {
      if (entry.joinToken === joinToken) {
        entry.joinToken = null;
        entry.joinOutcome = { token: joinToken, joined: false, reason: 'invalid_join_token' };
      }
      this._recordError('invalid_join_token', 401);
      this._log('join token refused, opening a plain session');
      return this._createSession(deviceId, entry);
    }

    // The playtest job this token belongs to has finished: nothing more may
    // be sent, ever, by this client.
    if (res.status === 403 && code === 'playtest_job_closed') {
      this._playtestClosed = true;
      this._disableTracking();
      this._recordError('playtest_job_closed', 403);
      const closed = new RavensightError('playtest job closed', 'playtest_job_closed', 403);
      closed.reason = 'tracking_disabled';
      throw closed;
    }

    const reason = this._sessionFailure(res, code);
    this._recordError(reason, res.status);
    const err = new RavensightError('session creation failed (HTTP ' + res.status + ')', reason, res.status);
    err.reason = reason;
    throw err;
  }

  /**
   * Applies the side effects of a refused POST /session and names the reason.
   * Mapped on status, because the body text is not a contract, except for
   * the one 403 body that means the kill switch.
   */
  _sessionFailure(res, code) {
    const status = res.status;

    if (status === 0) {
      this._scheduleBackoff();
      return 'offline';
    }
    if (status === 403 && code === 'tracking_disabled') {
      this._disableTracking();
      return 'tracking_disabled';
    }
    if (status === 401 || status === 403) {
      this._refuseKey();
      return 'invalid_key';
    }
    if (status === 429) {
      this._applyRetryAfter(res);
      return 'rate_limited';
    }
    this._scheduleBackoff();
    return 'session_failed';
  }

  /** The server switched tracking off for this game. Same as the kill switch on init(). */
  _disableTracking() {
    this.trackingEnabled = false;
    this.queue.length = 0;
    this._unconfirmed.length = 0;
    this._persistNow();
    this._stopTimer();
    this._syncErrorCapture();
    this._log('tracking disabled by server kill switch');
  }

  /**
   * The key was refused by the settings check or POST /session. Retrying
   * cannot fix that, so the run ends: the queue is cleared, the timer stops,
   * nothing is retried and track() returns false. A new client starts over.
   */
  _refuseKey() {
    this._invalidKey = true;
    this.stats.dropped += this.queue.length;
    this.queue.length = 0;
    this._unconfirmed.length = 0;
    this._persistNow();
    this._stopTimer();
    this._syncErrorCapture();
    if (!this._invalidKeyWarned && typeof console !== 'undefined') {
      this._invalidKeyWarned = true;
      console.warn(
        '[ravensight] the ingest key was refused (invalid_key), so analytics is off for the rest of ' +
          'this run. Check your publishable key.',
      );
    }
  }

  _recordError(code, status) {
    this.stats.lastError = { code, status, at: this._clock() };
  }

  /** The error code for a failed request: offline, rate_limited, else the server's code or `fallback`. */
  _failureCode(res, fallback) {
    if (res.status === 0) return 'offline';
    if (res.status === 429) return 'rate_limited';
    return this._errorCode(res, fallback);
  }

  /**
   * Keeps the session answer's `origin` (stored with the queue, exactly as
   * received) and `signing` (memory only: the secret is never persisted),
   * and gives every event this device queued before the session opened
   * this session's origin.
   */
  _adoptSessionAnswer(deviceId, entry, body) {
    const origin = body && body.origin && typeof body.origin === 'object' && typeof body.origin.session === 'string'
      ? body.origin : null;
    entry.origin = origin;
    const signing = body && body.signing;
    if (signing && typeof signing === 'object' && typeof signing.secret === 'string' && signing.secret) {
      const serverTime = Number(signing.serverTime);
      entry.signing = {
        secret: signing.secret,
        offsetSeconds: Number.isFinite(serverTime) ? Math.round(serverTime - this._clock() / 1000) : 0,
      };
    } else {
      entry.signing = null;
    }
    if (!origin) return;
    let changed = false;
    for (const item of this.queue) {
      if (item.deviceId === deviceId && !item.origin) {
        item.origin = origin;
        changed = true;
      }
    }
    if (changed) this._schedulePersist();
  }

  /** The /session `device` object: the game's own values over what the platform tells, or null when nothing is known. */
  _deviceFields() {
    if (!this._device) {
      const found = probeDevice();
      const own = this._deviceOverride || {};
      const device = {};
      for (const key of ['model', 'osVersion', 'gpu']) {
        const value = deviceField(own[key] != null ? own[key] : found[key]);
        if (value) device[key] = value;
      }
      this._device = device;
    }
    return Object.keys(this._device).length > 0 ? Object.assign({}, this._device) : null;
  }

  _resolveExpiry(body) {
    if (body.expiresAt != null) {
      if (typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt)) {
        return body.expiresAt * 1000;
      }
      const parsed = Date.parse(String(body.expiresAt));
      if (Number.isFinite(parsed)) return parsed;
    }
    const expiresIn = Number(body.expiresIn);
    const seconds = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 86400;
    return this._clock() + seconds * 1000;
  }

  // --- Flushing -----------------------------------------------------------

  /**
   * The events of one request as the server takes them: `event`, `data`,
   * `timestamp`, and `origin` when the event was queued under an earlier
   * session than the one sending it (copied verbatim, never rebuilt).
   */
  _wireBatch(items, currentOrigin) {
    return items.map((item) => {
      const wire = { event: item.event, data: item.data, timestamp: item.timestamp };
      if (item.origin && (!currentOrigin || item.origin.session !== currentOrigin.session)) wire.origin = item.origin;
      return wire;
    });
  }

  /** The signature headers for `bodyText` under a signing session, or an empty object. */
  _signatureHeaders(entry, bodyText) {
    if (!entry || !entry.signing) return {};
    const timestamp = Math.floor(this._clock() / 1000) + entry.signing.offsetSeconds;
    return {
      'X-Ravensight-Timestamp': String(timestamp),
      'X-Ravensight-Signature': signRequest(entry.signing.secret, timestamp, bodyText),
    };
  }

  /**
   * Sends the queue in batches of at most 50 under the delivery contract's
   * response table (section 4.1). Events leave the queue, and the removal is
   * stored, only after a 2xx or a 400 that names them.
   */
  async _drain() {
    let sent = 0;
    let batchLimit = MAX_BATCH_SIZE;
    let unauthorizedInRow = 0;
    let plainOnce = false;

    while (this.queue.length > 0) {
      if (this._clock() < this._nextAttemptAt || this._sendBlocked) break;

      // One request carries one device: the leading run sharing the head's id.
      const deviceId = this.queue[0].deviceId;
      let token;
      try {
        token = await this._ensureSession(deviceId);
      } catch (_err) {
        break;
      }
      if (this._disposed) break;
      if (this.queue.length === 0) break;
      // The head can change during the await: the queue cap may have shifted
      // this device's run out. Never send another device's events under this
      // token; re-evaluate the head run instead.
      if (this.queue[0].deviceId !== deviceId) continue;

      const entry = this._sessions.get(deviceId);
      const size = Math.min(batchLimit, this._runLength(0));
      const bodyText = JSON.stringify({ events: this._wireBatch(this.queue.slice(0, size), entry && entry.origin) });
      const headers = Object.assign({ 'X-Session-Token': token }, this._signatureHeaders(entry, bodyText));
      this._inflightSize = size;
      let res;
      try {
        res = await this._request('POST', '/track/batch', { headers, rawBody: bodyText, compress: !plainOnce });
      } finally {
        this._inflightSize = 0;
      }
      plainOnce = false;

      // dispose() timed out while this batch was in flight and has already
      // counted the queue as dropped. Leave the cleared queue alone.
      if (this._disposed) break;

      const status = res.status;
      const code = res.body && typeof res.body.error === 'string' ? res.body.error : null;
      if (status < 200 || status >= 300) this._recordError(this._failureCode(res, 'batch_failed'), status);

      if (status >= 200 && status < 300) {
        // Remove first and store the removal, so a crash now resends little.
        this.queue.splice(0, size);
        this._persistNow();
        sent += size;
        this.stats.sent += size;
        this.stats.flushes += 1;
        batchLimit = MAX_BATCH_SIZE;
        unauthorizedInRow = 0;
        this._resetBackoff();
        continue;
      }

      if (status === 400) {
        const index = res.body ? res.body.index : undefined;
        if (Number.isInteger(index) && index >= 0 && index < size) {
          // The server named one event it will never take: drop it, resend the rest.
          this.queue.splice(index, 1);
          this.stats.dropped += 1;
          this._persistNow();
          this._log('dropped one event the server refused (' + (code || 'invalid') + ')');
          continue;
        }
        if (code === 'batch_too_large') {
          if (size > 1) {
            batchLimit = Math.max(1, Math.floor(size / 2));
            this._log('batch too large, splitting to ' + batchLimit);
            continue;
          }
          this._dropHead(1, code);
          batchLimit = MAX_BATCH_SIZE;
          continue;
        }
        // Any other 400: the request's events will never be accepted.
        this._dropHead(size, code || 'bad_request');
        batchLimit = MAX_BATCH_SIZE;
        continue;
      }

      if (status === 401) {
        // Keep the events, open a new session once and resend with the same
        // ids. A second 401 in a row waits for the backoff.
        this._invalidateSession(deviceId);
        unauthorizedInRow += 1;
        if (unauthorizedInRow >= 2) {
          this._scheduleBackoff();
          break;
        }
        this._log('session refused (' + (code || '401') + '), opening a new one');
        continue;
      }

      if (status === 403) {
        // Keep the events and stop sending until the next launch.
        this._sendBlocked = true;
        this._log('track refused with 403 (' + (code || 'forbidden') + '), sending stops until the next launch');
        break;
      }

      if (status === 413 || status === 415) {
        if (status === 415 && res.compressed) {
          plainOnce = true;
          continue;
        }
        if (status === 413 && size > 1) {
          batchLimit = Math.max(1, Math.floor(size / 2));
          continue;
        }
        this._dropHead(size, 'payload_too_large');
        batchLimit = MAX_BATCH_SIZE;
        continue;
      }

      if (status === 429 || (status === 503 && this._hasRetryAfter(res))) {
        this._applyRetryAfter(res);
        break;
      }

      this._scheduleBackoff();
      break;
    }

    return { sent, queued: this.queue.length };
  }

  /** Drops the first `count` events as refused for good, and stores the removal. */
  _dropHead(count, code) {
    this.queue.splice(0, count);
    this.stats.dropped += count;
    this._persistNow();
    this._log('dropped ' + count + ' event' + (count === 1 ? '' : 's') + ' the server refused (' + code + ')');
  }

  _hasRetryAfter(res) {
    return parseRetryAfterMs(res.headers ? res.headers.get('retry-after') : null) > 0;
  }

  /**
   * Adds one event under the queue rules every SDK shares, keyed on the
   * automatic capture flag (`auto`); a game's own trackError is gameplay.
   * Order: a gameplay event goes ahead of every queued capture, never inside
   * a batch awaiting an answer. Full queue: an incoming capture evicts the
   * oldest queued capture, or is dropped when there is none, and never
   * evicts gameplay; an incoming gameplay event evicts the oldest capture
   * first, then the oldest event. Returns false when the incoming event was
   * dropped.
   */
  _enqueue(item) {
    const start = Math.min(this._inflightSize, this.queue.length);
    const firstAuto = () => {
      for (let i = start; i < this.queue.length; i++) if (this.queue[i].auto) return i;
      return -1;
    };
    if (this.queue.length >= this.maxQueueSize) {
      const at = firstAuto();
      if (at >= 0) this.queue.splice(at, 1);
      else if (item.auto) return false;
      else this.queue.shift();
      this.stats.dropped += 1;
    }
    const before = item.auto ? -1 : firstAuto();
    if (before >= 0) this.queue.splice(before, 0, item);
    else this.queue.push(item);
    return true;
  }

  /** How many events from `offset` share that event's device id, capped at one batch. */
  _runLength(offset) {
    const head = this.queue[offset];
    if (!head) return 0;
    let n = 1;
    while (
      n < MAX_BATCH_SIZE &&
      offset + n < this.queue.length &&
      this.queue[offset + n].deviceId === head.deviceId
    ) {
      n += 1;
    }
    return n;
  }

  _resetBackoff() {
    this._backoffMs = DEFAULT_RETRY_MS;
    this._nextAttemptAt = 0;
    this._retryAfterUntil = 0;
  }

  /** The backoff wait times a jitter factor in [0.5, 1), never past the 5 minute ceiling. */
  _scheduleBackoff() {
    let r = Number(this._random());
    if (!(r >= 0 && r < 1)) r = 0.5;
    // A factor in [0.5, 1), so devices that failed together do not retry together.
    const factor = 0.5 + 0.5 * r;
    const wait = Math.min(Math.round(this._backoffMs * factor), MAX_BACKOFF_MS);
    this._nextAttemptAt = this._clock() + wait;
    this._backoffMs = Math.min(this._backoffMs * 2, MAX_BACKOFF_MS);
  }

  _applyRetryAfter(res) {
    const wait = parseRetryAfterMs(res.headers ? res.headers.get('retry-after') : null);
    if (wait > 0) {
      // Exactly the server's wait: never less, never jittered.
      this._nextAttemptAt = this._clock() + wait;
      this._retryAfterUntil = this._nextAttemptAt;
      this._log('rate limited, honoring Retry-After of ' + wait + 'ms');
      return;
    }
    this._scheduleBackoff();
  }

  // --- Page unload --------------------------------------------------------

  _unloadEnv() {
    if (this._env) return this._env;
    let hasFetchKeepalive = false;
    try {
      hasFetchKeepalive = typeof Request === 'function' && 'keepalive' in Request.prototype;
    } catch (_err) {
      hasFetchKeepalive = false;
    }
    const hasBeacon =
      typeof navigator !== 'undefined' && navigator && typeof navigator.sendBeacon === 'function';
    return { hasFetchKeepalive, hasBeacon };
  }

  /**
   * Builds the request used for the last flush before a page goes away.
   * Pure and side effect free so it can be unit tested without a browser.
   * `entry` is the session cache entry: its origin decides which events
   * carry their own, and its signing secret signs the request. A keepalive
   * fetch carries the signature in headers; a beacon cannot set headers, so
   * it carries the signed body envelope (contract section 7.4). Neither is
   * compressed: a page that is going away cannot wait for a compressor.
   */
  _buildUnloadRequest(events, token, env, entry) {
    const transport = chooseUnloadTransport(env || this._unloadEnv());
    const body = JSON.stringify({ events: this._wireBatch(events, entry && entry.origin) });
    const url = this.apiUrl + '/track/batch';

    if (transport === 'fetch-keepalive') {
      return {
        transport,
        url,
        body,
        headers: Object.assign(
          { 'Content-Type': 'application/json', 'X-Session-Token': token },
          this._signatureHeaders(entry, body),
        ),
      };
    }
    if (transport === 'beacon') {
      // sendBeacon cannot set headers, so the token rides INSIDE the JSON
      // body (never the URL, where proxies and logs could capture it).
      if (entry && entry.signing) {
        const t = Math.floor(this._clock() / 1000) + entry.signing.offsetSeconds;
        return { transport, url, body: JSON.stringify(signedBeaconBody(token, entry.signing.secret, t, body)), headers: null };
      }
      const parsed = JSON.parse(body);
      parsed.sessionToken = token;
      return {
        transport,
        url,
        body: JSON.stringify(parsed),
        headers: null,
      };
    }
    return { transport: 'none', url, body, headers: null };
  }

  /**
   * Best effort flush of one batch now, for a page that is going away: the
   * run of events sharing one device id, under that id's cached session, by
   * fetch keepalive or sendBeacon. Events in a batch request still awaiting
   * an answer are skipped, so nothing is sent twice. `offset` is accepted for
   * callers that track the in-flight count themselves (the LÖVE bridge); the
   * larger of it and the SDK's own count is used. Returns true when a
   * request was handed to the browser.
   */
  flushOnHidden(offset) {
    const given = Number.isInteger(offset) && offset > 0 ? offset : 0;
    return this._flushOnHidden(Math.max(given, this._inflightSize));
  }

  /**
   * Best effort flush of one batch while the page is being hidden: the run of
   * events sharing the device id at `offset`, under that id's cached session.
   * `offset` skips events already in a batch request awaiting an answer.
   *
   * The events leave the in-memory queue, so this page never sends them
   * again, but stay in the persisted queue marked unconfirmed: a keepalive
   * answer of 2xx removes them, and otherwise the next launch resends them
   * within the server's duplicate window, where a copy that did arrive is
   * dropped as a duplicate.
   */
  _flushOnHidden(offset = 0) {
    // There is no page to hide in Node.
    if (!this._env && !isBrowser()) return false;
    if (!this._canSend || this._sendBlocked || this.queue.length <= offset) return false;
    if (this._clock() < this._retryAfterUntil) return false;
    const deviceId = this.queue[offset].deviceId;
    if (!this.isSessionValid(deviceId)) return false;

    const entry = this._sessions.get(deviceId);
    const events = this.queue.slice(offset, offset + this._runLength(offset));
    const req = this._buildUnloadRequest(events, entry.token, undefined, entry);
    if (req.transport === 'none') return false;

    try {
      if (req.transport === 'fetch-keepalive') {
        this._fetch(req.url, {
          method: 'POST',
          headers: req.headers,
          body: req.body,
          keepalive: true,
        }).then((res) => {
          if (res && res.status >= 200 && res.status < 300) this._confirmUnload(events);
        }, noop);
      } else {
        const blob =
          typeof Blob === 'function' ? new Blob([req.body], { type: 'application/json' }) : req.body;
        navigator.sendBeacon(req.url, blob);
      }
      this.queue.splice(offset, events.length);
      const at = Math.floor(this._clock());
      for (const item of events) item.unconfirmedAt = at;
      this._unconfirmed.push(...events);
      this._persistNow();
      return true;
    } catch (_err) {
      return false;
    }
  }

  /** A keepalive send was answered with a 2xx: its events are delivered. */
  _confirmUnload(events) {
    const sent = new Set(events);
    this._unconfirmed = this._unconfirmed.filter((item) => !sent.has(item));
    if (this._queueStore) this._persistNow();
  }

  _bindLifecycle() {
    if (this._listenersBound) return;
    if (typeof document === 'undefined' || !document || typeof document.addEventListener !== 'function') {
      return;
    }
    this._onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') this._flushOnHidden(this._inflightSize);
    };
    document.addEventListener('visibilitychange', this._onVisibilityChange);
    this._listenersBound = true;
  }

  /**
   * Sends `game_exited` once for each start, on the first `pagehide` after it,
   * through the hidden-flush path. A page restored from the back-forward cache
   * is played again after its exit went out, so that restore is a new start:
   * `game_started` is queued again and the next `pagehide` sends its own exit.
   */
  _bindPageHide() {
    if (this._pageHideBound || typeof window === 'undefined' || !window) return;
    if (typeof window.addEventListener !== 'function') return;
    this._onPageHide = () => {
      if (this._queueStore) this._persistNow();
      if (this._exitSent || !this._startSent) return;
      this._exitSent = true;
      if (!this.track('game_exited')) return;
      this._flushOnHidden(this._inflightSize);
    };
    this._onPageShow = (event) => {
      // Only a restore (`persisted`), and only after an exit this client sent:
      // a first load fires pageshow too, and its start is already queued.
      if (!event || !event.persisted || !this._exitSent) return;
      this._exitSent = false;
      this._startSent = this.track('game_started');
    };
    window.addEventListener('pagehide', this._onPageHide);
    window.addEventListener('pageshow', this._onPageShow);
    this._pageHideBound = true;
  }

  _unbindPageHide() {
    if (!this._pageHideBound) return;
    try {
      window.removeEventListener('pagehide', this._onPageHide);
      window.removeEventListener('pageshow', this._onPageShow);
    } catch (_err) {
      // ignore
    }
    this._pageHideBound = false;
    this._onPageHide = null;
    this._onPageShow = null;
  }

  _unbindLifecycle() {
    this._unbindPageHide();
    this._stopPerformance();
    if (!this._listenersBound) return;
    try {
      document.removeEventListener('visibilitychange', this._onVisibilityChange);
    } catch (_err) {
      // ignore
    }
    this._listenersBound = false;
    this._onVisibilityChange = null;
  }

  // --- Timer --------------------------------------------------------------

  _startTimer() {
    if (this._timer || !(this.autoFlushMs > 0) || this._invalidKey) return;
    this._timer = setInterval(() => this._autoFlush(), this.autoFlushMs);
    // Do not hold a Node process open just for analytics.
    if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
  }

  _stopTimer() {
    if (!this._timer) return;
    clearInterval(this._timer);
    this._timer = null;
  }

  // Config documents are public game settings, never credentials. A cache
  // is valid only for the exact endpoint, key, device, platform and build.
  _configScope(deviceId) {
    return JSON.stringify([this.apiUrl, this.ingestKey, deviceId, this.platform, this.gameVersion]);
  }

  _validConfig(input) {
    try {
      if (!input || typeof input !== 'object' || !input.values || Array.isArray(input.values) ||
          typeof input.values !== 'object' || !Array.isArray(input.experiments) || input.experiments.length > 10 ||
          Object.keys(input.values).length > 50 || typeof input.etag !== 'string' || !/^"[a-f0-9]{64}"$/.test(input.etag)) return null;
      const inspect = (value, depth = 0) => {
        if (depth > 20 || typeof value === 'number' && !Number.isFinite(value) ||
            ['undefined', 'function', 'symbol', 'bigint'].includes(typeof value)) throw new Error('invalid config');
        if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) {
          if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('reserved property');
          inspect(child, depth + 1);
        }
      };
      for (const [key, value] of Object.entries(input.values)) {
        if (!/^[a-z][a-z0-9_]{0,63}$/.test(key) || ["constructor", "prototype"].includes(key)) return null;
        inspect(value);
        if (utf8Length(JSON.stringify(value)) > 8192) return null;
      }
      const seen = new Set();
      for (const row of input.experiments) {
        if (!row || !/^[a-z][a-z0-9_]{0,63}$/.test(row.key) ||
            !/^[a-z][a-z0-9_-]{0,39}$/.test(row.variant) || seen.has(row.key)) return null;
        seen.add(row.key);
      }
      return JSON.parse(JSON.stringify({ values: input.values, experiments: input.experiments, etag: input.etag }));
    } catch { return null; }
  }

  _cachedConfig(deviceId) {
    if (!this.isActive) return null;
    const scope = this._configScope(deviceId);
    if (this._configs.has(scope)) return this._configs.get(scope);
    if (!this._playtestToken) try {
      const stored = JSON.parse(this._storage.getItem('ravensight_config_v1'));
      const doc = stored?.scope === scope ? this._validConfig(stored.document) : null;
      if (doc) { this._rememberConfig(scope, doc); return doc; }
    } catch { /* Storage is optional, including corrupt or unavailable storage. */ }
    return null;
  }

  _rememberConfig(scope, document) {
    this._configs.delete(scope);
    this._configs.set(scope, document);
    while (this._configs.size > this.maxSessions) this._configs.delete(this._configs.keys().next().value);
  }

  /** Fresh values cost one event; an unchanged ETag is free. Failures keep cached values. */
  fetchConfig(deviceId = this.deviceId) {
    if (!this.isActive || !isNonEmptyString(deviceId)) return Promise.resolve({ source: 'default', values: {} });
    const scope = this._configScope(deviceId);
    if (this._configRequests.has(scope)) return this._configRequests.get(scope);
    const generation = this._configGeneration;
    const pending = this._fetchConfig(deviceId, scope, generation).finally(() => this._configRequests.delete(scope));
    this._configRequests.set(scope, pending);
    return pending;
  }

  async _fetchConfig(deviceId, scope, generation) {
    let document = this._cachedConfig(deviceId);
    let source = document ? 'cache' : 'default';
    const headers = { 'X-API-Key': this.ingestKey };
    if (document) headers['If-None-Match'] = document.etag;
    const query = new URLSearchParams({ deviceId, platform: this.platform, gameVersion: this.gameVersion });
    // Do not let a slow config service delay starting the game indefinitely.
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(() => {
      controller?.abort(); resolve({ status: 0 });
    }, 5000); });
    const response = await Promise.race([
      this._request('GET', '/ingest/config?' + query, { headers, signal: controller?.signal }), timeout,
    ]).finally(() => clearTimeout(timer));
    if (!this.isActive || generation !== this._configGeneration || scope !== this._configScope(deviceId)) {
      return { source: 'default', values: {} };
    }
    if (response.status === 200) {
      const fresh = this._validConfig(response.body);
      if (fresh) {
        document = fresh; source = 'network'; this._rememberConfig(scope, fresh);
        if (!this._playtestToken) try {
          // One persisted entry bounds storage and avoids a trail of old player IDs.
          this._storage.setItem('ravensight_config_v1', JSON.stringify({ scope, document: fresh }));
        } catch { /* In-memory cache still works. */ }
      }
    }
    const result = { source, values: JSON.parse(JSON.stringify(document?.values || {})) };
    if (deviceId === this.deviceId && this.onConfigReady) try { this.onConfigReady(result); } catch { /* Game callbacks cannot break tracking. */ }
    return result;
  }

  /** No coercion. Objects are copied so a caller cannot mutate cached settings. */
  getConfig(key, fallback, deviceId = this.deviceId) {
    const document = this._cachedConfig(deviceId);
    // A typed read is the exposure, not the fetch (EXPOSURE_CONTRACT.md).
    if (document) this._markExposed(deviceId, document);
    const values = document?.values;
    if (!values || !Object.prototype.hasOwnProperty.call(values, key)) return fallback;
    const value = values[key];
    if (value === null ? fallback !== null : typeof value !== typeof fallback || Array.isArray(value) !== Array.isArray(fallback)) return fallback;
    return value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value;
  }

  // --- HTTP ---------------------------------------------------------------

  /**
   * Performs one request and normalizes every outcome into
   * { status, body, headers }. Network failures become status 0 so callers
   * treat them like any other retryable failure.
   */
  async _request(method, path, options = {}) {
    const headers = Object.assign({ Accept: 'application/json' }, options.headers || {});
    const init = { method, headers };
    if (options.signal) init.signal = options.signal;

    let compressed = false;
    if (options.rawBody !== undefined || options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      const text = options.rawBody !== undefined ? options.rawBody : JSON.stringify(options.body);
      init.body = text;
      // gzip at 1,024 bytes or more; the signature already covers the plain text.
      if (options.compress && utf8Length(text) >= GZIP_MIN_BYTES) {
        const zipped = await gzipText(text);
        if (zipped) {
          init.body = zipped;
          headers['Content-Encoding'] = 'gzip';
          compressed = true;
        }
      }
    }

    let res;
    try {
      res = await this._fetch(this.apiUrl + path, init);
    } catch (err) {
      this._log(method + ' ' + path + ' network error: ' + err.message);
      return { status: 0, body: null, headers: null, compressed };
    }

    let body = null;
    try {
      const text = await res.text();
      if (text) body = JSON.parse(text);
    } catch (_err) {
      body = null;
    }

    return { status: res.status, body, headers: res.headers, compressed };
  }

  async _checkSettings() {
    const res = await this._request('GET', '/settings', {
      headers: { 'X-API-Key': this.ingestKey },
    });
    if (res.status === 200 && res.body && typeof res.body.trackingEnabled === 'boolean') {
      this.trackingEnabled = res.body.trackingEnabled;
      this._readErrorCapture(res.body);
      return;
    }
    const code = res.body && typeof res.body.error === 'string' ? res.body.error : null;
    if (res.status === 403 && code === 'tracking_disabled') {
      this._recordError('tracking_disabled', 403);
      this._disableTracking();
      return;
    }
    // A refused key ends the run, the same as on POST /session.
    if (res.status === 401 || res.status === 403) {
      this._recordError('invalid_key', res.status);
      this._refuseKey();
      return;
    }
    // Unreachable or malformed: assume tracking is on, same as the Godot SDK.
    this.trackingEnabled = true;
    this._recordError(this._failureCode(res, 'settings_failed'), res.status);
    if (res.status !== 200) this._log('settings check failed (HTTP ' + res.status + '), assuming enabled');
  }

  _errorCode(res, fallback) {
    if (res.body && typeof res.body.error === 'string') return res.body.error;
    return fallback;
  }

  // --- Misc ---------------------------------------------------------------

  _loadOrCreateDeviceId() {
    try {
      const existing = this._storage.getItem(DEVICE_ID_KEY);
      if (existing) return existing;
    } catch (_err) {
      // ignore
    }
    const created = 'dev_' + randomId();
    this._deviceIdCreated = true;
    this._persistDeviceId(created);
    return created;
  }

  _persistDeviceId(id) {
    if (this._playtestToken) return;
    // Inert, or opt-in before the yes: nothing is stored. The yes stores it.
    if (!this._hasKey || !this._consented) {
      this._deviceIdUnsaved = this._hasKey;
      return;
    }
    try {
      this._storage.setItem(DEVICE_ID_KEY, id);
    } catch (_err) {
      // Non persistent device id. Sessions still work, retention will be noisy.
    }
  }

  _log(message) {
    if (this.debug && typeof console !== 'undefined') console.log('[ravensight] ' + message);
  }
}



// Website mode deliberately has no player authentication or free-form data.
const SITE_ATTRIBUTION = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'utm_id', 'utm_source_platform', 'gclid', 'gbraid', 'wbraid', 'fbclid', 'msclkid', 'ttclid', 'rs_link'];
// Mirrored from the platform public-events.json contract, version 3.
const SITE_PUBLIC_EVENTS = {"version":4,"limits":{"properties":24,"propertyBytes":4096,"batch":50,"engagementSummariesPerPage":6,"periodicSummaryMs":300000},"types":{"token":{"type":"string","max":80,"pattern":"^[A-Za-z0-9][A-Za-z0-9_.:-]*$"},"slug":{"type":"string","max":120,"pattern":"^[A-Za-z0-9][A-Za-z0-9_.:-]*$"},"catalog":{"type":"string","max":24,"pattern":"^[0-9]+$"},"path":{"type":"string","max":500,"pattern":"^/[^?#@\\\\]*$"},"count":{"type":"number","integer":true,"min":0,"max":1000000},"position":{"type":"number","integer":true,"min":1,"max":100},"flag":{"type":"boolean"},"campaign_tag":{"type":"string","max":60,"pattern":"^[a-z0-9_.-]{1,60}$"},"location":{"type":"enum","values":["header","footer","body","hero","sidebar","inline","bottom","nav"]},"form":{"type":"enum","values":["newsletter","contact","careers","support"]},"failure":{"type":"enum","values":["rejected","network","validation","unavailable"]},"error":{"type":"enum","values":["type_error","range_error","syntax_error","reference_error","network","unknown"]},"component":{"type":"enum","values":["runtime","promise","auth","form"]},"surface":{"type":"enum","values":["marketing","website","docs","blog"]}},"common":{"surface":"surface","landing_page":"token","landing_version":"token"},"contextEvents":{"signup_form_viewed":"signup","signup_failed":"signup","checkout_failed":"checkout"},"events":{"signup_form_viewed":{},"signup_failed":{"code":{"type":"enum","values":["email_unconfirmed","invalid_input","email_in_use","rate_limited","network","unavailable","unknown"]}},"checkout_failed":{"plan":{"type":"enum","values":["monthly","annual"]},"code":{"type":"enum","values":["billing_disabled","billing_misconfigured","already_subscribed","invalid_plan","rate_limited","network","unavailable","unknown"]}},"navigation_click":{"location":"location","route":"token"},"game_link_click":{"catalog_id":"catalog","action":{"type":"enum","values":["play","learn_more","catalog","store","website"]},"destination":{"type":"enum","values":["apple","google_play","steam","game_site"]}},"external_link_click":{"destination":"token","location":"location"},"promotion_action":{"action":{"type":"enum","values":["dismiss","open"]}},"content_filter_change":{"section":{"type":"enum","values":["games","shop","play","accordion"]},"value":"slug"},"content_link_click":{"content_id":"slug","section":{"type":"enum","values":["blog","news","press","play"]},"action":{"type":"enum","values":["open","cta"]}},"form_submit_attempt":{"form":"form"},"form_submit_success":{"form":"form"},"form_submit_failure":{"form":"form","error_code":"failure"},"page_not_found":{"route":{"type":"enum","values":["not_found"]},"referrer":{"type":"enum","values":["internal","external","none"]}},"diagnostic":{"error_code":"error","component":"component"},"website_error":{"fingerprint":"token","error_code":"error","component":"component"},"landing_page_viewed":{},"landing_cta_clicked":{"cta_location":"token","destination":"path"},"landing_faq_opened":{"question_number":"position"},"landing_section_viewed":{"section":"token"},"download":{"catalog_id":"catalog","destination":"token"},"outbound_click":{"destination":"token","location":"location"},"press_kit_action":{"action":{"type":"enum","values":["view","download","copy"]},"asset":{"type":"enum","values":["press_kit","fact_sheet","logo","screenshot","key_art","trailer","other"]},"location":"location"},"trailer_played":{"trailer_id":"slug","location":"location","autoplay":"flag"},"wishlist_clicked":{"store":"token","location":"location","catalog_id":"catalog"}}};
const SITE_SESSION_MS = 30 * 60 * 1000;
const SITE_MEMORY_STORAGE = new MemoryStorage();
// Advertising click IDs are often long opaque strings. Length alone is not a
// secret detector for these explicitly permitted attribution fields.
function siteCampaignValue(value) {
  return typeof value === 'string' && /^[A-Za-z0-9 _.:~+-]{1,256}$/.test(value)
    && !/(?:bearer|password|secret|token|authorization)[=:]|^Bearer\s|^(?:gt_(?:ingest|site)_|ph[ctx]_|sk-(?:live|test)-)|^eyJ[A-Za-z0-9_-]+\./i.test(value);
}
function siteAddress(value, excludedPaths = []) {
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || /^\/(?:auth|oauth|account|r|c|u)(?:\/|$)/i.test(url.pathname)) return null;
    const redirect = url.searchParams.get('redirect');
    if (redirect && /^\/?oauth(?:\/|$)/i.test(redirect)) return null;
    if (excludedPaths.some(path => url.pathname === path || url.pathname.startsWith(path.replace(/\/$/, '') + '/'))) return null;
    url.pathname = url.pathname.replace(/\/[^/]*(?:@|%40)[^/]*(?=\/|$)/gi, '/:private').replace(/\/[A-Za-z0-9_-]{48,}(?=\/|$)/g, '/:private');
    const safe = new URL(url.origin + url.pathname);
    for (const key of SITE_ATTRIBUTION) { const value_ = url.searchParams.get(key); if (siteCampaignValue(value_)) safe.searchParams.set(key, value_); }
    return safe.href;
  } catch { return null; }
}
function siteSelector(target) {
  if (!target || typeof target.closest !== 'function' || target.closest('form,input,textarea,select,option,[contenteditable],[data-ravensight-private],[data-ravensight-ignore]')) return null;
  const parts = [];
  let node = target;
  while (node && parts.length < 6) {
    const tag = String(node.tagName || '').toLowerCase();
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(tag)) break;
    const siblings = node.parentElement ? Array.from(node.parentElement.children || []).filter(value => value.tagName === node.tagName) : [node];
    parts.unshift(`${tag}:nth-of-type(${Math.max(1, siblings.indexOf(node) + 1)})`);
    node = node.parentElement;
  }
  const selector = parts.join(' > ');
  return selector && selector.length <= 240 ? selector : null;
}
function siteCampaign(value) {
  const result = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const key of SITE_ATTRIBUTION) if (siteCampaignValue(value[key])) result[key] = value[key];
  return result;
}
function siteTouch(value) {
  if (!value || typeof value !== 'object') return null;
  const address = siteAddress(value.landingPage);
  if (!address || address.length > 2048) return null;
  const url = new URL(address);
  let referrer = '';
  try { if (value.referrer) referrer = new URL(value.referrer.includes('://') ? value.referrer : 'https://' + value.referrer).hostname; } catch {}
  return { landingPage: url.origin + url.pathname, referrer, campaign: siteCampaign(value.campaign) };
}
function siteProperties(name, input) {
  if (input === undefined) return undefined;
  if (!input || typeof input !== 'object' || Array.isArray(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw new TypeError('Website properties must be a registered scalar map.');
  const keys = Object.keys(input);
  const event = SITE_PUBLIC_EVENTS.events[name];
  if (keys.length > SITE_PUBLIC_EVENTS.limits.properties || (keys.length && !event)) throw new TypeError('Website event properties are not registered.');
  const schema = { ...SITE_PUBLIC_EVENTS.common, ...event }, result = {};
  for (const key of keys) {
    if (!Object.hasOwn(schema, key)) throw new TypeError('Website event property is not registered: ' + key);
    const definition = typeof schema[key] === 'string' ? SITE_PUBLIC_EVENTS.types[schema[key]] : schema[key];
    const value = input[key];
    let valid = definition.type === 'enum' ? definition.values.includes(value) : typeof value === definition.type;
    if (valid && definition.type === 'string') {
      valid = value.length <= definition.max && new RegExp(definition.pattern).test(value) && !/^(?:gt_(?:ingest|site)_|ph[ctx]_)/i.test(value);
      if (valid && schema[key] === 'path') {
        const safe = siteAddress('https://analytics.invalid' + value);
        valid = !!safe && new URL(safe).pathname === value;
      }
    }
    if (valid && definition.type === 'number') valid = Number.isFinite(value) && (!definition.integer || Number.isInteger(value)) && value >= definition.min && value <= definition.max;
    if (!valid) throw new TypeError('Invalid website event property: ' + key);
    result[key] = value;
  }
  if (utf8Length(JSON.stringify(result)) > SITE_PUBLIC_EVENTS.limits.propertyBytes) throw new TypeError('Website event properties are too large.');
  return result;
}

/** Privacy-limited browser analytics. No cookies, text capture or player IDs. */
class SiteTracker {
  constructor(options = {}) {
    if (!/^gt_site_[A-Za-z0-9_-]{16,128}$/.test(options.key || '')) throw new TypeError('A website key is required.');
    if (options.consent !== undefined && !['opt_in', 'opt_out'].includes(options.consent)) throw new TypeError('Consent must be opt_in or opt_out.');
    if (options.excludedPaths !== undefined && (!Array.isArray(options.excludedPaths) || options.excludedPaths.length > 40 || options.excludedPaths.some(path => typeof path !== 'string' || !/^\/[A-Za-z0-9_/-]{0,180}$/.test(path)))) throw new TypeError('Excluded paths must be bounded absolute paths.');
    if (options.outcomesOnly !== undefined && typeof options.outcomesOnly !== 'boolean') throw new TypeError('outcomesOnly must be a boolean.');
    if (options.outcomesOnly && (options.heatmaps || options.engagement || options.autoPageviews === true)) throw new TypeError('Outcome-only mode cannot capture pages, engagement or heatmaps.');
    this._outcomesOnly = options.outcomesOnly === true;
    this.key = options.key;
    this.apiUrl = normalizeApiUrl(options.apiUrl);
    this._window = typeof window !== 'undefined' ? window : null;
    this._document = this._window?.document || (typeof document !== 'undefined' ? document : null);
    this._navigator = this._window?.navigator || (typeof navigator !== 'undefined' ? navigator : {});
    this._fetch = options.fetch || globalThis.fetch?.bind(globalThis);
    this._storage = options.storage || SITE_MEMORY_STORAGE;
    if (!options.storage) { try { this._storage = this._window?.localStorage || this._storage; } catch {} }
    this._storageKey = `ravensight_site_${queueKeyHash(this.key)}`;
    this._preferenceKey = `${this._storageKey}_opt_out`;
    this._allowed = options.consent !== 'opt_in';
    try { if (this._storage.getItem(this._preferenceKey) === 'true') this._allowed = false; } catch {}
    if (SITE_MEMORY_STORAGE.getItem(this._preferenceKey) === 'true') this._allowed = false;
    this._heatmaps = options.heatmaps === true;
    this._engagement = options.engagement === true;
    this._excludedPaths = options.excludedPaths || [];
    this._autoPageviews = !this._outcomesOnly && options.autoPageviews !== false;
    this._queue = []; this._listeners = []; this._identity = null; this._inFlight = null; this._exitFlight = null; this._exitRequests = new Set(); this._waits = new Set();
    this._paused = false; this._pauseUntil = 0; this._destroyed = false; this._retryAt = 0; this._attempts = 0;
    // On by default; `pageToken: false` turns it off (tests and custom transports).
    this._pageTokens = options.pageToken !== false;
    this._pageToken = { value: null, at: 0, minDelay: 1000, pending: null };
    this._lastLocation = null; this._page = null; this._clicks = new Map(); this._scroll = Array(10).fill(0);
    this._summaryCount = 0; this._summaryStart = Date.now(); this._pageActive = false;
    this._pageViewId = null; this._pageSessionId = null; this._activeMs = 0; this._engagementTick = Date.now(); this._lastActivity = Date.now();
    this._visible = this._document?.visibilityState !== 'hidden'; this._focused = true;
    this._firstNavigation = true;
    if (this._outcomesOnly) {
      // Lifecycle delivery only: no navigation, clicks, scroll, key activity or
      // attribution observation. Applications explicitly name each safe outcome.
      this._on(this._window, 'pagehide', () => this.flush({ keepalive: true }));
      this._on(this._document, 'visibilitychange', () => { if (this._document?.visibilityState === 'hidden') this.flush({ keepalive: true }); });
      this._timer = setInterval(() => this.flush(), 5000);
      this._timer?.unref?.();
      return;
    }
    this._on(this._window, 'popstate', () => { if (this._autoPageviews) this._navigation(); });
    this._on(this._window, 'hashchange', () => { if (this._autoPageviews) this._navigation(); });
    this._on(this._window, 'pagehide', () => { this._summarize('pagehide'); this._visible = false; this.flush({ keepalive: true }); });
    this._on(this._window, 'pageshow', () => { this._visible = this._document?.visibilityState !== 'hidden'; this._activity(); });
    this._on(this._document, 'visibilitychange', () => {
      this._accrue(); this._visible = this._document.visibilityState !== 'hidden';
      if (!this._visible) { this._summarize('hidden'); this.flush({ keepalive: true }); }
      else this._activity();
    });
    this._on(this._window, 'focus', () => { this._focused = true; this._activity(); });
    this._on(this._window, 'blur', () => { this._accrue(); this._focused = false; });
    // Only activity time is observed. Keyboard values/text are never read.
    this._on(this._document, 'keydown', () => this._activity());
    // Record the public click before an application handler changes route or
    // destroys the tracker. Navigation then flushes it with the old page.
    this._on(this._document, 'click', event => this._click(event), { capture: true });
    this._on(this._window, 'scroll', () => this._scrolled(), { passive: true });
    const history = this._window?.history;
    if (history) for (const method of ['pushState', 'replaceState']) {
      const original = history[method];
      if (typeof original !== 'function') continue;
      const tracker = this;
      const wrapped = function (...args) { const result = original.apply(this, args); if (tracker._autoPageviews) tracker._navigation(); return result; };
      history[method] = wrapped;
      this._listeners.push(() => { if (history[method] === wrapped) history[method] = original; });
    }
    this._timer = setInterval(() => {
      this._accrue();
      if (Date.now() - this._summaryStart >= 300000) this._summarize('interval');
      this.flush();
    }, 5000);
    this._timer?.unref?.();
    if (this._autoPageviews) this._navigation();
  }
  _on(target, name, listener, options) {
    if (!target?.addEventListener) return;
    target.addEventListener(name, listener, options);
    this._listeners.push(() => target.removeEventListener(name, listener, options));
  }
  _privacyBlocked() { return this._navigator.globalPrivacyControl === true || [this._navigator.doNotTrack, this._navigator.msDoNotTrack, this._window?.doNotTrack].some(value => ['1', 'yes'].includes(String(value).toLowerCase())); }
  _enabled() {
    // Cooldown never creates an event. Only fresh activity can collect again;
    // the refused queue was discarded at the pause and is never replayed.
    if (this._paused && Date.now() >= this._pauseUntil) this._paused = false;
    return this._allowed && !this._privacyBlocked() && !this._paused && !this._destroyed;
  }
  /**
   * The gate for one batch, checked before it is sent and again after every
   * wait on the way: consent, privacy signals, teardown, and at least one of
   * its events still queued (an opt-out, reset or pause empties the queue).
   * Only the keepalive flush that destroy() itself starts may finish after it.
   */
  _maySend(batch, keepalive) {
    return this._allowed && !this._privacyBlocked() && (keepalive || !this._destroyed) && batch.some(event => this._queue.includes(event));
  }
  /**
   * A timer the send path awaits. It is not unref'd (Node treats an awaited
   * unref'd timer as a hang); it is tracked instead, so destroy() and optOut()
   * clear it and end the wait at once. Returns the wait and its early end.
   */
  _wait(ms) {
    let end;
    const done = new Promise(resolve => {
      const timer = setTimeout(() => end(), ms);
      end = () => { clearTimeout(timer); this._waits.delete(end); resolve(); };
      this._waits.add(end);
    });
    return { done, end };
  }
  _endWaits() { for (const end of [...this._waits]) end(); }
  _read() { try { return JSON.parse(this._storage.getItem(this._storageKey) || SITE_MEMORY_STORAGE.getItem(this._storageKey) || 'null'); } catch { try { return JSON.parse(SITE_MEMORY_STORAGE.getItem(this._storageKey) || 'null'); } catch { return null; } } }
  _write(value) {
    try { value ? this._storage.setItem(this._storageKey, JSON.stringify(value)) : this._storage.removeItem(this._storageKey); }
    catch { if (value) SITE_MEMORY_STORAGE.setItem(this._storageKey, JSON.stringify(value)); }
    if (!value) SITE_MEMORY_STORAGE.removeItem(this._storageKey);
  }
  _session() {
    const now = Date.now();
    if (!this._identity) this._identity = this._read();
    if (!this._identity || !/^[A-Za-z0-9_.:-]{8,128}$/.test(this._identity.visitorId || '')) this._identity = { visitorId: randomId(), sessionId: randomId(), last: now, firstSeenAt: now };
    if (!Number.isSafeInteger(this._identity.firstSeenAt) || this._identity.firstSeenAt <= 0 || this._identity.firstSeenAt > now) this._identity.firstSeenAt = now;
    if (!/^[A-Za-z0-9_.:-]{8,128}$/.test(this._identity.sessionId || '') || !Number.isFinite(this._identity.last) || now - this._identity.last >= SITE_SESSION_MS || this._identity.last > now) this._identity.sessionId = randomId();
    this._identity.last = now; this._write(this._identity);
    return this._identity;
  }
  _rememberAttribution(address) {
    if (!address || !this._enabled()) return;
    const identity = this._session(), url = new URL(address);
    let referrer = '';
    try { referrer = this._document?.referrer ? new URL(this._document.referrer).hostname : ''; } catch {}
    const current = { landingPage: url.origin + url.pathname, referrer, campaign: siteCampaign(Object.fromEntries(url.searchParams)) };
    const first = siteTouch(identity.attribution?.first) || current;
    let last = siteTouch(identity.attribution?.last) || first;
    // A new tagged landing replaces the whole snapshot. Direct revisits and
    // internal route changes never erase an earlier acquired campaign.
    if (Object.keys(current.campaign).length || (this._firstNavigation && referrer && referrer !== url.hostname)) last = current;
    identity.attribution = { first, last }; this._write(identity); this._firstNavigation = false;
  }
  /** Sanitized attribution for a separate authenticated acquisition handoff. */
  getAttribution() {
    if (this._outcomesOnly || !this._enabled() || !this._identity) return null;
    const first = siteTouch(this._identity.attribution?.first), last = siteTouch(this._identity.attribution?.last);
    return first && last ? { first, last } : null;
  }
  /**
   * The signed page token that lets the server bill a page view: asked for
   * when a page loads, reused for an hour, and held for the server's minimum
   * before a page view carrying it is sent. It names the site and the time
   * only. A failed request never blocks collection: page views then go
   * without it.
   */
  _requestPageToken() {
    const state = this._pageToken;
    if (!this._pageTokens || this._outcomesOnly || !this._fetch || !this._enabled()) return Promise.resolve(null);
    if (state.pending) return state.pending;
    if (state.value && Date.now() - state.at < 3600000) return Promise.resolve(state.value);
    // Called at once (not on a later tick) so the request starts while the page loads.
    state.pending = (async () => {
      const response = await this._fetch(`${this.apiUrl}/site/collect/token?key=${encodeURIComponent(this.key)}`, { method: 'GET', credentials: 'omit', referrerPolicy: 'no-referrer' });
      const body = response?.ok ? await response.json().catch(() => null) : null;
      if (typeof body?.token === 'string' && body.token.length <= 600 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(body.token)) {
        state.value = body.token; state.at = Date.now();
        state.minDelay = Number.isInteger(body.minDelayMs) && body.minDelayMs >= 0 ? Math.min(body.minDelayMs, 5000) : 1000;
      }
      return state.value;
    })().catch(() => state.value).finally(() => { state.pending = null; });
    return state.pending;
  }
  /**
   * A promise only when there is a page view to stamp, so a send with nothing
   * to do is not delayed. It resolves false when the batch must not be sent.
   */
  _attachPageToken(batch, keepalive) {
    if (!this._pageTokens || this._outcomesOnly) return null;
    const views = batch.filter(event => event.type === 'page_view' && !event.pageToken);
    if (!views.length || (keepalive && !this._pageToken.value)) return null;
    return this._stampPageViews(batch, views, keepalive);
  }
  async _stampPageViews(batch, views, keepalive) {
    const state = this._pageToken;
    let token = state.value;
    if (!keepalive) {
      // Never hold collection hostage to the token: wait for it at most two seconds.
      const limit = this._wait(2000);
      token = await Promise.race([this._requestPageToken(), limit.done.then(() => null)]).finally(limit.end);
      // Consent, privacy, teardown or a reset may have changed during the wait.
      if (!this._maySend(batch, keepalive)) return false;
    }
    if (!token) return true;
    const wait = state.at + state.minDelay + 50 - Date.now();
    // A closing page cannot wait: send without the token rather than one held too briefly.
    if (wait > 0 && keepalive) return true;
    if (wait > 0) {
      await this._wait(wait).done;
      if (!this._maySend(batch, keepalive)) return false;
    }
    for (const event of views) event.pageToken = token;
    return true;
  }
  _enqueue(type, extra = {}, address = this._page) {
    if (type === 'page_view') this._requestPageToken();
    if (!this._enabled() || !address) return false;
    const summary = type === 'engagement' || type === 'heatmap';
    const identity = summary && this._identity ? this._identity : this._session();
    let referrer = '';
    if (!extra.context) { try { referrer = this._document?.referrer ? new URL(this._document.referrer).origin : ''; } catch {} }
    const attribution = extra.context ? null : this.getAttribution();
    const event = { eventId: randomId(), visitorId: identity.visitorId, sessionId: summary && this._pageSessionId ? this._pageSessionId : identity.sessionId, type, timestamp: Date.now(), url: address, ...(extra.context ? {} : { referrer }), webdriver: this._navigator.webdriver === true, firstSeenAt: identity.firstSeenAt, ...(attribution ? { attribution } : {}), ...extra };
    if (this._queue.length >= 100) this._queue.shift();
    this._queue.push(event); return true;
  }
  _navigation() {
    if (this._outcomesOnly) return false;
    const href = this._window?.location?.href;
    if (!href || href === this._lastLocation || !this._enabled()) return false;
    this._summarize('navigation'); this._lastLocation = href; this._page = siteAddress(href, this._excludedPaths);
    this._summaryCount = 0; this._summaryStart = Date.now(); this._pageActive = false;
    this._activeMs = 0; this._engagementTick = Date.now(); this._lastActivity = Date.now();
    this._clicks.clear(); this._scroll.fill(0); this._pageViewId = randomId();
    this._rememberAttribution(this._page);
    this._pageSessionId = this._identity?.sessionId || null;
    return this._enqueue('page_view', { pageViewId: this._pageViewId });
  }
  /** Track a machine-named action with its registered, bounded scalar fields. */
  track(name, properties) {
    if (this._outcomesOnly) throw new TypeError('Use trackOutcome in outcome-only mode.');
    if (SITE_PUBLIC_EVENTS.contextEvents?.[name]) throw new TypeError('This outcome needs a dedicated outcome-only tracker.');
    if (typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(name)) throw new TypeError('Use a machine event name without personal text.');
    const fields = siteProperties(name, properties);
    if (!siteAddress(this._window?.location?.href, this._excludedPaths)) return false;
    this._activity();
    return this._enqueue('custom', { name, ...(fields === undefined ? {} : { properties: fields }) });
  }
  /** Explicit registered outcome, without recording an authentication page. */
  trackOutcome(name, properties) {
    if (!this._outcomesOnly) throw new TypeError('Create a dedicated tracker with outcomesOnly: true.');
    const context = SITE_PUBLIC_EVENTS.contextEvents?.[name];
    if (!['signup', 'checkout'].includes(context)) throw new TypeError('Use a registered website outcome.');
    const fields = siteProperties(name, properties);
    // Context events cannot inherit common page/marketing tags.
    if (Object.keys(fields || {}).some(key => !Object.hasOwn(SITE_PUBLIC_EVENTS.events[name], key))) throw new TypeError('Unexpected outcome property.');
    if (!this._enabled()) return false;
    let origin;
    try {
      // Read only the origin. Never read or serialize the path, query, fragment,
      // form contents, referrer, or authenticated game/account identity.
      origin = this._window?.location?.origin;
      const parsed = new URL(origin);
      if (!['https:', 'http:'].includes(parsed.protocol) || parsed.origin !== origin) return false;
    } catch { return false; }
    return this._enqueue('custom', { name, context, ...(fields === undefined ? {} : { properties: fields }) }, origin);
  }
  pageView() { this._lastLocation = null; return this._navigation(); }
  grantConsent() {
    if (this._allowed) return false;
    try { this._storage.removeItem(this._preferenceKey); } catch {}
    SITE_MEMORY_STORAGE.removeItem(this._preferenceKey);
    this._allowed = true; this._lastLocation = null; return this._navigation();
  }
  optOut() {
    this._allowed = false; this._queue = []; this._identity = null; this._page = null;
    this._clicks.clear(); this._scroll.fill(0); this._write(null);
    this._activeMs = 0; this._pageActive = false; this._firstNavigation = true;
    try { this._storage.setItem(this._preferenceKey, 'true'); } catch { SITE_MEMORY_STORAGE.setItem(this._preferenceKey, 'true'); }
    // A send waiting on the page token wakes now, finds the gate closed and sends nothing.
    this._endWaits();
  }
  reset() {
    this._queue = []; this._identity = null; this._write(null); this._lastLocation = null;
    this._page = null; this._activeMs = 0; this._pageActive = false; this._firstNavigation = true;
    this._clicks.clear(); this._scroll.fill(0); return this._navigation();
  }
  /** Explicitly resume after the website owner restores collection capacity. */
  resume() { this._paused = false; this._retryAt = 0; this._lastLocation = null; return this._navigation(); }
  get paused() { return this._paused; }
  _viewport() { const width = this._window?.innerWidth || 1024; return width < 768 ? 'small' : width < 1200 ? 'medium' : 'large'; }
  _accrue() {
    const now = Date.now();
    if (this._engagement && this._enabled() && this._page && this._visible && this._focused) {
      const until = Math.min(now, this._lastActivity + 30000);
      this._activeMs = Math.min(300000, this._activeMs + Math.max(0, until - this._engagementTick));
    }
    this._engagementTick = now;
  }
  _activity() {
    this._accrue();
    if (!this._enabled() || !this._page) return;
    const now = Date.now();
    if (this._identity && now - this._identity.last >= SITE_SESSION_MS) { this._lastLocation = null; this._navigation(); }
    this._session(); this._lastActivity = now;
  }
  _click(event) {
    if (!this._enabled() || !this._page || event.isTrusted === false) return;
    this._activity();
    if (!this._heatmaps || this._summaryCount >= 6) return;
    const selector = siteSelector(event.target);
    if (!selector) return;
    const width = Math.max(1, this._document?.documentElement?.scrollWidth || this._window?.innerWidth || 1);
    const height = Math.max(1, this._document?.documentElement?.scrollHeight || this._window?.innerHeight || 1);
    const x = Math.max(0, Math.min(99, Math.floor((event.pageX || 0) / width * 100)));
    const y = Math.max(0, Math.min(99, Math.floor((event.pageY || 0) / height * 100)));
    const key = `${x}/${y}/${selector}`;
    if (!this._clicks.has(key) && this._clicks.size >= 200) return;
    const previous = this._clicks.get(key);
    this._clicks.set(key, { x, y, selector, count: Math.min(10000, (previous?.count || 0) + 1) }); this._pageActive = true;
  }
  _scrolled() {
    if (!this._enabled() || !this._page) return;
    this._activity();
    if (!this._heatmaps || this._summaryCount >= 6) return;
    const height = Math.max(1, this._document?.documentElement?.scrollHeight || 1);
    const depth = Math.min(10, Math.ceil(((this._window?.scrollY || 0) + (this._window?.innerHeight || 0)) / height * 10));
    for (let index = 0; index < depth; index++) this._scroll[index] = 1;
    this._pageActive = true;
  }
  _summarize(reason = 'hidden') {
    this._accrue();
    if (!this._enabled() || !this._page || this._summaryCount >= 6 || (reason === 'interval' && this._summaryCount >= 5)) return false;
    const heatmap = this._heatmaps && this._pageActive ? { viewport: this._viewport(), clicks: [...this._clicks.values()], scroll: [...this._scroll] } : null;
    const engagement = this._engagement && this._activeMs > 0 ? { activeMs: Math.round(this._activeMs), durationMs: Math.min(3600000, Math.max(Math.round(this._activeMs), Date.now() - this._summaryStart)), pageViewId: this._pageViewId, reason } : null;
    if (!heatmap && !engagement) return false;
    const accepted = this._enqueue(engagement ? 'engagement' : 'heatmap', { ...(engagement ? { engagement } : {}), ...(heatmap ? { heatmap } : {}) });
    this._clicks.clear(); this._scroll.fill(0); this._pageActive = false; this._summaryStart = Date.now();
    this._activeMs = 0;
    if (accepted) this._summaryCount++;
    return accepted;
  }
  async flush({ keepalive = false } = {}) {
    // An ordinary fetch can be cancelled by navigation. A separate bounded
    // keepalive sends pending work immediately, including any active IDs;
    // collector receipts make that replay idempotent. Waiting for the first
    // fetch would lose actions queued just before the page closes.
    const lane = keepalive ? '_exitFlight' : '_inFlight';
    if (!keepalive && this._inFlight) return this._inFlight;
    if (!this._enabled() || !this._queue.length || !this._fetch || Date.now() < this._retryAt) return false;
    const activeExitIds = new Set([...this._exitRequests].flatMap(request => [...request.ids]));
    const candidates = this._queue.filter(event => !keepalive || !activeExitIds.has(event.eventId));
    const batch = candidates.slice(0, 50);
    if (!batch.length) return this._exitFlight || false;
    while (batch.length > 1 && JSON.stringify(batch).length > 400000) batch.pop();
    // Keepalive has a browser-wide 64 KB budget. Reduce without changing IDs.
    if (keepalive) {
      const available = Math.max(0, 45000 - [...this._exitRequests].reduce((total, request) => total + request.bytes, 0));
      batch.length = 0;
      // A large optional summary must not block a small conversion behind it.
      // Leave anything that cannot fit queued for an ordinary foreground flush.
      for (const event of candidates) {
        if (batch.length >= 50) break;
        if (utf8Length(JSON.stringify({ key: this.key, events: [...batch, event] })) <= available) batch.push(event);
      }
      if (!batch.length) return false;
    }
    const exitRequest = keepalive ? { ids: new Set(batch.map(event => event.eventId)), bytes: utf8Length(JSON.stringify({ key: this.key, events: batch })) } : null;
    if (exitRequest) this._exitRequests.add(exitRequest);
    // Assign the latch before invoking an injected transport, which may throw
    // synchronously. Bound the body read too; abort alone is not enough for
    // custom transports that ignore its signal.
    const pending = Promise.resolve().then(async () => {
      let timer;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      try {
        // Consent/reset may change before this scheduled transport starts.
        // A destroy keepalive still owns its queued batch and may finish.
        if (!this._maySend(batch, keepalive)) return false;
        // Stamping may wait for the token and its hold; it checks the gate again after each wait.
        const stamping = this._attachPageToken(batch, keepalive);
        if (stamping && !(await stamping)) return false;
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => { controller?.abort(); reject(new Error('Website collection timed out.')); }, 10000);
          timer?.unref?.();
        });
        const { response, body } = await Promise.race([
          (async () => {
            const response = await this._fetch(`${this.apiUrl}/site/collect`, { method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: this.key, events: batch }), keepalive, ...(controller ? { signal: controller.signal } : {}) });
            const body = await response.json().catch(() => null);
            return { response, body };
          })(), timeout,
        ]);
        const ids = new Set(batch.map(event => event.eventId));
        const validIds = value => Array.isArray(value) && value.every(id => typeof id === 'string' && ids.has(id)) && new Set(value).size === value.length;
        const valid = body && ['accepted', 'duplicates', 'dropped', 'refused'].every(key => Number.isInteger(body[key]) && body[key] >= 0) && validIds(body.acceptedIds) && validIds(body.droppedIds) && validIds(body.refusedIds) && body.acceptedIds.length === body.accepted + body.duplicates && body.droppedIds.length === body.dropped && body.refusedIds.length === body.refused && new Set([...body.acceptedIds, ...body.droppedIds, ...body.refusedIds]).size === batch.length && body.accepted + body.duplicates + body.dropped + body.refused === batch.length;
        if ((response.ok || response.status === 429) && valid) {
          const acknowledged = new Set([...body.acceptedIds, ...body.droppedIds]);
          this._queue = this._queue.filter(event => !acknowledged.has(event.eventId));
          if (body.paused === true && ['needs_funds', 'backstop', 'internal_capacity'].includes(body.reason)) {
            this._paused = true; this._pauseUntil = Date.now() + 60000; this._queue = []; this._clicks.clear(); this._scroll.fill(0); this._pageActive = false;
          }
          this._attempts = 0; this._retryAt = body.refused && !this._paused ? Date.now() + 5000 : 0;
          return true;
        }
        // Permanent invalid-key/schema responses cannot be repaired by replay.
        if ([400, 401, 403, 413].includes(response.status)) this._queue = this._queue.filter(event => !ids.has(event.eventId));
        this._attempts++; this._retryAt = Date.now() + Math.max(parseRetryAfterMs(response.headers?.get?.('Retry-After')) || 0, Math.min(60000, 1000 * 2 ** Math.min(this._attempts, 6)));
        return false;
      } catch { this._attempts++; this._retryAt = Date.now() + Math.min(60000, 1000 * 2 ** Math.min(this._attempts, 6)); return false; }
      finally {
        clearTimeout(timer);
        if (exitRequest) this._exitRequests.delete(exitRequest);
        if (this[lane] === pending) this[lane] = null;
      }
    });
    this[lane] = pending;
    return pending;
  }
  destroy() {
    if (this._destroyed) return;
    this._summarize('destroy'); this.flush({ keepalive: true }); this._destroyed = true;
    clearInterval(this._timer); for (const remove of this._listeners.splice(0)) remove();
    // No timer outlives the tracker, and a send held for the page token is dropped.
    this._endWaits();
  }
}
function createSiteTracker(options) { return new SiteTracker(options); }

// --- CommonJS exports (generated by scripts/build-cjs.mjs) ---
module.exports = Ravensight;
module.exports.default = Ravensight;
module.exports.VERSION = VERSION;
module.exports.DEFAULT_API_URL = DEFAULT_API_URL;
module.exports.MAX_BATCH_SIZE = MAX_BATCH_SIZE;
module.exports.FEEDBACK_CATEGORIES = FEEDBACK_CATEGORIES;
module.exports.RS_KINDS = RS_KINDS;
module.exports.MAX_EVENT_BYTES = MAX_EVENT_BYTES;
module.exports.RavensightError = RavensightError;
module.exports.MemoryStorage = MemoryStorage;
module.exports.Ravensight = Ravensight;
module.exports.normalizeApiUrl = normalizeApiUrl;
module.exports.parseRetryAfterMs = parseRetryAfterMs;
module.exports.chooseUnloadTransport = chooseUnloadTransport;
module.exports.MAX_PERSISTED_EVENTS = MAX_PERSISTED_EVENTS;
module.exports.GZIP_MIN_BYTES = GZIP_MIN_BYTES;
module.exports.AD_FORMATS = AD_FORMATS;
module.exports.AD_RESULTS = AD_RESULTS;
module.exports.queueKeyHash = queueKeyHash;
module.exports.signRequest = signRequest;
module.exports.signedBeaconBody = signedBeaconBody;
module.exports.eventDataBytes = eventDataBytes;
module.exports.microsFromDecimalString = microsFromDecimalString;
module.exports.microsFromRevenue = microsFromRevenue;
module.exports.adFormatFrom = adFormatFrom;
module.exports.ERROR_CAPS = ERROR_CAPS;
module.exports.scrubText = scrubText;
module.exports.UPLOAD_ALLOWED_HOSTS = UPLOAD_ALLOWED_HOSTS;
module.exports.UPLOAD_LEGACY_HOST_SHA256 = UPLOAD_LEGACY_HOST_SHA256;
module.exports.isAllowedUploadUrl = isAllowedUploadUrl;
module.exports.SiteTracker = SiteTracker;
module.exports.createSiteTracker = createSiteTracker;
