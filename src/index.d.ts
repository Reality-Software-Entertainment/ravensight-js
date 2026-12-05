export declare const VERSION: string;
export declare const DEFAULT_API_URL: string;
export declare const MAX_BATCH_SIZE: number;
/** The largest event data the API accepts, in UTF-8 bytes of JSON (8192). Bigger events are dropped by track(). */
export declare const MAX_EVENT_BYTES: number;

/** 'opt_out' (default): on until the player opts out. 'opt_in': nothing until setEnabled(true). */
export type ConsentMode = 'opt_out' | 'opt_in';

export type FeedbackCategory = 'bug' | 'suggestion' | 'complaint' | 'praise' | 'playtest' | 'other';
/** The six feedback categories the API accepts, frozen. */
export declare const FEEDBACK_CATEGORIES: readonly FeedbackCategory[];

/** A report prepared once on its SDK instance; reuse it for retries. */
export interface PreparedReport { readonly clientId: string; readonly capturedAt: number; readonly hasScreenshot: boolean }
export interface PlayerReportInput {
  message: string; category?: FeedbackCategory; clientId?: string; capturedAt?: number;
  source?: 'player' | 'tester'; level?: string; expected?: string; steps?: string; frequency?: string;
  context?: Record<string, string | number | boolean>;
  screenshot?: Blob | Uint8Array | ArrayBuffer;
}
export interface PlayerReportResult {
  id: string; status: 'pending' | 'processing' | 'complete' | 'canceled';
  reportId?: string | null; usageEvents?: number; expiresAt?: string;
}

export type RsKind =
  | 'level_start' | 'level_complete' | 'death' | 'none'
  | 'purchase' | 'resource' | 'progression' | 'error' | 'health' | 'ad' | 'attribution' | 'position';
/** The values the reserved rs_kind property accepts, frozen. Keys starting with rs_ are reserved. */
export declare const RS_KINDS: readonly RsKind[];
/** The sampling intervals, in seconds, a game's settings may give: 2, 5, 10, 30 or 60. Anything else is off. */
export declare const POSITION_SAMPLE_SECONDS: readonly number[];
/** The most position samples one session sends: 3600. */
export declare const MAX_POSITION_SAMPLES: number;
/** Where the player is now, for samplePositions(): game units, y growing downward, and the level's name. */
export interface SampledPosition {
  x: number;
  y: number;
  level: string;
}

export interface RavensightStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  /** Optional. Used to remove the opt-in yes; without it the no is stored as '0'. */
  removeItem?(key: string): void;
}

