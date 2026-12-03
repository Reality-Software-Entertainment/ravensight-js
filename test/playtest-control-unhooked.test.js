// A game that never registers a time handler: the channel still says hello,
// with no capabilities, so the runner plays it in real time. Its own file
// because the channel opens once per process.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomBytes } from 'node:crypto';

import { startPlaytestControl, stopPlaytestControl, playtestTimeScale, setPlaytestViewProvider, setPlaytestFrameProvider } from '../src/playtestControl.js';

test('without a handler the hello advertises nothing and claims no pause mode', async () => {
  // A 3D view provider alone is not offered (vectors view3d.hello, code first, no handler).
  setPlaytestViewProvider(() => null);
  // Nor a frame provider alone (vectors frame.hello, code first, no handler).
  setPlaytestFrameProvider(() => null);
  const nonce = randomBytes(32).toString('hex');
  let server;
  const hello = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no hello')), 5000);
    server = net.createServer((s) => {
      s.setEncoding('utf8');
      let buffer = '';
      s.on('data', (chunk) => {
        buffer += chunk;
        const end = buffer.indexOf('\n');
        if (end !== -1) { clearTimeout(timer); resolve(JSON.parse(buffer.slice(0, end))); s.destroy(); }
      });
    });
    server.listen(0, '127.0.0.1', async () => {
      const started = await startPlaytestControl({
        platform: 'desktop',
        env: {
          RAVENSIGHT_PLAYTEST_CONTROL: 'tcp://127.0.0.1:' + server.address().port + '/' + nonce,
          RAVENSIGHT_PLAYTEST_TOKEN: 'pt_x',
          RAVENSIGHT_PLAYTEST_RUN_ID: 'run_plain',
        },
      });
      assert.equal(started, true);
    });
  });
  try {
    assert.equal(hello.method, 'hello');
    assert.equal(hello.id, 0);
    assert.deepEqual(hello.params.capabilities, []);
    assert.equal(hello.params.pause_mode, 'none');
    assert.equal(hello.params.unscaled_time, 'unknown');
    assert.equal(hello.params.run_id, 'run_plain');
    assert.ok(/^[0-9a-f]{64}$/.test(hello.params.game_challenge));
    assert.notEqual(hello.params.game_challenge, nonce);
    assert.ok(!JSON.stringify(hello).includes(nonce));
    assert.equal(playtestTimeScale(), 1);
  } finally {
    stopPlaytestControl();
    server.close();
  }
});
