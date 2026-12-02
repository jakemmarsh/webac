/**
 * DreamWeave fork, auto-play MVP task 3B: the Thread-zone feed (dreamweave/autoplay/threadZone.ts).
 *
 * ACE's AutoPlayZone wire: C2S 0x44570005 subscribe (u32 version 1, u32 flags 0); S2C 0x44570006 update
 * (u32 version 1, u32 flags, bit 0 = in a Thread), sent once on subscribe and after every teleport. The client
 * hands the feed the body after the opcode, as it does the quest status feed. Unknown until the server has
 * answered, and again after a disconnect: auto-play refuses to start while unknown (fail closed).
 */
import { describe, expect, it } from 'vitest';
import {
  AUTO_PLAY_ZONE_SUBSCRIBE, AUTO_PLAY_ZONE_UPDATE, ThreadZoneFeed, buildZoneSubscribeMessage, parseZoneUpdate,
} from '../packages/renderer/src/dreamweave/autoplay/threadZone.js';

const body = (version: number, flags: number): Uint8Array => {
  const b = new Uint8Array(8);
  const v = new DataView(b.buffer);
  v.setUint32(0, version, true);
  v.setUint32(4, flags, true);
  return b;
};
const update = (payload: Uint8Array) => ({ type: 'message', data: { type: 'direct', opcode: AUTO_PLAY_ZONE_UPDATE, payload } });

function feed() {
  const sent: Uint8Array[] = [];
  const logs: string[] = [];
  const states: string[] = [];
  const f = new ThreadZoneFeed({ send: (b) => { sent.push(b); }, log: (t) => { logs.push(t); } });
  f.onChange = (s) => { states.push(s); };
  return { f, sent, logs, states };
}

describe('Thread-zone wire', () => {
  it('opcodes are the ACE ones', () => {
    expect(AUTO_PLAY_ZONE_SUBSCRIBE).toBe(0x44570005);
    expect(AUTO_PLAY_ZONE_UPDATE).toBe(0x44570006);
  });

  it('subscribe bytes: opcode, version 1, flags 0, little-endian', () => {
    expect([...buildZoneSubscribeMessage()]).toEqual([0x05, 0x00, 0x57, 0x44, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  });

  it('parses flags bit 0 as in a Thread; short or other-version payloads are null', () => {
    expect(parseZoneUpdate(body(1, 1))).toEqual({ inThread: true });
    expect(parseZoneUpdate(body(1, 0))).toEqual({ inThread: false });
    expect(parseZoneUpdate(body(1, 2))).toEqual({ inThread: false });
    expect(parseZoneUpdate(body(1, 3))).toEqual({ inThread: true });
    expect(parseZoneUpdate(new Uint8Array(7))).toBeNull();
    expect(parseZoneUpdate(new Uint8Array(0))).toBeNull();
    expect(parseZoneUpdate(body(2, 1))).toBeNull();
  });
});

describe('ThreadZoneFeed', () => {
  it('starts unknown; subscribes once per session', () => {
    const { f, sent } = feed();
    expect(f.state).toBe('unknown');
    expect(f.subscribeOnce()).toBe(true);
    expect(f.subscribeOnce()).toBe(false);
    expect(sent).toHaveLength(1);
    expect([...sent[0]]).toEqual([...buildZoneSubscribeMessage()]);
  });

  it('flags 1 -> inside, 0 -> outside, each change reported', () => {
    const { f, states } = feed();
    f.subscribeOnce();
    expect(f.onConnectionEvent(update(body(1, 1)))).toBe(true);
    expect(f.state).toBe('inside');
    f.onConnectionEvent(update(body(1, 0)));
    expect(f.state).toBe('outside');
    f.onConnectionEvent(update(body(1, 0)));
    expect(states).toEqual(['inside', 'outside']);
  });

  it('a short payload is ignored: state unchanged, logged once', () => {
    const { f, logs } = feed();
    f.subscribeOnce();
    f.onConnectionEvent(update(body(1, 1)));
    expect(f.onConnectionEvent(update(new Uint8Array(4)))).toBe(true);
    f.onConnectionEvent(update(new Uint8Array(4)));
    expect(f.state).toBe('inside');
    expect(logs).toHaveLength(1);
  });

  it('disconnected -> unknown, and the next session subscribes again', () => {
    const { f, sent, states } = feed();
    f.subscribeOnce();
    f.onConnectionEvent(update(body(1, 0)));
    expect(f.onConnectionEvent({ type: 'disconnected' })).toBe(false);
    expect(f.state).toBe('unknown');
    expect(states).toEqual(['outside', 'unknown']);
    expect(f.subscribeOnce()).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it('invalidate (a portal began): unknown until the next update, the subscription kept', () => {
    const { f, sent, states } = feed();
    f.subscribeOnce();
    f.onConnectionEvent(update(body(1, 0)));
    f.invalidate();
    expect(f.state).toBe('unknown');
    expect(f.isSubscribed).toBe(true);
    expect(f.subscribeOnce()).toBe(false);
    f.onConnectionEvent(update(body(1, 0)));
    expect(f.state).toBe('outside');
    expect(states).toEqual(['outside', 'unknown', 'outside']);
    expect(sent).toHaveLength(1);
  });

  it('an update before subscribing, or another opcode, changes nothing', () => {
    const { f } = feed();
    expect(f.onConnectionEvent(update(body(1, 1)))).toBe(true);
    expect(f.state).toBe('unknown');
    f.subscribeOnce();
    expect(f.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: 0x44570004, payload: body(1, 1) } })).toBe(false);
    expect(f.state).toBe('unknown');
  });

  it('a send that throws leaves the feed unsubscribed', () => {
    const logs: string[] = [];
    const f = new ThreadZoneFeed({ send: () => { throw new Error('closed'); }, log: (t) => { logs.push(t); } });
    expect(f.subscribeOnce()).toBe(false);
    expect(f.isSubscribed).toBe(false);
    expect(logs).toHaveLength(1);
  });
});
