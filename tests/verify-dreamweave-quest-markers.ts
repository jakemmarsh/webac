/**
 * DreamWeave quest markers: the receive path (QuestStatusFeed), the pure marker selection (chooseQuestMarkers)
 * and the overlay's sprite bookkeeping. Golden bytes: tests/fixtures/dreamweave-quest-status-v1-golden.hex.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { QUEST_STATUS_SUBSCRIBE, QUEST_STATUS_UPDATE, QuestStatus, type QuestStatusUpdate } from '../packages/renderer/src/dreamweave/quests/questStatus.js';
import { QuestStatusStore } from '../packages/renderer/src/dreamweave/quests/questStatusStore.js';
import { QuestStatusFeed, buildSubscribeMessage } from '../packages/renderer/src/dreamweave/quests/questStatusFeed.js';
import {
  QUEST_MARKER_GAP, QUEST_MARKER_MAX, QUEST_MARKER_RANGE, chooseQuestMarkers, type QuestMarkerObject,
} from '../packages/renderer/src/dreamweave/quests/questMarkers.js';
import { QuestMarkerOverlay, questGlyphSpec } from '../packages/renderer/src/dreamweave/quests/QuestMarkerOverlay.js';
import { GatedEventQueue } from '../packages/renderer/src/dat/streaming/PortalSpaceGate.js';
import { nametagHeight } from '../packages/renderer/src/scene/Nametags.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const GOLDEN: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-quest-status-v1-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) GOLDEN[m[1]] = fromHex(m[2]);
}
const NOW = 1795000000;
const msgEvent = (opcode: number, payload: Uint8Array) => ({ type: 'message', data: { type: 'direct', opcode, payload } });

function feed(nowMs = NOW * 1000, subscribe = true) {
  const store = new QuestStatusStore(() => nowMs);
  const sent: Uint8Array[] = [];
  const logs: string[] = [];
  const f = new QuestStatusFeed({ store, send: (b) => { sent.push(b); }, log: (t) => logs.push(t) });
  if (subscribe) f.subscribeOnce();
  sent.length = 0;
  return { store, f, sent, logs };
}

describe('quest status feed: subscribe', () => {
  it('sends opcode + version 1 + flags 0, once per session, again after a reset', () => {
    const { f, sent } = feed(NOW * 1000, false);
    expect(Array.from(buildSubscribeMessage())).toEqual([0x03, 0x00, 0x57, 0x44, 1, 0, 0, 0, 0, 0, 0, 0]);
    expect(f.subscribeOnce()).toBe(true);
    expect(new DataView(sent[0].buffer).getUint32(0, true)).toBe(QUEST_STATUS_SUBSCRIBE);
    expect(Array.from(sent[0])).toEqual(Array.from(buildSubscribeMessage()));
    expect(f.subscribeOnce()).toBe(false);
    expect(sent.length).toBe(1);
    f.reset();
    expect(f.subscribeOnce()).toBe(true);
    expect(sent.length).toBe(2);
  });
  it('a disconnect re-arms the subscribe and clears the store', () => {
    const { f, sent, store } = feed();
    f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.snapshot));
    f.onConnectionEvent({ type: 'disconnected' });
    expect(f.isSubscribed).toBe(false);
    expect(store.size).toBe(0);
    f.subscribeOnce();
    expect(sent.length).toBe(1);
  });
  it('serverTimeout and error are transient: the store and the subscription survive them', () => {
    const { f, store } = feed();
    f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.snapshot));
    for (const type of ['serverTimeout', 'error']) {
      f.onConnectionEvent({ type });
      expect(store.size).toBe(3);
      expect(f.isSubscribed).toBe(true);
    }
  });
  it('a send that throws leaves it unsubscribed and logs', () => {
    const store = new QuestStatusStore(() => 0);
    const logs: string[] = [];
    const f = new QuestStatusFeed({ store, send: () => { throw new Error('closed'); }, log: (t) => logs.push(t) });
    expect(f.subscribeOnce()).toBe(false);
    expect(f.isSubscribed).toBe(false);
    expect(logs.length).toBe(1);
  });
});

describe('quest status feed: receive', () => {
  it('applies a snapshot to the store, then a delta, then Disabled clears', () => {
    const { f, store } = feed();
    expect(f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.snapshot))).toBe(true);
    expect(store.guids().sort()).toEqual([0x50000001, 0x50000002, 0x50000003]);
    expect(store.markerFor(0x50000001, NOW * 1000)).toBe(QuestStatus.Available);
    f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.delta));
    expect(store.guids().sort()).toEqual([0x50000001, 0x50000003]);
    f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.disabled));
    expect(store.size).toBe(0);
  });
  it('a parse error keeps the state and is logged once', () => {
    const { f, store, logs } = feed();
    f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.snapshot));
    const garbage = new Uint8Array([9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, garbage))).toBe(true);
    f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.snapshot.subarray(0, 14)));
    expect(store.size).toBe(3);
    expect(logs.length).toBe(1);
    expect(logs[0]).toContain('version');
  });
  it('ignores an update while not subscribed (and logs nothing)', () => {
    const { f, store, logs } = feed(NOW * 1000, false);
    expect(f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.snapshot))).toBe(true);
    expect(f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, new Uint8Array(3)))).toBe(true);
    expect(store.size).toBe(0);
    expect(logs.length).toBe(0);
  });
  it('through a held session-event queue, [Delete(g), Update(g)] dispatches in order and the entry survives', async () => {
    const { f, store } = feed();
    type Ev = { type: string; guid?: number; data?: unknown };
    const order: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    const q = new GatedEventQueue<Ev>({
      gateFor: (e) => (e.type === 'arrival' ? hold : null),
      dispatch: (e) => {
        order.push(e.type);
        if (e.type === 'delete') f.forgetObject(e.guid!);
        else f.onConnectionEvent(e);
      },
    });
    q.push({ type: 'arrival' });
    q.push({ type: 'delete', guid: 0x50000001 });
    q.push(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.snapshot));
    expect(q.queuedCount).toBe(3);
    expect(store.size).toBe(0);
    release();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(order).toEqual(['arrival', 'delete', 'message']);
    expect(store.markerFor(0x50000001, NOW * 1000)).toBe(QuestStatus.Available);
  });
  it('ignores other opcodes, non-direct messages and other events', () => {
    const { f, store } = feed();
    expect(f.onConnectionEvent(msgEvent(0x44570002, GOLDEN.snapshot))).toBe(false);
    expect(f.onConnectionEvent({ type: 'message', data: { type: 'event', opcode: QUEST_STATUS_UPDATE, payload: GOLDEN.snapshot } })).toBe(false);
    expect(f.onConnectionEvent({ type: 'connected' })).toBe(false);
    expect(store.size).toBe(0);
  });
  it('forgetObject drops one guid (unsigned), reset clears everything', () => {
    const { f, store } = feed();
    f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.snapshot));
    f.forgetObject(0x50000002);
    expect(store.guids().sort()).toEqual([0x50000001, 0x50000003]);
    f.reset();
    expect(store.size).toBe(0);
  });
});

// -- selection --------------------------------------------------------------

function snapshot(entries: { guid: number; status: QuestStatus; flip?: { atUnix: number; status: QuestStatus } }[]): QuestStatusUpdate {
  return { version: 1, kind: 'snapshot', serverNowUnix: NOW, entries: entries.map((e) => ({ guid: e.guid, status: e.status, flip: e.flip ?? null, title: null, hint: null })) };
}
const obj = (x: number, extra: Partial<QuestMarkerObject> = {}): QuestMarkerObject => ({ x, y: 0, z: 0, height: 2, ...extra });
const ME = { x: 0, y: 0, z: 0 };

describe('chooseQuestMarkers', () => {
  const nowMs = NOW * 1000;
  const mk = (entries: Parameters<typeof snapshot>[0]) => { const s = new QuestStatusStore(() => nowMs); s.apply(snapshot(entries)); return s; };

  it('cuts at the range (inclusive at the edge)', () => {
    const s = mk([{ guid: 1, status: 1 }, { guid: 2, status: 1 }, { guid: 3, status: 1 }]);
    const out = chooseQuestMarkers(s, new Map([[1, obj(QUEST_MARKER_RANGE)], [2, obj(QUEST_MARKER_RANGE + 0.01)], [3, obj(5)]]), ME, nowMs);
    expect(out.map((c) => c.guid)).toEqual([3, 1]);
  });
  it('keeps the 64 nearest, nearest first', () => {
    const entries = Array.from({ length: 100 }, (_, i) => ({ guid: i + 1, status: QuestStatus.Available }));
    const s = mk(entries);
    const objects = new Map(entries.map((e) => [e.guid, obj(34 - e.guid * 0.3)] as const)); // guid 100 is nearest
    const out = chooseQuestMarkers(s, objects, ME, nowMs);
    expect(out.length).toBe(QUEST_MARKER_MAX);
    expect(out[0].guid).toBe(100);
    expect(out[63].guid).toBe(37);
    expect(out.map((c) => c.dist)).toEqual([...out.map((c) => c.dist)].sort((a, b) => a - b));
    expect(chooseQuestMarkers(s, objects, ME, nowMs, 3).map((c) => c.guid)).toEqual([100, 99, 98]);
  });
  it('skips a guid with no rendered object, and a None status', () => {
    const s = mk([{ guid: 1, status: 1 }, { guid: 2, status: 2 }, { guid: 3, status: 3 }]);
    expect(chooseQuestMarkers(s, new Map([[2, obj(1)]]), ME, nowMs).map((c) => c.guid)).toEqual([2]);
    // A flip to None is the only way a held entry reads None.
    const f = mk([{ guid: 7, status: 1, flip: { atUnix: NOW + 10, status: QuestStatus.None } }]);
    const o = new Map([[7, obj(1)]]);
    expect(chooseQuestMarkers(f, o, ME, nowMs).length).toBe(1);
    expect(chooseQuestMarkers(f, o, ME, nowMs + 10_000).length).toBe(0);
  });
  it('applies the flip at the right time', () => {
    const s = mk([{ guid: 5, status: QuestStatus.InProgress, flip: { atUnix: NOW + 600, status: QuestStatus.TurnIn } }]);
    const o = new Map([[5, obj(1)]]);
    expect(chooseQuestMarkers(s, o, ME, nowMs + 599_000)[0].status).toBe(QuestStatus.InProgress);
    expect(chooseQuestMarkers(s, o, ME, nowMs + 600_000)[0].status).toBe(QuestStatus.TurnIn);
  });
  it('stacks above a shown nametag', () => {
    const s = mk([{ guid: 1, status: 1 }, { guid: 2, status: 1 }]);
    const out = chooseQuestMarkers(s, new Map([[1, obj(1)], [2, obj(2, { nametagStack: 0.45 })]]), ME, nowMs);
    const lift = (g: number) => out.find((c) => c.guid === g)!.lift;
    expect(lift(1)).toBeCloseTo(nametagHeight(2) + QUEST_MARKER_GAP);
    expect(lift(2)).toBeCloseTo(nametagHeight(2) + 0.45 + QUEST_MARKER_GAP);
  });
});

// -- overlay ----------------------------------------------------------------

describe('QuestMarkerOverlay', () => {
  const choice = (guid: number, status: QuestStatus, lift = 3) => ({ guid, status, lift, dist: 1 });
  it('glyph spec: yellow ?, grey ?, green !', () => {
    expect(questGlyphSpec(QuestStatus.Available)).toEqual({ char: '?', css: '#F2C94C' });
    expect(questGlyphSpec(QuestStatus.InProgress)).toEqual({ char: '?', css: '#A0A0A0' });
    expect(questGlyphSpec(QuestStatus.TurnIn)).toEqual({ char: '!', css: '#4CD964' });
    expect(questGlyphSpec(QuestStatus.None)).toBeNull();
  });
  it('draws each glyph texture once, shares it, follows objects, pools sprites', () => {
    const scene = new THREE.Scene();
    const o = new QuestMarkerOverlay(scene, () => new THREE.Texture());
    expect(scene.children).not.toContain(o.group);
    o.setMarkers([choice(1, 1), choice(2, 1), choice(3, 3)]);
    expect(scene.children).toContain(o.group);
    expect(o.glyphDraws).toBe(2);
    expect(o.spriteOf(1)!.material).toBe(o.spriteOf(2)!.material);
    expect(o.spriteOf(1)!.material).not.toBe(o.spriteOf(3)!.material);
    o.follow((g) => (g === 3 ? null : { x: 10, y: 1, z: 20 }));
    expect(o.spriteOf(1)!.position.toArray()).toEqual([10, 4, 20]);
    expect(o.spriteOf(3)!.visible).toBe(false);
    const s2 = o.spriteOf(2)!;
    o.setMarkers([choice(1, 2), choice(3, 3)]); // 1 turns grey, 2 gone
    expect(o.glyphDraws).toBe(3);
    expect(o.count).toBe(2);
    o.setMarkers([choice(1, 2), choice(3, 3), choice(4, 3)]);
    expect(o.spriteOf(4)).toBe(s2); // the pooled sprite is reused
    o.clear();
    expect(o.count).toBe(0);
    expect(scene.children).not.toContain(o.group);
    expect(o.glyphDraws).toBe(3);
  });
  it('a glyph that cannot be drawn gives no marker and is not retried every tick', () => {
    let calls = 0;
    const o = new QuestMarkerOverlay(new THREE.Scene(), () => { calls++; return null; });
    for (let i = 0; i < 5; i++) o.setMarkers([choice(1, 1)]);
    expect(o.count).toBe(0);
    expect(calls).toBe(1);
  });
  it('dispose frees the shared glyph textures and materials and empties the scene', () => {
    const scene = new THREE.Scene();
    const textures: THREE.Texture[] = [];
    const o = new QuestMarkerOverlay(scene, () => { const t = new THREE.Texture(); textures.push(t); return t; });
    o.setMarkers([choice(1, 1), choice(2, 3)]);
    const disposed: THREE.Texture[] = [];
    for (const t of textures) t.addEventListener('dispose', () => disposed.push(t));
    o.dispose();
    expect(disposed.length).toBe(2);
    expect(o.count).toBe(0);
    expect(scene.children).not.toContain(o.group);
  });
});
