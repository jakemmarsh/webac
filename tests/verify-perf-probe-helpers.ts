/**
 * tools/lib/draw-categories and tools/lib/perf-toggles — the pure halves of
 * tools/probe-zero-pixel-draws.ts and tools/perf-toggle-ab.ts. The category
 * and toggle code is page-side source; here it runs against a real three.js
 * scene and a stand-in window.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { DRAW_CATEGORIES, drawCategory, drawLabel, emptyTally, tallyDraws, topZeroLabels, zeroPixelFrameSrc, type DrawRow, type ZeroPixelFrame } from '../tools/lib/draw-categories.js';
import { BUILTIN_TOGGLES, FRAME_SAMPLER_SRC, resolveToggle, type SampledSlice } from '../tools/lib/perf-toggles.js';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager.js';

/** A mesh named names[0] under groups named names[1..] (outermost last); returns its name chain, nearest first, as the probe's page code collects it. */
function chainOf(...names: string[]): string[] {
  const mesh = new THREE.Mesh();
  mesh.name = names[0];
  let top: THREE.Object3D = mesh;
  for (const n of names.slice(1)) { const g = new THREE.Group(); g.name = n; g.add(top); top = g; }
  new THREE.Scene().add(top);
  const out: string[] = [];
  for (let n: THREE.Object3D | null = mesh; n; n = n.parent) if (n.name) out.push(n.name);
  return out;
}

describe('drawCategory', () => {
  it('names each family the renderer builds', () => {
    expect(drawCategory(chainOf('terrainpool'))).toBe('terrain pool');
    expect(drawCategory(chainOf('blendmerge'))).toBe('terrain pool');
    expect(drawCategory(chainOf('roadmerge'))).toBe('terrain pool');
    expect(drawCategory(chainOf('particle_gfx0', 'particles_3200001a'))).toBe('particles');
    expect(drawCategory(chainOf('', 'envcell_a9b40105'))).toBe('env-cell meshes');
    expect(drawCategory(chainOf('envfurninst_01000a2b', 'envcell_a9b40105'))).toBe('env-cell meshes');
    expect(drawCategory(chainOf('', 'dungeon_01e9'))).toBe('env-cell meshes');
    expect(drawCategory(chainOf('part_3', 'setup_02000001', 'server_50000abc_Drudge Skulker'))).toBe('server-object parts');
    expect(drawCategory(chainOf('part_0', 'player_Testchar'))).toBe('server-object parts');
    expect(drawCategory(chainOf('sceneryinst_010002a1'))).toBe('statics/scenery');
    expect(drawCategory(chainOf('staticinst_010002a1_lod1'))).toBe('statics/scenery');
    expect(drawCategory(chainOf('bldginst_01000b0c'))).toBe('statics/scenery');
    expect(drawCategory(chainOf('part_1', 'setup_020001f3'))).toBe('statics/scenery');
    expect(drawCategory(chainOf('', 'sky_objects'))).toBe('other');
    expect(drawCategory([])).toBe('other');
  });
  it('the more specific family wins over what it hangs from', () => {
    // an emitter on a creature is particles; a held item is part of the creature, not a static
    expect(drawCategory(chainOf('particle_gfx1', 'particles_3200001a', 'server_50000abc_Drudge'))).toBe('particles');
    expect(drawCategory(chainOf('gfxobj_01000001', 'wielded_1', 'server_50000abc_Drudge'))).toBe('server-object parts');
    // a model placed in a cell counts with the cell
    expect(drawCategory(chainOf('gfxobj_01000001', 'envcell_a9b40105'))).toBe('env-cell meshes');
  });
  it('marks decide when the names do not', () => {
    expect(drawCategory([], { cullSphere: true })).toBe('particles');
    expect(drawCategory(['gfxobj_01000001'], { envCell: true })).toBe('env-cell meshes');
    expect(drawCategory(['server_1_x'], { envCell: true })).toBe('server-object parts');
  });
  it('only ever returns a listed category', () => {
    for (const n of ['terrainpool', 'x', 'part_1', 'server_1_a', 'envcell_1', 'particle_gfx0']) {
      expect(DRAW_CATEGORIES).toContain(drawCategory([n]));
    }
  });
});

