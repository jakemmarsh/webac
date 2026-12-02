/**
 * Enhanced water field builder (plan 3.2 and the section 8 flow ruling): pure data, no three.js.
 *
 * WaterField owns two toroidal byte grids of edge N (contract.fieldSize): the per-vertex RGBA8 field and the per-cell R8
 * grid, both addressed by contract.fieldTexelIndex. Blocks are ingested and removed by id; everything that is not a cheap
 * per-block write (shore distance of the neighbours, the region-wide flow) is queued and drained by step(), one bounded
 * unit at a time, so the caller (fieldTexture.ts) can enforce a per-frame time budget.
 *
 * - R: water flag. G: shore distance, a two-pass octile chamfer over a window with a FIELD_MARGIN_VERTS margin of loaded
 *   neighbours (exact up to the 96 m cap). B/A: flow toward the nearest still water by path through water vertices.
 * - Flow is a region-wide Dijkstra (8-neighbour, weights 1 and sqrt 2) seeded at every still-water vertex, followed by an
 *   emit pass that writes the descent direction on running-water vertices. It is bounded by running as resumable slices
 *   (FLOW_POPS_PER_STEP pops, FLOW_EMIT_PER_STEP texels per step) and restarts from scratch when water changes mid-job.
 */
import {
  FIELD_BLOCK_VERTS, FIELD_SHORE_CAP_M, FIELD_SPACING_M, FIELD_STILL, RUNNING_WATER_TYPE, encodeFlow, encodeShore,
  fieldTexelIndex, isWaterType, type WaterBlockSummary, type WaterHeightSummary,
} from './contract.js';
import { FIELD_MARGIN_VERTS } from './constants.js';
import type { GfxTerrainBlock } from '../env.js';

/** Vertex classes in the working grid. */
const CLS_NONE = 0, CLS_LAND = 1, CLS_RUNNING = 2, CLS_STILL = 3;

/** Dijkstra pops per step() and texels per emit step: one step is well under a millisecond. */
export const FLOW_POPS_PER_STEP = 512;
export const FLOW_EMIT_PER_STEP = 8192;

const BV = FIELD_BLOCK_VERTS;
const M = FIELD_MARGIN_VERTS;
const WIN = BV + 1 + 2 * M;
const DIAG = Math.SQRT2;
const INF = 1e9;
/** Heights within this many metres are one water height in a summary. */
const HEIGHT_MERGE_M = 0.01;

export function blockXOf(id: number): number { return (id >>> 24) & 0xff; }
export function blockYOf(id: number): number { return (id >>> 16) & 0xff; }

const NEIGHBOURS: ReadonlyArray<readonly [number, number, number]> = [
  [-1, 0, 1], [1, 0, 1], [0, -1, 1], [0, 1, 1],
  [-1, -1, DIAG], [1, -1, DIAG], [-1, 1, DIAG], [1, 1, DIAG],
];

/** The terrain type at vertex (col, row) of a block: the first cell corner that touches it (cells are 8x8, vertices 9x9). */
function vertexTerrainType(b: GfxTerrainBlock, col: number, row: number): number {
  const c = b.cellCornerTerrainTypes;
  if (col < BV && row < BV) return c[(col * BV + row) * 4];
  if (col > 0 && row < BV) return c[((col - 1) * BV + row) * 4 + 1];
  if (col > 0 && row > 0) return c[((col - 1) * BV + (row - 1)) * 4 + 2];
  return c[(col * BV + (row - 1)) * 4 + 3];
}

export class WaterField {
  readonly n: number;
  /** Per-vertex RGBA8 (R water, G shore, B/A flow). */
  readonly vertex: Uint8Array;
  /** Per-cell R8 (255 where the cell's base type is water). */
  readonly cells: Uint8Array;

  private readonly cls: Uint8Array;
  /**
   * Per-texel owner: the id of the block that last wrote each vertex and cell texel, 0 for none (a block id always has
   * 0xffff in its low bits, so it is never 0). Blocks (2R+3) apart alias on the torus, and the live set can briefly span
   * more than the torus (a teleport, a radius shrink before the terrain unloads), so a block clears only the texels it
   * owns, and a removal hands the freed texels to any loaded block that covers them (a neighbour sharing an edge, or an
   * alias).
   */
  private readonly vOwner: Uint32Array;
  private readonly cOwner: Uint32Array;
  private readonly blocks = new Map<number, { readonly block: GfxTerrainBlock; readonly summary: WaterBlockSummary }>();
  private readonly shoreQueue: number[] = [];
  private readonly shoreQueued = new Set<number>();
  private readonly win = new Float32Array(WIN * WIN);

