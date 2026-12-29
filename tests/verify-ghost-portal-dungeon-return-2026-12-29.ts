/**
 * BUG.portal-silent-no-teleport — the ghost Gateway. ACE forgets an object 25 s after it left a player's sight
 * (Player_Tick.cs:126, PhysicsObj.cs handle_visible_cells: DestroyObjects first) and tells only players that still know
 * it that it is gone (Landblock.cs RemoveWorldObjectInternal → KnownPlayers). Ours held it for as long as the viewer
 * stood in one dungeon cell, then showed it again at the cell change that brought its cell back: a summoned portal that
 * had run out meanwhile stood there for good, and a use of it got a bare UseDone (Player_Use.cs:210-213). Retail deletes
 * it at 25 s (0x005089b0).
 *
 * Real bytes through the real ServerMessageHandler, gate, queue and ServerObjectManager, wired as main.ts wires them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { GameMessageOpcode } from '../packages/network/src/GameMessageOpcode.js';
import type { CreateObjectData } from '../packages/network/src/MessageSerializer.js';
import { ServerMessageHandler } from '../packages/renderer/src/network/ServerMessageHandler.js';
import { createObjectBlobGate, gateObjectHandlers, worldTableDeps } from '../packages/renderer/src/world/ObjectBlobGate.js';
import { PendingPlayScripts } from '../packages/renderer/src/effects/PlayScriptResolve.js';
import { ServerObjectManager, isSequenceNewer } from '../packages/renderer/src/world/ServerObjectManager.js';

const GATEWAY = 0x80001955;
const TOWN = 0xA9B40019;
const ROOM = 0x01D00101, NEXT = 0x01D0010A, FAR = 0x01D00144;

class Bytes {
  private b: number[] = [];
  u32(v: number): this { this.b.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255); return this; }
  u16(v: number): this { this.b.push(v & 255, (v >>> 8) & 255); return this; }
  f32(v: number): this { const a = new Uint8Array(4); new DataView(a.buffer).setFloat32(0, v, true); this.b.push(...a); return this; }
  raw(xs: Iterable<number>): this { this.b.push(...xs); return this; }
  align(): this { while (this.b.length % 4) this.b.push(0); return this; }
  done(): Uint8Array { return new Uint8Array(this.b); }
}

function client() {
  const som = new ServerObjectManager(
    { createSetupMeshWithOverrides: () => new THREE.Group(), loadSetupModel: () => null, posePlacement: () => true } as never,
    { loadPaletteColors: () => null } as never, new THREE.Scene());
  const queue = new PendingPlayScripts();
  let now = 0;
  const create = (d: CreateObjectData): void => { som.createObject(d); queue.replayFor(d.guid, now * 1000); };
  const table = worldTableDeps(() => som, create);
  const gate = createObjectBlobGate({
    queue, worldInstance: table.worldInstance, released: table.released,
    knownWithoutWorldRecord: () => false, isNewer: isSequenceNewer, now: () => now * 1000,
  });
  const h = new ServerMessageHandler();
  h.setHandlers(gateObjectHandlers({
    onObjectCreate: create, onObjectDelete: (d) => som.deleteObject(d.guid), onUpdatePosition: (d) => som.updatePosition(d),
  }, gate));
  const send = (opcode: number, w: Bytes) => h.handleMessage({ type: 'direct', opcode, payload: w.done() } as never);
  return {
    som,
    /** A frame's upkeep: the viewer's dungeon cell (undefined outdoors) and the cells in sight. */
    at: (t: number, viewer: number | undefined, ...sight: number[]) => { now = t; som.updateObjectMaint((id) => sight.includes(id >>> 0), t, viewer); },
    create: (cell: number, instance = 1, positionTs = 1, guid = GATEWAY) => {
      const w = new Bytes().u32(guid).raw([0x11, 0, 0, 0]).u32(0x1 | 0x8000).u32(0x408).u32(cell);
      for (const f of [10, 50, 0, 1, 0, 0, 0]) w.f32(f);
      w.u32(0x02000001);
      for (const t of [positionTs, 0, 0, 0, 0, 0, 0, 0, instance]) w.u16(t);
      w.align().u32(0).u16(7).raw(new TextEncoder().encode('Gateway')).align().u16(1955).u16(0x10).u32(0x10000).u32(0x10).align();
      send(GameMessageOpcode.ObjectCreate, w);
    },
    position: (cell: number, seq: number) => {
      const w = new Bytes().u32(GATEWAY).u32(0x4).u32(cell);
      for (const f of [10, 50, 0, 1, 0, 0, 0]) w.f32(f);
      send(GameMessageOpcode.UpdatePosition, w.u16(1).u16(seq).u16(0).u16(0));
    },
    shown: () => { const o = som.getObject(GATEWAY); return !!o && !o.lostCell && o.mesh!.visible; },
  };
}

beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe('a portal that ran out while we were away is not shown again', () => {
  it('town → a dungeon, idle in one cell past the 25 s, recall to town (the prod shape)', () => {
    const k = client();
    k.create(TOWN);
    k.at(0, undefined, TOWN);
    expect(k.shown()).toBe(true);
    for (let t = 1; t < 90; t++) k.at(t, NEXT, NEXT);
    k.at(90, undefined, TOWN);
    expect(k.som.getObject(GATEWAY)).toBeUndefined();
  });

  // JawnTide 2026-12-29 12:56Z: a mage left a gatekeeper by his teleport, guarded one dungeon spot for 30 min and recalled.
  // The town had unloaded meanwhile, so the server made him anew under another guid, and the old one stood there, deaf.
  it('an NPC the server re-made under a new guid while we guarded one dungeon spot is there once, not twice', () => {
    const k = client();
    k.create(TOWN);
    k.at(0, undefined, TOWN);
    for (let t = 1; t < 20; t++) k.at(t, ROOM, ROOM);
    for (let t = 20; t < 1800; t += 5) k.at(t, NEXT, NEXT);
    k.create(TOWN, 1, 1, GATEWAY + 1);
    k.at(1800, undefined, TOWN);
    expect([...k.som.getAllObjects().values()].filter((o) => !o.lostCell).map((o) => o.guid >>> 0)).toEqual([GATEWAY + 1]);
  });

  it('a dungeon: out of its sight, idle past the 25 s, one step back', () => {
    const k = client();
    k.create(ROOM);
    k.at(0, NEXT, NEXT, ROOM);
    for (let t = 1; t < 60; t++) k.at(t, FAR, FAR);
    k.at(60, NEXT, NEXT, ROOM);
    expect(k.som.getObject(GATEWAY)).toBeUndefined();
  });

  it('dungeon to dungeon by portal', () => {
    const k = client();
    k.create(ROOM);
    k.at(0, NEXT, NEXT, ROOM);
    k.at(1, 0x02E30110, 0x02E30110);
    k.at(50, NEXT, NEXT, ROOM);
    expect(k.som.getObject(GATEWAY)).toBeUndefined();
  });

  it('outdoors the 25 s run out where we stand, in every era', () => {
    const k = client();
    k.create(TOWN);
    k.at(0, undefined, TOWN);
    k.at(1, undefined);
    k.at(25.9, undefined);
    expect(k.som.getObject(GATEWAY)).toBeDefined();
    k.at(26, undefined, TOWN);
    expect(k.som.getObject(GATEWAY)).toBeUndefined();
  });
});

