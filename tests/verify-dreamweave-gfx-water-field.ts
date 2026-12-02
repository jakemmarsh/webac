/**
 * Enhanced water field (plan 3.2, 1F): the chamfer shore distance, the flow toward the nearest still water, the toroidal
 * addressing, the budgeted drain and the per-height summaries. Every assertion calls the shipped functions (no source text
 * is read). Terrain is synthetic: a world vertex -> terrain type function sliced into 9x9 landblocks.
 */
import { describe, expect, it } from 'vitest';
import type { GfxTerrainBlock } from '../packages/renderer/src/dreamweave/gfx/env.js';
import { FIELD_SHORE_CAP_M, FIELD_SPACING_M, FIELD_STILL, encodeShore, fieldSize, fieldTexelIndex, fieldUv, isWaterType } from '../packages/renderer/src/dreamweave/gfx/water/contract.js';
import { WaterField, idOf, summarize } from '../packages/renderer/src/dreamweave/gfx/water/field.js';
import { createWaterFieldTextures } from '../packages/renderer/src/dreamweave/gfx/water/fieldTexture.js';

const LAND = 0x01, RUN = 0x10, LAKE = 0x11;

type TypeAt = (vx: number, vz: number) => number;
type HeightAt = (vx: number, vz: number) => number;

/** One landblock (bx, by) cut from a world vertex type function. Cell base type = its SW corner's type. */
function makeBlock(bx: number, by: number, typeAt: TypeAt, heightAt: HeightAt = () => 10): GfxTerrainBlock {
  const positions = new Float32Array(81 * 3);
  for (let c = 0; c <= 8; c++) for (let r = 0; r <= 8; r++) {
    const o = (c * 9 + r) * 3;
    positions[o] = c * 24; positions[o + 1] = heightAt(bx * 8 + c, by * 8 + r); positions[o + 2] = r * 24;
  }
  const corners: number[] = [];
  const cells: number[] = [];
  for (let c = 0; c < 8; c++) for (let r = 0; r < 8; r++) {
    const vx = bx * 8 + c, vz = by * 8 + r;
    corners.push(typeAt(vx, vz), typeAt(vx + 1, vz), typeAt(vx + 1, vz + 1), typeAt(vx, vz + 1));
    cells.push(typeAt(vx, vz));
  }
  return { cellTerrainTypes: cells, cellCornerTerrainTypes: corners, geometry: { positions } };
}

function world(bxs: [number, number], bys: [number, number], typeAt: TypeAt, heightAt?: HeightAt): Map<number, GfxTerrainBlock> {
  const m = new Map<number, GfxTerrainBlock>();
  for (let bx = bxs[0]; bx <= bxs[1]; bx++) for (let by = bys[0]; by <= bys[1]; by++) m.set(idOf(bx, by), makeBlock(bx, by, typeAt, heightAt));
  return m;
}

function load(field: WaterField, blocks: Map<number, GfxTerrainBlock>): void {
  for (const [id, b] of blocks) field.addBlock(id, b);
  field.settle();
}

/** Octile distance (metres) from (vx, vz) to the nearest LOADED land vertex, by brute force. */
function bruteShore(typeAt: TypeAt, vx: number, vz: number, x0: number, x1: number, z0: number, z1: number): number {
  let best = Infinity;
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
    if (isWaterType(typeAt(x, z))) continue;
    const dx = Math.abs(x - vx), dz = Math.abs(z - vz);
    best = Math.min(best, (Math.max(dx, dz) + (Math.SQRT2 - 1) * Math.min(dx, dz)) * FIELD_SPACING_M);
  }
  return best;
}

const N = fieldSize(3); // 72: a 7x7 block grid plus a margin block each side

// 5x3 blocks: bx 9..13 (vx 72..111), by 10..12 (vz 80..103; the 9th row of by 12 is vz 104)
const BX: [number, number] = [9, 13], BY: [number, number] = [10, 12];
const X0 = 72, X1 = 112, Z0 = 80, Z1 = 104;

