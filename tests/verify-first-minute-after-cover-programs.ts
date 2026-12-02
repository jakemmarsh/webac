/**
 * TELEM.first-minute-after-cover-programs (2026-11-30). TELEM.first-minute-cover-split showed WebGL programs
 * compiling AFTER the portal-space cover lifted although scene/RendererWarmup.ts warms under it: 58 on an AC1999
 * desktop, 31 on a ChromeOS Intel ADL-N laptop (746 ms compile, 710 ms long task), 5 on the same laptop costing
 * 1.7 s. The first_minute event now names those programs' kinds (read from each program's real three.js cache key)
 * and whether their objects were in the world when the cover lifted.
 *
 * Drives three.js's own WebGLPrograms (getParameters + getProgramCacheKey) for real keys, the real CompileTrace /
 * ProgramCreationCounter / ProgramKindLog wiring, the real WorldReporter and the real bridge sanitizer. Every era
 * runs this reporter and the same three.js programs; nothing here is era-specific.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { WebGLPrograms } from 'three/src/renderers/webgl/WebGLPrograms.js';
import { WorldReporter, PROGRAM_KINDS_MAX, type WorldEvent, type FirstMinuteEvent } from '../packages/renderer/src/telemetry/WorldReporter';
import {
  FRAME_PHASES, PHASE, ROUTINE_PHASES, CompileTrace, ProgramCreationCounter, ProgramKindLog, programKindLabel,
  PROGRAM_KEY_OFFSET, PROGRAM_KIND_LABEL_MAX,
} from '../packages/renderer/src/telemetry/MainThreadCost';
import { applyRetailLighting } from '../packages/renderer/src/models/RetailLighting';
import { sanitizeClientWorld, PROGRAM_KINDS_MAX as BRIDGE_PROGRAM_KINDS_MAX } from '../services/ws-tcp-bridge/src/clientWorld';
import { CLIENT_PREWORLD_MAX_BODY } from '../services/ws-tcp-bridge/src/clientPreworld';

function rig() {
  const events: WorldEvent[] = [];
  const clock = { t: 1000 };
  const r = new WorldReporter({
    endpoint: 'http://x/client-preworld', build: 'abc1234', trace: 'feedc0de12345678', era: () => 'ac1999', server: () => 'ac1999',
    now: () => clock.t, send: (_u, b) => { events.push(JSON.parse(b) as WorldEvent); },
    // A fixed probe: the real one times a loop on this machine, so two runs compared field by field differed by 0.1 ms.
    cpuProbe: () => 0.9,
  });
  r.setSources({ screen: () => 'world', rendererState: () => ({ programs: 61, geometries: 1800, textures: 950 }), sceneObjects: () => 23_456 });
  return { r, events, clock };
}

const first = (events: WorldEvent[]) => events.find((e) => e.outcome === 'first_minute') as FirstMinuteEvent;

function phases(ms: Partial<Record<typeof FRAME_PHASES[number], number>>): Float64Array {
  const a = new Float64Array(FRAME_PHASES.length);
  for (const [k, v] of Object.entries(ms)) a[PHASE[k as typeof FRAME_PHASES[number]]] = v!;
  return a;
}

/** three.js's own WebGLPrograms with stub renderer parts (as verify-paperdoll-srgb-readback.ts). */
function realPrograms() {
  const renderer = {
    getRenderTarget: () => null, info: { programs: [] }, outputColorSpace: THREE.SRGBColorSpace, toneMapping: THREE.NoToneMapping,
    shadowMap: { enabled: false, type: THREE.PCFShadowMap }, state: { buffers: { depth: { getReversed: () => false } } },
  };
  return new WebGLPrograms(
    renderer as unknown as THREE.WebGLRenderer,
    { get: () => null } as unknown as ConstructorParameters<typeof WebGLPrograms>[1],
    { has: () => false, clipCullDistance: false, multiDraw: false } as unknown as ConstructorParameters<typeof WebGLPrograms>[2],
    { getMaxPrecision: (p: string) => p, logarithmicDepthBuffer: false, precision: 'highp' } as unknown as ConstructorParameters<typeof WebGLPrograms>[3],
    {} as ConstructorParameters<typeof WebGLPrograms>[4],
    { numPlanes: 0, numIntersection: 0 } as unknown as ConstructorParameters<typeof WebGLPrograms>[5],
  );
}

