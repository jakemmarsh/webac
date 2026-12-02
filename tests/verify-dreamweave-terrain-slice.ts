/**
 * DreamWeave perf (release-frame split, candidate 3, `?terrainslice=`, default off):
 * a held arrival's terrain visuals build in budgeted slices under the tunnel.
 *
 * (a) TerrainRenderer without deferVisuals: the state origin/main's update
 *     leaves (golden captured from origin/main f775e14's TerrainRenderer on the
 *     scenario below: mesh count, per-block LOD + index count, base pool
 *     triangles).
 * (b) A deferred update builds nothing; pumps build nearest-first and draw
 *     nothing until ONE final pool flush; the end state is the golden.
 * (c) Later updates: one that changes anything finishes the deferred blocks
 *     first (golden end state); one that changes nothing leaves them pending.
 * (d) Unload while deferred drops the block; a throwing block still flushes.
 * (e) ArrivalRing: the hold waits for the terrain, the deadline flush
 *     finishes it, a no-hold arrival finishes it at once, a throwing finish
 *     still ends the hold; the switch and its readings.
 *
 * Real TerrainRenderer on fake terrain data: no DOM, no dats.
 */
import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { createHash } from 'node:crypto';
import { LandblockMesh, type LandblockData } from '../packages/renderer/src/terrain/LandblockMesh.js';
import { TerrainRenderer } from '../packages/renderer/src/terrain/TerrainRenderer.js';
import { TerrainManager } from '../packages/renderer/src/terrain/TerrainManager.js';
import {
  ArrivalRing, ARRIVAL_DEADLINE_MS, TERRAIN_SLICE_BUDGET_MS, TERRAIN_SLICE_DREAMWEAVE_DEFAULT, terrainSliceOn,
  createArrivalRing, arrivalTerrainFrom, type ArrivalRingStreamer,
} from '../packages/renderer/src/dreamweave/world/ArrivalRing.js';
import { perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';

/** origin/main f775e14 TerrainRenderer.update on scenario(): after step 1 (arrival at 0x40,0x40) and step 2 (one block east). */
const GOLDEN_S1 = { meshCount: 49, lods: 'f83499b7299f3007', poolMeshes: 1, poolTris: 1856, pool: '80361c6ee9f20179' };
const GOLDEN_S2 = { meshCount: 49, lods: 'e977262ace64f02c', poolMeshes: 1, poolTris: 1856, pool: 'd84093e056720331' };

function bumpy(id: number): LandblockData {
  const heights: number[] = [];
  for (let x = 0; x < 9; x++) for (let y = 0; y < 9; y++) heights.push((x * 37 + y * 11 + x * y * 5 + (id >>> 16) % 13) % 97);
  return { heights, terrain: new Array(81).fill(1 << 2), landblockId: id };
}
const fid = (x: number, y: number) => TerrainManager.blockToFileId(x, y);
const ALL_IDS: number[] = [];
for (let x = 0x3c; x <= 0x45; x++) for (let y = 0x3c; y <= 0x44; y++) ALL_IDS.push(fid(x, y));
const col = (x: number) => { const out: number[] = []; for (let y = 0x3d; y <= 0x43; y++) out.push(fid(x, y)); return out; };
const at = (bx: number) => bx * 192 + 96;

/**
 * A TerrainManager over fake data with TerrainManager.update's rule at radius 3: the 7x7 around the
 * viewer's block loads, the rest unloads. At 0x40,0x40 that is the golden's step 1; one block east,
 * column 0x44 loads and column 0x3d unloads (step 2); a call in the same block changes nothing.
 * `throwOn`: getMesh throws for that id.
 */
function scenario(throwOn?: number) {
  const all = new Map<number, LandblockMesh>();
  for (const id of ALL_IDS) all.set(id, new LandblockMesh(bumpy(id)));
  const live = new Map<number, LandblockMesh>();
  /** Scripted results that replace the radius rule, one per update call (F5: empty sets while the viewer moves). */
  const queued: Array<{ loaded: number[]; unloaded: number[] }> = [];
  const manager = {
    clear: () => {},
    getLoadedMeshes: () => live,
    getMesh: (id: number) => { if (id === throwOn) throw new Error(`terrain ${id} unreadable`); return live.get(id); },
    update: (wx: number, wz: number) => {
      const q = queued.shift();
      if (q) {
        for (const id of q.unloaded) live.delete(id);
        for (const id of q.loaded) live.set(id, all.get(id)!);
        return q;
      }
      const { blockX, blockY } = TerrainManager.worldToBlock(wx, wz);
      const needed = new Set<number>();
      for (let dx = -3; dx <= 3; dx++) for (let dy = -3; dy <= 3; dy++) needed.add(fid(blockX + dx, blockY + dy));
      const unloaded = [...live.keys()].filter(id => !needed.has(id));
      for (const id of unloaded) live.delete(id);
      const loaded = [...needed].filter(id => !live.has(id));
      for (const id of loaded) live.set(id, all.get(id)!);
      return { loaded, unloaded };
    },
  } as unknown as TerrainManager;
  const tr = new TerrainRenderer(new THREE.Scene(), manager);
  const flush = vi.spyOn(tr.baseTerrainPool, 'flush');
  const overlayFlush = vi.spyOn(tr.overlayMergePool, 'flush');
  return { tr, flush, overlayFlush, queued };
}

function tris(mesh: THREE.Mesh): string[] {
  mesh.updateMatrixWorld(true);
  const g = mesh.geometry, idx = g.getIndex()!, pos = g.getAttribute('position');
  const v = new THREE.Vector3();
  const out: string[] = [];
  for (let i = 0; i < idx.count; i += 3) {
    const c: string[] = [];
    for (let k = 0; k < 3; k++) { v.fromBufferAttribute(pos, idx.getX(i + k)).applyMatrix4(mesh.matrixWorld); c.push([v.x, v.y, v.z].map(n => Math.fround(n).toFixed(3)).join(',')); }
    out.push(c.join('|'));
  }
  return out;
}
const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 16);
/**
 * The state the golden pins: mesh count, per-block LOD + index count, and the base pool's triangles
 * (order-free). The seam direction counts only where it draws (1 < side < 8, TerrainRenderer.sameLod):
 * re-LOD keeps an equivalent LOD's old direction, a fresh build records the new one.
 */