describe('shore distance (G)', () => {
  it('matches the brute-force octile chamfer on a synthetic lake, including the 96 m cap', () => {
    const lake: TypeAt = (x, z) => (x >= 86 && x <= 106 && z >= 84 && z <= 100 ? LAKE : LAND);
    const field = new WaterField(N);
    load(field, world(BX, BY, lake));
    let sawCap = false, sawShort = false;
    for (let x = X0; x <= X1; x++) for (let z = Z0; z <= Z1; z++) {
      if (!isWaterType(lake(x, z))) { expect(field.shoreByte(x, z)).toBe(0); expect(field.waterByte(x, z)).toBe(0); continue; }
      const want = encodeShore(bruteShore(lake, x, z, X0, X1, Z0, Z1));
      expect(field.shoreByte(x, z), `vertex ${x},${z}`).toBe(want);
      expect(field.waterByte(x, z)).toBe(255);
      if (want === 255) sawCap = true;
      if (want > 0 && want < 255) sawShort = true;
    }
    expect(sawCap).toBe(true); // the lake is wider than 2 x 96 m
    expect(sawShort).toBe(true);
    expect(field.shoreByte(96, 92)).toBe(255);
    expect(encodeShore(FIELD_SHORE_CAP_M * 2)).toBe(255);
  });

  it('a 1-vertex-wide river is 24 m from the shore everywhere', () => {
    const river: TypeAt = (x, z) => (z === 90 && x >= 76 && x <= 108 ? RUN : LAND);
    const field = new WaterField(N);
    load(field, world(BX, BY, river));
    for (let x = 76; x <= 108; x++) expect(field.shoreByte(x, 90), `x=${x}`).toBe(encodeShore(24));
  });

  it('loading a neighbour recomputes the border of the blocks already loaded', () => {
    const all = world([10, 11], [10, 10], (x) => (x < 88 ? LAKE : LAND));
    const a = idOf(10, 10), b = idOf(11, 10);
    const field = new WaterField(N);
    field.addBlock(a, all.get(a) as GfxTerrainBlock);
    field.settle();
    // alone: block a is all water with no land in reach (its own col 8 is vx 88, typed land by its own cells)
    const lonely = field.shoreByte(86, 84);
    field.addBlock(b, all.get(b) as GfxTerrainBlock);
    field.settle();
    const loaded = field.shoreByte(86, 84);
    const alone = new WaterField(N);
    load(alone, world([10, 11], [10, 10], (x) => (x < 88 ? LAKE : LAND)));
    expect(loaded).toBe(alone.shoreByte(86, 84));
    expect(loaded).toBe(encodeShore(bruteShore((x) => (x < 88 ? LAKE : LAND), 86, 84, 80, 96, 80, 88)));
    expect(lonely).toBeGreaterThanOrEqual(loaded);
    // a vertex 3 columns from the seam, whose nearest land arrives only with the neighbour
    const pre = new WaterField(N);
    const onlyA = new Map([[a, makeBlock(10, 10, () => LAKE)]]);
    load(pre, onlyA);
    expect(pre.shoreByte(86, 84)).toBe(255);
    pre.addBlock(b, makeBlock(11, 10, (x) => (x < 87 ? LAKE : LAND)));
    expect(pre.idle).toBe(false); // the border recompute is queued work, not done inline
    pre.settle();
    expect(pre.shoreByte(86, 84)).toBe(encodeShore(48)); // the seam vertex 88 is the new block's col 0 (land)
  });

  it('removing a block restores the shared vertices of its loaded neighbour', () => {
    const t: TypeAt = (x) => (x < 90 ? LAKE : LAND);
    const w = world([10, 11], [10, 10], t);
    const field = new WaterField(N);
    load(field, w);
    field.removeBlock(idOf(11, 10));
    field.settle();
    expect(field.waterByte(88, 84)).toBe(255); // a's own col 8
    expect(field.waterByte(92, 84)).toBe(0); // b's interior is gone
    expect(field.cellByte(90, 84)).toBe(0);
  });
});

