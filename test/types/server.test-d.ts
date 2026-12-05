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
