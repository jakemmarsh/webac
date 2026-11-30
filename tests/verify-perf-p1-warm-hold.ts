/**
 * PERF.p1-warm-misses - the arrival tunnel waits for the cover warm on the
 * KHR_parallel_shader_compile path too (RendererWarmup.tunnelHold), capped by
 * the existing TELEPORT_ANIM_WARM_HOLD_MAX_TIME and never for a logoff.
 *
 * Real GPU, 4x CPU throttle (2026-11-30): in one login the scene's
 * compileAsync was still pending when the tunnel left CONTINUE, so the warm
 * was abandoned with sweepRenders 0 and the world's first draws compiled the
 * programs it had not reached. "Done" therefore means: the arrival's warm
 * compiled the scene AND ran its sweep, no catch-up / variant compile is
 * still linking and no faded variant is still queued - not merely "phase is
 * no longer compiling".
 *
 * PERF.p1-warm-cost: the hold was dropped (main.ts no longer wires
 * tunnelHold); the getter stays as a diagnostic, so these pin what it
 * reports - no longer a correct hold. The tick that declares done no longer
 * forces a whole-scene scan.
 *
 * These tests drive the REAL RendererWarmup through a fake renderer whose
 * compileAsync resolves when the test (or a fake clock) says, and the REAL
 * TeleportAnimation. (GameUI passing the hold, never for a logoff, is pinned
 * in verify-perf-firefox-cover-compile-stall.ts.)
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import {
  RendererWarmup, type WarmupRenderer, WARM_HEADINGS, QUIET_MS, MAX_WAIT_MS, PARALLEL_COMPILE_EXT,
} from '../packages/renderer/src/scene/RendererWarmup.js';
import {
  TeleportAnimation, TeleportAnimState, TELEPORT_ANIM_WARM_HOLD_MAX_TIME, TELEPORT_ANIM_MAX_CONTINUE_TIME,
  TELEPORT_ANIM_MIN_CONTINUE_TIME, TELEPORT_ANIM_FPS, TELEPORT_ANIM_FRAMES,
} from '../packages/renderer/src/effects/PortalSpaceModel.js';

/** A WebGLRenderer stand-in: compileAsync settles when resolveCompiles (or the clock) says. */
class FakeRenderer implements WarmupRenderer {
  pending: Array<{ at: number; resolve: () => void }> = [];
  compileDelayMs = Infinity;
  now = 0;
  lost = false;
  renders = 0;
  exts: Set<string>;
  readonly extensions = { has: (n: string) => this.exts.has(n) };
  readonly info = { programs: [] as Array<{ getUniforms(): unknown }> };
  private target: THREE.WebGLRenderTarget | null = null;
  private scissorTest = false;
  private readonly scissor = new THREE.Vector4();
  constructor(parallel = true) { this.exts = new Set(parallel ? [PARALLEL_COMPILE_EXT] : []); }
  compile(): unknown { return new Set(); }
  /** Main-thread ms each call costs on the harness clock (the warm sizes its batches by it). */
  compileCostMs = 0;
  textureCostMs = 0;
  clock = { ms: 0 };
  compileAsync(scene: THREE.Object3D): Promise<unknown> {
    this.clock.ms += this.compileCostMs;
    return new Promise(res => this.pending.push({ at: this.now + this.compileDelayMs, resolve: () => res(scene) }));
  }
  initTexture(): void { this.clock.ms += this.textureCostMs; }
  render(): void { this.renders++; }
  getRenderTarget() { return this.target; }
  setRenderTarget(t: THREE.WebGLRenderTarget | null) { this.target = t; }
  getScissor(v: THREE.Vector4) { return v.copy(this.scissor); }
  setScissor(x: number, y: number, w: number, h: number) { this.scissor.set(x, y, w, h); }
  getScissorTest() { return this.scissorTest; }
  setScissorTest(b: boolean) { this.scissorTest = b; }
  getContext() { return { isContextLost: () => this.lost }; }
  /** Settle every compile due by `now` (all of them by default). */
  resolveCompiles(now = Infinity) {
    const due = this.pending.filter(p => p.at <= now);
    this.pending = this.pending.filter(p => p.at > now);
    for (const p of due) p.resolve();
  }
}

const settle = () => new Promise(res => setImmediate(res));