describe('cells and summaries', () => {
  it('the cell grid is 255 exactly where the base type is water', () => {
    const t: TypeAt = (x, z) => (x >= 82 && x <= 90 && z >= 84 && z <= 86 ? LAKE : LAND);
    const field = new WaterField(N);
    load(field, world(BX, BY, t));
    for (let x = X0; x < X1; x++) for (let z = Z0; z < Z1; z++) expect(field.cellByte(x, z), `cell ${x},${z}`).toBe(isWaterType(t(x, z)) ? 255 : 0);
  });

  it('summarises each distinct water height with its AABB and cell count', () => {
    const t: TypeAt = (x, z) => (z >= 2 && z <= 3 && x >= 0 && x <= 5 ? LAKE : LAND);
    // heights: water vertices on x 0..2 are at 10, on x 3..5 at 12, 12.004 (within 1 cm) at z=3
    const h: HeightAt = (x, z) => (x <= 2 ? 10 : z === 3 ? 12.004 : 12);
    const s = summarize(idOf(1, 2), makeBlock(1, 2, (x, z) => t(x - 8, z - 16), (x, z) => h(x - 8, z - 16)));
    expect(s.id).toBe(idOf(1, 2));
    expect(s.heights.length).toBe(2);
    const [lo, hi] = s.heights;
    expect(lo.height).toBeCloseTo(10, 5);
    expect(hi.height).toBeCloseTo(12, 2);
    // block (1,2) origin is x 192, z 384
    expect(lo.cells).toBe(4); // cells x 0..1, z 2..3
    expect(hi.cells).toBe(8); // cells x 2..5 (their water corners max at 12)
    for (const e of s.heights) {
      expect(e.min.y).toBe(e.height); expect(e.max.y).toBe(e.height);
      expect(e.min.x).toBeGreaterThanOrEqual(192); expect(e.max.x).toBeLessThanOrEqual(192 + 6 * 24);
      expect(e.min.z).toBeGreaterThanOrEqual(384 + 2 * 24); expect(e.max.z).toBeLessThanOrEqual(384 + 4 * 24);
    }
    expect(lo.min.x).toBe(192); expect(lo.min.z).toBe(384 + 48); expect(lo.max.z).toBe(384 + 96);
    expect(hi.max.x).toBe(192 + 6 * 24);
    expect(hi.min.x).toBeGreaterThan(lo.min.x);
  });

  it('a dry block has no heights', () => {
    expect(summarize(idOf(3, 3), makeBlock(3, 3, () => LAND)).heights).toEqual([]);
  });
});

