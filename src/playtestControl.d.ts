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
/** Starts the hook when the playtest runner launched this game. Resolves true when it started. */
export function startPlaytestControl(options?: StartPlaytestControlOptions): Promise<boolean>;
/** Optional: report each frame from the game's own loop. The first call stops the SDK's timer. */
export function playtestFrame(realMs: number, scaledMs?: number): void;
/** Closes the channel for good; the game's clock comes back. */
export function stopPlaytestControl(): void;
export function playtestControlStatus(): { active: boolean; authenticated: boolean; hooked: boolean; scale: number };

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
  busy(): boolean;
  take(): object[];
  handle(request: unknown): object | null;
  frame(realMs: number, scaledMs?: number): void;
  disconnect(): void;
}
export function createTimeCore(options?: { initialScale?: number; apply?: ((scale: number) => boolean) | null }): TimeCore;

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