describe('drawLabel', () => {
  it('reads outermost first and keeps at most three names', () => {
    expect(drawLabel([])).toBe('(unnamed)');
    expect(drawLabel(['terrainpool'])).toBe('terrainpool');
    expect(drawLabel(['part_3', 'setup_02000001', 'server_5_Drudge'])).toBe('server_5_Drudge > setup_02000001 > part_3');
    expect(drawLabel(['a', 'b', 'c', 'd', 'root'])).toBe('root > b > a');
  });
});

describe('tallyDraws', () => {
  const rows: DrawRow[] = [
    ['terrain pool', 'terrainpool', 1], ['terrain pool', 'terrainpool', 0], ['terrain pool', 'blendmerge', 0],
    ['particles', 'particles_1 > particle_gfx0', 0], ['particles', 'particles_1 > particle_gfx0', 0],
    ['server-object parts', 'server_5_Drudge > part_0', 1],
  ];
  it('counts issued and zero-sample draws per category and per label', () => {
    const t = tallyDraws(rows);
    expect(t.issued).toBe(6);
    expect(t.zero).toBe(4);
    expect(t.byCategory['terrain pool']).toEqual({ issued: 3, zero: 2 });
    expect(t.byCategory.particles).toEqual({ issued: 2, zero: 2 });
    expect(t.byCategory['server-object parts']).toEqual({ issued: 1, zero: 0 });
    expect(t.byCategory['env-cell meshes']).toEqual({ issued: 0, zero: 0 });
    expect(Object.keys(t.byCategory)).toEqual([...DRAW_CATEGORIES]);
    expect(t.byLabel.terrainpool).toEqual({ category: 'terrain pool', issued: 2, zero: 1 });
  });
  it('accumulates across calls (one call per heading)', () => {
    const t = emptyTally();
    tallyDraws(rows, t); tallyDraws(rows, t);
    expect(t.issued).toBe(12);
    expect(t.byCategory.particles).toEqual({ issued: 4, zero: 4 });
  });
  it('topZeroLabels ranks by zero-sample draws and leaves out meshes that always drew', () => {
    const top = topZeroLabels(tallyDraws(rows));
    expect(top.map((x) => x.label)).toEqual(['particles_1 > particle_gfx0', 'terrainpool', 'blendmerge']);
    expect(top[0]).toEqual({ label: 'particles_1 > particle_gfx0', category: 'particles', issued: 2, zero: 2 });
    expect(topZeroLabels(tallyDraws(rows), 1)).toHaveLength(1);
  });
});

