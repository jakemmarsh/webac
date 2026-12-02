/**
 * DreamWeave quest markers: the receive path (QuestStatusFeed), the pure marker selection (chooseQuestMarkers)
 * and the overlay's 3D marker bookkeeping. Golden bytes: tests/fixtures/dreamweave-quest-status-v1-golden.hex.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { indoorCellOf, isViewerCell, type IndoorViewContext } from '../packages/renderer/src/scene/IndoorView.js';
import { QUEST_STATUS_SUBSCRIBE, QUEST_STATUS_UPDATE, QuestStatus, type QuestStatusUpdate } from '../packages/renderer/src/dreamweave/quests/questStatus.js';
import { QuestStatusStore } from '../packages/renderer/src/dreamweave/quests/questStatusStore.js';
import { QuestStatusFeed, buildSubscribeMessage } from '../packages/renderer/src/dreamweave/quests/questStatusFeed.js';
import {
  QUEST_MARKER_COLORS, QUEST_MARKER_GAP, QUEST_MARKER_MAX, QUEST_MARKER_RANGE, chooseQuestMarkers, type QuestMarkerObject,
} from '../packages/renderer/src/dreamweave/quests/questMarkers.js';
import { QuestMarkerOverlay, questMarkerLook } from '../packages/renderer/src/dreamweave/quests/QuestMarkerOverlay.js';
import {
  ASK_HALF, ASK_PATH, CHAMFER_WIDTH, OUTLINE_PAD, QUEST_MARKER_STYLE, askGeometry, askHookEnd, bangGeometry, grow, matcap,
  strokeOutline, type P,
} from '../packages/renderer/src/dreamweave/quests/questGlyphMesh.js';
import { installMirrorAwareCulling, mirrorCameraX, type MirrorCullingRenderer } from '../packages/renderer/src/scene/WorldMirror.js';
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
  const mk = () => new THREE.Texture();
  const meshesOf = (o: THREE.Object3D) => o.children[0].children as THREE.Mesh[]; // [outline, body]
  const bodyOf = (o: QuestMarkerOverlay, g: number) => meshesOf(o.markerOf(g)!)[1];
  const camera = (x = 0, y = 0, z = 5) => {
    const c = new THREE.Camera();
    c.position.set(x, y, z);
    return c;
  };

  it('look: yellow ?, grey ?, green !, none for None', () => {
    expect(questMarkerLook(QuestStatus.Available)).toEqual({ kind: 'ask', css: '#F2C94C' });
    expect(questMarkerLook(QuestStatus.InProgress)).toEqual({ kind: 'ask', css: '#A0A0A0' });
    expect(questMarkerLook(QuestStatus.TurnIn)).toEqual({ kind: 'bang', css: '#2E9B4E' });
    expect(questMarkerLook(QuestStatus.None)).toBeNull();
  });

  it('shares one body material per status and one geometry pair per glyph kind', () => {
    const o = new QuestMarkerOverlay(new THREE.Scene(), mk);
    o.setMarkers([choice(1, 1), choice(2, 1), choice(3, 2), choice(4, 3)]);
    const [out1, b1] = meshesOf(o.markerOf(1)!);
    const [out2, b2] = meshesOf(o.markerOf(2)!);
    expect(b1.material).toBe(b2.material);
    expect(b1.geometry).toBe(b2.geometry);
    expect(out1.geometry).toBe(out2.geometry);
    expect(out1.material).toBe(out2.material);
    expect(b1.material).toBeInstanceOf(THREE.MeshMatcapMaterial);
    expect(bodyOf(o, 3).material).not.toBe(b1.material); // different status, different material
    expect(bodyOf(o, 3).geometry).toBe(b1.geometry); // both are "?"
    expect(bodyOf(o, 4).geometry).not.toBe(b1.geometry); // "!" differs
    expect(out1.material).toBeInstanceOf(THREE.MeshBasicMaterial);
    expect((out1.material as THREE.MeshBasicMaterial).side).toBe(THREE.BackSide);
    expect(o.matcapDraws).toBe(3);
    expect(b1.raycast).not.toBe(THREE.Mesh.prototype.raycast);
    expect(out1.geometry.index!.count).toBeLessThan(b1.geometry.index!.count / 1.5); // coarser outline shell
  });

  it('pools: a removed marker is reused, and clear removes every marker root from the scene', () => {
    const scene = new THREE.Scene();
    const o = new QuestMarkerOverlay(scene, mk);
    expect(scene.children).toEqual([]);
    o.setMarkers([choice(1, 1), choice(2, 1), choice(3, 3)]);
    expect(scene.children).toEqual([o.markerOf(1), o.markerOf(2), o.markerOf(3)]); // each root top-level
    const g2 = o.markerOf(2)!;
    o.setMarkers([choice(1, 2), choice(3, 3)]); // 1 turns grey, 2 gone
    expect(o.count).toBe(2);
    expect(o.matcapDraws).toBe(3);
    o.setMarkers([choice(1, 2), choice(3, 3), choice(4, 3)]);
    expect(o.markerOf(4)).toBe(g2);
    o.clear();
    expect(o.count).toBe(0);
    expect(scene.children).toEqual([]);
  });

  it('indoors: a marker draws in its NPC\'s cell pass, not the landscape backdrop the depth clear erases', () => {
    const scene = new THREE.Scene();
    const o = new QuestMarkerOverlay(scene, mk);
    o.setMarkers([choice(1, 1, 2.2), choice(2, 1, 2.2)]);
    // NPC 1 stands inside cell 0xA9B40151 (x < 10), NPC 2 outdoors.
    o.follow((g) => (g === 1 ? { x: 5, y: 1, z: 7 } : { x: 50, y: 1, z: 7 }), camera());
    const asked: number[][] = [];
    const ctx = {
      blockKey: 0xA9B4, cells: new Set([0x151]), playerCellId: 0xA9B40151,
      cellAt: (x: number, y: number, z: number) => { asked.push([x, y, z]); return x < 10 ? 0xA9B40151 : 0; },
    } as IndoorViewContext;
    expect(indoorCellOf(o.markerOf(1)!, ctx)).toBe(0xA9B40151);
    expect(isViewerCell(indoorCellOf(o.markerOf(1)!, ctx) as number, ctx)).toBe(true);
    expect(indoorCellOf(o.markerOf(2)!, ctx)).toBe(0);
    // The cell is looked up at the NPC's own position (three (x, y, z) = AC (x, z, y)), not the raised glyph.
    expect(asked[0][0]).toBe(5);
    expect(asked[0][1]).toBe(7);
    expect(asked[0][2]).toBeGreaterThan(1);
    expect(asked[0][2]).toBeLessThan(1 + 2.2);
  });

  it('a pooled marker reused for the other glyph kind takes that kind\'s geometry', () => {
    const o = new QuestMarkerOverlay(new THREE.Scene(), mk);
    o.setMarkers([choice(1, 1)]);
    const askGeo = bodyOf(o, 1).geometry;
    o.setMarkers([choice(2, 3)]);
    expect(bodyOf(o, 2).geometry).not.toBe(askGeo);
  });

  it('follow: the root sits at the object plus lift, a null position hides it', () => {
    const o = new QuestMarkerOverlay(new THREE.Scene(), mk);
    o.setMarkers([choice(1, 1), choice(2, 1), choice(3, 3)]);
    o.follow((g) => (g === 3 ? null : { x: 10, y: 1, z: 20 }), camera());
    expect(o.markerOf(1)!.position.toArray()).toEqual([10, 4, 20]);
    expect(o.markerOf(1)!.visible).toBe(true);
    expect(o.markerOf(3)!.visible).toBe(false);
  });

  it('follow: yaws toward the camera and holds still (no sway, no bob)', () => {
    const o = new QuestMarkerOverlay(new THREE.Scene(), mk);
    o.setMarkers([choice(7, 1)]);
    const cam = camera(5, 0, 0); // camera due +X: face = atan2(5, 0) = pi/2
    o.follow(() => ({ x: 0, y: 0, z: 0 }), cam);
    const inner = o.markerOf(7)!.children[0];
    expect(inner.rotation.y).toBeCloseTo(Math.PI / 2, 9);
    expect(inner.position.y).toBe(0);
    o.follow(() => ({ x: 0, y: 0, z: 0 }), cam); // a later frame: nothing moves
    expect(inner.rotation.y).toBeCloseTo(Math.PI / 2, 9);
    expect(inner.position.y).toBe(0);
  });

  it('dispose frees all 8 shared resources, empties the scene, and setMarkers afterwards rebuilds fresh ones', () => {
    const scene = new THREE.Scene();
    const textures: THREE.Texture[] = [];
    const o = new QuestMarkerOverlay(scene, () => { const t = new THREE.Texture(); textures.push(t); return t; });
    o.setMarkers([choice(1, 1), choice(2, 3)]);
    const [out, body] = meshesOf(o.markerOf(1)!);
    const [outBang, bang] = meshesOf(o.markerOf(2)!);
    const resources = [
      body.geometry, out.geometry, bang.geometry, outBang.geometry, // 2 kinds x (body, outline)
      body.material, bang.material, out.material, // 2 body materials + the shared outline material
      textures[0], textures[1],
    ] as (THREE.BufferGeometry | THREE.Material | THREE.Texture)[];
    expect(new Set(resources).size).toBe(9); // 4 geometries + 3 materials + 2 matcaps (the issue said 8: it is 9)
    const freed = new Set<unknown>();
    for (const x of resources) x.addEventListener('dispose', () => freed.add(x));
    o.dispose();
    expect(freed.size).toBe(resources.length);
    expect(o.count).toBe(0);
    expect(scene.children).toEqual([]);
    o.setMarkers([choice(1, 1)]);
    expect(scene.children).toEqual([o.markerOf(1)]);
    const [out2, body2] = meshesOf(o.markerOf(1)!);
    expect(body2.geometry).not.toBe(body.geometry);
    expect(body2.material).not.toBe(body.material);
    expect(out2.material).not.toBe(out.material);
    expect(freed.has(body2.geometry) || freed.has(body2.material)).toBe(false);
  });

  it('warmupObject: one far-away marker built from the shared geometry and materials, removed by dispose', () => {
    const scene = new THREE.Scene();
    const o = new QuestMarkerOverlay(scene, mk);
    const warm = o.warmupObject();
    expect(o.warmupObject()).toBe(warm);
    scene.add(warm);
    o.setMarkers([choice(1, 1)]);
    const [wOut, wBody] = meshesOf(warm);
    const [out, body] = meshesOf(o.markerOf(1)!);
    expect(wBody.material).toBe(body.material);
    expect(wBody.geometry).toBe(body.geometry);
    expect(wOut.material).toBe(out.material);
    expect(warm.position.y).toBeLessThan(-1000);
    o.dispose();
    expect(warm.parent).toBeNull();
  });

  it('a matcap that cannot be drawn still shows: a flat material in the status colour', () => {
    let calls = 0;
    const o = new QuestMarkerOverlay(new THREE.Scene(), () => { calls++; return null; });
    for (let i = 0; i < 5; i++) o.setMarkers([choice(1, 1), choice(2, 3)]);
    expect(o.count).toBe(2);
    expect(calls).toBe(2); // once per status, not every tick
    const mat = bodyOf(o, 1).material as THREE.MeshBasicMaterial;
    expect(mat).toBeInstanceOf(THREE.MeshBasicMaterial);
    expect(mat.color.getHex()).toBe(new THREE.Color(QUEST_MARKER_COLORS.available).getHex());
    expect((bodyOf(o, 2).material as THREE.MeshBasicMaterial).color.getHex()).toBe(new THREE.Color(QUEST_MARKER_COLORS.turnIn).getHex());
    expect(mat.fog).toBe(false);
  });

  it('matcap(): flips the canvas on X before any paint call (view-space normals are not mirrored by the camera)', () => {
    const calls: string[] = [];
    const ctx: unknown = new Proxy({}, {
      get: (_t, name: string) => (...args: unknown[]) => { calls.push(`${name}(${args.join(',')})`); return ctx; },
      set: (_t, name: string) => { calls.push(`set ${name}`); return true; },
    });
    const g = globalThis as { document?: unknown };
    const prev = g.document;
    g.document = { createElement: () => ({ width: 0, height: 0, getContext: () => ctx }) };
    try {
      const tex = matcap('#F2C94C', 'gloss');
      expect(tex).not.toBeNull();
      expect(tex!.colorSpace).toBe(THREE.SRGBColorSpace);
      expect(calls.slice(0, 2)).toEqual(['translate(256,0)', 'scale(-1,1)']);
      expect(calls.length).toBeGreaterThan(5); // the painter did run after the flip
      g.document = { createElement: () => ({ getContext: () => null }) };
      expect(matcap('#F2C94C', 'gloss')).toBeNull();
    } finally {
      g.document = prev;
    }
  });

  it('the shipped style is gloss and the outline shell is a thin pad', () => {
    expect(QUEST_MARKER_STYLE).toBe('gloss');
    expect(OUTLINE_PAD).toEqual({ gloss: 0.012, toon: 0.02 });
  });
});

// -- glyph geometry ----------------------------------------------------------

describe('quest glyph geometry', () => {
  /** Indices of non-adjacent edge pairs of a closed polygon that cross. */
  function crossings(poly: readonly P[]): string[] {
    const n = poly.length, out: string[] = [];
    const side = (a: P, b: P, c: P) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    for (let i = 0; i < n; i++) for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // adjacent through the closing edge
      const [a, b, c, d] = [poly[i], poly[(i + 1) % n], poly[j], poly[(j + 1) % n]];
      if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) out.push(`${i}-${j}`);
    }
    return out;
  }

  it('the "?" stroke and its outline shell never cross themselves, for either style\'s pad', () => {
    const stroke = strokeOutline(ASK_PATH, ASK_HALF);
    expect(crossings(stroke)).toEqual([]);
    for (const pad of Object.values(OUTLINE_PAD)) expect(crossings(grow(stroke, CHAMFER_WIDTH + pad))).toEqual([]);
  });

  for (const [name, build] of [['"?"', askGeometry], ['"!"', bangGeometry]] as const) {
    it(`the ${name} body sits on y = 0 and stays under 0.5 m`, () => {
      const g = build(0);
      g.computeBoundingBox();
      expect(g.boundingBox!.min.y).toBeGreaterThanOrEqual(-1e-3);
      expect(g.boundingBox!.min.y).toBeLessThan(0.01);
      expect(g.boundingBox!.max.y).toBeLessThanOrEqual(0.5);
    });
  }
});

