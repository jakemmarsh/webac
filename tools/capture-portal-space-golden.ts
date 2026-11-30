/**
 * Print tests/fixtures/portal-space-tunnel-golden.json: golden values from the
 * portal-space code BEFORE the PortalAnimClock / tunnelViewAt extraction, for
 * tests/verify-portal-space-tunnel-view.ts and verify-portal-space-anim-clock.ts.
 *
 * Run it only against origin/main acb8a78 (it refuses the refactored code),
 * from a throwaway copy, never this checkout:
 *
 *   git archive acb8a78 | tar -x -C /tmp/acb8a78
 *   cp tools/capture-portal-space-golden.ts /tmp/acb8a78/tools/
 *   ln -s "$PWD/node_modules" /tmp/acb8a78/node_modules
 *   (cd /tmp/acb8a78 && npx tsx tools/capture-portal-space-golden.ts) > tests/fixtures/portal-space-tunnel-golden.json
 *
 * THREE's WebGLRenderer is swapped for a recorder through a module resolve
 * hook (node has no WebGL). Deterministic: two runs print identical bytes.
 */
import { register } from 'node:module';
import type { TeleportAnimState } from '../packages/renderer/src/effects/PortalSpaceModel.ts';

type Any = Record<string, unknown>;
type BeginState = TeleportAnimState.Tunnel | TeleportAnimState.WorldFadeOut;
const log: unknown[][] = [];
(globalThis as unknown as { __portalGoldenLog: unknown[][] }).__portalGoldenLog = log;

const threeUrl = import.meta.resolve('three');
const stub = `import * as T from ${JSON.stringify(threeUrl)};
export * from ${JSON.stringify(threeUrl)};
const log = globalThis.__portalGoldenLog;
export class WebGLRenderer {
  constructor(p) { log.push(['ctor', p]); this.domElement = { style: {}, dataset: {} }; }
  setSize(...a) { log.push(['setSize', ...a]); }
  setPixelRatio(...a) { log.push(['setPixelRatio', ...a]); }
  setClearColor(...a) { log.push(['setClearColor', ...a]); }
  render() { log.push(['render']); }
  dispose() { log.push(['dispose']); }
  forceContextLoss() { log.push(['forceContextLoss']); }
}
void T;`;
const stubUrl = 'data:text/javascript,' + encodeURIComponent(stub);
const hook = `export async function resolve(specifier, context, next) {
  if (specifier === 'three' && !(context.parentURL ?? '').startsWith('data:')) return { url: ${JSON.stringify(stubUrl)}, shortCircuit: true };
  return next(specifier, context);
}`;
register('data:text/javascript,' + encodeURIComponent(hook));

const model = await import('../packages/renderer/src/effects/PortalSpaceModel.ts');
const rendererModule = await import('../packages/renderer/src/effects/PortalSpaceRenderer.ts');
// Refuse the refactored code (checked through a plain key list so the type of `model` is not narrowed).
const exportsOf = (m: object): string[] => Object.keys(m);
if (exportsOf(model).includes('tunnelViewAt') || exportsOf(rendererModule).includes('PortalAnimClock')) {
  throw new Error('refactored code: run this against a copy of acb8a78 (see the header)');
}
const { TeleportAnimation, TeleportAnimState: S, TELEPORT_ANIM_FADE_TIME: FADE, TELEPORT_ANIM_MIN_CONTINUE_TIME: MIN_CONT,
  TELEPORT_ANIM_MAX_CONTINUE_TIME: MAX_CONT, TELEPORT_ANIM_WARM_HOLD_MAX_TIME: WARM_MAX, TELEPORT_ANIM_FRAMES, TELEPORT_ANIM_FPS } = model;
const { PortalSpaceRenderer } = rendererModule;

/** GameUI.pinPortalSpace's mulberry32: 32-bit draws. */
function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/** Full-precision draws: two 32-bit draws per value, so roll angles use the whole mantissa. */
function fullPrecision(seed: number): () => number {
  const a = mulberry(seed);
  return () => a() + a() / 2 ** 32;
}

const FIELDS = ['state', 'transitionStart', 'gameVDist', 'rotStart', 'rotDuration', 'rotStartAngle', 'rotEndAngle'] as const;
const TUNNEL: number[] = [S.TunnelFadeIn, S.Tunnel, S.TunnelContinue, S.TunnelFadeOut];
type Anim = InstanceType<typeof TeleportAnimation> & Any;