function lights(points: number, dirs: number) {
  return {
    directional: new Array(dirs).fill({}), directionalShadowMap: [], hemi: [], numLightProbes: 0, numSpotLightShadowsWithMaps: 0,
    point: new Array(points).fill({}), pointShadowMap: [], rectArea: [], spot: [], spotLightMap: [], spotShadowMap: [], sun: [], sunShadowMap: [],
  };
}

/** The program three.js would create for `object` drawn in `scene` under these lights: its type, name and real cache key. */
function programFor(object: THREE.Mesh, scene: THREE.Scene, points = 0, dirs = 0) {
  const programs = realPrograms();
  const params = programs.getParameters(object.material as THREE.Material, lights(points, dirs) as unknown as Parameters<typeof programs.getParameters>[1], [], scene, object, []);
  return { type: params.shaderType, name: params.shaderName, cacheKey: programs.getProgramCacheKey(params) };
}

describe('programKindLabel — a program\'s kind from its real cache key', () => {
  it('the key offsets match the installed three.js: lights, map, the two masks, the output colour space before the custom key', () => {
    const programs = realPrograms();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial());
    const params = programs.getParameters(mesh.material, lights(3, 1) as unknown as Parameters<typeof programs.getParameters>[1], [], new THREE.Scene(), mesh, []);
    const tokens = programs.getProgramCacheKey(params).split(',');
    const at = tokens.indexOf('highp');
    expect(at).toBe(1);
    expect(tokens[at + PROGRAM_KEY_OFFSET.numPointLights]).toBe('3');
    expect(tokens[at + PROGRAM_KEY_OFFSET.numDirLights]).toBe('1');
    expect(tokens[at + PROGRAM_KEY_OFFSET.mapUv]).toBe('false');
    expect(Number.isInteger(Number(tokens[at + PROGRAM_KEY_OFFSET.mask1]))).toBe(true);
    expect(Number.isInteger(Number(tokens[at + PROGRAM_KEY_OFFSET.mask2]))).toBe(true);
    expect(tokens[at + PROGRAM_KEY_OFFSET.custom - 1]).toBe(THREE.SRGBColorSpace);
  });

  it('a retail-lit, mapped, alpha-tested, double-sided Lambert in fog under 3 point lights and a sun', () => {
    const m = applyRetailLighting(new THREE.MeshLambertMaterial({ map: new THREE.Texture(), alphaTest: 0.5, side: THREE.DoubleSide }), 'object');
    const scene = new THREE.Scene();
    scene.fog = new THREE.Fog(0xffffff, 1, 100);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), m);
    const p = programFor(mesh, scene, 3, 1);
    expect(p.cacheKey.length).toBeGreaterThan(200);                 // the raw key is never sent
    expect(programKindLabel(p, true)).toBe('Lambert/object:maf2o.p3.d1+w');
    expect(programKindLabel(p, false)).toBe('Lambert/object:maf2o.p3.d1+n');
    expect(programKindLabel(p)).toBe('Lambert/object:maf2o.p3.d1');
    // Only the light count changed: the same kind with another .p (a light-budget recompile).
    expect(programKindLabel(programFor(mesh, scene, 4, 1))).toBe('Lambert/object:maf2o.p4.d1');
  });

  it('transparent, vertex colours, skinning and instancing read apart; no fog flag without scene fog', () => {
    const scene = new THREE.Scene();
    expect(programKindLabel(programFor(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ transparent: true, vertexColors: true })), scene)))
      .toBe('Basic:v');
    const geo = new THREE.BoxGeometry();
    const skinned = new THREE.SkinnedMesh(geo, new THREE.MeshLambertMaterial());
    skinned.bind(new THREE.Skeleton([new THREE.Bone()]));
    expect(programKindLabel(programFor(skinned, scene, 1))).toBe('Lambert:so.p1');
    const inst = new THREE.InstancedMesh(geo, new THREE.MeshLambertMaterial(), 4);
    expect(programKindLabel(programFor(inst as unknown as THREE.Mesh, scene))).toBe('Lambert:io');
  });

  it('a named ShaderMaterial with defines; bounded labels of a closed character set; a missing or odd key still labels', () => {
    const sm = new THREE.ShaderMaterial({ name: 'sky dome! <x>', defines: { USE_STARS: 1 }, vertexShader: 'void main(){}', fragmentShader: 'void main(){}' });
    const label = programKindLabel(programFor(new THREE.Mesh(new THREE.BoxGeometry(), sm), new THREE.Scene()));
    expect(label).toMatch(/^Shader-skydomex:[A-Za-z0-9]*x/);
    expect(programKindLabel({ type: 'MeshLambertMaterial', name: '', cacheKey: 'garbage' })).toBe('Lambert:');
    expect(programKindLabel(null)).toBe('custom:');
    const huge = programKindLabel({
      type: `${'X'.repeat(200)}Material`, name: 'n'.repeat(200),
      cacheKey: `lambert,highp${',1'.repeat(51)},srgb,${'acVeryLongCustomPartName:'.repeat(20)}zz|${'q'.repeat(300)}`,
    }, true);
    expect(huge.length).toBeLessThanOrEqual(PROGRAM_KIND_LABEL_MAX);
    expect(huge.endsWith('+w')).toBe(true);
    for (const l of [label, huge]) expect(l).toMatch(/^[A-Za-z0-9_./:+?-]+$/);
  });
});

