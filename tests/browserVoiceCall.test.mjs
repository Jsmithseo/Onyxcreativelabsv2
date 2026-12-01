import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { dialProspect } from '../public/dialer/communications.mjs';

test('browser calling handles microphone denial and can retry and mute a live call', async (t) => {
  let call;
  let callStatus = 'pending';
  let muted = false;
  let destroyed = 0;
  const deviceReady = new EventEmitter();
  class Device extends EventEmitter {
    static isSupported = true;

    async connect({ params }) {
      assert.deepEqual(params, { GrantId: 'test-grant' });
      call = Object.assign(new EventEmitter(), {
        status: () => callStatus,
        isMuted: () => muted,
        mute: (value) => { muted = value; },
      });
      setImmediate(() => deviceReady.emit('ready', this));
      return call;
    }

    destroy() {
      destroyed++;
    }
  }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ token: 'test-token', grantId: 'test-grant' }));
  globalThis.window = { Twilio: { Device } };
  globalThis.document = {
    createElement: () => ({}),
    head: { append: (script) => script.onload() },
  };
  t.after(() => {
    delete globalThis.document;
    delete globalThis.window;
  });
  const dial = (onState) => dialProspect({ leadId: 'lead', expectedPhone: '+12025550100', onState });

  let ended;
  const denied = dial((state) => { ended = state; });
  const [device] = await once(deviceReady, 'ready');
  assert.equal(denied.toggleMute(), undefined);
  device.emit('error', Object.assign(new Error('Denied'), { code: 31401 }));
  assert.equal(ended.attempted, false);
  assert.match(ended.message, /Allow microphone access for Onyx/);
  await Promise.resolve();
  assert.equal(destroyed, 1);

  const states = [];
  const retry = dial((state) => states.push(state));
  await once(deviceReady, 'ready');
  callStatus = 'ringing';
  call.emit('ringing');
  assert.equal(retry.toggleMute(), undefined);
  callStatus = 'open';
  call.emit('accept');
  assert.equal(retry.toggleMute(), true);
  assert.equal(retry.toggleMute(), false);
  retry.hangUp();
  call.emit('disconnect');
  assert.equal(retry.toggleMute(), undefined);
  assert.deepEqual(states.map((state) => state.phase), ['ringing', 'connected', 'ended']);
  assert.equal(states.at(-1).attempted, true);
  await Promise.resolve();
  assert.equal(destroyed, 2);
});