function recorder(anim: Anim, steps: unknown[], t0: number) {
  const snap = (): number[] => FIELDS.map((f) => anim[f] as number);
  return {
    begin(state: BeginState, t: number): void { anim.begin(state, t); steps.push({ op: 'begin', arg: state, t, after: snap() }); },
    end(t: number): void { anim.end(t); steps.push({ op: 'end', t, after: snap() }); },
    tick(t: number, animFrame: number, hold: boolean): ReturnType<Anim['update']> {
      const before = snap();
      const out = anim.update(t, animFrame, hold);
      const after = snap();
      const probes: unknown[] = [];
      for (const dt of [0.003, 0.071, 0.29]) {
        const tp = t + dt;
        // The ORIGINAL update() on a copy of the state after this tick (its own draws do not touch the sequence).
        const clone = Object.assign(Object.create(Object.getPrototypeOf(anim)), anim, { rand: () => 0.5 }) as Anim;
        const pf = Math.floor((tp - t0) * 40) % 120;
        const po = clone.update(tp, pf, hold);
        probes.push([tp, pf, po.state, po.rollDeg, po.viewDistanceRatio, po.finished, po.postNotice]);
      }
      steps.push({ op: 'tick', t, animFrame, hold, before, out: { ...out }, after, probes });
      return out;
    },
  };
}

/** Adaptive teleports: ticks on, just before and between roll-segment boundaries. */
interface Adaptive { name: string; seed: number; rng: (seed: number) => () => number; begin: BeginState; endAt: 'reachTunnel' | number; hold: (contElapsed: number) => boolean; slowAfterContinue: boolean }
function adaptive(k: Adaptive): unknown {
  const anim = new TeleportAnimation(k.rng(k.seed)) as Anim;
  const t0 = 100;
  const steps: unknown[] = [];
  const r = recorder(anim, steps, t0);
  r.begin(k.begin, t0);
  let t = t0;
  let ended = false;
  let contAt = -1;
  for (let i = 0; i < 400; i++) {
    const bound = (anim['rotDuration'] as number) + (anim['rotStart'] as number);
    const p = i % 5;
    if (contAt >= 0 && k.slowAfterContinue) t = t + 1.3;
    else if (p === 1 && TUNNEL.includes(anim.state) && bound > t) t = bound;
    else if (p === 3 && TUNNEL.includes(anim.state) && bound - 0.001 > t) t = bound - 0.001;
    else if (p === 4) t = t + 0.4;
    else t = t + 0.137;
    if (!ended) {
      const due = k.endAt === 'reachTunnel' ? anim.state === S.Tunnel : t - t0 >= k.endAt;
      if (due) { r.end(t); ended = true; contAt = t; }
    }
    const animFrame = Math.floor((t - t0) * 40) % 120;
    const hold = contAt >= 0 ? k.hold(t - contAt) : false;
    if (r.tick(t, animFrame, hold).finished) break;
  }
  return { name: k.name, seed: k.seed, rng: k.rng.name, steps };
}

/**
 * Scripted teleports with ticks EXACTLY on each state-boundary elapsed time
 * (the model's own constants), one 1/64 s before and one after. Every time
 * is dyadic, so `now - transitionStart` equals the constant exactly
 * (asserted here). The CONTINUE release window opens for animFrame in
 * 69..75 and its strict edges are frames 76 (1.1 s left) and 68 (1.3 s).
 */
type Op = ['begin', BeginState, number] | ['end', number] | ['tick', number, number, boolean] | ['on', number, number, boolean, number];
function scripted(name: string, seed: number, ops: Op[]): unknown {
  const anim = new TeleportAnimation(fullPrecision(seed)) as Anim;
  const steps: unknown[] = [];
  const r = recorder(anim, steps, 100);
  for (const op of ops) {
    if (op[0] === 'begin') r.begin(op[1], op[2]);
    else if (op[0] === 'end') r.end(op[1]);
    else if (op[0] === 'tick') r.tick(op[1], op[2], op[3]);
    else {
      const [, t, frame, hold, elapsed] = op;
      if (t - (anim['transitionStart'] as number) !== elapsed) throw new Error(`${name}: ${t} is not exactly ${elapsed} after ${String(anim['transitionStart'])}`);
      r.tick(t, frame, hold);
    }
  }
  const last = steps[steps.length - 1] as { out?: { finished: boolean } };
  if (!last.out?.finished) throw new Error(`${name} did not finish`);
  return { name, seed, rng: fullPrecision.name, steps };
}
const E = 1 / 64;
const OPEN = 72; // inside the release window
const CLOSED = 0; // 3 s left: outside it
if (!(TELEPORT_ANIM_FRAMES - 76 === (FADE + 0.1) * TELEPORT_ANIM_FPS && (TELEPORT_ANIM_FRAMES - 68) / TELEPORT_ANIM_FPS === FADE + 0.3)) {
  throw new Error('release-window edge frames moved');
}
/** around(boundary): a tick just before, exactly on (asserted), and just after. */
function around(at: number, elapsed: number, frame: number, hold: boolean): Op[] {
  return [['tick', at - E, frame, hold], ['on', at, frame, hold, elapsed], ['tick', at + E, frame, hold]];
}
/** The last boundary (WorldFadeIn -> Off): nothing ticks after the finish. */
function aroundEnd(at: number, elapsed: number, frame: number, hold: boolean): Op[] {
  return [['tick', at - E, frame, hold], ['on', at, frame, hold, elapsed]];
}