describe('flow toward the nearest still water', () => {
  const rowRiver = 90;
  // lakes: left vx 74..84, right vx 100..110, both vz 86..94; the river runs along vz = 90 between them
  const lakeL: TypeAt = (x, z) => (x >= 74 && x <= 84 && z >= 86 && z <= 94 ? LAKE : LAND);
  const lakeR: TypeAt = (x, z) => (x >= 100 && x <= 110 && z >= 86 && z <= 94 ? LAKE : LAND);
  const riverRow = (x0: number, x1: number): TypeAt => (x, z) => (z === rowRiver && x >= x0 && x <= x1 ? RUN : LAND);
  const merge = (...fs: TypeAt[]): TypeAt => (x, z) => {
    for (const f of fs) { const t = f(x, z); if (t !== LAND) return t; }
    return LAND;
  };
  const dirOf = (f: WaterField, x: number, z: number) => f.flowAt(x, z);

  it('on an L-shaped river joining a lake every running vertex points along the river toward the lake', () => {
    // horizontal arm vz 90, vx 85..99 into the right lake; vertical arm vx 85, vz 91..100 hanging south of its west end
    const l: TypeAt = (x, z) => ((z === 90 && x >= 85 && x <= 99) || (x === 85 && z >= 90 && z <= 100) ? RUN : LAND);
    const t = merge(lakeR, l);
    const field = new WaterField(N);
    load(field, world(BX, BY, t));
    for (let x = 85; x <= 99; x++) {
      const f = dirOf(field, x, 90);
      expect(f.speed, `x=${x}`).toBeGreaterThan(0.9);
      expect(f.x, `x=${x}`).toBeGreaterThan(0.99);
      expect(Math.abs(f.z)).toBeLessThan(0.03);
    }
    for (let z = 91; z <= 100; z++) { // the vertical arm walks north (-z) toward the corner, then east
      const f = dirOf(field, 85, z);
      expect(f.speed, `z=${z}`).toBeGreaterThan(0.9);
      expect(f.z, `z=${z}`).toBeLessThan(-0.5); // toward the corner
      expect(f.x).toBeGreaterThanOrEqual(0); // never away from the lake
    }
    expect(dirOf(field, 85, 100).z).toBeLessThan(-0.99); // the tail end: straight up the arm
    // still water and land carry no flow
    expect(field.flowBytes(105, 90)).toEqual([FIELD_STILL, FIELD_STILL]);
    expect(field.flowBytes(90, 95)).toEqual([FIELD_STILL, FIELD_STILL]);
  });

  it('with the lake not loaded the river is still (speed 0)', () => {
    const t = merge(lakeR, riverRow(85, 99));
    const w = world(BX, BY, t);
    const field = new WaterField(N);
    // blocks bx 9..11 only: the lake (vx 100..110) is in bx 12 and 13
    for (const [id, b] of w) if (((id >>> 24) & 0xff) <= 11) field.addBlock(id, b);
    field.settle();
    for (let x = 85; x <= 95; x++) { expect(field.waterByte(x, 90)).toBe(255); expect(dirOf(field, x, 90).speed, `x=${x}`).toBe(0); }
    // now load the lake blocks: the same vertices start flowing east
    for (const [id, b] of w) field.addBlock(id, b);
    field.settle();
    expect(dirOf(field, 90, 90).x).toBeGreaterThan(0.99);
    // and unloading them stills the river again
    for (const [id] of w) if (((id >>> 24) & 0xff) >= 12) field.removeBlock(id);
    field.settle();
    expect(dirOf(field, 90, 90).speed).toBe(0);
  });

  it('a river between two lakes splits at its middle', () => {
    const t = merge(lakeL, lakeR, riverRow(85, 99));
    const field = new WaterField(N);
    load(field, world(BX, BY, t));
    for (let x = 85; x <= 91; x++) expect(dirOf(field, x, 90).x, `x=${x}`).toBeLessThan(-0.99);
    expect(dirOf(field, 92, 90).speed).toBe(0); // equidistant: no preferred side
    for (let x = 93; x <= 99; x++) expect(dirOf(field, x, 90).x, `x=${x}`).toBeGreaterThan(0.99);
  });

  it('the nearer of two lakes wins', () => {
    // left lake edge 80, right lake edge 100: the midpoint is 90
    const far: TypeAt = (x, z) => (x >= 74 && x <= 80 && z >= 86 && z <= 94 ? LAKE : LAND);
    const t2 = merge(far, lakeR, riverRow(81, 99));
    const f2 = new WaterField(N);
    load(f2, world(BX, BY, t2));
    // left lake edge 80, right lake edge 100: midpoint 90
    for (let x = 81; x <= 89; x++) expect(dirOf(f2, x, 90).x, `x=${x}`).toBeLessThan(-0.99);
    for (let x = 91; x <= 99; x++) expect(dirOf(f2, x, 90).x, `x=${x}`).toBeGreaterThan(0.99);
  });

  it('flow is bounded work: relaxing the region takes many small steps, never one large one', () => {
    const t = merge(lakeL, lakeR, riverRow(85, 99));
    const field = new WaterField(N);
    for (const [id, b] of world(BX, BY, t)) field.addBlock(id, b);
    const steps = field.settle();
    expect(steps).toBeGreaterThan(10);
    expect(field.idle).toBe(true);
  });
});