function harness(opts: { parallel?: boolean; creatures?: number } = {}) {
  const r = new FakeRenderer(opts.parallel ?? true);
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial()));
  // Server objects (PHYSICS_STATE_KEY on the root), each with its own surface and program: one faded variant each.
  for (let i = 0; i < (opts.creatures ?? 0); i++) {
    const root = new THREE.Group();
    root.userData.acPhysicsState = 0;
    const mat = new THREE.MeshLambertMaterial({ color: i + 1 });
    mat.defines = { [`HOLD_CREATURE_${i}`]: '' };
    root.add(new THREE.Mesh(new THREE.BoxGeometry(), mat));
    scene.add(root);
  }
  const camera = new THREE.PerspectiveCamera();
  const env = { covered: false, version: 1 };
  const warm = new RendererWarmup(r, scene, camera, {
    isCovered: () => env.covered, contentVersion: () => env.version, clock: () => r.clock.ms,
    variantFor: (o, m) => {
      for (let q: THREE.Object3D | null = o; q; q = q.parent) if (q.userData.acPhysicsState !== undefined) return new THREE.MeshLambertMaterial({ color: (m as THREE.MeshLambertMaterial).color, transparent: true });
      return null;
    },
  });
  return { r, scene, warm, env };
}

/** Covered frames from `t` (each settling compiles due by then) until the arrival's sweep has run; returns the time. */
async function untilSwept(h: ReturnType<typeof harness>, t: number): Promise<number> {
  const sweeps0 = h.warm.stats.sweepRenders;
  for (let i = 0; i < 400 && h.warm.stats.sweepRenders < sweeps0 + WARM_HEADINGS + 1; i++) {
    h.r.clock.ms = t += 16;
    h.r.now = t;
    h.r.resolveCompiles(t);
    await settle();
    h.warm.tick(t);
  }
  expect(h.warm.stats.sweepRenders).toBe(sweeps0 + WARM_HEADINGS + 1);
  return t;
}

/** Covered ticks from `t` until the warm has started its compile; returns the time reached. */
function untilCompiling(h: ReturnType<typeof harness>, t: number): number {
  h.env.covered = true;
  for (let i = 0; i < 200 && h.warm.phaseName !== 'compiling'; i++) h.warm.tick((t += 16));
  expect(h.warm.phaseName).toBe('compiling');
  return t;
}