export interface RavensightOptions {
  /** Called after a config fetch, including cached/default fallback. */
  onConfigReady?: (result: ConfigResult) => void;
  /**
   * Publishable ingest key (gt_live_... or gt_pub_...). Missing, null or blank, the client is inert:
   * no storage writes, no requests, no timers, no listeners, and one console warning.
   */
  ingestKey?: string | null;
  /** true silences the one warning an inert (keyless) client prints. Default false. */
  optional?: boolean;
  /** Default 'opt_out'. 'opt_in' makes no device id and sends nothing until setEnabled(true), stored as ravensight_optin. */
  consent?: ConsentMode;
  /** A short label sent on POST /session, such as 'web-itch'. At most 40 characters, no control characters. */
  distribution?: string | null;
  /** Base URL. "/api/v1" is appended when omitted. */
  apiUrl?: string;
  gameVersion?: string;
  platform?: string;
  /** Flush interval in ms. 0 disables the timer. */
  autoFlushMs?: number;
  /** Offline queue cap. Oldest events are dropped first. */
  maxQueueSize?: number;
  storage?: RavensightStorage;
  /** The client's own device id. Not allowed with `ownSession: false`. */
  deviceId?: string;
  /**
   * Default true. False for a server that tracks for many players: init() checks the settings and
   * starts the flush timer but opens no session for the client itself, and track(), trackAt(), the
   * typed events and joinSession() need a per-call `{ deviceId }` (a TypeError without it).
   * Calls for the client's own player (identify, setDeviceId, feedback, reports) are refused with
   * code `no_own_session`. Automatic error capture is not installed (a hook cannot tell which player
   * an error belongs to): report errors with `trackError(options, { deviceId })`, which never
   * carries a trail in this mode.
   */
  ownSession?: boolean;
  /** Sessions cached at once, one per device id, least recently used dropped first. Default 64. */
  maxSessions?: number;
  enabled?: boolean;
  /**
   * Send `game_started` at construction and `game_exited` on the first `pagehide`.
   * Browser only, never in Node. Default true. Pass false if your game tracks them itself.
   */
  autoEvents?: boolean;
  fetch?: typeof fetch;
  now?: () => number;
  /** 0 <= x < 1, for backoff jitter. Default Math.random. A fixed 0.5 gives the unjittered wait. */
  random?: () => number;
  /** Log SDK activity, and warn once per event and key about an unknown rs_kind or rs_ key. */
  debug?: boolean;
  /**
   * Sample the frame rate once per second (browser, needs requestAnimationFrame), keep at most 600
   * samples, and send one `health` event on the first `pagehide`. Nothing is sent if no sample was
   * taken. Default false.
   */
  performance?: boolean;
  /**
   * Automatic error capture: uncaught errors, unhandled rejections, failed requests, console.error
   * and, in a browser, dead clicks. Installed by init() once the session answer is in, and only
   * with a key, consent, and the game's errorCapture.enabled not false. Default true.
   */
  captureErrors?: boolean;
  /** Report a click on a button that changes nothing for 2 seconds. Browser only. Default true. */
  captureDeadClicks?: boolean;
  /**
   * Hosts outside the page's own site whose failed requests may be captured: an exact host
   * name, or `*.example.com` for its subdomains. Default none.
   */
  captureRequestHosts?: string[];
  /**
   * 4xx statuses your game expects as part of its own flow (a REST backend's 401, 402 or 409):
   * a request that fails with one is never captured, so it is never sent or billed. Whole numbers
   * from 400 to 499 only; anything else throws a TypeError, because a 5xx or a network failure is
   * always captured. Default none: every same-site 4xx is captured as a `warning`.
   */
  ignoreRequestStatuses?: number[];
  /**
   * Keep the queue in storage (a browser's localStorage entry per key, or a file per key in Node) so
   * events survive a reload, a crash or a lost network. Default true, or false with
   * `ownSession: false` (a server keeps its queue in memory unless you pass true).
   */
  persistQueue?: boolean;
  /** Node only: the directory for the queue file. Default `~/.ravensight`. */
  queueDir?: string;
  /** Device fields to send on POST /session in place of what the SDK finds. Each at most 128 printable characters. */
  device?: DeviceFields;
}

export interface DeviceFields {
  model?: string;
  osVersion?: string;
  gpu?: string;
}

export type AdFormat = 'banner' | 'interstitial' | 'rewarded' | 'native' | 'app_open' | 'other';
export type AdResult = 'shown' | 'clicked' | 'failed' | 'rewarded';
export declare const AD_FORMATS: readonly AdFormat[];
export declare const AD_RESULTS: readonly AdResult[];

export interface AdOptions {
  /** The game's own placement name, 1 to 100 characters. */
  placement?: string;
  /** Whole micros of `currency` as a digit string (1 to 18 digits). Only with result 'shown'. */
  revenueMicros?: string | number;
  /** ISO 4217, required with revenueMicros. */
  currency?: string;
  /** Overrides the event name (default rs_ad). */
  event?: string;
  data?: Record<string, unknown>;
}

export interface AttributionOptions {
  /** utm, store_referrer, organic, or a partner name. 1 to 64 characters. */
  source: string;
  network?: string;
  campaign?: string;
  adset?: string;
  creative?: string;
  /** Epoch milliseconds of the click or open. */
  touchTime?: number;
  /** Overrides the event name (default rs_attribution). */
  event?: string;
}

/** Per-session device caps on automatic error capture. */
export declare const ERROR_CAPS: Readonly<{
  total: number;
  perKey: number;
  trails: number;
  perMinute: number;
  console: number;
  deadClick: number;
}>;

/** The on-device scrub applied to every automatic capture: emails, tokens, keys, addresses, home paths, URL queries. */
export declare function scrubText(value: unknown): string;