describe('toroidal addressing', () => {
  it('a block lands at (vertex mod N) and a camera one full period away yields the same transform, with no rebuild', () => {
    const n = fieldSize(1); // 40
    const t: TypeAt = (x, z) => (x >= 1600 && x < 1608 && z >= 800 && z < 808 ? LAKE : LAND);
    const bx = 200, by = 100; // vx 1600, vz 800 (both multiples of n = 40)
    const blocks = new Map([[idOf(bx, by), makeBlock(bx, by, t)]]);
    const env = { terrainBlocks: () => blocks as ReadonlyMap<number, GfxTerrainBlock>, terrainLoadRadius: () => 1 };
    const ft = createWaterFieldTextures(env, { budgetMs: 1e9, now: () => 0 });
    const tex0 = ft.vertexTexture, gen0 = ft.generation;
    ft.drain();
    const data = tex0.image.data as Uint8Array;
    expect(ft.size).toBe(n);
    expect(data[fieldTexelIndex(1600, 800, n) * 4]).toBe(255);
    expect(fieldTexelIndex(1600, 800, n)).toBe(0); // wrapped to the origin texel
    expect(data[fieldTexelIndex(1599, 800, n) * 4]).toBe(0);

    // the camera in the lake's cell (1603, 803) -> world (1603.5 * 24, 803.5 * 24)
    const cam: [number, number] = [1603.5 * FIELD_SPACING_M, 803.5 * FIELD_SPACING_M];
    const xf = ft.fieldXf(cam[0], cam[1]);
    const shifted = ft.fieldXf(cam[0] + n * FIELD_SPACING_M * 7, cam[1] - n * FIELD_SPACING_M * 3);
    for (let i = 0; i < 4; i++) expect(shifted[i]).toBeCloseTo(xf[i], 6);
    expect(xf[2]).toBeCloseTo(1 / n, 10);
    // sampling at the camera (rel 0): the cell texel is the one holding the lake cell, the vertex texel centre sits on vertex 1603
    const uv = fieldUv(xf, 0, 0);
    expect(Math.floor(uv.cell[0] * n)).toBe(1603 % n);
    expect(Math.floor(uv.cell[1] * n)).toBe(803 % n);
    // a look one cell east, from a camera that has wrapped, still lands on the next texel
    const uvE = fieldUv(shifted, FIELD_SPACING_M, 0);
    expect(Math.floor(uvE.cell[0] * n)).toBe(1604 % n);
    expect((ft.cellTexture.image.data as Uint8Array)[fieldTexelIndex(1603, 803, n)]).toBe(255);

    // moving the region origin (a later camera) rebuilt nothing
    expect(ft.vertexTexture).toBe(tex0);
    expect(ft.generation).toBe(gen0);
    ft.dispose();
  });

  it('reallocates (and bumps generation) only when the load radius changes', () => {
    let r = 2;
    const env = { terrainBlocks: () => new Map<number, GfxTerrainBlock>() as ReadonlyMap<number, GfxTerrainBlock>, terrainLoadRadius: () => r };
    const ft = createWaterFieldTextures(env);
    const t0 = ft.vertexTexture;
    ft.drain();
    expect(ft.size).toBe(fieldSize(2));
    expect(ft.vertexTexture).toBe(t0);
    r = 4;
    ft.drain();
    expect(ft.size).toBe(fieldSize(4));
    expect(ft.vertexTexture).not.toBe(t0);
    expect(ft.generation).toBe(1);
    expect((ft.vertexTexture.image.data as Uint8Array).length).toBe(fieldSize(4) ** 2 * 4);
    ft.dispose();
  });
});

describe('the budgeted drain', () => {
  const mk = (count: number) => {
    const blocks = new Map<number, GfxTerrainBlock>();
    for (let i = 0; i < count; i++) blocks.set(idOf(10 + i, 10), makeBlock(10 + i, 10, () => LAND));
    return blocks;
  };

  it('spends at most the budget on the injected clock, then continues next call', () => {
    const blocks = mk(10);
    let t = 0;
    const ft = createWaterFieldTextures({ terrainBlocks: () => blocks, terrainLoadRadius: () => 5 }, { budgetMs: 1, now: () => { const v = t; t += 0.5; return v; } });
    const v0 = ft.vertexTexture.version;
    const first = ft.drain();
    expect(first).toBe(2); // t0 = 0; unit -> 0.5 (<1); unit -> 1.0 (>=1): stop
    expect(ft.field.blockCount()).toBe(2);
    expect(ft.vertexTexture.version).toBeGreaterThan(v0); // needsUpdate marked after the drained batch
    expect(ft.idle).toBe(false);
    let guard = 0;
    while (!ft.idle && guard++ < 200) ft.drain();
    expect(ft.idle).toBe(true);
    expect(ft.field.blockCount()).toBe(10);
    expect(ft.summaries().length).toBe(10);
  });

  it('always does at least one unit even when the clock jumps past the budget', () => {
    const blocks = mk(5);
    let t = 0;
    const ft = createWaterFieldTextures({ terrainBlocks: () => blocks, terrainLoadRadius: () => 5 }, { budgetMs: 1, now: () => (t += 100) });
    expect(ft.drain()).toBe(1);
    expect(ft.drain()).toBe(1);
    expect(ft.field.blockCount()).toBe(2);
  });

  it('an unbounded clock budget drains everything and a quiet frame does no work and leaves the textures alone', () => {
    const blocks = mk(6);
    const ft = createWaterFieldTextures({ terrainBlocks: () => blocks, terrainLoadRadius: () => 5 }, { budgetMs: 1e9, now: () => 0 });
    expect(ft.drain()).toBeGreaterThanOrEqual(6);
    expect(ft.idle).toBe(true);
    const v = ft.vertexTexture.version;
    expect(ft.drain()).toBe(0);
    expect(ft.vertexTexture.version).toBe(v);
  });

  it('diffs the env each call: removed blocks leave the field, replaced blocks are re-ingested', () => {
    const live = new Map<number, GfxTerrainBlock>();
    const id = idOf(10, 10);
    live.set(id, makeBlock(10, 10, () => LAKE));
    const ft = createWaterFieldTextures({ terrainBlocks: () => live, terrainLoadRadius: () => 5 }, { budgetMs: 1e9, now: () => 0 });
    ft.drain();
    expect(ft.field.waterByte(84, 84)).toBe(255);
    live.set(id, makeBlock(10, 10, () => LAND)); // same id, new object
    ft.drain();
    expect(ft.field.waterByte(84, 84)).toBe(0);
    live.delete(id);
    ft.drain();
    expect(ft.field.blockCount()).toBe(0);
    expect(ft.summaries()).toEqual([]);
  });
});