describe('zeroPixelFrameSrc (page side) against a stand-in GL and a real scene', () => {
  const TARGET = 0x8d6a, EXACT_TARGET = 0x8c2f;
  /** A GL whose queries report whether the mesh being "drawn" passes samples (mesh.userData.passes). */
  function fakeGl(opts: { queries?: boolean; neverAvailable?: boolean } = {}) {
    const gl = {
      ANY_SAMPLES_PASSED_CONSERVATIVE: TARGET, ANY_SAMPLES_PASSED: EXACT_TARGET, QUERY_RESULT_AVAILABLE: 1, QUERY_RESULT: 2,
      drawing: null as THREE.Object3D | null, open: null as { passes: boolean } | null,
      created: 0, deleted: 0, begun: [] as number[], flushed: 0,
      isContextLost: () => false,
      createQuery: (): { passes: boolean } | null => { if (opts.queries === false) return null; gl.created++; return { passes: false }; },
      deleteQuery: () => { gl.deleted++; },
      beginQuery: (target: number, q: { passes: boolean }) => { if (gl.open) throw new Error('nested query'); gl.open = q; gl.begun.push(target); q.passes = !!gl.drawing?.userData.passes; },
      endQuery: () => { if (!gl.open) throw new Error('no query to end'); gl.open = null; },
      getQueryParameter: (q: { passes: boolean }, what: number) => (what === 1 ? !opts.neverAvailable : q.passes),
      flush: () => { gl.flushed++; },
    };
    return gl;
  }
  /** window.__ac whose render() "draws" every visible, not frustum-culled-away mesh once, through its render hooks. */
  function page(scene: THREE.Scene, gl: ReturnType<typeof fakeGl>) {
    const sm = {
      scene, renderer: { getContext: () => gl }, renders: 0,
      render() {
        sm.renders++;
        scene.traverseVisible((o) => {
          if (!(o as THREE.Mesh).isMesh || (o.frustumCulled && o.userData.outOfView)) return;
          gl.drawing = o;
          (o.onBeforeRender as () => void)(); (o.onAfterRender as () => void)();
          gl.drawing = null;
        });
      },
    };
    return { __ac: { sceneManager: sm } };
  }
  const evalFrame = (src: string, window: unknown): Promise<ZeroPixelFrame> =>
    new Function('window', 'requestAnimationFrame', `return ${src}`)(window, (cb: () => void) => setTimeout(cb, 0));
  function mesh(name: string, passes: boolean, parent: THREE.Object3D): THREE.Mesh {
    const m = new THREE.Mesh(); m.name = name; m.userData.passes = passes; parent.add(m); return m;
  }

  it('wraps each draw in one query, reports zero-sample draws by category, and restores the hooks', async () => {
    const scene = new THREE.Scene();
    const seen = mesh('terrainpool', true, scene), hiddenBehind = mesh('terrainpool', false, scene);
    const cell = new THREE.Group(); cell.name = 'envcell_a9b40105'; cell.userData.envCellId = 0xa9b40105; scene.add(cell);
    const wall = mesh('', false, cell);
    const invisible = mesh('sceneryinst_01000001', true, scene); invisible.visible = false;
    let ownCalls = 0;
    const ownHook = () => { ownCalls++; };
    seen.onBeforeRender = ownHook; // a mesh with its own hook keeps it, and it still runs
    const gl = fakeGl();
    const res = await evalFrame(zeroPixelFrameSrc(), page(scene, gl));
    expect(res.error).toBeUndefined();
    expect(res.rows).toEqual([['terrain pool', 'terrainpool', 1], ['terrain pool', 'terrainpool', 0], ['env-cell meshes', 'envcell_a9b40105', 0]]);
    expect(res).toMatchObject({ unresolved: 0, noQuery: 0, hooked: 4, culled: 0, culledVisible: [] });
    expect(gl.begun).toEqual([TARGET, TARGET, TARGET]);
    expect(gl.open).toBeNull();
    expect(gl.deleted).toBe(gl.created); // the availability test query and every draw's
    expect(ownCalls).toBe(1);
    expect(seen.onBeforeRender).toBe(ownHook);
    for (const m of [hiddenBehind, wall, invisible]) {
      expect(Object.prototype.hasOwnProperty.call(m, 'onBeforeRender')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(m, 'onAfterRender')).toBe(false);
    }
    expect(Object.prototype.hasOwnProperty.call(seen, 'onAfterRender')).toBe(false);
  });

  it('exact asks for ANY_SAMPLES_PASSED', async () => {
    const scene = new THREE.Scene(); mesh('terrainpool', true, scene);
    const gl = fakeGl();
    await evalFrame(zeroPixelFrameSrc({ exact: true }), page(scene, gl));
    expect(gl.begun).toEqual([EXACT_TARGET]);
  });

  it('says so, and renders nothing, when query objects are unavailable', async () => {
    const scene = new THREE.Scene(); const m = mesh('terrainpool', true, scene);
    const noQueries = page(scene, fakeGl({ queries: false }));
    expect(await evalFrame(zeroPixelFrameSrc(), noQueries)).toEqual({ unavailable: 'gl.createQuery() returned null' });
    const webgl1 = { __ac: { sceneManager: { scene, renderer: { getContext: () => ({ isContextLost: () => false }) }, render() { throw new Error('must not render'); } } } };
    expect((await evalFrame(zeroPixelFrameSrc(), webgl1)).unavailable).toMatch(/WebGL2/);
    expect(noQueries.__ac.sceneManager.renders).toBe(0);
    expect(Object.prototype.hasOwnProperty.call(m, 'onBeforeRender')).toBe(false);
    expect((await evalFrame(zeroPixelFrameSrc(), {})).error).toMatch(/sceneManager/);
  });

  it('a throwing render still restores every hook and closes the query', async () => {
    const scene = new THREE.Scene(); const m = mesh('terrainpool', true, scene);
    const gl = fakeGl(); const w = page(scene, gl);
    w.__ac.sceneManager.render = () => { (m.onBeforeRender as () => void)(); throw new Error('boom'); };
    expect(await evalFrame(zeroPixelFrameSrc(), w)).toEqual({ error: 'render threw: boom' });
    expect(gl.open).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(m, 'onBeforeRender')).toBe(false);
    expect(gl.deleted).toBe(gl.created);
  });

  it('queries that never resolve are counted apart, not as zero-sample draws', async () => {
    const scene = new THREE.Scene(); mesh('terrainpool', true, scene);
    const res = await evalFrame(zeroPixelFrameSrc(), page(scene, fakeGl({ neverAvailable: true })));
    expect(res.rows).toEqual([]);
    expect(res.unresolved).toBe(1);
  });

  it('cull check: a mesh only the cull-off frame draws is "culled"; one that passes samples there is reported', async () => {
    const scene = new THREE.Scene();
    mesh('terrainpool', true, scene);
    const rightlyCulled = mesh('terrainpool', false, scene); rightlyCulled.userData.outOfView = true;
    const wronglyCulled = mesh('blendmerge', true, scene); wronglyCulled.userData.outOfView = true;
    const pool = [rightlyCulled, wronglyCulled];
    const gl = fakeGl(); const w = page(scene, gl) as ReturnType<typeof page> & { pool: THREE.Mesh[] };
    w.pool = pool;
    const cull = { off: 'window.pool.forEach((m) => { m.frustumCulled = false; })', on: 'window.pool.forEach((m) => { m.frustumCulled = true; })' };
    const res = await evalFrame(zeroPixelFrameSrc({ cull }), w);
    expect(res.rows).toEqual([['terrain pool', 'terrainpool', 1]]); // the normal frame only
    expect(res.culled).toBe(2);
    expect(res.culledVisible).toEqual(['blendmerge']);
    expect(w.__ac.sceneManager.renders).toBe(2);
    expect(pool.every((m) => m.frustumCulled)).toBe(true); // the cull is back on
  });
});