describe('PERF.p1-warm-misses RendererWarmup.tunnelHold - the truth table (KHR path)', () => {
  it('nothing asked for a warm: no hold, covered or not', () => {
    const h = harness();
    expect(h.warm.tunnelHold).toBe(false);
    h.env.covered = true;
    for (let t = 0; t < 2000; t += 16) { h.warm.tick(t); expect(h.warm.tunnelHold).toBe(false); }
  });

  it('an arrival holds from requestWarm, through the wait for quiet, the compile and every sweep pass, and not one frame after', async () => {
    const h = harness();
    h.warm.requestWarm();
    expect(h.warm.tunnelHold).toBe(false); // not covered yet
    h.env.covered = true;
    expect(h.warm.tunnelHold).toBe(true); // waiting for QUIET_MS / MAX_WAIT_MS
    let t = untilCompiling(h, 0);
    expect(h.warm.tunnelHold).toBe(true);
    h.warm.tick((t += 16));
    expect(h.warm.tunnelHold).toBe(true); // compile pending: phase compiling
    h.r.resolveCompiles();
    await settle();
    expect(h.warm.phaseName).toBe('sweeping');
    // Compile done but no pass drawn: still held (not merely "phase != compiling").
    expect(h.warm.tunnelHold).toBe(true);
    for (let i = 0; i < WARM_HEADINGS; i++) {
      h.warm.tick((t += 16));
      expect(h.warm.tunnelHold).toBe(true);
    }
    h.warm.tick((t += 16)); // the look-down pass: the sweep is complete
    expect(h.r.renders).toBe(WARM_HEADINGS + 1);
    expect(h.warm.tunnelHold).toBe(false);
    // Content streaming in on the very next frame (a catch-up compile, still linking) does not re-arm it...
    const catchUps = h.warm.stats.catchUpCompiles;
    { const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial({ color: 0x654321 })); h.scene.add(m); h.warm.noteAdded(m); } // a streamed landblock object
    h.env.version++;
    h.warm.tick((t += 16));
    expect(h.warm.stats.catchUpCompiles).toBe(catchUps + 1);
    expect(h.r.pending.length).toBeGreaterThan(0);
    expect(h.warm.tunnelHold).toBe(false);
    // ...nor does the re-warm that streaming starts under the same cover.
    h.env.version++;
    for (let i = 0; i < 40; i++) { h.warm.tick((t += 16)); expect(h.warm.tunnelHold).toBe(false); }
    expect(h.warm.stats.coverWarms).toBe(2);
  });

  it('a catch-up compile still linking after the sweep holds until it settles', async () => {
    const h = harness();
    h.warm.requestWarm();
    let t = untilCompiling(h, 0);
    // Content arrives while the scene compile is pending: the catch-up compileAsyncs it.
    { const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial({ color: 0x123456 })); h.scene.add(m); h.warm.noteAdded(m); } // a streamed landblock object
    h.env.version++;
    h.warm.tick((t += 16));
    expect(h.warm.stats.catchUpCompiles).toBe(1);
    expect(h.r.pending.length).toBe(2);
    h.r.pending.shift()!.resolve(); // the scene compile only
    await settle();
    for (let i = 0; i < WARM_HEADINGS + 1; i++) h.warm.tick((t += 16));
    expect(h.warm.stats.sweepRenders).toBe(WARM_HEADINGS + 1);
    expect(h.warm.tunnelHold).toBe(true);
    // While it links, ticks do not force whole-scene scans.
    const scans = h.warm.stats.catchUpScans;
    for (let i = 0; i < 3; i++) h.warm.tick((t += 16));
    expect(h.warm.stats.catchUpScans).toBe(scans);
    h.r.resolveCompiles();
    await settle();
    expect(h.warm.tunnelHold).toBe(true); // done is declared by the next tick
    h.warm.tick((t += 16));
    expect(h.warm.tunnelHold).toBe(false);
    // Done stays done: the next frame's catch-up of newer content does not re-arm it.
    { const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial({ color: 0x0abcde })); h.scene.add(m); h.warm.noteAdded(m); } // a streamed landblock object
    h.env.version++;
    h.warm.tick((t += 16));
    expect(h.r.pending.length).toBe(1);
    expect(h.warm.tunnelHold).toBe(false);
  });

  it('the cover dropping clears it; the next cover holds only after another requestWarm', () => {
    const h = harness();
    h.warm.requestWarm();
    let t = untilCompiling(h, 0);
    h.env.covered = false;
    h.warm.tick((t += 16));
    expect(h.warm.tunnelHold).toBe(false);
    h.env.covered = true;
    h.warm.tick((t += 16));
    expect(h.warm.tunnelHold).toBe(false);
    h.warm.requestWarm();
    expect(h.warm.tunnelHold).toBe(true);
  });

  it('a lost context never holds (its compiles may never settle)', () => {
    const h = harness();
    h.warm.requestWarm();
    untilCompiling(h, 0);
    expect(h.warm.tunnelHold).toBe(true);
    h.r.lost = true;
    expect(h.warm.tunnelHold).toBe(false);
  });

  it('streaming that never goes quiet: the warm starts by MAX_WAIT_MS and the hold ends after its sweep, while versions keep moving', async () => {
    const h = harness();
    h.warm.requestWarm();
    h.env.covered = true;
    let t = 0;
    const tick = () => { h.env.version++; h.warm.tick((t += 16)); };
    for (let i = 0; i < 200 && h.warm.phaseName !== 'compiling'; i++) tick();
    expect(t).toBeLessThanOrEqual(MAX_WAIT_MS + 32);
    h.r.resolveCompiles();
    await settle();
    for (let i = 0; i < WARM_HEADINGS + 1; i++) tick();
    expect(h.warm.tunnelHold).toBe(false);
    for (let i = 0; i < 100; i++) { tick(); expect(h.warm.tunnelHold).toBe(false); }
  });

  it('without KHR_parallel_shader_compile it is exactly the sliced warm\'s `slicing`', async () => {
    const h = harness({ parallel: false });
    h.warm.requestWarm();
    h.env.covered = true;
    let t = 0;
    for (let i = 0; i < 50; i++) {
      h.warm.tick((t += 16));
      expect(h.warm.tunnelHold).toBe(h.warm.slicing);
      await settle();
    }
  });

  it('a renderer whose getContext throws, or has none, is not taken for a lost context', () => {
    for (const getContext of [() => { throw new Error('no context'); }, undefined]) {
      const h = harness();
      (h.r as { getContext?: unknown }).getContext = getContext;
      h.warm.requestWarm();
      untilCompiling(h, 0);
      expect(h.warm.tunnelHold).toBe(true);
    }
  });

  it('a hidden tab never holds (compileAsync polls are clamped there); shown again mid-hold, it holds until done', async () => {
    const g = globalThis as { document?: unknown };
    const had = 'document' in g, saved = g.document;
    const doc = { visibilityState: 'hidden' };
    g.document = doc;
    try {
      const h = harness();
      h.r.compileDelayMs = 0;
      h.warm.requestWarm();
      let t = untilCompiling(h, 0);
      expect(h.warm.tunnelHold).toBe(false);
      doc.visibilityState = 'visible';
      expect(h.warm.tunnelHold).toBe(true);
      t = await untilSwept(h, t);
      expect(h.warm.tunnelHold).toBe(false);
    } finally {
      if (had) g.document = saved; else delete g.document;
    }
  });

  it('a second requestWarm after the hold ended holds again until a warm started after it has swept', async () => {
    const h = harness();
    h.r.compileDelayMs = 0;
    h.warm.requestWarm();
    let t = untilCompiling(h, 0);
    t = await untilSwept(h, t);
    expect(h.warm.tunnelHold).toBe(false);
    h.warm.requestWarm(); // a teleport under the same cover
    expect(h.warm.tunnelHold).toBe(true);
    h.warm.tick((t += 16));
    expect(h.warm.tunnelHold).toBe(true);
    t = await untilSwept(h, t);
    expect(h.warm.stats.coverWarms).toBe(2);
    expect(h.warm.tunnelHold).toBe(false);
  });

  it('an earlier warm\'s sweep finishing after the arrival asked does not count for the arrival', async () => {
    const h = harness();
    h.r.compileDelayMs = 0;
    let t = untilCompiling(h, 0); // the login gate's warm, before any arrival
    h.r.resolveCompiles();
    await settle();
    h.warm.tick((t += 16)); // its first sweep pass
    h.warm.requestWarm(); // the arrival, mid-sweep
    for (let i = 0; i < WARM_HEADINGS; i++) h.warm.tick((t += 16)); // the gate warm's sweep completes
    expect(h.warm.stats.sweepRenders).toBe(WARM_HEADINGS + 1);
    expect(h.warm.stats.coverWarms).toBe(1);
    expect(h.warm.tunnelHold).toBe(true);
    t = await untilSwept(h, t);
    expect(h.warm.stats.coverWarms).toBe(2);
    expect(h.warm.tunnelHold).toBe(false);
  });

  it('a faded-variant backlog still queued after the sweep keeps the hold (the player\'s fade was a visible miss)', async () => {
    const h = harness({ creatures: 40 });
    h.r.compileDelayMs = 0;
    h.r.compileCostMs = 100; // a slow machine: one variant a batch
    h.warm.requestWarm();
    let t = untilCompiling(h, 0);
    t = await untilSwept(h, t);
    h.r.resolveCompiles(); // every batch so far has linked: only the queue is left
    await settle();
    h.r.clock.ms = t += 16;
    h.warm.tick(t); // the tick that would declare done (its latch runs before this frame's batch)
    expect(h.warm.stats.variantsCompiled).toBeLessThan(40);
    expect(h.warm.tunnelHold).toBe(true);
    for (let i = 0; i < 80 && h.warm.stats.variantsCompiled < 40; i++) {
      h.r.clock.ms = t += 16; h.r.resolveCompiles(); await settle(); h.warm.tick(t);
    }
    h.r.resolveCompiles();
    await settle();
    h.warm.tick((t += 16)); // done is declared by a tick
    expect(h.warm.stats.variantsCompiled).toBe(40);
    expect(h.warm.tunnelHold).toBe(false);
  });

  it('a deep catch-up texture backlog at slow (250 ms) frames does not extend the hold past the sweep', async () => {
    const h = harness();
    h.r.compileDelayMs = 0;
    h.r.textureCostMs = 100; // one upload a frame
    h.warm.requestWarm();
    let t = untilCompiling(h, 0);
    const block = new THREE.Group();
    for (let i = 0; i < 300; i++) {
      const tx = new THREE.DataTexture(new Uint8Array(4), 1, 1);
      block.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial({ map: tx })));
    }
    h.scene.add(block);
    h.warm.noteAdded(block);
    let uploads = 0;
    const init = h.r.initTexture.bind(h.r);
    h.r.initTexture = () => { uploads++; init(); };
    for (let i = 0; i < 40 && h.warm.stats.sweepRenders < WARM_HEADINGS + 1; i++) {
      h.r.clock.ms = t += 250;
      h.r.now = t;
      h.r.resolveCompiles(t);
      await settle();
      h.warm.tick(t);
    }
    expect(h.warm.stats.sweepRenders).toBe(WARM_HEADINGS + 1);
    h.r.resolveCompiles();
    await settle();
    h.r.clock.ms = t += 250;
    h.warm.tick(t);
    expect(uploads).toBeLessThan(300); // most of the backlog is still queued...
    expect(h.warm.tunnelHold).toBe(false); // ...and the hold has ended with the sweep
  });

  it('the tick that declares done forces no whole-scene scan: a child added below a scene child just before waits for the next scheduled scan (PERF.p1-warm-cost)', async () => {
    const h = harness();
    h.warm.requestWarm();
    let t = untilCompiling(h, 0);
    h.r.resolveCompiles();
    await settle();
    for (let i = 0; i < WARM_HEADINGS; i++) h.warm.tick((t += 16));
    const compiles = h.warm.stats.catchUpCompiles, scans = h.warm.stats.catchUpScans;
    // A held item hung on an existing object's part (not a direct scene child: no 'childadded' on the scene),
    // well inside QUIET_MS of the last whole-scene scan.
    const holder = new THREE.Group();
    h.scene.children[0].add(holder);
    holder.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial({ color: 0xabcdef })));
    h.warm.tick((t += 16)); // the look-down pass: the sweep is complete
    expect(h.warm.stats.sweepRenders).toBe(WARM_HEADINGS + 1);
    expect(h.warm.tunnelHold).toBe(false);
    expect(h.warm.stats.catchUpScans).toBe(scans);
    expect(h.warm.stats.catchUpCompiles).toBe(compiles);
    // The next scheduled scan (QUIET_MS after the warm's traversal) still compiles it under the cover.
    for (let i = 0; i < 40 && h.warm.stats.catchUpCompiles === compiles; i++) h.warm.tick((t += 16));
    expect(h.warm.stats.catchUpScans).toBe(scans + 1);
    expect(h.warm.stats.catchUpCompiles).toBe(compiles + 1);
  });
});