describe('cost', () => {
  it('builds a block (ingest, own shore, summary) in well under a millisecond-scale budget', () => {
    const lake: TypeAt = (x, z) => ((x >> 3) % 2 === 0 && (z >> 3) % 2 === 0 ? LAKE : LAND);
    const w = world([0, 24], [0, 24], lake); // 25 x 25 blocks, a checkerboard of lakes
    const field = new WaterField(fieldSize(13));
    const t0 = performance.now();
    for (const [id, b] of w) field.addBlock(id, b);
    const t1 = performance.now();
    const steps = field.settle();
    const t2 = performance.now();
    const per = (t1 - t0) / w.size;
    console.log(`water field cost: ${per.toFixed(3)} ms/block ingest (${w.size} blocks), ${(t2 - t1).toFixed(1)} ms for ${steps} queued steps`);
    expect(per).toBeLessThan(5);
  });
});

describe('torus aliasing: teleports and a radius shrink keep every live block', () => {
  // TerrainManager keeps a retained block's mesh object, so a retained block is NOT re-ingested by the diff (identity):
  // the fixtures reuse one object per block id, or every change would re-ingest everything and hide the aliasing.
  const cache = new Map<string, GfxTerrainBlock>();
  const blocksOf = (bxs: [number, number], bys: [number, number], kind: string, typeAt: TypeAt): Map<number, GfxTerrainBlock> => {
    const m = new Map<number, GfxTerrainBlock>();
    for (let bx = bxs[0]; bx <= bxs[1]; bx++) for (let by = bys[0]; by <= bys[1]; by++) {
      const k = `${kind}:${bx},${by}`;
      let b = cache.get(k);
      if (!b) { b = makeBlock(bx, by, typeAt); cache.set(k, b); }
      m.set(idOf(bx, by), b);
    }
    return m;
  };
  // A checkerboard of whole blocks: (bx + by) even is lake, odd is land. Interior vertices (col, row 1..7) and all 64
  // cells of a block are its own (edge vertices are shared with a neighbour of the other kind, so they are not checked).
  const checker: TypeAt = (vx, vz) => ((Math.floor(vx / 8) + Math.floor(vz / 8)) % 2 === 0 ? LAKE : LAND);
  const square = (cx: number, cy: number, r: number) => blocksOf([cx - r, cx + r], [cy - r, cy + r], 'checker', checker);

  function rig(r: number, cx: number, cy: number) {
    const env = { blocks: square(cx, cy, r), radius: r };
    const ft = createWaterFieldTextures({ terrainBlocks: () => env.blocks, terrainLoadRadius: () => env.radius }, { budgetMs: 1e9, now: () => 0 });
    const settle = (): void => { ft.drain(); for (let k = 0; k < 1e6 && !ft.idle; k++) ft.drain(); };
    settle();
    return { env, ft, settle };
  }

  /** Every live block's interior vertex R bytes and cell bytes are its own; returns the mismatches. */
  function wrong(ft: ReturnType<typeof createWaterFieldTextures>, blocks: Map<number, GfxTerrainBlock>): string[] {
    const bad: string[] = [];
    for (const id of blocks.keys()) {
      const bx = (id >>> 24) & 0xff, by = (id >>> 16) & 0xff;
      const want = (bx + by) % 2 === 0 ? 255 : 0;
      for (let c = 1; c < 8; c++) for (let r = 1; r < 8; r++) if (ft.field.waterByte(bx * 8 + c, by * 8 + r) !== want) bad.push(`v ${bx},${by} ${c},${r}`);
      for (let c = 0; c < 8; c++) for (let r = 0; r < 8; r++) if (ft.field.cellByte(bx * 8 + c, by * 8 + r) !== want) bad.push(`c ${bx},${by} ${c},${r}`);
    }
    return bad;
  }

  for (const shift of [3, 7]) { // 7 = 2R + 3 at R = 2: the new grid lands exactly on the old one's torus texels
    it(`a teleport by ${shift} blocks at R = 2`, () => {
      const t = rig(2, 100, 100);
      expect(wrong(t.ft, t.env.blocks)).toEqual([]);
      t.env.blocks = square(100 + shift, 100, 2);
      t.settle();
      expect(t.ft.field.blockCount()).toBe(25);
      expect(wrong(t.ft, t.env.blocks)).toEqual([]);
    });
  }

  it('a diagonal teleport by 2R + 3 at R = 2, all water: no vertex loses its water flag', () => {
    const lake: TypeAt = () => LAKE;
    const env = { blocks: blocksOf([98, 102], [98, 102], 'lake', lake), radius: 2 };
    const ft = createWaterFieldTextures({ terrainBlocks: () => env.blocks, terrainLoadRadius: () => env.radius }, { budgetMs: 1e9, now: () => 0 });
    const settle = (): void => { ft.drain(); for (let k = 0; k < 1e6 && !ft.idle; k++) ft.drain(); };
    settle();
    env.blocks = blocksOf([105, 109], [105, 109], 'lake', lake);
    settle();
    let lost = 0;
    for (let vx = 105 * 8; vx <= 110 * 8; vx++) for (let vz = 105 * 8; vz <= 110 * 8; vz++) if (ft.field.waterByte(vx, vz) !== 255) lost++;
    expect(lost).toBe(0);
  });

  it('a radius shrink 3 -> 0 before the terrain unloads: the kept block survives its aliases leaving', () => {
    const t = rig(3, 100, 100);
    expect(wrong(t.ft, t.env.blocks)).toEqual([]);
    t.env.radius = 0; // the torus is 3 blocks across while 7 are still loaded: 97, 100 and 103 share texels
    t.settle();
    t.env.blocks = square(100, 100, 0);
    t.settle();
    expect(t.ft.field.blockCount()).toBe(1);
    expect(wrong(t.ft, t.env.blocks)).toEqual([]);
  });

  it('a radius shrink 3 -> 1, all water: every vertex of the kept 3x3, edges included, keeps its water flag', () => {
    const lake: TypeAt = () => LAKE;
    const env = { blocks: blocksOf([97, 103], [97, 103], 'lake', lake), radius: 3 };
    const ft = createWaterFieldTextures({ terrainBlocks: () => env.blocks, terrainLoadRadius: () => env.radius }, { budgetMs: 1e9, now: () => 0 });
    const settle = (): void => { ft.drain(); for (let k = 0; k < 1e6 && !ft.idle; k++) ft.drain(); };
    settle();
    env.radius = 1;
    settle();
    env.blocks = blocksOf([99, 101], [99, 101], 'lake', lake);
    settle();
    let lost = 0;
    for (let vx = 99 * 8; vx <= 102 * 8; vx++) for (let vz = 99 * 8; vz <= 102 * 8; vz++) if (ft.field.waterByte(vx, vz) !== 255) lost++;
    for (let cx = 99 * 8; cx < 102 * 8; cx++) for (let cz = 99 * 8; cz < 102 * 8; cz++) if (ft.field.cellByte(cx, cz) !== 255) lost++;
    expect(lost).toBe(0);
  });
});