const seqs: unknown[] = [];
const fixed: Adaptive[] = [
  { name: 'server-teleport-seed1', seed: 1, rng: mulberry, begin: 3, endAt: 3.3, hold: () => false, slowAfterContinue: false },
  { name: 'server-teleport-seed7', seed: 7, rng: mulberry, begin: 3, endAt: 2.15, hold: () => false, slowAfterContinue: false },
  { name: 'logoff-seed1', seed: 1, rng: mulberry, begin: 1, endAt: 'reachTunnel', hold: () => false, slowAfterContinue: false },
  { name: 'logoff-seed12648430', seed: 0xc0ffee, rng: mulberry, begin: 1, endAt: 'reachTunnel', hold: () => false, slowAfterContinue: false },
  { name: 'warm-hold-drops-seed3', seed: 3, rng: mulberry, begin: 3, endAt: 2.0, hold: (e) => e < 7.2, slowAfterContinue: true },
  { name: 'warm-hold-max-seed3', seed: 3, rng: mulberry, begin: 3, endAt: 1.5, hold: () => true, slowAfterContinue: true },
  { name: 'fullprec-server-teleport-seed11', seed: 11, rng: fullPrecision, begin: 3, endAt: 3.3, hold: () => false, slowAfterContinue: false },
  { name: 'fullprec-server-teleport-seed12', seed: 12, rng: fullPrecision, begin: 3, endAt: 2.6, hold: () => false, slowAfterContinue: false },
  { name: 'fullprec-logoff-seed13', seed: 13, rng: fullPrecision, begin: 1, endAt: 'reachTunnel', hold: () => false, slowAfterContinue: false },
  { name: 'fullprec-warm-hold-drops-seed14', seed: 14, rng: fullPrecision, begin: 3, endAt: 2.0, hold: (e) => e < 6.1, slowAfterContinue: true },
];
for (const k of fixed) seqs.push(adaptive(k));

// Logoff: every fade exit, and the CONTINUE minimum (window open) on the boundary.
{
  const ts1 = 100 + FADE, ts2 = ts1 + FADE, endAt = ts2 + 0.5, rel = endAt + MIN_CONT, ts5 = rel + FADE, ts6 = ts5 + FADE;
  seqs.push(scripted('boundary-logoff-fades-min-continue', 21, [
    ['begin', S.WorldFadeOut, 100], ['tick', 100, 0, false], ['tick', 100.5, 0, false],
    ...around(ts1, FADE, 0, false), ...around(ts2, FADE, 0, false),
    ['end', endAt], ['tick', endAt, OPEN, false], ['tick', endAt + 1, OPEN, false],
    ...around(rel, MIN_CONT, OPEN, false),
    ...around(ts5, FADE, OPEN, false), ...aroundEnd(ts6, FADE, OPEN, false),
  ]));
}
// Server teleport: the CONTINUE maximum (window closed), with both strict window edges just before it.
{
  const endAt = 100.5, rel = endAt + MAX_CONT, ts5 = rel + FADE, ts6 = ts5 + FADE;
  seqs.push(scripted('boundary-max-continue', 22, [
    ['begin', S.Tunnel, 100], ['tick', 100, 0, false], ['tick', 100.25, 0, false], ['end', endAt],
    ['tick', endAt + MIN_CONT, 76, false], ['tick', endAt + MIN_CONT + 0.25, 68, false], ['tick', endAt + MIN_CONT + 0.5, 77, false],
    ...around(rel, MAX_CONT, CLOSED, false),
    ...around(ts5, FADE, CLOSED, false), ...aroundEnd(ts6, FADE, CLOSED, false),
  ]));
}
// Warm hold: held past the maximum (on its boundary too), released exactly at the hold cap.
{
  const endAt = 100.5, rel = endAt + WARM_MAX, ts5 = rel + FADE, ts6 = ts5 + FADE;
  seqs.push(scripted('boundary-warm-hold-max', 23, [
    ['begin', S.Tunnel, 100], ['tick', 100, 0, false], ['end', endAt],
    ['tick', endAt + 1, OPEN, true], ['on', endAt + MAX_CONT, OPEN, true, MAX_CONT], ['tick', endAt + 17, OPEN, true],
    ...around(rel, WARM_MAX, OPEN, true),
    ...around(ts5, FADE, OPEN, true), ...aroundEnd(ts6, FADE, OPEN, true),
  ]));
}