describe('PERF.p1-warm-misses - the hold is capped by the existing TELEPORT_ANIM_WARM_HOLD_MAX_TIME', () => {
  it('golden: the cap is 30 s, the same constant the sliced hold obeys; retail\'s exits are 2 s / 5 s', () => {
    expect(TELEPORT_ANIM_WARM_HOLD_MAX_TIME).toBe(30);
    expect(TELEPORT_ANIM_MIN_CONTINUE_TIME).toBe(2);
    expect(TELEPORT_ANIM_MAX_CONTINUE_TIME).toBe(5);
  });

  it('a warm whose compile never settles holds CONTINUE until exactly the cap, then the tunnel leaves', () => {
    const h = harness();
    const anim = new TeleportAnimation(() => 0.5);
    anim.begin(TeleportAnimState.Tunnel, 0);
    h.warm.requestWarm();
    h.env.covered = true;
    anim.end(1);
    let leftAt = -1;
    for (let ms = 1000; ms <= 40_000 && leftAt < 0; ms += 50) {
      h.warm.tick(ms);
      const now = ms / 1000;
      anim.update(now, Math.floor(now * TELEPORT_ANIM_FPS) % TELEPORT_ANIM_FRAMES, h.warm.tunnelHold);
      if (anim.state !== TeleportAnimState.TunnelContinue) leftAt = now;
    }
    expect(h.warm.tunnelHold).toBe(true); // still waiting: only the cap released it
    expect(leftAt - 1).toBeCloseTo(TELEPORT_ANIM_WARM_HOLD_MAX_TIME, 5);
  });
});