/** CompileTrace + ProgramCreationCounter + ProgramKindLog as main.ts wires them, on a fake renderer whose draw creates a program. */
function wired(worldScene: THREE.Scene) {
  const info = { programs: [] as unknown[] };
  const trace = new CompileTrace();
  const log = new ProgramKindLog((visit) => worldScene.traverse(visit));
  trace.kinds = log;
  const warmed = new WeakSet<object>();
  trace.warmedMaterial = (m) => warmed.has(m as object);
  const counter = new ProgramCreationCounter((p, existing) => trace.noteProgram(p, existing));
  // WebGLRenderer.renderBufferDirect(camera, scene, geometry, material, object, group): setProgram creates the program inside it.
  const renderer = { renderBufferDirect: (..._args: unknown[]): void => { info.programs.push(programFor(_args[4] as THREE.Mesh, worldScene, 2)); } };
  trace.wrapRenderer(renderer as unknown as { renderBufferDirect: (...args: never[]) => unknown });
  counter.sample(info);
  const draw = (o: THREE.Mesh) => { renderer.renderBufferDirect(null, null, null, o.material, o, null); };
  /** A program made outside any draw (RendererWarmup's compileAsync). */
  const compileAsync = (o: THREE.Mesh) => { info.programs.push(programFor(o, worldScene, 2)); };
  return { log, warmed, counter, draw, compileAsync };
}

describe('ProgramKindLog — what each program was drawn for', () => {
  it('existing = in the world at the cover lift, new = added since, null = not created by a draw', () => {
    const scene = new THREE.Scene();
    const w = wired(scene);
    const old = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial());
    scene.add(old);
    w.warmed.add(old.material);
    w.draw(old);                                        // under the cover, before any lift
    expect(w.log.drain(false)).toEqual([{ label: 'Lambert:o.p2+w', content: null }]);
    w.draw(old);
    expect(w.log.drain(true)).toEqual([{ label: 'Lambert:o.p2+w', content: 'existing' }]);
    const arrival = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ map: new THREE.Texture() }));
    scene.add(arrival);
    w.draw(arrival);
    w.compileAsync(old);
    expect(w.log.drain(false)).toEqual([{ label: 'Basic:mo.p2+n', content: 'new' }, { label: 'Lambert:o.p2', content: null }]);
    expect(w.log.drain(false)).toEqual([]);
  });

  it('is bounded: past the cap the rest is one ? note with its count', () => {
    const log = new ProgramKindLog(() => {}, 3);
    for (let i = 0; i < 10; i++) log.note('Lambert:o', null);
    const out = log.drain(false);
    expect(out).toHaveLength(4);
    expect(out[3]).toEqual({ label: '?', content: null, count: 7 });
  });
});