// ---- The renderer's animation clock ----
const ANIM_ID = 0x030005ac;
/** 0 parts; a Sound hook (wave 0x0A000000 + frame) on frames 0, 2, 11 (Both), 7 (Forward) and 5 (Backward). */
function syntheticAnimation(frames: number): ArrayBuffer {
  const words: Array<['u' | 'i', number]> = [['u', ANIM_ID], ['u', 0], ['u', 0], ['u', frames]];
  for (let f = 0; f < frames; f++) {
    const dir = f === 5 ? -1 : f === 7 ? 1 : f === 0 || f === 2 || f === 11 ? 0 : null;
    if (dir === null) { words.push(['u', 0]); continue; }
    words.push(['u', 1], ['u', 1], ['i', dir], ['u', 0x0a000000 + f]);
  }
  const dv = new DataView(new ArrayBuffer(words.length * 4));
  words.forEach(([t, v], i) => { if (t === 'u') dv.setUint32(i * 4, v >>> 0, true); else dv.setInt32(i * 4, v, true); });
  return dv.buffer;
}
const dbOf = (buf: ArrayBuffer): never => ({ getFileData: (id: number) => (id === ANIM_ID ? buf : null) }) as never;
(globalThis as unknown as { window: unknown }).window ??= { devicePixelRatio: 1 };

type Renderer = InstanceType<typeof PortalSpaceRenderer>;
const fired: number[] = [];
const onHook = (h: { soundId?: number }): void => { fired.push((h.soundId ?? 0) - 0x0a000000); };

const clockOps: Array<[string, number?]> = [
  ['render'], ['now', 520], ['render'],
  ['start', 1000], ['now', 1000], ['render'], ['now', 1010], ['render'], ['now', 1025], ['render'],
  ['now', 1049.999], ['render'], ['now', 1050], ['render'], ['now', 1080], ['render'], ['now', 1199], ['render'],
  ['now', 1300], ['render'], ['now', 1301], ['render'], ['now', 1290], ['render'],
  ['now', 2000], ['render'], ['now', 2024], ['render'], ['now', 2026], ['render'],
  ['now', 2600.5], ['render'],
  ['stop'], ['now', 2700], ['render'],
  ['now', 3000], ['start'], ['render'], ['now', 3060], ['render'],
  ['hooks', 0], ['now', 3200], ['render'], ['now', 9000], ['render'], ['hooks', 1], ['now', 9030], ['render'],
  ['now', 9500], ['render'],
  ['now', 990], ['render'], ['now', 9600], ['render'],
  ['start', 20000], ['now', 19990], ['render'], ['now', 20000], ['render'], ['now', 20400], ['render'],
];
const clock: unknown[] = [];
{
  const r = new PortalSpaceRenderer(800, 600, null, dbOf(syntheticAnimation(12)));
  let now = 500;
  r.clock = () => now;
  r.onHook = onHook as never;
  for (const [op, v] of clockOps) {
    if (op === 'now') { now = v!; continue; }
    if (op === 'start') { if (v === undefined) r.startAnimation(); else r.startAnimation(v); clock.push({ op, v }); continue; }
    if (op === 'stop') { r.stopAnimation(); clock.push({ op }); continue; }
    if (op === 'hooks') { r.onHook = v ? (onHook as never) : null; clock.push({ op, v }); continue; }
    const frameBefore = r.animFrame;
    fired.length = 0;
    r.render();
    clock.push({ op, now, frameBefore, fired: [...fired], frameAfter: r.animFrame });
  }
}

/**
 * The clock's guards, each on its own script of ['now', ms] / ['start', ms] /
 * ['hooks', 0|1] / ['anim', frames] (swap the animation in place, as
 * rebuildIfIncomplete does) / ['run'] (record the frame, run the hooks).
 */
