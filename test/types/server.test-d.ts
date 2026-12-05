// Compile-time checks for the server options and stats.
import Ravensight, { MemoryStorage } from 'ravensight';
import type { InitReason } from 'ravensight';

const rs = new Ravensight({
  ingestKey: 'gt_live_example',
  platform: 'server',
  ownSession: false,
  maxSessions: 200,
  storage: new MemoryStorage(),
});
const own: boolean = rs.ownSession;
const captured: number = rs.stats.errorsCaptured;
const reason: InitReason = 'no_own_session';
rs.track('match_finished', { mode: 'duel' }, { deviceId: 'player-1' });
rs.trackError({ severity: 'error', message: 'save failed' }, { deviceId: 'player-1' });
void rs.joinSession('token', { deviceId: 'player-1' });
void own; void captured; void reason;

// init() says whether the client can send: true on a healthy ownSession: false start.
void rs.init().then((result) => {
  const ready: boolean = result.ready;
  void ready;
});
const persisted: boolean = rs.persistQueue;
void persisted;

// A REST-backed game that expects some 4xx answers.
const rest = new Ravensight({ ingestKey: 'gt_pub_example', ignoreRequestStatuses: [401, 402, 409] });
const ignored: readonly number[] = rest.ignoreRequestStatuses;
void ignored;
// @ts-expect-error statuses are numbers
new Ravensight({ ingestKey: 'gt_pub_example', ignoreRequestStatuses: ['401'] });