// -- the mirror: handedness and face culling -------------------------------

describe('quest markers through the mirrored world camera', () => {
  /** A mirrored world camera at (0,0,5) looking down -Z at a marker whose root is at the origin. */
  function setup() {
    const cam = mirrorCameraX(new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100));
    cam.position.set(0, 0, 5);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);
    const o = new QuestMarkerOverlay(new THREE.Scene(), () => new THREE.Texture());
    o.setMarkers([{ guid: 1, status: QuestStatus.Available, lift: 0, dist: 1 }]);
    o.follow(() => ({ x: 0, y: 0, z: 0 }), cam);
    o.markerOf(1)!.updateMatrixWorld(true);
    return { cam, o, inner: o.markerOf(1)!.children[0], body: o.markerOf(1)!.children[0].children[1] as THREE.Mesh };
  }

  it('the "?" hook end lands on the LEFT of the screen (reads the right way round)', () => {
    const { cam, body } = setup();
    const end = askHookEnd();
    expect(end.x).toBeLessThan(0); // glyph-local: upper left
    const ndc = end.applyMatrix4(body.matrixWorld).project(cam);
    expect(ndc.x).toBeLessThan(0);
  });

  it('the mirrored object has a negative determinant, as three and the cull hook expect', () => {
    const { body } = setup();
    expect(body.matrixWorld.determinant()).toBeLessThan(0);
  });

  /**
   * Runs the real installMirrorAwareCulling over a stand-in renderer that calls state.setMaterial the way three's
   * renderBufferDirect does (frontFaceCW = determinant < 0), and returns the frontFaceCW that reaches GL.
   */
  function frontFaceCWReachingGl(cam: THREE.Camera, object: THREE.Object3D): boolean {
    let reached: boolean | null = null;
    const renderer = {
      state: { setMaterial: (_m: THREE.Material, cw: boolean) => { reached = cw; } },
      renderBufferDirect(this: { state: { setMaterial: (m: THREE.Material, cw: boolean) => void } }, _c: THREE.Camera, _s: unknown, _g: unknown, m: THREE.Material, obj: THREE.Object3D) {
        this.state.setMaterial(m, obj.matrixWorld.determinant() < 0);
      },
    } as unknown as MirrorCullingRenderer;
    installMirrorAwareCulling(renderer);
    renderer.renderBufferDirect(cam, null, new THREE.BufferGeometry(), new THREE.MeshBasicMaterial(), object, null);
    return reached as unknown as boolean;
  }

  for (const [name, geo] of [['"?"', askGeometry(0)], ['"!"', bangGeometry(0)]] as const) {
    it(`culling: every triangle of the ${name} body that faces the camera is a GL front face`, () => {
      const { cam, o } = setup();
      const mesh = new THREE.Mesh(geo);
      o.markerOf(1)!.children[0].add(mesh);
      mesh.updateMatrixWorld(true);
      const frontCW = frontFaceCWReachingGl(cam, mesh);
      const pos = geo.attributes.position, idx = geo.index!;
      const camPos = cam.position.clone();
      let facing = 0;
      const [a, b, c] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
      for (let i = 0; i < idx.count; i += 3) {
        a.fromBufferAttribute(pos, idx.getX(i)).applyMatrix4(mesh.matrixWorld);
        b.fromBufferAttribute(pos, idx.getX(i + 1)).applyMatrix4(mesh.matrixWorld);
        c.fromBufferAttribute(pos, idx.getX(i + 2)).applyMatrix4(mesh.matrixWorld);
        // Geometric facing in the WORLD (a mirrored object reverses its own winding, so flip the cross product).
        const n = b.clone().sub(a).cross(c.clone().sub(a));
        if (mesh.matrixWorld.determinant() < 0) n.negate();
        if (n.dot(camPos.clone().sub(a)) <= 1e-9) continue; // back-facing for the camera
        facing++;
        const sa = a.clone().project(cam), sb = b.clone().project(cam), sc = c.clone().project(cam);
        const area = (sb.x - sa.x) * (sc.y - sa.y) - (sb.y - sa.y) * (sc.x - sa.x);
        const screenCCW = area > 0;
        expect(screenCCW).toBe(!frontCW); // GL front face = CCW unless frontFace(CW) was set
      }
      expect(facing).toBeGreaterThan(20);
    });
  }

  for (const [name, build] of [['"?"', askGeometry], ['"!"', bangGeometry]] as const) {
    it(`culling: the BackSide outline of the ${name} never draws the true front faces`, () => {
      const { cam, o } = setup();
      const geo = build(OUTLINE_PAD[QUEST_MARKER_STYLE]);
      const mesh = new THREE.Mesh(geo);
      o.markerOf(1)!.children[0].add(mesh);
      mesh.updateMatrixWorld(true);
      const frontCW = frontFaceCWReachingGl(cam, mesh);
      const pos = geo.attributes.position, idx = geo.index!;
      const [a, b, c] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
      let facing = 0, away = 0;
      for (let i = 0; i < idx.count; i += 3) {
        a.fromBufferAttribute(pos, idx.getX(i)).applyMatrix4(mesh.matrixWorld);
        b.fromBufferAttribute(pos, idx.getX(i + 1)).applyMatrix4(mesh.matrixWorld);
        c.fromBufferAttribute(pos, idx.getX(i + 2)).applyMatrix4(mesh.matrixWorld);
        const n = b.clone().sub(a).cross(c.clone().sub(a));
        if (mesh.matrixWorld.determinant() < 0) n.negate();
        if (n.lengthSq() < 1e-12) continue; // degenerate (pole) triangle: no winding to test
        const towardCamera = n.dot(cam.position.clone().sub(a)) > 0;
        const sa = a.clone().project(cam), sb = b.clone().project(cam), sc = c.clone().project(cam);
        const screenCCW = (sb.x - sa.x) * (sc.y - sa.y) - (sb.y - sa.y) * (sc.x - sa.x) > 0;
        const isGlFront = screenCCW === !frontCW;
        // BackSide draws only GL back faces: a camera-facing (true front) triangle must be a GL front, so skipped.
        if (towardCamera) { facing++; expect(isGlFront).toBe(true); } else { away++; expect(isGlFront).toBe(false); }
      }
      // The shell is an unchamfered prism: these are its exact triangle counts each way (a dropped face fails).
      expect([facing, away]).toEqual(name === '"?"' ? [28, 36] : [9, 19]);
    });
  }

  it('culling: a plain (non-mirrored) object under the mirrored camera gets the inverted test, the marker the straight one', () => {
    const { cam, body } = setup();
    expect(frontFaceCWReachingGl(cam, body)).toBe(false); // det < 0: three says CW, the hook flips to CCW
    const plain = new THREE.Mesh();
    plain.updateMatrixWorld(true);
    expect(frontFaceCWReachingGl(cam, plain)).toBe(true); // det > 0: three says CCW, the hook flips to CW
  });
});
