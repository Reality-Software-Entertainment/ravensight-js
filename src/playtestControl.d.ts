// Types for ravensight/playtest-control: the playtest pause hook (Node only).

export const PROTOCOL: 1;
export const MAX_LINE_BYTES: 65536;
export const CONNECT_ATTEMPTS: 40;
export const CONNECT_INTERVAL_MS: 250;
export const CAPABILITIES: readonly string[];

export interface PlaytestState {
  paused: boolean;
  scale: number;
  clock_ms: number;
  frame: number;
}

export interface StartPlaytestControlOptions {
  /** `false` switches the hook off. */
  playtestControl?: boolean;
  /** Overrides process.env (tests). */
  env?: Record<string, string | undefined>;
  /** Overrides the detected platform (tests). */
  platform?: 'desktop' | 'web' | 'mobile' | 'other';
  /** Names the game's runtime in the hello (64 characters at most). */
  engine?: string;
  sdkVersion?: string;
}

/** The scale the game should run its clock at: 0 paused, below 1 slowed, 1 otherwise. */
export function playtestTimeScale(): number;
/** The game's handler: apply the scale (0 paused) and return true, or return false to refuse. */
export function setPlaytestTimeHandler(handler: ((scale: number) => boolean) | null, unscaledTimeStops?: boolean): void;
/** A 3D vector in metres with Y up: [x, y, z]. */
export type PlaytestVec3 = [number, number, number];

/** The 3D view a game gives the playtest runner (contract section 9). */
export interface PlaytestView3d {
  camera: { position: PlaytestVec3; forward: PlaytestVec3; up: PlaytestVec3; obstructed: boolean; obstructed_by?: string };
  player?: { name: string; position: PlaytestVec3; velocity: PlaytestVec3; grounded: boolean; against_wall: boolean } | null;
  world?: { min: PlaytestVec3; max: PlaytestVec3 } | null;
  game_paused: boolean;
}

/**
 * Registers the game's 3D view provider, or clears it with null. Opt-in; it
 * returns the view right now, or null for no 3D view. Read only by the local
 * runner that launched the game; nothing is sent to Ravensight.
 */
export function setPlaytestViewProvider(provider: (() => PlaytestView3d | null | undefined) | null | undefined): void;

/** A frame the game gives the playtest runner (contract section 11): the PNG's own size and its bytes. */
export interface PlaytestFrame {
  width: number;
  height: number;
  png: Uint8Array | ArrayBuffer;
}
export type PlaytestFrameProvider = () => PlaytestFrame | null | undefined | PromiseLike<PlaytestFrame | null | undefined>;

/**
 * Registers the game's frame provider, or clears it with null. Opt-in; it
 * returns the whole drawable area as a PNG, at once or as a promise, or null
 * for no frame. Read only by the local runner that launched the game;
 * nothing is sent to Ravensight.
 */
export function setPlaytestFrameProvider(provider: PlaytestFrameProvider | null | undefined): void;

/** Game frames' limits (vectors frame.limits). */
export const FRAME_LIMITS: Readonly<{ chunkBytes: 36864; maxBytes: 16777216; maxSide: 16384; captureGuardMs: 2000 }>;
/** Standard padded base64 of bytes[start..end). */
export function base64Encode(bytes: ArrayLike<number>, start?: number, end?: number): string;
/** The frame the SDK keeps from a provider's answer (bytes copied), or null when it is not one it may send. */
export function frameFromProvider(raw: unknown): { width: number; height: number; png: Uint8Array } | null;

/** The 3D view's limits (vectors view3d.limits). */
export const VIEW3D_LIMITS: Readonly<{ maxBytes: 4096; maxNameChars: 64; maxAbs: 1000000; minDirectionLength: 0.000001; decimals: 3 }>;
/** Checks, rounds and caps a view as it is sent; null when there is none to send. */
export function encodeView3d(raw: unknown): PlaytestView3d | null;
/** The page global a marked playtest page gets (contract section 10). */
export const WEB_VIEW3D_GLOBAL: '__ravensightView3d';
/** The page global the playtest runner marks a page with. */
export const WEB_PLAYTEST_MARKER: '__RAVENSIGHT_PLAYTEST__';
/** Whether `win` is a page the playtest runner marked. */
export function pageIsPlaytest(win: unknown): boolean;
/** Publishes `win.__ravensightView3d` on a marked page when `getProvider()` gives a provider; returns whether it did. */
export function publishWebView3d(win: object | null | undefined, getProvider: () => ((() => PlaytestView3d | null | undefined) | null | undefined)): boolean;
/** The hello's capabilities: "view3d" after "state" and "frame" last, each when offered and the hook can pause. */
export function helloCapabilities(mode: { pause_mode: string; capabilities: string[] }, options?: { view3d?: boolean; frame?: boolean }): string[];

/** Starts the hook when the playtest runner launched this game. Resolves true when it started. */
export function startPlaytestControl(options?: StartPlaytestControlOptions): Promise<boolean>;
/** Optional: report each frame from the game's own loop. The first call stops the SDK's timer. */
export function playtestFrame(realMs: number, scaledMs?: number): void;
/** Closes the channel for good; the game's clock comes back. */
export function stopPlaytestControl(): void;
export function playtestControlStatus(): { active: boolean; authenticated: boolean; hooked: boolean; view3d: boolean; frames: boolean; scale: number };

export function parseControlString(value: unknown): { port: number; nonce: string } | null;
export function isHex64(value: unknown): boolean;
export function sameHex(a: unknown, b: unknown): boolean;
export function handshakeProof(nonceHex: string, label: string, challenge: string): string;
export function verifyRunnerAnswer(message: unknown, options: { nonce: string; gameChallenge: string }): string | null;
export function detectPlatform(): 'desktop' | 'web' | 'other';
export function shouldActivate(
  env: Record<string, string | undefined> | null,
  options?: { platform?: string; switchedOff?: boolean },
): boolean;

/** What the hello says for a game with or without a handler (vectors hello_modes, engine_clock false). */
export function helloMode(hooked: boolean, unscaledTimeStops?: boolean): {
  pause_mode: 'callback' | 'none';
  unscaled_time: 'keeps_running' | 'stops' | 'unknown';
  capabilities: string[];
};

export interface TimeCore {
  state(): PlaytestState;
  engineScale(): number;
  setView(provider: (() => unknown) | null): void;
  hasView(): boolean;
  setFrame(provider: PlaytestFrameProvider | null): void;
  hasFrame(): boolean;
  currentFrameId(): number;
  busy(): boolean;
  take(): object[];
  handle(request: unknown): object | null;
  frame(realMs: number, scaledMs?: number): void;
  disconnect(): void;
}
export function createTimeCore(options?: { initialScale?: number; apply?: ((scale: number) => boolean) | null; view?: (() => unknown) | null; frame?: PlaytestFrameProvider | null }): TimeCore;

export interface PlaytestSocket {
  write(text: string): unknown;
  destroy(): unknown;
  on(event: 'connect' | 'data' | 'error' | 'close', listener: (...args: any[]) => void): unknown;
}
export interface PlaytestChannel {
  start(): void;
  tick(realMs: number, scaledMs?: number): void;
  close(): void;
  readonly authenticated: boolean;
  readonly closed: boolean;
  readonly attempts: number;
}
export function createChannel(options: {
  nonce: string;
  core: TimeCore;
  hello: (gameChallenge: string) => object;
  connect: () => PlaytestSocket;
  gameChallenge: string;
  schedule?: (fn: () => void, ms: number) => unknown;
}): PlaytestChannel;