/**
 * Run 1 of the 4x baseline on the model, with its measured timings
 * (login-hitch-...17-34-42-249Z-p1-base-4x.json): state 4 began at 13665 ms
 * and lasted 3.65 s, the one cover warm started 2.8 s into it (the frame at
 * 16472, warm=compiling), and its scene compile was still pending 1.58 s
 * later in state 5; run 2's compile took ~1.4 s. The long rAF frames
 * explain the late start: state 4's first frame took 1950 ms (ending 15615),
 * the next 867 ms (the warm's compile frame). Here the startGame frame
 * (EndTeleportAnimation + requestWarm) costs 1950 ms, and landblocks stream
 * every later frame (never QUIET_MS quiet), so the warm starts MAX_WAIT_MS
 * after its first covered tick. The real TeleportAnimation
 * decides when the cover lifts. Without the hold CONTINUE leaves at retail's
 * window and the warm is abandoned before its sweep; with it the cover stays
 * until the sweep has run.
 */
describe('PERF.p1-warm-misses - a login on a slow CPU: the cover stays until the warm has swept', () => {
  const FRAME_MS = 250;
  const COMPILE_MS = 1400;
  const END_AT_MS = 5 * FRAME_MS;
  /** Run 1's first state-4 frame (startGame's own work) was 1950 ms; 2000 keeps the frames on the tunnel's 40 fps grid. */
  const STARTGAME_FRAME_MS = 2000;

  async function simulate(hold: boolean) {
    const h = harness();
    h.r.compileDelayMs = COMPILE_MS;
    const anim = new TeleportAnimation(() => 0.5);
    const S = TeleportAnimState;
    const covered = () => anim.state === S.TunnelFadeIn || anim.state === S.Tunnel || anim.state === S.TunnelContinue || anim.state === S.TunnelFadeOut;
    const warm = new RendererWarmup(h.r, h.scene, new THREE.PerspectiveCamera(), {
      isCovered: covered, contentVersion: () => h.env.version,
    });
    let sweepsWhenLeft = -1, leftAt = -1, t = 0;
    for (let i = 0; i < 400 && (t < END_AT_MS || anim.state !== S.Off); i++) {
      t += FRAME_MS;
      h.r.now = t;
      h.r.resolveCompiles(t);
      await settle();
      if (t === END_AT_MS) {
        // startGame's own tunnel (show + end back to back: CONTINUE) and the arrival's requestWarm,
        // in one long frame. Run 1 had one cover warm in all: no earlier gate warm.
        anim.begin(S.Tunnel, t / 1000);
        anim.end(t / 1000);
        warm.requestWarm();
        t += STARTGAME_FRAME_MS;
        h.r.now = t;
      }
      h.env.version++; // streaming
      warm.tick(t);
      const now = t / 1000;
      anim.update(now, Math.floor(now * TELEPORT_ANIM_FPS) % TELEPORT_ANIM_FRAMES, hold && warm.tunnelHold);
      if (leftAt < 0 && t > END_AT_MS && anim.state !== S.TunnelContinue) { leftAt = t; sweepsWhenLeft = warm.stats.sweepRenders; }
    }
    return { warm, leftAt, sweepsWhenLeft, endAt: END_AT_MS };
  }

  it('without the hold the tunnel leaves CONTINUE with the warm unswept (run 1: sweepRenders 0)', async () => {
    const { sweepsWhenLeft, warm } = await simulate(false);
    expect(sweepsWhenLeft).toBe(0);
    expect(warm.stats.sweepRenders).toBeLessThan(WARM_HEADINGS + 1); // abandoned when the cover dropped, sweep unfinished
  });

  it('with the hold it leaves only after the whole sweep, within retail\'s 5 s window plus the warm\'s own time, far under the cap', async () => {
    const { sweepsWhenLeft, leftAt, endAt } = await simulate(true);
    expect(sweepsWhenLeft).toBe(WARM_HEADINGS + 1);
    const continueS = (leftAt - endAt) / 1000;
    expect(continueS).toBeGreaterThan(TELEPORT_ANIM_MIN_CONTINUE_TIME);
    // The late request + MAX_WAIT_MS to start + the compile + one sweep pass a frame + a frame to release.
    expect(leftAt - endAt).toBeLessThanOrEqual(STARTGAME_FRAME_MS + MAX_WAIT_MS + COMPILE_MS + (WARM_HEADINGS + 4) * FRAME_MS);
    expect(continueS).toBeLessThan(TELEPORT_ANIM_WARM_HOLD_MAX_TIME);
    expect(QUIET_MS).toBeGreaterThanOrEqual(FRAME_MS); // every frame streams: the warm only starts by MAX_WAIT_MS
  });
});