  // Flow job. 0 idle, 1 relaxing, 2 emitting, 3 seeding (the distance fill and the still-water seeds, in slices).
  private flowDirty = false;
  private flowState: 0 | 1 | 2 | 3 = 0;
  private seedCursor = 0;
  private dist: Float32Array | null = null;
  private heapK: number[] = [];
  private heapV: number[] = [];
  private emitCursor = 0;

  constructor(n: number) {
    this.n = n;
    this.vertex = new Uint8Array(n * n * 4);
    for (let i = 0; i < n * n; i++) { this.vertex[i * 4 + 2] = FIELD_STILL; this.vertex[i * 4 + 3] = FIELD_STILL; }
    this.cells = new Uint8Array(n * n);
    this.cls = new Uint8Array(n * n);
    this.vOwner = new Uint32Array(n * n);
    this.cOwner = new Uint32Array(n * n);
  }

  hasBlock(id: number): boolean { return this.blocks.has(id); }
  blockCount(): number { return this.blocks.size; }
  summary(id: number): WaterBlockSummary | undefined { return this.blocks.get(id)?.summary; }
  summaries(): WaterBlockSummary[] { return [...this.blocks.values()].map((b) => b.summary); }
  /** True when step() has nothing to do. */
  get idle(): boolean { return this.shoreQueue.length === 0 && this.flowState === 0 && !this.flowDirty; }

  private idx(vx: number, vz: number): number { return fieldTexelIndex(vx, vz, this.n); }

  // ---------------------------------------------------------------------------------------------------- blocks

  /** Ingest (or replace) a block: its vertices, cells and summary, and its own shore. The neighbours' shore is queued. */
  addBlock(id: number, block: GfxTerrainBlock): void {
    const bx = blockXOf(id), by = blockYOf(id);
    let waterChanged = false;
    for (let col = 0; col <= BV; col++) {
      for (let row = 0; row <= BV; row++) {
        const t = vertexTerrainType(block, col, row);
        const cls = !isWaterType(t) ? CLS_LAND : t === RUNNING_WATER_TYPE ? CLS_RUNNING : CLS_STILL;
        const i = this.idx(bx * BV + col, by * BV + row);
        const old = this.cls[i];
        if (old !== cls && (old >= CLS_RUNNING || cls >= CLS_RUNNING)) waterChanged = true;
        this.cls[i] = cls;
        this.vOwner[i] = id;
        const o = i * 4;
        this.vertex[o] = cls >= CLS_RUNNING ? 255 : 0;
        this.vertex[o + 1] = 0;
        this.vertex[o + 2] = FIELD_STILL;
        this.vertex[o + 3] = FIELD_STILL;
      }
    }
    for (let col = 0; col < BV; col++) {
      for (let row = 0; row < BV; row++) {
        const c = this.idx(bx * BV + col, by * BV + row);
        this.cells[c] = isWaterType(block.cellTerrainTypes[col * BV + row]) ? 255 : 0;
        this.cOwner[c] = id;
      }
    }
    this.blocks.set(id, { block, summary: summarize(id, block) });
    if (waterChanged) this.flowDirty = true;
    this.recomputeShore(bx, by);
    this.queueNeighbourShore(bx, by);
  }

  /**
   * Drop a block: clears the vertex and cell texels it still owns, hands them to every loaded block that covers them (a
   * neighbour sharing an edge or corner, or a block aliasing it on the torus), and queues the affected shores.
   */
  removeBlock(id: number): void {
    if (!this.blocks.delete(id)) return;
    const bx = blockXOf(id), by = blockYOf(id);
    let waterChanged = false;
    let freed = false;
    for (let col = 0; col <= BV; col++) {
      for (let row = 0; row <= BV; row++) {
        const i = this.idx(bx * BV + col, by * BV + row);
        if (this.vOwner[i] !== id) continue;
        freed = true;
        if (this.cls[i] >= CLS_RUNNING) waterChanged = true;
        this.cls[i] = CLS_NONE;
        this.vOwner[i] = 0;
        const o = i * 4;
        this.vertex[o] = 0; this.vertex[o + 1] = 0; this.vertex[o + 2] = FIELD_STILL; this.vertex[o + 3] = FIELD_STILL;
      }
    }
    for (let col = 0; col < BV; col++) {
      for (let row = 0; row < BV; row++) {
        const c = this.idx(bx * BV + col, by * BV + row);
        if (this.cOwner[c] !== id) continue;
        freed = true;
        this.cells[c] = 0;
        this.cOwner[c] = 0;
      }
    }
    if (freed) {
      // Every loaded block whose footprint touches this one's texels: on the torus, a block offset by -1, 0 or +1 blocks
      // (mod the torus width) on both axes. That is the 8 neighbours plus any alias.
      const nb = this.n / BV;
      const near = (d: number): boolean => { const m = ((d % nb) + nb) % nb; return m <= 1 || m === nb - 1; };
      for (const [oid, o] of this.blocks) {
        if (!near(blockXOf(oid) - bx) || !near(blockYOf(oid) - by)) continue;
        if (this.reclaim(oid, o.block)) waterChanged = true;
      }
    }
    if (waterChanged) this.flowDirty = true;
    this.queueNeighbourShore(bx, by);
  }