describe('FRAME_SAMPLER_SRC (page side)', () => {
  it('samples render time and draw calls per frame between start and stop, and uninstalls cleanly', () => {
    let now = 0; const frames: Array<() => void> = [];
    const info = { autoReset: true, render: { calls: 0 } };
    const renderer = { info, render(_s: unknown, _c: unknown) { now += 4; info.render.calls = (info.autoReset ? 0 : info.render.calls) + 100; return 'out'; } };
    const original = renderer.render;
    const window: { __ac: unknown; __ptab?: { start(): void; stop(): SampledSlice; uninstall(): void } } = { __ac: { sceneManager: { renderer } } };
    const install = () => new Function('window', 'performance', 'requestAnimationFrame', `return ${FRAME_SAMPLER_SRC}`)(window, { now: () => now }, (cb: () => void) => { frames.push(cb); });
    const frame = (renders: number) => { for (let i = 0; i < renders; i++) expect(renderer.render(null, null)).toBe('out'); now += 10; frames.shift()!(); };
    expect(install()).toBe('installed');
    expect(install()).toBe('already');
    frame(1); // before start: not sampled
    window.__ptab!.start();
    frame(1); frame(2); frame(0); // an indoor frame renders twice; a frame with no render still counts for fps
    const s = window.__ptab!.stop();
    expect(s.renderMs).toEqual([4, 8]);
    expect(s.calls).toEqual([100, 200]);
    expect(s.frames).toBe(3);
    expect(s.elapsedMs).toBe(42);
    frame(1);
    window.__ptab!.start();
    expect(window.__ptab!.stop().renderMs).toEqual([]); // a new slice starts empty
    // the indoor view's frame: info.autoReset off, so calls is the frame's running total
    info.autoReset = false; info.render.calls = 0;
    window.__ptab!.start();
    frame(2);
    expect(window.__ptab!.stop().calls).toEqual([200]); // 100 then 200, not 100 + 200
    info.autoReset = true;
    window.__ptab!.uninstall();
    expect(renderer.render).toBe(original);
    expect(window.__ptab).toBeUndefined();
    frames.shift()!(); // the pending tick ends the loop
    expect(frames).toHaveLength(0);
    expect(() => new Function('window', `return ${FRAME_SAMPLER_SRC}`)({})).toThrow(/sceneManager\.renderer is missing/);
  });
});