function state(tr: TerrainRenderer) {
  const lods = ALL_IDS.filter(id => tr.getMesh(id)).map(id => {
    const l = tr.getBlockLod(id)!;
    return `${id}:${l.sideCells}:${l.sideCells > 1 && l.sideCells < 8 ? l.dir : '-'}:${tr.getMesh(id)!.geometry.getIndex()!.count}`;
  }).sort();
  const pool = tr.baseTerrainPool.meshes.flatMap(m => tris(m)).sort();
  return { meshCount: tr.meshCount, lods: hash(lods), poolMeshes: tr.baseTerrainPool.meshes.length, poolTris: pool.length, pool: hash(pool) };
}
/** A clock that advances 1 ms per read: pumpDeferredVisuals(n, clock) builds n steps. */
const stepClock = () => { let t = 0; return () => t++; };

describe('(a) without deferVisuals: origin/main\'s end state', () => {
  it('the arrival and the walking update leave the golden state, with one flush each', () => {
    const { tr, flush } = scenario();
    tr.update(at(0x40), at(0x40));
    expect(state(tr)).toEqual(GOLDEN_S1);
    expect(tr.pendingVisualCount).toBe(0);
    tr.update(at(0x41), at(0x40));
    expect(state(tr)).toEqual(GOLDEN_S2);
    expect(flush).toHaveBeenCalledTimes(2);
  });
});