  /**
   * Write a loaded block's vertices and cells into the texels nobody owns (freed by a removal), and queue its shore when
   * it took any. Returns true when it wrote a water vertex (the flow must be recomputed).
   */
  private reclaim(id: number, block: GfxTerrainBlock): boolean {
    const bx = blockXOf(id), by = blockYOf(id);
    let took = false, water = false;
    for (let col = 0; col <= BV; col++) {
      for (let row = 0; row <= BV; row++) {
        const i = this.idx(bx * BV + col, by * BV + row);
        if (this.vOwner[i] !== 0) continue;
        const t = vertexTerrainType(block, col, row);
        const cls = !isWaterType(t) ? CLS_LAND : t === RUNNING_WATER_TYPE ? CLS_RUNNING : CLS_STILL;
        this.cls[i] = cls;
        this.vOwner[i] = id;
        const o = i * 4;
        this.vertex[o] = cls >= CLS_RUNNING ? 255 : 0;
        this.vertex[o + 1] = 0;
        this.vertex[o + 2] = FIELD_STILL;
        this.vertex[o + 3] = FIELD_STILL;
        took = true;
        if (cls >= CLS_RUNNING) water = true;
      }
    }
    for (let col = 0; col < BV; col++) {
      for (let row = 0; row < BV; row++) {
        const c = this.idx(bx * BV + col, by * BV + row);
        if (this.cOwner[c] !== 0) continue;
        this.cells[c] = isWaterType(block.cellTerrainTypes[col * BV + row]) ? 255 : 0;
        this.cOwner[c] = id;
        took = true;
      }
    }
    if (took && !this.shoreQueued.has(id)) { this.shoreQueued.add(id); this.shoreQueue.push(id); }
    return water;
  }

  // ---------------------------------------------------------------------------------------------------- shore