/** Upload host check, version 1: the hosts a screenshot upload may go to. */
export declare const UPLOAD_ALLOWED_HOSTS: readonly string[];
/** SHA-256 (lower-case hex) of each storage host accepted until Ravensight's own file host is switched on. */
export declare const UPLOAD_LEGACY_HOST_SHA256: readonly string[];
/**
 * Upload host check, version 1. Pure and synchronous; opens no connection.
 * True only when `url` is an exact `https://` address on an allowed host.
 */
export declare function isAllowedUploadUrl(url: unknown, allowedHosts?: readonly string[], legacyHostSha256?: readonly string[]): boolean;

/** Fields shared by every typed helper. Reserved rs_ keys win over `data`. */
export interface TypedEventBase {
  /** Overrides the default event name. */
  event?: string;
  /** Extra properties, merged first. */
  data?: Record<string, unknown>;
}

export interface PurchaseOptions extends TypedEventBase {
  /** Whole minor units of the currency (499 is 4.99), an integer or a digit string. */
  amount: number | string;
  /** Three letters, upper-cased by the helper. */
  currency: string;
  itemType: string;
  itemId: string;
  cart?: string;
  transactionId?: string;
}

export interface ResourceOptions extends TypedEventBase {
  flow: 'source' | 'sink';
  resource: string;
  /** A plain number, not money. */
  amount: number;
  itemType?: string;
  itemId?: string;
}

export interface ProgressionOptions extends TypedEventBase {
  status: 'start' | 'complete' | 'fail';
  p1: string;
  p2?: string;
  p3?: string;
  score?: number;
}

export interface ErrorOptions extends TypedEventBase {
  severity: 'debug' | 'info' | 'warning' | 'error' | 'critical';
  /** Cut to 200 characters. */
  message: string;
  /** Cut to 2000 characters. */
  stack?: string;
  /** The error's class or type, sent as rs_error_type. Cut to 100 characters. */
  errorType?: string;
}

export interface TrackedEvent {
  event: string;
  data: Record<string, unknown>;
  /** Unix milliseconds, set when the event was tracked. */
  timestamp: number;
  /** The device the event was tracked as. Local only: never sent, the server stamps it from the session. */
  deviceId: string;
}

export interface TrackOptions {
  /** Send this event as another device, with its own session. A non-empty string. */
  deviceId?: string;
}

/** A point in the game's own world units for trackAt(): one top-down plane per level, y growing downward. */
export interface Position {
  x: number;
  y: number;
}

export interface SetDeviceIdResult {
  previousId: string | null;
  /** Events still queued under the previous id. They drain under its own session. */
  queuedUnderPreviousId: number;
}

/** Why init() could not open a session. invalid_key ends the run. */
export type InitReason =
  | 'no_key'
  | 'no_consent'
  | 'invalid_key'
  | 'tracking_disabled'
  | 'disabled'
  | 'offline'
  | 'rate_limited'
  | 'session_failed'
  /** `ownSession: false`: tracking is on, and each player's session opens on that player's first call. */
  | 'no_own_session';

export interface InitResult {
  trackingEnabled: boolean;
  sessionReady: boolean;
  /** null when the session is ready. */
  reason: InitReason | null;
  /**
   * True when tracking is on and the client can send: its own session is open, or it is a server
   * (`ownSession: false`, reason `no_own_session`), which is a healthy start. Check this one.
   */
  ready: boolean;
}

export interface RavensightLastError {
  /** An InitReason, invalid_join_token, event_too_large, event_not_serializable, offline, rate_limited, or the server's error code. */
  code: string;
  /** HTTP status, 0 for a network failure. */
  status: number;
  /** Epoch ms. */
  at: number;
}

export interface FlushResult {
  sent: number;
  queued: number;
  skipped?: 'inactive' | 'in-progress' | 'backoff' | 'retry_after' | 'refused';
}

export interface DisposeOptions {
  /** Flush the queue before shutting down. Default true. */
  flush?: boolean;
  /** Upper bound on the flush, in ms. Default 2000. */
  timeoutMs?: number;
}

export interface DisposeResult {
  sent: number;
  dropped: number;
  /** Events left in the persisted queue for the next launch. */
  kept?: number;
}

