/**
 * Enhanced water field textures (plan 3.2): the two toroidal DataTextures over a WaterField, and the budgeted drain that
 * keeps them in step with env.terrainBlocks().
 *
 * drain() diffs the env's loaded blocks against the field's own set (identity, so a rebuilt block is re-ingested), then
 * works through the added/removed blocks and the field's queued jobs (neighbour shore, the region-wide flow) until the
 * time budget is spent, always doing at least one unit so a slow clock cannot starve the queue. It marks the textures
 * `needsUpdate` after any drain that changed something. The flow job is the only region-wide work; WaterField bounds it
 * by running it as resumable slices (FLOW_POPS_PER_STEP pops / FLOW_EMIT_PER_STEP texels each), so it spends the same
 * per-frame budget and simply takes more frames when the water is large.
 *
 * When terrainLoadRadius() changes the size changes: both textures and the field are reallocated and every block is
 * re-ingested, and `generation` increments so a consumer that cached the texture objects knows to rebind them.
 */
import * as THREE from 'three';
import type { GfxTerrainBlock, GfxWorldEnv } from '../env.js';
import { FIELD_VERTEX_TEXEL_OFFSET, camVertex, fieldSize, type WaterBlockSummary } from './contract.js';
import { FIELD_DRAIN_BUDGET_MS } from './constants.js';
import { WaterField } from './field.js';

export interface WaterFieldTexturesOptions {
  /** Per-drain time budget in milliseconds. Default FIELD_DRAIN_BUDGET_MS. */
  readonly budgetMs?: number;
  /** Clock in milliseconds. Default performance.now(). */
  readonly now?: () => number;
}

export type WaterFieldEnv = Pick<GfxWorldEnv, 'terrainBlocks' | 'terrainLoadRadius'>;

export interface WaterFieldTextures {
  /** Per-vertex RGBA8, linear filtering, repeat wrapping (dwWaField). Replaced when the size changes: read it each frame. */
  readonly vertexTexture: THREE.DataTexture;
  /** Per-cell R8, nearest filtering, repeat wrapping (dwWaCells). */
  readonly cellTexture: THREE.DataTexture;
  /** Edge N of both textures, in texels. */
  readonly size: number;
  /** Increments each time the textures are reallocated. */
  readonly generation: number;
  /** Diff and drain within the budget. Returns the number of units of work done. */
  drain(): number;
  /** True when nothing is queued: every loaded block is ingested and every job has finished. */
  readonly idle: boolean;
  /** Block adds and removes still queued (not counting the field's own shore and flow jobs). */
  readonly queued: number;
  /** The per-block summaries of the blocks ingested so far (for the mirror). */
  summaries(): WaterBlockSummary[];
  /** dwWaFieldXf for a camera at world (x, z): (camVertex.x, camVertex.y, 1 / N, FIELD_VERTEX_TEXEL_OFFSET), in JS doubles. */
  fieldXf(cameraX: number, cameraZ: number): [number, number, number, number];
  /** The pure field behind the textures (tests, debug). */
  readonly field: WaterField;
  dispose(): void;
}

type Op = { readonly kind: 'add'; readonly id: number; readonly block: GfxTerrainBlock } | { readonly kind: 'remove'; readonly id: number };

function makeTextures(field: WaterField): { vertex: THREE.DataTexture; cell: THREE.DataTexture } {
  const n = field.n;
  const vertex = new THREE.DataTexture(field.vertex, n, n, THREE.RGBAFormat, THREE.UnsignedByteType);
  vertex.magFilter = THREE.LinearFilter; vertex.minFilter = THREE.LinearFilter;
  vertex.wrapS = THREE.RepeatWrapping; vertex.wrapT = THREE.RepeatWrapping;
  vertex.generateMipmaps = false; vertex.flipY = false; vertex.unpackAlignment = 1;
  vertex.needsUpdate = true;
  const cell = new THREE.DataTexture(field.cells, n, n, THREE.RedFormat, THREE.UnsignedByteType);
  cell.magFilter = THREE.NearestFilter; cell.minFilter = THREE.NearestFilter;
  cell.wrapS = THREE.RepeatWrapping; cell.wrapT = THREE.RepeatWrapping;
  cell.generateMipmaps = false; cell.flipY = false; cell.unpackAlignment = 1;
  cell.needsUpdate = true;
  return { vertex, cell };
}

export function createWaterFieldTextures(env: WaterFieldEnv, opts: WaterFieldTexturesOptions = {}): WaterFieldTextures {
  const budgetMs = opts.budgetMs ?? FIELD_DRAIN_BUDGET_MS;
  const now = opts.now ?? (() => performance.now());

  let n = fieldSize(env.terrainLoadRadius());
  let field = new WaterField(n);
  let tex = makeTextures(field);
  let generation = 0;
  /** The blocks as the queue will leave them: ops already queued are counted, so repeated diffs do not re-queue. */
  const known = new Map<number, GfxTerrainBlock>();
  const queue: Op[] = [];
  let queueHead = 0;

  const reallocate = (newN: number): void => {
    tex.vertex.dispose(); tex.cell.dispose();
    n = newN; field = new WaterField(n); tex = makeTextures(field); generation++;
    known.clear(); queue.length = 0; queueHead = 0;
  };

  const diff = (): void => {
    const size = fieldSize(env.terrainLoadRadius());
    if (size !== n) reallocate(size);
    const live = env.terrainBlocks();
    // Removes first, so a block that left frees its texels before a new block (possibly its torus alias) is written.
    // WaterField's per-texel owners keep either order correct; this order just avoids a reclaim pass per removal.
    for (const id of known.keys()) {
      if (!live.has(id)) { queue.push({ kind: 'remove', id }); known.delete(id); }
    }
    for (const [id, block] of live) {
      if (known.get(id) !== block) { queue.push({ kind: 'add', id, block }); known.set(id, block); }
    }
  };

  const unit = (): boolean => {
    if (queueHead < queue.length) {
      const op = queue[queueHead++];
      if (queueHead === queue.length) { queue.length = 0; queueHead = 0; }
      if (op.kind === 'add') field.addBlock(op.id, op.block); else field.removeBlock(op.id);
      return true;
    }
    return field.step();
  };

  return {
    get vertexTexture() { return tex.vertex; },
    get cellTexture() { return tex.cell; },
    get size() { return n; },
    get generation() { return generation; },
    get idle() { return queueHead >= queue.length && field.idle; },
    get queued() { return queue.length - queueHead; },
    get field() { return field; },
    drain(): number {
      diff();
      const t0 = now();
      let units = 0;
      while (unit()) {
        units++;
        if (now() - t0 >= budgetMs) break;
      }
      if (units > 0) { tex.vertex.needsUpdate = true; tex.cell.needsUpdate = true; }
      return units;
    },
    summaries: () => field.summaries(),
    fieldXf(cameraX: number, cameraZ: number): [number, number, number, number] {
      const [x, z] = camVertex(cameraX, cameraZ, n);
      return [x, z, 1 / n, FIELD_VERTEX_TEXEL_OFFSET];
    },
    dispose(): void { tex.vertex.dispose(); tex.cell.dispose(); },
  };
}