  private queueNeighbourShore(bx: number, by: number): void {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (dx === 0 && dz === 0) continue;
        const id = idOf(bx + dx, by + dz);
        if (!this.blocks.has(id) || this.shoreQueued.has(id)) continue;
        this.shoreQueued.add(id);
        this.shoreQueue.push(id);
      }
    }
  }

  /** G of the block's 81 vertices: octile chamfer to the nearest loaded land vertex inside a window with a 4-vertex margin. */
  private recomputeShore(bx: number, by: number): void {
    const w = this.win;
    const x0 = bx * BV - M, z0 = by * BV - M;
    for (let z = 0; z < WIN; z++) {
      for (let x = 0; x < WIN; x++) w[z * WIN + x] = this.cls[this.idx(x0 + x, z0 + z)] === CLS_LAND ? 0 : INF;
    }
    for (let z = 0; z < WIN; z++) {
      for (let x = 0; x < WIN; x++) {
        let d = w[z * WIN + x];
        if (x > 0) d = Math.min(d, w[z * WIN + x - 1] + 1);
        if (z > 0) {
          d = Math.min(d, w[(z - 1) * WIN + x] + 1);
          if (x > 0) d = Math.min(d, w[(z - 1) * WIN + x - 1] + DIAG);
          if (x < WIN - 1) d = Math.min(d, w[(z - 1) * WIN + x + 1] + DIAG);
        }
        w[z * WIN + x] = d;
      }
    }
    for (let z = WIN - 1; z >= 0; z--) {
      for (let x = WIN - 1; x >= 0; x--) {
        let d = w[z * WIN + x];
        if (x < WIN - 1) d = Math.min(d, w[z * WIN + x + 1] + 1);
        if (z < WIN - 1) {
          d = Math.min(d, w[(z + 1) * WIN + x] + 1);
          if (x < WIN - 1) d = Math.min(d, w[(z + 1) * WIN + x + 1] + DIAG);
          if (x > 0) d = Math.min(d, w[(z + 1) * WIN + x - 1] + DIAG);
        }
        w[z * WIN + x] = d;
      }
    }
    for (let col = 0; col <= BV; col++) {
      for (let row = 0; row <= BV; row++) {
        const i = this.idx(bx * BV + col, by * BV + row);
        this.vertex[i * 4 + 1] = this.cls[i] >= CLS_RUNNING ? encodeShore(w[(row + M) * WIN + col + M] * FIELD_SPACING_M) : 0;
      }
    }
  }

  // ---------------------------------------------------------------------------------------------------- drain

  /** One bounded unit of queued work (a neighbour's shore, or a slice of the flow job). False when there was nothing to do. */
  step(): boolean {
    while (this.shoreQueue.length > 0) {
      const id = this.shoreQueue.shift() as number;
      this.shoreQueued.delete(id);
      if (!this.blocks.has(id)) continue;
      this.recomputeShore(blockXOf(id), blockYOf(id));
      return true;
    }
    if (this.flowDirty) { this.flowDirty = false; this.startFlow(); return true; }
    if (this.flowState === 1) { this.relaxSlice(); return true; }
    if (this.flowState === 2) { this.emitSlice(); return true; }
    if (this.flowState === 3) { this.seedSlice(); return true; }
    return false;
  }

  /** Run step() until idle (tests, and a cold fill). Returns the number of steps taken. */
  settle(maxSteps = 1e7): number {
    let k = 0;
    while (k < maxSteps && this.step()) k++;
    return k;
  }

  // ---------------------------------------------------------------------------------------------------- flow

  /** Start (or restart) the flow job: the fill and seeding run as FLOW_EMIT_PER_STEP-texel slices (seedSlice). */
  private startFlow(): void {
    if (!this.dist) this.dist = new Float32Array(this.n * this.n);
    this.heapK.length = 0; this.heapV.length = 0;
    this.seedCursor = 0;
    this.emitCursor = 0;
    this.flowState = 3;
  }

  private seedSlice(): void {
    const total = this.n * this.n, dist = this.dist as Float32Array, cls = this.cls;
    const end = Math.min(total, this.seedCursor + FLOW_EMIT_PER_STEP);
    for (let i = this.seedCursor; i < end; i++) {
      if (cls[i] === CLS_STILL) { dist[i] = 0; this.heapPush(0, i); } else dist[i] = Infinity;
    }
    this.seedCursor = end;
    if (end >= total) this.flowState = 1;
  }

  private relaxSlice(): void {
    const n = this.n, dist = this.dist as Float32Array, cls = this.cls;
    for (let pops = 0; pops < FLOW_POPS_PER_STEP; pops++) {
      if (this.heapK.length === 0) { this.flowState = 2; return; }
      const d = this.heapK[0], i = this.heapV[0];
      this.heapPop();
      if (d > dist[i]) continue;
      const x = i % n, z = (i - x) / n;
      for (const [dx, dz, w] of NEIGHBOURS) {
        const j = ((z + dz + n) % n) * n + ((x + dx + n) % n);
        if (cls[j] < CLS_RUNNING) continue;
        const nd = Math.fround(d + w); // dist is Float32: compare like with like or a pop is wrongly skipped
        if (nd < dist[j]) { dist[j] = nd; this.heapPush(nd, j); }
      }
    }
  }

  private emitSlice(): void {
    const n = this.n, dist = this.dist as Float32Array, cls = this.cls, total = n * n;
    const end = Math.min(total, this.emitCursor + FLOW_EMIT_PER_STEP);
    for (let i = this.emitCursor; i < end; i++) {
      if (cls[i] !== CLS_RUNNING) continue;
      const o = i * 4;
      const di = dist[i];
      let sx = 0, sz = 0;
      if (di !== Infinity) {
        const x = i % n, z = (i - x) / n;
        for (const [dx, dz, w] of NEIGHBOURS) {
          const dj = dist[((z + dz + n) % n) * n + ((x + dx + n) % n)];
          if (dj < di - 1e-4) { const drop = di - dj; sx += (drop * dx) / w; sz += (drop * dz) / w; }
        }
      }
      const len = Math.hypot(sx, sz);
      if (len < 1e-6) { this.vertex[o + 2] = FIELD_STILL; this.vertex[o + 3] = FIELD_STILL; continue; }
      const [bx, bz] = encodeFlow(sx / len, sz / len, 1);
      this.vertex[o + 2] = bx; this.vertex[o + 3] = bz;
    }
    this.emitCursor = end;
    if (end >= total) this.flowState = 0;
  }

  private heapPush(k: number, v: number): void {
    const K = this.heapK, V = this.heapV;
    let i = K.length;
    K.push(k); V.push(v);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (K[p] <= k) break;
      K[i] = K[p]; V[i] = V[p]; i = p;
    }
    K[i] = k; V[i] = v;
  }

  private heapPop(): void {
    const K = this.heapK, V = this.heapV;
    const k = K.pop() as number, v = V.pop() as number;
    const len = K.length;
    if (len === 0) return;
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= len) break;
      if (c + 1 < len && K[c + 1] < K[c]) c++;
      if (K[c] >= k) break;
      K[i] = K[c]; V[i] = V[c]; i = c;
    }
    K[i] = k; V[i] = v;
  }

  // ---------------------------------------------------------------------------------------------------- reads (tests, debug)

  /** G in metres at world vertex (vx, vz) (quantised by the byte encoding). */
  shoreByte(vx: number, vz: number): number { return this.vertex[this.idx(vx, vz) * 4 + 1]; }
  waterByte(vx: number, vz: number): number { return this.vertex[this.idx(vx, vz) * 4]; }
  /** The flow bytes (B, A) at world vertex (vx, vz). */
  flowBytes(vx: number, vz: number): [number, number] { const o = this.idx(vx, vz) * 4; return [this.vertex[o + 2], this.vertex[o + 3]]; }
  /** The decoded flow at a vertex: unit direction (x, z) and speed 0..1; speed 0 is still. */
  flowAt(vx: number, vz: number): { x: number; z: number; speed: number } {
    const [b, a] = this.flowBytes(vx, vz);
    const ax = (b / 255 - 0.5) * 2, az = (a / 255 - 0.5) * 2;
    if (Math.abs(ax) < 1 / 255 && Math.abs(az) < 1 / 255) return { x: 0, z: 0, speed: 0 };
    const speed = Math.hypot(ax, az);
    return { x: ax / speed, z: az / speed, speed };
  }
  cellByte(cx: number, cz: number): number { return this.cells[this.idx(cx, cz)]; }
}

