/**
 * PERF.first-minute-warmup-phase — what the first_minute `warmup` frame phase
 * costs during play, measured without a browser: the REAL RendererWarmup
 * driving a REAL three.js WebGLRenderer on the stub GL context
 * (tests/_harness/stubGl.ts), with a scene shaped like a town arrival and
 * landblock objects streaming in a few per frame (LandblockObjectStreamer's
 * addToScene → RendererWarmup.noteAdded).
 *
 * Only JavaScript is measured (the stub GL does nothing): the scene walks,
 * program parameters and draw bookkeeping three.js runs on the main thread.
 * A weak laptop CPU runs this ~4-6x slower than an Apple M-series one.
 *
 *   npx tsx tools/bench-warmup-play.ts [--visible 4000] [--hidden 2000] [--added 30] [--frames 120] [--parallel 1]
 */
import * as THREE from 'three';
import { RendererWarmup } from '../packages/renderer/src/scene/RendererWarmup.js';
import { createStubRenderer } from '../tests/_harness/stubGl.js';

function arg(name: string, def: number): number {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? Number(process.argv[i + 1]) : def;
}

const VISIBLE = arg('visible', 4000);
const HIDDEN = arg('hidden', 2000);
const ADDED = arg('added', 30);
const FRAMES = arg('frames', 120);
const PARALLEL = arg('parallel', 1) !== 0;

const { renderer } = createStubRenderer(64, 64, { extensions: PARALLEL ? ['KHR_parallel_shader_compile'] : [] });
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(55, 16 / 9, 0.1, 2000);
camera.position.set(0, 10, 0);
camera.updateMatrixWorld(true);
const materials = Array.from({ length: 24 }, (_, i) => (i % 3 === 0 ? new THREE.MeshBasicMaterial() : new THREE.MeshLambertMaterial()));
const geometries = Array.from({ length: 64 }, () => new THREE.BoxGeometry());
let seq = 0;
function part(): THREE.Mesh {
  const m = new THREE.Mesh(geometries[seq % geometries.length], materials[seq % materials.length]);
  seq++;
  return m;
}
/** A building / static object: a group of `parts` meshes. */
function object(parts: number): THREE.Group {
  const g = new THREE.Group();
  for (let i = 0; i < parts; i++) g.add(part());
  g.position.set((seq * 7) % 400, 0, (seq * 13) % 400);
  return g;
}
for (let i = 0; i < VISIBLE / 5; i++) scene.add(object(4));
for (let i = 0; i < HIDDEN; i++) { const c = part(); c.visible = false; scene.add(c); }
for (let i = 0; i < 47; i++) scene.add(new THREE.PointLight(0xffffff, 1, 10));
scene.add(new THREE.DirectionalLight(), new THREE.AmbientLight());
scene.updateMatrixWorld(true);

const warm = new RendererWarmup(renderer, scene, camera, { isCovered: () => false, contentVersion: () => scene.children.length });
// Programs exist before the measured frames (programsAfterCover 0 in production).
renderer.compile(scene, camera);
warm.tick(0);

const times: number[] = [];
for (let f = 0; f < FRAMES; f++) {
  for (let i = 0; i < ADDED; i++) {
    const o = object(4);
    scene.add(o);
    warm.noteAdded(o);
  }
  const t0 = performance.now();
  warm.tick(16 * (f + 1));
  times.push(performance.now() - t0);
}
times.sort((a, b) => a - b);
const mean = times.reduce((a, b) => a + b, 0) / times.length;
console.log(JSON.stringify({
  visible: VISIBLE, hidden: HIDDEN, added: ADDED, frames: FRAMES, parallel: PARALLEL,
  sceneChildrenAtEnd: scene.children.length,
  warmupMsMean: +mean.toFixed(3), warmupMsP50: +times[times.length >> 1].toFixed(3), warmupMsMax: +times[times.length - 1].toFixed(3),
  stats: warm.stats,
}));