export interface RavensightStats {
  queued: number;
  sent: number;
  dropped: number;
  flushes: number;
  sessions: number;
  /** Cached sessions dropped to stay within maxSessions. */
  sessionsEvicted: number;
  /** Events read back from the persisted queue at start. */
  restored: number;
  /** Persisted events dropped at start as older than 89 days. */
  expired: number;
  /** The last failed request, from POST /session, GET /settings or a batch. */
  lastError: RavensightLastError | null;
  /** Errors captured automatically and queued. */
  errorsCaptured: number;
  /** Automatic captures dropped on the device by the caps. */
  errorsCapped: number;
  /** identify(): requests sent and the last refused or failed answer. Never written to lastError. */
  identify: { sent: number; lastError: RavensightLastError | null };
}

export declare class RavensightError extends Error {
  readonly name: 'RavensightError';
  readonly code: string;
  readonly status: number;
  constructor(message: string, code?: string, status?: number);
}

export declare class MemoryStorage implements RavensightStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export declare function normalizeApiUrl(url?: string): string;
export declare const MAX_PERSISTED_EVENTS: number;
export declare const GZIP_MIN_BYTES: number;
/** 64-bit FNV-1a of the key as 16 hex characters: the queue's storage name. */
export declare function queueKeyHash(text: string): string;
/** `v1=` plus the HMAC-SHA256 hex of `v1:<timestamp>:<body>`. */
export declare function signRequest(secret: string, timestamp: number, body: string): string;
export declare function signedBeaconBody(sessionToken: string, secret: string, timestamp: number, body: string): {
  sessionToken: string;
  signed: { v: 1; t: number; body: string; sig: string };
};
/** Event data size as the server measures it. */
export declare function eventDataBytes(data: Record<string, unknown> | null | undefined): number;
/** "0.0015" to "1500", on the digits, half up past six decimals. Null when not a decimal. */
export declare function microsFromDecimalString(text: string | number): string | null;
/** A mediation callback's double in major units as micros. */
export declare function microsFromRevenue(value: number): string | null;
export declare function adFormatFrom(name: string): AdFormat;

export declare function parseRetryAfterMs(value: string | null | undefined): number;
export declare function chooseUnloadTransport(env: {
  hasFetchKeepalive?: boolean;
  hasBeacon?: boolean;
}): 'fetch-keepalive' | 'beacon' | 'none';

export interface ConfigResult {
  source: 'network' | 'cache' | 'default';
  values: Record<string, unknown>;
}

export declare class Ravensight {
  onConfigReady: ((result: ConfigResult) => void) | null;
  fetchConfig(deviceId?: string): Promise<ConfigResult>;
  /** Returns fallback on a missing key or mismatched type; no coercion. */
  getConfig<T>(key: string, fallback: T, deviceId?: string): T;
  constructor(options?: RavensightOptions);

  readonly apiUrl: string;
  /** null while inert, with consent 'opt_in' before the first yes, and always with `ownSession: false`. */
  readonly deviceId: string | null;
  /** False when the client opens no session of its own and every call names its player. */
  readonly ownSession: boolean;
  readonly consent: ConsentMode;
  readonly distribution: string | null;
  readonly optional: boolean;
  readonly queue: TrackedEvent[];
  readonly stats: RavensightStats;
  readonly isActive: boolean;
  readonly retryInMs: number;
  readonly maxSessions: number;
  /** True when a Ravensight Playtest token was found at construction (window.__RAVENSIGHT_PLAYTEST__, then localStorage ravensight.playtest). */
  readonly isPlaytest: boolean;
  /** The current device id's session token, or null. */
  readonly sessionToken: string | null;
  /** When the current device id's session expires, epoch ms, or 0. */
  readonly sessionExpiresAt: number;

  enabled: boolean;
  readonly autoEvents: boolean;
  /** True when opt-in performance sampling was requested. */
  readonly performance: boolean;
  readonly captureErrors: boolean;
  readonly captureDeadClicks: boolean;
  readonly captureRequestHosts: readonly string[];
  /** The 4xx statuses never captured, from the `ignoreRequestStatuses` option. */
  readonly ignoreRequestStatuses: readonly number[];
  /** Whether the queue is kept in storage; see the `persistQueue` option. */
  readonly persistQueue: boolean;
  /** The game's switches from the settings and session answers. */
  readonly errorCapture: { enabled: boolean; trail: boolean };
  /** True while this client's error hooks are installed. */
  readonly capturingErrors: boolean;
  trackingEnabled: boolean;
  initialized: boolean;