type GuardOp = [string, number?];
const guardScripts: Record<string, { frames: number | null; ops: GuardOp[] }> = {
  // No animation (built without the portal dat): frame 0, no hooks, nothing thrown.
  nullAnimation: { frames: null, ops: [['start', 1000], ['now', 1000], ['run'], ['now', 2000], ['run'], ['now', 90_000], ['run']] },
  // A 0-frame animation, hook attached, clock past the start: nothing runs and the hook count stays at 0,
  // so when the real animation lands the catch-up runs one loop from frame 0.
  zeroFrames: { frames: 0, ops: [['start', 1000], ['now', 2000], ['run'], ['now', 2100], ['run'], ['anim', 12], ['now', 2150], ['run'], ['now', 2200], ['run']] },
  // The clock before the start, hooks detached, then attached: the count clamps at 0, not below.
  backwardClock: { frames: 12, ops: [['start', 1000], ['hooks', 0], ['now', 900], ['run'], ['hooks', 1], ['now', 1060], ['run'], ['now', 1100], ['run']] },
};
const guards: Record<string, { frames: number | null; ops: GuardOp[]; rows: unknown[] }> = {};
for (const [name, g] of Object.entries(guardScripts)) {
  const r = new PortalSpaceRenderer(800, 600, null, g.frames === null ? null : dbOf(syntheticAnimation(g.frames)));
  let now = 0;
  r.clock = () => now;
  r.onHook = onHook as never;
  const rows: unknown[] = [];
  for (const [op, v] of g.ops) {
    if (op === 'now') now = v!;
    else if (op === 'start') r.startAnimation(v);
    else if (op === 'hooks') r.onHook = v ? (onHook as never) : null;
    else if (op === 'anim') {
      const { Animation } = await import('../packages/dat-parser/src/file-types/Animation.ts');
      const { DatReader } = await import('../packages/dat-parser/src/DatReader.ts');
      (r as unknown as Any).anim = new Animation(new DatReader(syntheticAnimation(v!)));
    } else {
      const frame = r.animFrame;
      fired.length = 0;
      r.runHooks();
      rows.push({ now, frame, fired: [...fired] });
    }
  }
  guards[name] = { ...g, rows };
}

// ---- WebGLRenderer calls, camera FOV, ambient intensity of a default renderer ----
log.length = 0;
const r2 = new PortalSpaceRenderer(1568, 775);
const ctorCalls = log.splice(0);
r2.resize(1024, 700);
const resizeCalls = log.splice(0);
const fovOf = (r: Renderer): number => (r as unknown as { camera: { fov: number } }).camera.fov;
r2.render();
const fovDefault = fovOf(r2);
r2.setView(33, 4);
r2.render();
const fovRatio4 = fovOf(r2);
const r3 = new PortalSpaceRenderer(1568, 775, null, null, 75);
r3.render();
const fov75 = fovOf(r3);
const amb = (rr: unknown): number => (rr as { scene: { children: Array<{ isAmbientLight?: boolean; intensity: number }> } }).scene.children.find((c) => c.isAmbientLight)!.intensity;
const ambDefault = amb(r2);
const { setRetailLightLevels, currentObjectAmbientScale } = await import('../packages/renderer/src/models/RetailLighting.ts');
setRetailLightLevels(0.8, 0.4);
const scale = currentObjectAmbientScale();
const ambScaled = amb(new PortalSpaceRenderer(1568, 775));
setRetailLightLevels(0, 0);
log.length = 0;
r2.dispose();
const disposeCalls = log.splice(0);

const header = 'Golden values from origin/main acb8a78 (TeleportAnimation and the PortalSpaceRenderer clock before the PortalAnimClock / tunnelViewAt extraction), '
  + 'printed by tools/capture-portal-space-golden.ts run against a copy of acb8a78: see that file\'s header for the command. Never regenerate from the refactored code.';
const out = { '//': header, model: seqs, clock: { clockOps, clock, guards, ctorCalls, resizeCalls, disposeCalls, fovDefault, fovRatio4, fov75, ambDefault, scale, ambScaled } };
process.stdout.write('{\n' + Object.entries(out).map(([k, v]) => JSON.stringify(k) + ': '
  + (k === 'model' ? '[\n' + (v as unknown[]).map((q) => '  ' + JSON.stringify(q)).join(',\n') + '\n]' : JSON.stringify(v))).join(',\n') + '\n}\n');