describe('(b) a deferred update, then budgeted pumps', () => {
  it('builds nothing at once; pumps build nearest-first, draw nothing until ONE final flush, and end in the golden state', () => {
    const { tr, flush, overlayFlush } = scenario();
    tr.update(at(0x40), at(0x40), { deferVisuals: true });
    expect(tr.meshCount).toBe(0);
    expect(tr.baseTerrainPool.meshes).toHaveLength(0);
    expect(tr.pendingVisualCount).toBe(49 + 1);
    expect(flush).not.toHaveBeenCalled();
    // The first step builds the viewer's own block.
    tr.pumpDeferredVisuals(1, stepClock());
    expect(tr.meshCount).toBe(1);
    expect(tr.getMesh(fid(0x40, 0x40))).toBeDefined();
    // Then the 3x3 before anything farther.
    tr.pumpDeferredVisuals(8, stepClock());
    for (let x = 0x3f; x <= 0x41; x++) for (let y = 0x3f; y <= 0x41; y++) expect(tr.getMesh(fid(x, y))).toBeDefined();
    expect(tr.meshCount).toBe(9);
    let slices = 2;
    while (tr.pendingVisualCount > 0) {
      expect(tr.baseTerrainPool.meshes).toHaveLength(0); // nothing drawn before the flush
      expect(flush).not.toHaveBeenCalled();
      tr.pumpDeferredVisuals(10, stepClock());
      slices++;
    }
    expect(slices).toBe(2 + 5); // 40 blocks at 10 a slice, then the flush on its own step
    expect(flush).toHaveBeenCalledTimes(1);
    expect(overlayFlush).toHaveBeenCalledTimes(1);
    expect(state(tr)).toEqual(GOLDEN_S1);
    // Nothing left: a pump is a no-op.
    tr.pumpDeferredVisuals(10, stepClock());
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('at least one step per pump, even with a zero budget', () => {
    const { tr } = scenario();
    tr.update(at(0x40), at(0x40), { deferVisuals: true });
    tr.pumpDeferredVisuals(0, stepClock());
    expect(tr.meshCount).toBe(1);
  });

  it('finishDeferredVisuals builds the rest and flushes once', () => {
    const { tr, flush } = scenario();
    tr.update(at(0x40), at(0x40), { deferVisuals: true });
    tr.pumpDeferredVisuals(3, stepClock());
    tr.finishDeferredVisuals();
    expect(tr.pendingVisualCount).toBe(0);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(state(tr)).toEqual(GOLDEN_S1);
    tr.finishDeferredVisuals();
    expect(flush).toHaveBeenCalledTimes(1);
  });
});

describe('(c) later updates without deferVisuals', () => {
  it('one that changes anything (the walk one block east) finishes the deferred blocks first: golden end state', () => {
    const { tr } = scenario();
    tr.update(at(0x40), at(0x40), { deferVisuals: true });
    tr.pumpDeferredVisuals(5, stepClock());
    tr.update(at(0x41), at(0x40));
    expect(tr.pendingVisualCount).toBe(0);
    expect(state(tr)).toEqual(GOLDEN_S2);
  });

  it('one that changes nothing (the game loop\'s first terrain check after an arrival) leaves them pending', () => {
    const { tr, flush } = scenario();
    tr.update(at(0x40), at(0x40), { deferVisuals: true });
    tr.pumpDeferredVisuals(5, stepClock());
    tr.update(at(0x40) + 50, at(0x40) - 30); // same block; the scripted manager loads nothing more
    expect(tr.pendingVisualCount).toBe(44 + 1);
    expect(flush).not.toHaveBeenCalled();
    tr.finishDeferredVisuals();
    expect(state(tr)).toEqual(GOLDEN_S1);
  });

  it('the unloaded arm alone: an update that only unloads (same block, nothing loaded) finishes first', () => {
    const { tr, queued } = scenario();
    tr.update(at(0x40), at(0x40), { deferVisuals: true });
    tr.pumpDeferredVisuals(5, stepClock());
    const gone = fid(0x43, 0x43); // a corner block, still deferred (farthest from the viewer)
    expect(tr.getMesh(gone)).toBeUndefined();
    queued.push({ loaded: [], unloaded: [gone] });
    tr.update(at(0x40), at(0x40));
    expect(tr.pendingVisualCount).toBe(0);
    expect(tr.meshCount).toBe(48);
    expect(tr.getMesh(gone)).toBeUndefined();
  });

  it('the viewer arm alone: an update in a new block with nothing in or out finishes first, then re-LODs', () => {
    const { tr, queued } = scenario();
    tr.update(at(0x40), at(0x40), { deferVisuals: true });
    tr.pumpDeferredVisuals(5, stepClock());
    queued.push({ loaded: [], unloaded: [] });
    tr.update(at(0x41), at(0x40));
    expect(tr.pendingVisualCount).toBe(0);
    expect(tr.meshCount).toBe(49);
    // Control: the same blocks built synchronously, then the same empty move.
    const sync = scenario();
    sync.tr.update(at(0x40), at(0x40));
    sync.queued.push({ loaded: [], unloaded: [] });
    sync.tr.update(at(0x41), at(0x40));
    expect(state(tr)).toEqual(state(sync.tr));
  });

  it('the draw-distance check (main.ts applyLandscapeDrawDistance) sees deferred terrain as terrain', () => {
    const { tr } = scenario();
    tr.update(at(0x40), at(0x40), { deferVisuals: true });
    expect(tr.meshCount === 0 && tr.pendingVisualCount === 0).toBe(false);
  });
});

describe('(d) unload while deferred, and a throwing block', () => {
  it('a block unloaded while deferred is never built; the end state is the golden one at the new position', () => {
    const { tr, flush } = scenario();
    tr.update(at(0x40), at(0x40), { deferVisuals: true });
    tr.update(at(0x41), at(0x40), { deferVisuals: true });
    expect(tr.pendingVisualCount).toBe(49 + 1);
    tr.finishDeferredVisuals();
    for (const id of col(0x3d)) expect(tr.getMesh(id)).toBeUndefined();
    expect(state(tr)).toEqual(GOLDEN_S2);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('a block whose build throws is reported and skipped; the rest build and the flush still runs', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const bad = fid(0x42, 0x42);
      const { tr, flush } = scenario(bad);
      tr.update(at(0x40), at(0x40), { deferVisuals: true });
      while (tr.pendingVisualCount > 0) tr.pumpDeferredVisuals(16, stepClock());
      expect(tr.meshCount).toBe(48);
      expect(tr.getMesh(bad)).toBeUndefined();
      expect(flush).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

/** A streamer whose every block is shown at once (the ring's objects never hold here). */
function shownStreamer(): ArrivalRingStreamer {
  return {
    objectRadius: 1, prefetchRadius: 2,
    loadAround: () => {}, streamAround: () => {}, loadNow: () => {},
    isBlockShown: () => true,
  };
}
/** A fake ArrivalTerrain with `n` steps left. */
function fakeTerrain(n: number, opts: { throwOnFinish?: boolean } = {}) {
  const t = {
    left: n, pumps: [] as number[], finishes: 0,
    pending: () => t.left > 0,
    pump: (ms: number) => { t.pumps.push(ms); t.left--; },
    finish: () => { t.finishes++; if (opts.throwOnFinish) throw new Error('finish failed'); t.left = 0; },
  };
  return t;
}
const B = 100;

describe('(e) ArrivalRing and the deferred terrain', () => {
  it('the hold waits for the terrain even with every ring block shown; the per-frame pump drives it', () => {
    const terrain = fakeTerrain(3);
    const ring = new ArrivalRing(shownStreamer(), () => true, { terrainSlice: () => true, terrain });
    ring.arrive(B, B, at(B), at(B), 0);
    expect(ring.debugReadings).toMatchObject({ terrainDeferred: true, terrainSlices: 0, pendingCount: 0 });
    for (let i = 0; i < 3; i++) {
      expect(ring.holdTunnel(10 + i)).toBe(true);
      ring.pumpTerrain();
    }
    expect(terrain.pumps).toEqual([TERRAIN_SLICE_BUDGET_MS, TERRAIN_SLICE_BUDGET_MS, TERRAIN_SLICE_BUDGET_MS]);
    expect(ring.holdTunnel(20)).toBe(false);
    expect(ring.debugReadings).toMatchObject({ terrainSlices: 3, terrainFlushFired: false, holdMs: 20 });
    ring.pumpTerrain(); // nothing pending: a no-op
    expect(terrain.pumps).toHaveLength(3);
  });

  it('the deadline flush finishes the terrain and ends the hold', () => {
    const terrain = fakeTerrain(100);
    const ring = new ArrivalRing(shownStreamer(), () => true, { terrainSlice: () => true, terrain });
    ring.arrive(B, B, at(B), at(B), 0);
    ring.continueBegan(0);
    expect(ring.holdTunnel(ARRIVAL_DEADLINE_MS - 1)).toBe(true);
    expect(ring.holdTunnel(ARRIVAL_DEADLINE_MS)).toBe(false);
    expect(terrain.finishes).toBe(1);
    expect(terrain.left).toBe(0);
    expect(ring.debugReadings).toMatchObject({ flushFired: true, terrainFlushFired: true });
  });

  it('a throwing finish still ends the hold (and does not throw out of holdTunnel)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const terrain = fakeTerrain(100, { throwOnFinish: true });
      const ring = new ArrivalRing(shownStreamer(), () => true, { terrainSlice: () => true, terrain });
      ring.arrive(B, B, at(B), at(B), 0);
      ring.continueBegan(0);
      let hold: boolean | undefined;
      expect(() => { hold = ring.holdTunnel(ARRIVAL_DEADLINE_MS); }).not.toThrow();
      expect(hold).toBe(false);
      expect(ring.holdTunnel(ARRIVAL_DEADLINE_MS + 1)).toBe(false);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('an arrival without a hold (whole ring, sealed) finishes the terrain at once', () => {
    for (const sealed of [false, true]) {
      const terrain = fakeTerrain(5);
      const ring = new ArrivalRing(shownStreamer(), () => true, { terrainSlice: () => true, terrain });
      if (sealed) ring.arrive(B, B, at(B), at(B), 0, true);
      else ring.arrive(0xf7, 0x85, at(0xf7), at(0x85), 0); // 0xF784 (GROUND_INTERIOR_BLOCKS) in the ring
      expect(terrain.finishes).toBe(1);
      expect(ring.debugReadings.terrainDeferred).toBe(false);
      expect(ring.holdTunnel(1)).toBe(false);
    }
  });

  it('terrainUpdateOptions: deferVisuals only with the ring, the switch and a terrain dependency', () => {
    const terrain = fakeTerrain(0);
    expect(new ArrivalRing(shownStreamer(), () => true, { terrainSlice: () => true, terrain }).terrainUpdateOptions()).toEqual({ deferVisuals: true });
    expect(new ArrivalRing(shownStreamer(), () => false, { terrainSlice: () => true, terrain }).terrainUpdateOptions()).toBeUndefined();
    expect(new ArrivalRing(shownStreamer(), () => true, { terrainSlice: () => false, terrain }).terrainUpdateOptions()).toBeUndefined();
    expect(new ArrivalRing(shownStreamer(), () => true, { terrainSlice: () => true }).terrainUpdateOptions()).toBeUndefined();
    expect(new ArrivalRing(shownStreamer(), () => true).terrainUpdateOptions()).toBeUndefined();
  });

  it('end to end with the real TerrainRenderer (createArrivalRing\'s adapter): the hold drops once the pumps have built and flushed', () => {
    const { tr, flush } = scenario();
    const ring = createArrivalRing(shownStreamer(), tr);
    // createArrivalRing's page switches are off here (default off, no URL): no deferral.
    expect(ring.terrainUpdateOptions()).toBeUndefined();
    const on = new ArrivalRing(shownStreamer(), () => true, { terrainSlice: () => true, terrain: arrivalTerrainFrom(tr) });
    tr.update(at(0x40), at(0x40), on.terrainUpdateOptions());
    on.arrive(0x40, 0x40, at(0x40), at(0x40), 0);
    expect(on.holdTunnel(1)).toBe(true);
    let frames = 0;
    while (on.holdTunnel(2 + frames) && frames < 1000) { on.pumpTerrain(); frames++; }
    expect(frames).toBeGreaterThan(0);
    expect(on.debugReadings.terrainFlushFired).toBe(false);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(state(tr)).toEqual(GOLDEN_S1);
  });

  it('end to end through arrivalTerrainFrom: the deadline flush finishes the real renderer\'s terrain', () => {
    const { tr, flush } = scenario();
    const on = new ArrivalRing(shownStreamer(), () => true, { terrainSlice: () => true, terrain: arrivalTerrainFrom(tr) });
    tr.update(at(0x40), at(0x40), on.terrainUpdateOptions());
    on.arrive(0x40, 0x40, at(0x40), at(0x40), 0);
    on.continueBegan(0);
    expect(on.holdTunnel(ARRIVAL_DEADLINE_MS - 1)).toBe(true);
    expect(on.holdTunnel(ARRIVAL_DEADLINE_MS)).toBe(false);
    expect(on.debugReadings.terrainFlushFired).toBe(true);
    expect(tr.pendingVisualCount).toBe(0);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(state(tr)).toEqual(GOLDEN_S1);
  });

  it('end to end through arrivalTerrainFrom: a whole-ring arrival (no hold) finishes the real renderer\'s terrain at once', () => {
    const { tr } = scenario();
    const on = new ArrivalRing(shownStreamer(), () => true, { terrainSlice: () => true, terrain: arrivalTerrainFrom(tr) });
    tr.update(at(0x40), at(0x40), on.terrainUpdateOptions());
    expect(tr.pendingVisualCount).toBe(50);
    on.arrive(0xf7, 0x85, at(0xf7), at(0x85), 0); // 0xF784 (GROUND_INTERIOR_BLOCKS) in the ring: no hold
    expect(tr.pendingVisualCount).toBe(0);
    expect(state(tr)).toEqual(GOLDEN_S1);
  });

  it('the switch: default on in DreamWeave, off upstream, =0 off everywhere, and off on this (URL-less) page', () => {
    expect(TERRAIN_SLICE_DREAMWEAVE_DEFAULT).toBe(true);
    const on = (search: string, dreamWeave: boolean, urlOverrides: boolean) =>
      perfSwitchOn('terrainslice', { search, dreamWeave, urlOverrides, dreamWeaveDefault: TERRAIN_SLICE_DREAMWEAVE_DEFAULT });
    expect(on('', true, true)).toBe(true);
    expect(on('', true, false)).toBe(true);
    expect(on('', false, true)).toBe(false);
    expect(on('?terrainslice=1', false, true)).toBe(true);
    expect(on('?terrainslice=0', true, true)).toBe(false);
    expect(on('?terrainslice=0', true, false)).toBe(false);
    expect(on('?terrainslice=0', false, true)).toBe(false);
    expect(terrainSliceOn()).toBe(false);
  });
});
