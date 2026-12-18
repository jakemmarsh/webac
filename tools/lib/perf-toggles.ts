/**
 * Named in-page toggles for the perf tools (tools/perf-toggle-ab.ts,
 * tools/probe-zero-pixel-draws.ts): how to turn a change off and back on in
 * the running page. Each side is a self-contained JS expression evaluated in
 * the page; `off` remembers what it changed, `on` puts it back.
 */

export interface Toggle { name: string; on: string; off: string }

/** frustumCulled on a list of meshes: off forces false, on restores what each mesh had. */
const frustumToggle = (collect: string): { on: string; off: string } => ({
  off: `(() => { const was = (window.__perfToggleWas ??= new WeakMap()); const ms = ${collect}; for (const m of ms) { if (!was.has(m)) was.set(m, m.frustumCulled); m.frustumCulled = false; } return ms.length; })()`,
  on: `(() => { const was = (window.__perfToggleWas ??= new WeakMap()); const ms = ${collect}; for (const m of ms) { if (was.has(m)) m.frustumCulled = was.get(m); } return ms.length; })()`,
});

/** SceneManager.reviewFogOffNull, then what scene.fog holds. */
function fogOffNullExpr(asNull: boolean): string {
  return `(() => { const sm = window.__ac.sceneManager; if (!('reviewFogOffNull' in sm)) throw new Error('this build has no reviewFogOffNull (not the fog-off review branch)'); sm.reviewFogOffNull = ${asNull}; const f = sm.scene.fog; return f === null ? 'null' : f === sm.fogOff ? 'fogOff' : 'world'; })()`;
}

export const BUILTIN_TOGGLES: Record<string, { on: string; off: string }> = {
  /** PERF.terrain-frustum-cull: the base terrain pool and the merged overlay pool. */
  'terrain-cull': frustumToggle('(() => { const tr = window.__ac.terrainRenderer; return [...tr.baseTerrainPool.meshes, ...tr.overlayMergePool.meshes]; })()'),
  /** PERF.particle-frustum-cull: particle draw meshes (instanced meshes with a cullSphere). */
  'particle-cull': frustumToggle('(() => { const out = []; window.__ac.sceneManager.scene.traverse((o) => { if (o.isInstancedMesh && o.cullSphere) out.push(o); }); return out; })()'),
  /**
   * PERF.fog-off-keeps-programs (review tooling): on = fog off keeps a fog that
   * draws nothing in scene.fog (the branch); off = fog off nulls scene.fog (main).
   * Changes something only while fog is off (the Map View, or Disable Distance
   * Fog). Each side returns what scene.fog holds after: 'null' | 'fogOff' | 'world'.
   */
  'fog-off-null': { off: fogOffNullExpr(true), on: fogOffNullExpr(false) },
  /**
   * PERF.part-geometry-share: off gives every plain mesh in the scene its own geometry (the path before
   * the change) and builds new ones that way; on shares the cached geometries again. Returns meshes changed.
   */
  'geometry-share': {
    on: 'window.__ac.modelRenderer.setGeometrySharing(true, window.__ac.sceneManager.scene)',
    off: 'window.__ac.modelRenderer.setGeometrySharing(false, window.__ac.sceneManager.scene)',
  },
};

/**
 * The toggle a run asked for: TOGGLE=<built-in name>, or the AB_ON / AB_OFF
 * snippet pair. Throws with the choices when neither is given.
 */
export function resolveToggle(env: Record<string, string | undefined>): Toggle {
  const name = env.TOGGLE?.trim();
  if (name) {
    const t = BUILTIN_TOGGLES[name];
    if (!t) throw new Error(`unknown TOGGLE '${name}'; built-ins: ${Object.keys(BUILTIN_TOGGLES).join(', ')} (or give AB_ON and AB_OFF)`);
    return { name, ...t };
  }
  if (env.AB_ON && env.AB_OFF) return { name: 'custom', on: env.AB_ON, off: env.AB_OFF };
  throw new Error(`no toggle: set TOGGLE=<${Object.keys(BUILTIN_TOGGLES).join('|')}> or both AB_ON and AB_OFF (JS evaluated in the page)`);
}

/** What window.__ptab.stop() returns: one slice's samples. */
export interface SampledSlice {
  /** Per rendered frame: time inside renderer.render (every render call of the frame summed). */
  renderMs: number[];
  /** Per rendered frame: renderer.info.render.calls (summed likewise). */
  calls: number[];
  /** rAF frames in the slice, rendered or not. */
  frames: number;
  elapsedMs: number;
}

/**
 * Page-side source: installs window.__ptab, a per-frame sampler around
 * renderer.render. start() begins a slice, stop() returns its SampledSlice,
 * uninstall() puts renderer.render back. Installing twice is a no-op.
 */
export const FRAME_SAMPLER_SRC = `(() => {
  if (window.__ptab) return 'already';
  const ac = window.__ac, sm = ac && ac.sceneManager, r = sm && sm.renderer;
  if (!r) throw new Error('window.__ac.sceneManager.renderer is missing (not a dev/debug page?)');
  const st = { on: false, renderMs: [], calls: [], frames: 0, t0: 0, accMs: 0, accCalls: 0, renders: 0, alive: true, orig: r.render };
  r.render = function (a, b) {
    const t = performance.now(); const out = st.orig.call(this, a, b);
    // The indoor view renders several times a frame with info.autoReset off, so calls is already the frame's running total there.
    if (st.on) { st.accMs += performance.now() - t; st.accCalls = (r.info.autoReset === false ? 0 : st.accCalls) + r.info.render.calls; st.renders++; }
    return out; };
  const tick = () => {
    if (!st.alive) return;
    if (st.on) { st.frames++; if (st.renders) { st.renderMs.push(st.accMs); st.calls.push(st.accCalls); } }
    st.accMs = 0; st.accCalls = 0; st.renders = 0;
    requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  st.start = () => { st.renderMs = []; st.calls = []; st.frames = 0; st.accMs = 0; st.accCalls = 0; st.renders = 0; st.t0 = performance.now(); st.on = true; };
  st.stop = () => { st.on = false; return { renderMs: st.renderMs, calls: st.calls, frames: st.frames, elapsedMs: performance.now() - st.t0 }; };
  st.uninstall = () => { st.alive = false; st.on = false; r.render = st.orig; delete window.__ptab; };
  window.__ptab = st; return 'installed';
})()`;