/** A first minute: programs at frame 3 (cover, 2), frame 10 (the lift, 1), 30 (a new object, 2), 31 (compileAsync, 1). */
function drive(opts: { drawn?: boolean; source?: boolean; extraKinds?: number } = {}) {
  const { r, events, clock } = rig();
  const scene = new THREE.Scene();
  const w = wired(scene);
  const old = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial());
  scene.add(old);
  w.warmed.add(old.material);
  r.setSources({ programsCreated: () => w.counter.created });
  if (opts.source !== false) r.setSources({ programKinds: (lift) => w.log.drain(lift) });
  w.draw(old);                                         // before the enter (character select): never counted
  r.enteredWorld();
  for (let i = 0; i < 100; i++) {
    clock.t += 300;
    if (i === 3) { w.draw(old); w.draw(old); }
    if (i === 10) w.draw(old);
    if (i === 30) { const a = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()); scene.add(a); w.draw(a); w.draw(a); }
    if (i === 31) w.compileAsync(old);
    if (i === 40) {
      for (let k = 0; k < (opts.extraKinds ?? 0); k++) {
        const a = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.ShaderMaterial({ name: `k${k}` }));
        scene.add(a); w.draw(a);
      }
    }
    r.frame(clock.t, (opts.drawn ?? true) && i >= 10, 20, phases({ render: 5 }));
    if (i % 3 === 0) r.tick();
  }
  clock.t += 40_000; r.tick();
  return { ev: first(events), events, r, w, clock };
}

const KIND_KEYS = ['programsAfterCoverKinds', 'programsAfterCoverNewContent', 'programsAfterCoverExisting'] as const;

describe('WorldReporter — programsAfterCoverKinds / NewContent / Existing', () => {
  it('names the programs from the first world-drawn frame on, most first, with new vs existing content', () => {
    const { ev } = drive();
    expect(ev.programsCreated).toBe(6);                 // the cover's 2 are in the base field only
    expect(ev.programsAfterCover).toBe(4);              // the lift's 1 + the new object's 2 + 1 compileAsync
    expect(ev.programsAfterCoverKinds).toEqual(['Basic:o.p2+n×2', 'Lambert:o.p2×1', 'Lambert:o.p2+w×1']);
    expect(ev.programsAfterCoverExisting).toBe(1);
    expect(ev.programsAfterCoverNewContent).toBe(2);
  });

  it('a minute that never drew, or a page without the source, sends them null; every other field is unchanged', () => {
    expect(drive({ drawn: false }).ev).toMatchObject({ programsAfterCoverKinds: null, programsAfterCoverNewContent: null, programsAfterCoverExisting: null });
    const withKinds = drive().ev as unknown as Record<string, unknown>;
    const without = drive({ source: false }).ev as unknown as Record<string, unknown>;
    expect(without).toMatchObject({ programsAfterCoverKinds: null, programsAfterCoverNewContent: null, programsAfterCoverExisting: null });
    const strip = (e: Record<string, unknown>) => Object.fromEntries(Object.entries(e).filter(([k]) => !(KIND_KEYS as readonly string[]).includes(k) && k !== 'eid'));
    expect(strip(withKinds)).toEqual(strip(without));
    expect(withKinds).toMatchObject({ programsCreated: 6, programsAfterCover: 4, coverMs: 3300 });
  });

  it('caps at twelve entries, the twelfth summing the rest as other', () => {
    const { ev } = drive({ extraKinds: 20 });
    const kinds = ev.programsAfterCoverKinds!;
    expect(kinds).toHaveLength(PROGRAM_KINDS_MAX);
    expect(kinds[0]).toBe('Basic:o.p2+n×2');
    expect(kinds[PROGRAM_KINDS_MAX - 1]).toMatch(/^other×\d+$/);
    expect(kinds.reduce((s, k) => s + Number(k.split('×')[1]), 0)).toBe(24);
    expect(ev.programsAfterCoverNewContent).toBe(22);
  });

  it('a new world entry resets the kinds', () => {
    const { r, events, clock, w } = drive();
    r.enteredWorld();
    for (let i = 0; i < 100; i++) { clock.t += 300; r.frame(clock.t, i >= 2, 20, phases({ render: 5 })); if (i % 3 === 0) r.tick(); }
    clock.t += 40_000; r.tick();
    const mins = events.filter((e) => e.outcome === 'first_minute') as FirstMinuteEvent[];
    expect(mins).toHaveLength(2);
    expect(mins[0].programsAfterCoverKinds).toHaveLength(3);
    expect(mins[1]).toMatchObject({ programsAfterCover: 0, programsAfterCoverKinds: [], programsAfterCoverNewContent: 0, programsAfterCoverExisting: 0 });
    expect(w.log.drain(false)).toEqual([]);
  });
});