describe('perf toggles', () => {
  const run = (js: string, window: unknown): unknown => new Function('window', `return ${js}`)(window);

  it('resolveToggle picks a built-in, a snippet pair, or says what to set', () => {
    expect(resolveToggle({ TOGGLE: 'terrain-cull' }).name).toBe('terrain-cull');
    expect(resolveToggle({ AB_ON: 'window.x = 1', AB_OFF: 'window.x = 0' })).toEqual({ name: 'custom', on: 'window.x = 1', off: 'window.x = 0' });
    expect(() => resolveToggle({ TOGGLE: 'nope' })).toThrow(/unknown TOGGLE 'nope'.*terrain-cull/);
    expect(() => resolveToggle({ AB_ON: 'x' })).toThrow(/AB_ON and AB_OFF/);
    expect(() => resolveToggle({})).toThrow(/no toggle/);
  });

  it('terrain-cull: off clears frustumCulled on both pools, on restores what each mesh had', () => {
    const base = [new THREE.Mesh(), new THREE.Mesh()], overlay = [new THREE.Mesh()];
    overlay[0].frustumCulled = false; // a mesh that was never culled stays that way
    const window = { __ac: { terrainRenderer: { baseTerrainPool: { meshes: base }, overlayMergePool: { meshes: overlay } } } };
    const t = BUILTIN_TOGGLES['terrain-cull'];
    expect(run(t.off, window)).toBe(3);
    expect(base.map((m) => m.frustumCulled)).toEqual([false, false]);
    run(t.off, window); // twice in a row must not forget the original
    expect(run(t.on, window)).toBe(3);
    expect(base.map((m) => m.frustumCulled)).toEqual([true, true]);
    expect(overlay[0].frustumCulled).toBe(false);
  });

  it('particle-cull: only instanced meshes with a cullSphere, wherever they hang', () => {
    const scene = new THREE.Scene();
    const geo = new THREE.BufferGeometry(), mat = new THREE.MeshBasicMaterial();
    const particle = Object.assign(new THREE.InstancedMesh(geo, mat, 1), { cullSphere: new THREE.Sphere() });
    const furniture = new THREE.InstancedMesh(geo, mat, 1);
    const holder = new THREE.Group(); holder.add(particle); scene.add(holder, furniture);
    const window = { __ac: { sceneManager: { scene } } };
    const t = BUILTIN_TOGGLES['particle-cull'];
    expect(run(t.off, window)).toBe(1);
    expect(particle.frustumCulled).toBe(false);
    expect(furniture.frustumCulled).toBe(true);
    run(t.on, window);
    expect(particle.frustumCulled).toBe(true);
  });

  it('fog-off-null (review tooling): off puts the real SceneManager on the old scene.fog = null, on puts the stand-in back', () => {
    const sm = new SceneManager({ fogColor: 0x808080 });
    const fog = sm.scene.fog;
    const window = { __ac: { sceneManager: sm } };
    const t = resolveToggle({ TOGGLE: 'fog-off-null' });
    expect(run(t.off, window)).toBe('world'); // fog drawn: nothing to swap yet
    sm.setFogSystemDisabled(true); // the Map View
    expect(sm.scene.fog).toBeNull();
    expect(run(t.on, window)).toBe('fogOff');
    expect(run(t.off, window)).toBe('null');
    expect(run(t.on, window)).toBe('fogOff');
    sm.setFogSystemDisabled(false);
    expect(sm.scene.fog).toBe(fog);
    // A build without the switch (main) says so instead of comparing a build against itself.
    expect(() => run(t.off, { __ac: { sceneManager: { scene: sm.scene } } })).toThrow(/no reviewFogOffNull/);
  });
});