describe('nothing the server still has goes missing', () => {
  it('one still there is created anew by the server and shows', () => {
    const k = client();
    k.create(TOWN);
    k.at(0, undefined, TOWN);
    k.at(1, NEXT, NEXT);
    k.at(90, undefined, TOWN);
    k.create(TOWN);
    k.at(90.1, undefined, TOWN);
    expect(k.shown()).toBe(true);
  });

  it('that CreateObject landing before our own arrival is not taken by the old 25 s', () => {
    const k = client();
    k.create(TOWN);
    k.at(0, undefined, TOWN);
    k.at(1, NEXT, NEXT);
    k.at(89, NEXT, NEXT);
    k.create(TOWN);
    k.at(89.5, NEXT, NEXT);
    k.at(90, undefined, TOWN);
    expect(k.shown()).toBe(true);
  });

  it('back within the 25 s, or right at their end (ACE\'s clock starts later and re-sends nothing), it is still there', () => {
    for (const back of [20, 25.9, 26, 27.5]) {
      const k = client();
      k.create(ROOM);
      k.at(0, NEXT, NEXT, ROOM);
      k.at(1, FAR, FAR);
      k.at(back, NEXT, NEXT, ROOM);
      expect(k.shown(), `back at ${back}`).toBe(true);
    }
  });

  it('the same edge on the way out of a dungeon', () => {
    const k = client();
    k.create(TOWN);
    k.at(0, undefined, TOWN);
    k.at(1, NEXT, NEXT);
    k.at(27, undefined, TOWN);
    expect(k.shown()).toBe(true);
  });

  it('one the server moves into sight while we stand still carries on (ACE knows it and sends no CreateObject)', () => {
    const k = client();
    k.create(ROOM);
    k.at(0, NEXT, NEXT, ROOM);
    k.at(1, FAR, FAR);
    k.at(60, FAR, FAR);
    k.position(FAR, 2);
    k.at(61, FAR, FAR);
    expect(k.shown()).toBe(true);
  });

  it('that move landing in the same frame as our cell change is not lost either', () => {
    const k = client();
    k.create(ROOM);
    k.at(0, NEXT, NEXT, ROOM);
    k.at(1, FAR, FAR);
    k.at(60, FAR, FAR);
    k.position(0x01D00145, 2);
    k.at(61, 0x01D00145, 0x01D00145);
    expect(k.shown()).toBe(true);
  });

  it('one created out of the viewer\'s sight keeps its 25 s from the next cell change', () => {
    const k = client();
    k.at(0, FAR, FAR);
    k.create(ROOM);
    k.at(1, FAR, FAR);
    k.at(60, FAR, FAR);
    k.at(61, NEXT, NEXT, ROOM);
    expect(k.shown()).toBe(true);
    // The other direction: left behind from there, it does run out.
    const g = client();
    g.at(0, FAR, FAR);
    g.create(ROOM);
    g.at(1, FAR, FAR);
    g.at(60, 0x01D00145, 0x01D00145);
    g.at(61, 0x01D00145, 0x01D00145);
    g.at(120, NEXT, NEXT, ROOM);
    expect(g.som.getObject(GATEWAY)).toBeUndefined();
  });
});

describe('TELEM.portal-object-life', () => {
  it('says when it was created, the teleports since, and each time it left and came back', () => {
    let t = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => t);
    const k = client();
    expect(k.som.objectLife(GATEWAY)).toBeNull();
    k.som.playerTeleports = 3;
    k.create(ROOM);
    k.at(0, NEXT, NEXT, ROOM);
    expect(k.som.objectLife(GATEWAY)).toMatchObject({ coMs: 0, tps: 0, outs: 0, shownMs: null, outMs: null, revived: false });
    t = 2000; k.at(1, FAR, FAR);
    k.som.playerTeleports++;
    t = 12_000; k.at(11, NEXT, NEXT, ROOM);
    t = 15_000;
    expect(k.som.objectLife(GATEWAY)).toMatchObject({ coMs: 14_000, tps: 1, placedMs: 14_000, outs: 1, shownMs: 3000, outMs: 10_000, revived: false });
    // Sent again: a fresh CreateObject, the history of leaving kept.
    k.create(ROOM);
    expect(k.som.objectLife(GATEWAY)).toMatchObject({ coMs: 0, tps: 0, outs: 1, outMs: 10_000 });
  });

  it('a copy re-made from the kept record says so', () => {
    const k = client();
    k.create(ROOM);
    k.at(0, NEXT, NEXT, ROOM);
    k.at(1, FAR, FAR);
    k.at(60, 0x01D00145, 0x01D00145);
    expect(k.som.getObject(GATEWAY)).toBeUndefined();
    k.position(0x01D00145, 2);
    expect(k.som.objectLife(GATEWAY)).toMatchObject({ revived: true });
  });
});