  /** Concurrent calls share one promise. */
  init(): Promise<InitResult>;
  /** True only while the client is running and collecting: a key, consent, not opted out, not switched off, the key not refused, not disposed. */
  isEnabled(): boolean;
  /**
   * Queues an event; its data is a copy carrying rs_event_id. Returns false when tracking is off or the
   * data is over MAX_EVENT_BYTES as JSON (dropped, warned once). Throws TypeError when options.deviceId
   * is given and is not a non-empty string, or is missing on a client with `ownSession: false`.
   */
  track(event: string, data?: Record<string, unknown>, options?: TrackOptions): boolean;
  /**
   * track() with a position for Level heatmaps. `position` is in the game's own world units, one
   * top-down plane per level, y growing downward. It is sent as the reserved keys `rs_x` and `rs_y`
   * on a copy of `data`, which win over the same keys in `data`. When either coordinate is not a
   * finite number the event is still sent, without `rs_x` and `rs_y`, and debug mode warns once per
   * event name. Never throws for a bad position; the event name and options follow track().
   *
   * @example ravensight.trackAt('player_died', { x: player.x, y: player.y }, { level: 'cave_2', rs_kind: 'death' });
   */
  trackAt(event: string, position: Position | null | undefined, data?: Record<string, unknown> | null, options?: TrackOptions): boolean;
  /**
   * Sample where the player is, at the interval the game's settings give (off until the studio turns
   * it on). Each sample is one `rs_position` event with `rs_kind: 'position'`, at most 3600 a session,
   * none while inactive or while a web page is hidden. Return null from `getPosition` to skip a tick.
   * Calling it again replaces the getter. False when `getPosition` is not a function or after dispose().
   *
   * @example ravensight.samplePositions(() => inMenu ? null : { x: player.x, y: player.y, level: levelName });
   */
  samplePositions(getPosition: () => SampledPosition | null | undefined): boolean;
  /** Stops sampling positions. */
  stopSamplingPositions(): void;
  /** True while a sampling timer is running. */
  readonly samplingPositions: boolean;
  /** The game's sampling interval from the last settings or session answer; 0 is off. */
  positionSampling: { intervalSeconds: number };
  /** Typed event helpers over track(). Default event name `purchase`. Never throws on bad input; the server flags it. */
  trackPurchase(options: PurchaseOptions, trackOptions?: TrackOptions): boolean;
  /** Default event name `resource_source` or `resource_sink` by flow. */
  trackResource(options: ResourceOptions, trackOptions?: TrackOptions): boolean;
  /** Default event name `progression_start`, `progression_complete` or `progression_fail`. */
  trackProgression(options: ProgressionOptions, trackOptions?: TrackOptions): boolean;
  /** Default event name `error`. */
  trackError(options: ErrorOptions, trackOptions?: TrackOptions): boolean;
  /** One ad lifecycle step. False, sending nothing, for a value the server would flag. */
  trackAd(network: string, format: AdFormat, result: AdResult, options?: AdOptions, trackOptions?: TrackOptions): boolean;
  /** A paid impression (result 'shown'). */
  trackAdRevenue(network: string, format: AdFormat, placement: string | null | undefined, revenueMicros: string | number, currency: string, trackOptions?: TrackOptions): boolean;
  /** Where this install came from. Sent once per device id, across restarts. */
  setAttribution(options: AttributionOptions): boolean;
  /** An explicit flush cuts a backoff wait short, never a server Retry-After. */
  flush(): Promise<FlushResult>;
  /** null, undefined and '' mean not given. Rejects with code invalid_category, or invalid_rating unless rating is an integer 1 to 5, before any request. */
  createReport(input: PlayerReportInput): Promise<PreparedReport>;
  captureScreenshot(canvas: HTMLCanvasElement): Promise<Blob>;
  submitReport(report: PreparedReport): Promise<PlayerReportResult>;
  getReportStatus(report: PreparedReport): Promise<PlayerReportResult>;
  cancelReport(report: PreparedReport): Promise<{ canceled: boolean }>;
  submitFeedback(message: string, category?: FeedbackCategory | null, rating?: number | null, options?: { submissionId?: string }): Promise<{ ok: true }>;
  fetchSuggestions(): Promise<unknown[]>;
  /** With consent 'opt_in', true is the player's yes (stored as ravensight_optin) and false removes it. */
  setEnabled(value: boolean): void;
  /** Alias of setEnabled, the LÖVE SDK's name. */
  setTrackingEnabled(value: boolean): void;
  /**
   * Best effort keepalive or beacon flush of one batch for a page going away. Never resends the batch in
   * flight: uses the larger of `offset` and the SDK's own in-flight count. False in Node.
   */
  flushOnHidden(offset?: number): boolean;
  /** For deviceId, default the current id. */
  isSessionValid(deviceId?: string): boolean;
  /** The cached session token for deviceId (default: the current id) while valid, else null. Synchronous. */
  sessionTokenFor(deviceId?: string): string | null;
  /**
   * Resolves once deviceId (default: the current id) has an open session, opening one if needed.
   * Concurrent calls share one request. Rejects with a RavensightError whose code is no_key, no_consent,
   * invalid_key, tracking_disabled, offline, rate_limited, session_failed, disabled or disposed.
   */
  session(deviceId?: string): Promise<{ token: string; expiresAt: number }>;
  /** Switches at once and stores the id; nothing is flushed. Queued events keep their id and its session. Rejects with code disposed after dispose(). */
  setDeviceId(id: string): Promise<SetDeviceIdResult>;
  /**
   * Joins a session opened elsewhere (the browser's rs.sessionToken), so this device id's next
   * session shares its analytics session. Used once; a refused token falls back to a plain session.
   * Idempotent per device id: the same token again resolves { joined: false, reason: 'already_joined' };
   * a different token replaces the join. Opens the session now and resolves { joined: true, synthetic }
   * (synthetic is null when the server did not say), or { joined: false, reason } and never rejects.
   * Throws TypeError on a bad token or deviceId, RavensightError code disposed after dispose().
   */
  joinSession(token: string, options?: TrackOptions): Promise<JoinResult>;
  /** The server's synthetic (persona account) answer for the session joined for this id, or null. */
  isSynthetic(deviceId?: string): boolean | null;
  /** Switches to a fresh random device id. Same semantics as setDeviceId. Resolves with the new id. */
  resetDeviceId(): Promise<string>;
  /**
   * The campaign link this player arrived by, for a game that reads it itself (a deep link,
   * universal link, App Link or install referrer whose address carries `rs_link`). In a browser
   * the SDK reads `rs_link` from the page address on its own. Sent with the next session the
   * client opens for its own player, once, never stored. Returns true when the id (24
   * characters, 0-9 and a-f) was valid; false, changing nothing, otherwise or after dispose().
   */
  setCampaignLink(linkId: string): boolean;
  /**
   * Links this device to the game's own account after sign-in. Pass a random, high-entropy id
   * (a random UUID or analytics id stored with the account), never a sequential database key:
   * the salt reaches every client, so a guessable id can be matched. A whole number is used as
   * its decimal digits. The hash is a pseudonymous identifier to declare in your privacy notice. Only a salted hash
   * leaves the device, once per session; the raw id is held in memory only until the session
   * answer gives the game's salt. A different account first does resetIdentity(). The request is
   * not awaited. Rejects with a TypeError whose code is not_text, empty, too_long (over 256 UTF-8
   * bytes) or looks_like_email (any @), and with a RavensightError code disposed after dispose().
   */
  identify(accountId: string | number | bigint): Promise<void>;
  /**
   * For sign-out: forgets the stored or held account and switches to a fresh device id as
   * resetDeviceId() does. Sends nothing. Does nothing when no account is stored or held.
   */
  resetIdentity(): Promise<void>;
  /** True while an account is stored or held by identify(). The account id is never readable. */
  readonly isIdentified: boolean;
  dispose(options?: DisposeOptions): Promise<DisposeResult>;
}

export type JoinResult =
  | { joined: true; synthetic: boolean | null }
  | {
      joined: false;
      reason:
        | 'already_joined'
        | 'no_key'
        | 'no_consent'
        | 'replaced'
        | 'invalid_join_token'
        | 'invalid_key'
        | 'tracking_disabled'
        | 'offline'
        | 'rate_limited'
        | 'session_failed'
        | 'disabled'
        | 'disposed'
        | 'playtest_job_closed';
    };

export default Ravensight;
// Website analytics: the same tracker the 'ravensight/site' entry exports on its own.
export * from './site.js';