export function idOf(bx: number, by: number): number {
  return ((((bx & 0xff) << 24) | ((by & 0xff) << 16) | 0xffff) >>> 0);
}

/** Per-block summary: for each distinct water height (within 1 cm), the AABB and count of the water cells at that height. */
export function summarize(id: number, block: GfxTerrainBlock): WaterBlockSummary {
  const bx = blockXOf(id), by = blockYOf(id);
  const pos = block.geometry.positions;
  const heightAt = (col: number, row: number): number => pos[(col * (BV + 1) + row) * 3 + 1];
  const acc: { height: number; minX: number; maxX: number; minZ: number; maxZ: number; cells: number }[] = [];
  for (let col = 0; col < BV; col++) {
    for (let row = 0; row < BV; row++) {
      const ci = col * BV + row;
      if (!isWaterType(block.cellTerrainTypes[ci])) continue;
      const corners = [heightAt(col, row), heightAt(col + 1, row), heightAt(col + 1, row + 1), heightAt(col, row + 1)];
      let h = -Infinity;
      for (let k = 0; k < 4; k++) if (isWaterType(block.cellCornerTerrainTypes[ci * 4 + k])) h = Math.max(h, corners[k]);
      if (h === -Infinity) h = Math.max(...corners);
      let e = acc.find((a) => Math.abs(a.height - h) <= HEIGHT_MERGE_M);
      if (!e) { e = { height: h, minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity, cells: 0 }; acc.push(e); }
      const x0 = bx * BV * FIELD_SPACING_M + col * FIELD_SPACING_M, z0 = by * BV * FIELD_SPACING_M + row * FIELD_SPACING_M;
      e.minX = Math.min(e.minX, x0); e.maxX = Math.max(e.maxX, x0 + FIELD_SPACING_M);
      e.minZ = Math.min(e.minZ, z0); e.maxZ = Math.max(e.maxZ, z0 + FIELD_SPACING_M);
      e.cells++;
    }
  }
  acc.sort((a, b) => a.height - b.height);
  const heights: WaterHeightSummary[] = acc.map((e) => ({
    height: e.height,
    min: { x: e.minX, y: e.height, z: e.minZ },
    max: { x: e.maxX, y: e.height, z: e.maxZ },
    cells: e.cells,
  }));
  return { id, heights };
}

/** Shore cap in vertices, for tests that want the saturation point. */
export const SHORE_CAP_VERTS = FIELD_SHORE_CAP_M / FIELD_SPACING_M;