describe('the bridge keeps the kinds, bounded', () => {
  it('keeps a real event whole, drops malformed entries, nulls an oversize or non-array list, adds none for an older page', () => {
    const { ev } = drive({ extraKinds: 20 });
    expect(sanitizeClientWorld(ev)).toEqual(ev);
    expect(BRIDGE_PROGRAM_KINDS_MAX).toBe(PROGRAM_KINDS_MAX);
    const kinds = (v: unknown) => (sanitizeClientWorld({ ...ev, programsAfterCoverKinds: v } as unknown as Record<string, unknown>) as FirstMinuteEvent).programsAfterCoverKinds;
    expect(kinds(['Lambert:o×3', `${'x'.repeat(49)}×1`, 'bad label×2', 'Lambert:o×', 'Lambert:o×12345678', 7, '<script>×1', 'Basic:m+n×2']))
      .toEqual(['Lambert:o×3', 'Basic:m+n×2']);
    expect(kinds(new Array(13).fill('Lambert:o×1'))).toBeNull();
    expect(kinds('Lambert:o×1')).toBeNull();
    expect(kinds({ a: 1 })).toBeNull();
    const bad = sanitizeClientWorld({ ...ev, programsAfterCoverNewContent: -1, programsAfterCoverExisting: 'many' } as unknown as Record<string, unknown>)!;
    expect(bad).toMatchObject({ programsAfterCoverNewContent: null, programsAfterCoverExisting: null });
    const older = { ...ev } as Record<string, unknown>;
    for (const k of KIND_KEYS) delete older[k];
    const out = Object.keys(sanitizeClientWorld(older)!);
    for (const k of KIND_KEYS) expect(out).not.toContain(k);
  });

  it('the largest event, with twelve longest kinds, still fits the body limit', () => {
    const { ev } = drive();
    const largest = {
      ...ev, gpuName: 'x'.repeat(96), longestHandlerOp: 'x'.repeat(24), net: undefined,
      phaseMs: Object.fromEntries(FRAME_PHASES.slice(0, 10).map((p) => [p, 4999.9])),
      routinePhaseMs: Object.fromEntries(ROUTINE_PHASES.map((p) => [p, 4999.9])),
      programsAfterCoverKinds: new Array(PROGRAM_KINDS_MAX).fill(`${'L'.repeat(PROGRAM_KIND_LABEL_MAX)}×1000000`),
    };
    expect((sanitizeClientWorld(largest) as FirstMinuteEvent).programsAfterCoverKinds).toHaveLength(PROGRAM_KINDS_MAX);
    expect(new TextEncoder().encode(JSON.stringify(largest)).length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY);
  });
});
