/**
 * probe-crowd-perf — what a crowded fight costs. Stands an admin character in
 * an open spot, samples the empty scene, then @creates a crowd in stages
 * (humans standing in for players, casters and archers for projectiles, melee
 * creatures) and samples each stage at 1x and at a CPU throttle: frame
 * interval, renderer.render time, the rest of the frame, draw calls, object
 * counts. At the last stage a CPU profile names where the frame's script time
 * goes. The spawns are deleted at the end.
 *
 * Usage (env as tools/lib/game-session.ts):
 *   AC_BASE=http://localhost:5391/ AC_ACCOUNT=testacjs3 bash tools/with-gpu-lock.sh -- npx tsx tools/probe-crowd-perf.ts
 *   SPOT='@teleloc 0x… [x y z]'  STAGES=30,60,120  THROTTLE=4  SAMPLE_MS=6000  MIX=185:5,188:4,4099:4,7:5,192:2
 */
import { adminCommand, deleteSpawnsNear, enterWorld } from './lib/game-session.ts';
import { BUILTIN_TOGGLES, FRAME_SAMPLER_SRC, type SampledSlice } from './lib/perf-toggles.ts';
import { median, percentile } from './lib/perf-stats.ts';

const spot = process.env.SPOT ?? '@teleloc 0x9E440021 [100.5 13.0 33.6]';
const spawnSpots = (process.env.SPAWN_SPOTS ?? '@teleloc 0x9E440021 [100.5 13.0 36.6]|@teleloc 0x9E440022 [100.5 37.0 37.5]|@teleloc 0x9E440023 [100.5 61.0 38.5]').split('|');
const stages = (process.env.STAGES ?? '45,90,135').split(',').map(Number);
const throttle = Number(process.env.THROTTLE ?? 4);
const sampleMs = Number(process.env.SAMPLE_MS ?? 6000);
// wcid:weight. 185 Bandit, 188 Bandit Mage, 4099 Tumerok Scout (archer), 7 Drudge Skulker, 192 Drudge Prowler.
const mix = (process.env.MIX ?? '185:5,188:4,4099:4,7:5,192:2').split(',').map((s) => s.split(':').map(Number) as [number, number]);
const wcids = mix.map(([w]) => w);
const deck = mix.flatMap(([w, n]) => Array<number>(n).fill(w));

const { browser, page } = await enterWorld({ gpu: true, createCharacter: process.env.CHAR, timeoutMs: 420000 });
const cdp = await page.context().newCDPSession(page);
console.log('CONFIG', JSON.stringify({ query: await page.evaluate('location.search'), spot, stages, throttle, sampleMs, mix }));

await page.waitForTimeout(15000);
await adminCommand(page, spot);
await page.waitForTimeout(25000);
await adminCommand(page, '@god');
await page.evaluate(FRAME_SAMPLER_SRC);
await page.evaluate(`(() => { const s = window.__crowd = { on: false, dt: [], last: 0 };
  const tick = (t) => { if (s.on && s.last) s.dt.push(t - s.last); s.last = t; requestAnimationFrame(tick); }; requestAnimationFrame(tick); })()`);

const counts = `(() => { const ac = window.__ac; let objs = 0, crowd = 0, missiles = 0, meshes = 0;
  const ws = ${JSON.stringify(wcids)};
  for (const [, o] of ac.serverObjectManager.getAllObjects()) { objs++; if (ws.includes(o.weenieClassId)) crowd++; else if (/arrow|bolt|missile|blast|volley|streak|arc|quarrel/i.test(o.name || '')) missiles++; }
  ac.sceneManager.scene.traverseVisible((n) => { if (n.isMesh) meshes++; });
  return { objs, crowd, missiles, meshes }; })()`;

const sampleAt = async (rate: number) => {
  await cdp.send('Emulation.setCPUThrottlingRate', { rate });
  await page.waitForTimeout(1500);
  await page.evaluate('(() => { window.__crowd.dt = []; window.__crowd.on = true; window.__ptab.start(); })()');
  await page.waitForTimeout(sampleMs);
  const s = await page.evaluate('(() => { window.__crowd.on = false; return { ...window.__ptab.stop(), dt: window.__crowd.dt }; })()') as SampledSlice & { dt: number[] };
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const f = (n: number) => +n.toFixed(2);
  return { fps: f(s.frames / (s.elapsedMs / 1000)), frameMs: f(median(s.dt)), frameP95: f(percentile(s.dt, 95)), frameMax: f(Math.max(...s.dt)),
    renderMs: f(median(s.renderMs)), renderP95: f(percentile(s.renderMs, 95)), draws: median(s.calls) };
};
const row = async (label: string) => {
  const c = await page.evaluate(counts);
  const a = await sampleAt(1), b = throttle > 1 ? await sampleAt(throttle) : null;
  console.log('ROW', label, JSON.stringify({ ...c as object, x1: a, ...(b ? { [`x${throttle}`]: b } : {}) }));
};

await row('empty');
let made = 0;
for (const target of stages) {
  // ACE places only ~50 creatures on one spot (the rest are logged as created and never enter the world),
  // so each stage spawns at its own spot ~24 m apart and is sampled from the first.
  const at = spawnSpots[stages.indexOf(target) % spawnSpots.length];
  await adminCommand(page, at); await page.waitForTimeout(12000);
  for (; made < target; made++) { await adminCommand(page, `@create ${deck[made % deck.length]}`); await page.waitForTimeout(150); }
  await adminCommand(page, spot);
  await page.waitForTimeout(12000);
  await row(`crowd ${target}`);
}

// AB_SWITCHES='sceneManager.matrixDirtySkip,sceneManager.offscreenSkip': with the whole crowd up, a same-frame
// pixel A/B (all listed switches on vs off, 16 headings x 3 pitches) and an interleaved A / A' / B at the throttle
// for each switch and for all together (window.__ac.<path> = true is "on").
// AB_SWITCHES=geometry-share (or crowd-instancing): a built-in toggle by name instead of a path.
const switches = (process.env.AB_SWITCHES ?? '').split(',').map((x) => x.trim()).filter(Boolean);
if (switches.length) {
  // A name in tools/lib/perf-toggles.ts BUILTIN_TOGGLES (geometry-share, crowd-instancing) runs that toggle's snippet.
  const setJs = (paths: string[], on: boolean) => paths.map((q) => (BUILTIN_TOGGLES[q] ? `${BUILTIN_TOGGLES[q][on ? 'on' : 'off']};` : `window.__ac.${q} = ${on};`)).join(' ');
  const px = await page.evaluate(`(() => {
    const ac = window.__ac, sm = ac.sceneManager, r = sm.renderer, gl = r.getContext(), cam = sm.camera;
    const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
    const grab = () => { sm.render(); const calls = r.info.render.calls; const p = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, p); return { p, calls }; };
    const q0 = cam.quaternion.clone(), up = cam.up.clone().normalize(); let total = 0, views = 0, skipped = 0, callDiff = 0; const bad = [];
    for (let hd = 0; hd < 16; hd++) for (const pitch of [-30, 0, 30]) {
      cam.quaternion.copy(q0); cam.rotateOnWorldAxis(up, hd * Math.PI / 8); cam.rotateX(pitch * Math.PI / 180); cam.updateMatrixWorld(true);
      ${setJs(switches, true)} sm.render(); const a = grab(); skipped += sm.scene.userData.acOffscreenSkipped || 0;
      ${setJs(switches, false)} sm.render(); const b = grab(); ${setJs(switches, true)}
      let d = 0; for (let i = 0; i < a.p.length; i += 4) if (a.p[i] !== b.p[i] || a.p[i + 1] !== b.p[i + 1] || a.p[i + 2] !== b.p[i + 2]) d++;
      views++; total += d; callDiff += Math.abs(a.calls - b.calls); if (d) bad.push({ hd, pitch, d });
    }
    cam.quaternion.copy(q0); cam.updateMatrixWorld(true); sm.render();
    return { views, totalDiff: total, drawCallDiff: callDiff, meanSkippedRoots: +(skipped / views).toFixed(1), bad: bad.slice(0, 8) };
  })()`);
  console.log((px as { totalDiff: number }).totalDiff === 0 ? 'PIXELS 0' : 'PIXELS BAD', JSON.stringify(px));
  const crowdNow = async () => (await page.evaluate(counts) as { crowd: number }).crowd;
  // Frame intervals snap to the display's refresh (8.33 ms steps at 120 Hz), so a few ms saved can read as
  // nothing or as a whole step. The honest number is main-thread busy time per frame (CDP TaskDuration).
  await cdp.send('Performance.enable');
  const taskS = async () => ((await cdp.send('Performance.getMetrics')) as { metrics: { name: string; value: number }[] }).metrics.find((m) => m.name === 'TaskDuration')!.value;
  const slice = async (js: string) => { await page.evaluate(js); await page.waitForTimeout(800);
    await page.evaluate('(() => { window.__crowd.dt = []; window.__crowd.on = true; window.__ptab.start(); })()'); const t0 = await taskS(); await page.waitForTimeout(4000); const t1 = await taskS();
    const r = await page.evaluate('(() => { window.__crowd.on = false; return { render: window.__ptab.stop().renderMs, dt: window.__crowd.dt }; })()') as { render: number[]; dt: number[] };
    renderMed.push(median(r.render)); frameMed.push(median(r.dt)); return (t1 - t0) * 1000 / Math.max(1, r.dt.length); };
  const frameMed: number[] = [];
  const renderMed: number[] = [];
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  for (const set of [switches, ...(switches.length > 1 && process.env.AB_EACH !== '0' ? switches.map((x) => [x]) : [])]) {
    const A: number[] = [], A2: number[] = [], B: number[] = [];
    for (let i = 0; i < 5; i++) { A.push(await slice(setJs(set, false))); B.push(await slice(setJs(set, true))); A2.push(await slice(setJs(set, false))); }
    await page.evaluate(setJs(set, true));
    const d = B.map((b, i) => b - A[i]), n = A2.map((x, i) => x - A[i]), f = (v: number[]) => `${median(v).toFixed(2)} [${Math.min(...v).toFixed(2)}, ${Math.max(...v).toFixed(2)}]`;
    console.log(`AB x${throttle} main-thread ms per frame, crowd in view ${await crowdNow()}, ${set.join('+')}: off ${median(A).toFixed(2)} ms  on ${median(B).toFixed(2)} ms  on-off ${f(d)}  noise off-off ${f(n)}  (median [min, max] over 5 rounds)`);
  }
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
}

// MERGE_CEILING=1: what the crowd would cost if each creature were drawn as merged meshes. A measurement
// stand-in, not a renderer: each crowd creature's visible part meshes are baked (frozen pose) into one mesh
// per material ("permat": the draws a merge without a texture atlas gives) and into one single-material mesh
// ("single": one draw per creature, the floor), the originals are hidden, and whole frames are timed
// interleaved against the unmerged crowd. Real skinning would add a bone upload per creature on top.
if (process.env.MERGE_CEILING === '1') {
  const built = await page.evaluate(`(() => {
    const ac = window.__ac, ws = ${JSON.stringify(wcids)}; const st = window.__merge = { roots: [] };
    let creatures = 0, meshes = 0, mats = 0, tris = 0; const allMats = new Set();
    for (const [, o] of ac.serverObjectManager.getAllObjects()) {
      if (!ws.includes(o.weenieClassId) || !o.mesh) continue;
      const root = o.mesh; root.updateWorldMatrix(true, true);
      const inv = root.matrixWorld.clone().invert(); const byMat = new Map(); let Mesh = null;
      root.traverseVisible((n) => { if (!n.isMesh || n.isInstancedMesh || n.isSkinnedMesh || !n.geometry.attributes.position || Array.isArray(n.material)) return;
        Mesh = n.constructor; meshes++; const g = n.geometry.index ? n.geometry.toNonIndexed() : n.geometry.clone();
        g.applyMatrix4(inv.clone().multiply(n.matrixWorld)); if (!byMat.has(n.material)) byMat.set(n.material, []); byMat.get(n.material).push(g); });
      if (!Mesh) continue;
      const concat = (gs) => { const G = gs[0].constructor, A = gs[0].attributes.position.constructor, out = new G();
        for (const [name, size] of [['position', 3], ['normal', 3], ['uv', 2]]) { const n = gs.reduce((t, g) => t + g.attributes.position.count, 0), arr = new Float32Array(n * size); let at = 0;
          for (const g of gs) { const src = g.attributes[name]; if (src) arr.set(src.array.subarray(0, src.count * size), at); at += g.attributes.position.count * size; }
          out.setAttribute(name, new A(arr, size)); }
        out.computeBoundingSphere(); tris += out.attributes.position.count / 3; return out; };
      const permat = [], all = [];
      for (const [m, gs] of byMat) { allMats.add(m); mats++; const mesh = new Mesh(concat(gs), m); mesh.visible = false; root.add(mesh); permat.push(mesh); all.push(...gs); }
      const single = new Mesh(concat(all), byMat.keys().next().value); single.visible = false; root.add(single);
      st.roots.push({ root, kids: root.children.filter((c) => c !== single && !permat.includes(c)).map((c) => [c, c.visible]), permat, single });
      creatures++;
    }
    st.mode = (mode) => { for (const r of st.roots) { for (const [c, was] of r.kids) c.visible = mode === 'parts' ? was : false; for (const m of r.permat) m.visible = mode === 'permat'; r.single.visible = mode === 'single'; } };
    st.dispose = () => { st.mode('parts'); for (const r of st.roots) for (const m of [...r.permat, r.single]) { r.root.remove(m); m.geometry.dispose(); } };
    return { creatures, partMeshes: meshes, meshesPerCreature: +(meshes / creatures).toFixed(1), materialsPerCreature: +(mats / creatures).toFixed(1), distinctMaterials: allMats.size, trianglesPerCreature: Math.round(tris / 2 / creatures) };
  })()`);
  console.log('MERGE built', JSON.stringify(built));
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  const modes = ['parts', 'permat', 'single'] as const; const res: Record<string, { frame: number[]; render: number[]; draws: number[] }> = {};
  for (let round = 0; round < 5; round++) for (const m of modes) {
    await page.evaluate(`window.__merge.mode('${m}')`); await page.waitForTimeout(800);
    await page.evaluate('(() => { window.__crowd.dt = []; window.__crowd.on = true; window.__ptab.start(); })()'); await page.waitForTimeout(4000);
    const r = await page.evaluate('(() => { window.__crowd.on = false; const s = window.__ptab.stop(); return { render: s.renderMs, calls: s.calls, dt: window.__crowd.dt }; })()') as { render: number[]; calls: number[]; dt: number[] };
    const e = (res[m] ??= { frame: [], render: [], draws: [] }); e.frame.push(median(r.dt)); e.render.push(median(r.render)); e.draws.push(median(r.calls));
  }
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  for (const m of modes) { const e = res[m]; console.log(`MERGE x${throttle} ${m.padEnd(7)} frame ${median(e.frame).toFixed(1)} ms [${Math.min(...e.frame).toFixed(1)}, ${Math.max(...e.frame).toFixed(1)}]  (${(1000 / median(e.frame)).toFixed(1)} fps)  render ${median(e.render).toFixed(1)} ms  draws ${median(e.draws)}`); }
  await page.evaluate('window.__merge.dispose()');
}

// SHARE_CEILING=1: two more stand-ins, timed like MERGE_CEILING. "shared": part meshes whose materials look the
// same (type, texture image, colour, blend state, program key) are pointed at one material object. "inst": part
// meshes with the same geometry and the same such material become ONE InstancedMesh for the whole crowd, with
// the instance matrices rewritten and uploaded every frame (what animating them would cost); the creatures'
// own nodes are hidden, so the scene walk does not visit them. Per-object lighting state is ignored by the
// key, so both are floors, and the picture in these modes is not right: this measures cost only.
if (process.env.SHARE_CEILING === '1') {
  const built = await page.evaluate(`(() => {
    const ac = window.__ac, sm = ac.sceneManager, ws = ${JSON.stringify(wcids)};
    let Inst = null; sm.scene.traverse((n) => { if (!Inst && n.isInstancedMesh) Inst = n.constructor; });
    const keyOf = (m) => [m.type, m.map ? (m.map.source ? m.map.source.uuid : m.map.uuid) : '-', m.color ? m.color.getHex() : '-', m.transparent, m.opacity, m.alphaTest, m.side, m.depthWrite, m.blending, m.customProgramCacheKey ? m.customProgramCacheKey() : ''].join('|');
    // Every part mesh has its own BufferGeometry object, so geometry is matched by content (a hash of its positions).
    const geoKey = (g) => { if (g.userData.__gk) return g.userData.__gk; const p = g.attributes.position.array; let h = p.length; for (let i = 0; i < p.length; i += 3) h = (Math.imul(h, 31) + Math.round(p[i] * 1000) + 7 * Math.round(p[i + 1] * 1000) + 13 * Math.round(p[i + 2] * 1000)) | 0; return (g.userData.__gk = p.length + ':' + (g.index ? g.index.count : 0) + ':' + h); };
    const st = window.__share = { roots: [], meshes: [], canon: new Map(), groups: new Map(), insts: [], mode: 'parts' };
    const mats = new Set(), texs = new Set(), geos = new Set(), geoKeys = new Set(); const perClass = {}; let creatures = 0;
    for (const [, o] of ac.serverObjectManager.getAllObjects()) {
      if (!ws.includes(o.weenieClassId) || !o.mesh) continue;
      const root = o.mesh; root.updateWorldMatrix(true, true); creatures++; const rec = { root, kids: root.children.map((c) => [c, c.visible]), gks: [] }; st.roots.push(rec);
      const pc = (perClass[o.weenieClassId] ??= { creatures: 0, keys: new Set(), groups: new Set(), meshes: 0 }); pc.creatures++;
      root.traverseVisible((n) => { if (!n.isMesh || n.isInstancedMesh || n.isSkinnedMesh || Array.isArray(n.material) || !n.geometry.attributes.position) return;
        const k = keyOf(n.material), gk = geoKey(n.geometry) + '#' + k; mats.add(n.material); geos.add(n.geometry); geoKeys.add(geoKey(n.geometry)); if (n.material.map) texs.add(n.material.map.source || n.material.map); pc.keys.add(k); pc.groups.add(gk); pc.meshes++;
        if (!st.canon.has(k)) st.canon.set(k, n.material);
        if (!st.groups.has(gk)) st.groups.set(gk, { geo: n.geometry, mat: st.canon.get(k), list: [], nodes: [] });
        st.groups.get(gk).list.push(n.matrixWorld.clone()); st.groups.get(gk).nodes.push(n);
        st.meshes.push({ n, own: n.material, k, gk }); rec.gks.push(gk); });
    }
    // Only groups of two or more become an InstancedMesh; a one-off part stays the mesh it is.
    let instanced = 0;
    if (Inst) for (const g of st.groups.values()) { if (g.list.length < 2) continue; const im = new Inst(g.geo, g.mat, g.list.length); g.list.forEach((m, i) => im.setMatrixAt(i, m)); im.frustumCulled = false; im.visible = false; sm.scene.add(im); st.insts.push({ im, list: g.list }); g.inst = true; instanced += g.list.length; }
    const tick = () => { if (st.dead) return; if (st.mode === 'inst') for (const { im, list } of st.insts) { for (let i = 0; i < list.length; i++) im.setMatrixAt(i, list[i]); im.instanceMatrix.needsUpdate = true; } requestAnimationFrame(tick); }; requestAnimationFrame(tick);
    st.set = (mode) => { st.mode = mode;
      for (const m of st.meshes) { m.n.material = mode === 'shared' ? st.canon.get(m.k) : m.own; m.n.visible = !(mode === 'inst' && st.groups.get(m.gk).inst); }
      // A creature whose every part is instanced needs no nodes of its own: hide them, so the scene walk skips it.
      for (const r of st.roots) { const whole = mode === 'inst' && r.gks.length > 0 && r.gks.every((gk) => st.groups.get(gk).inst); for (const [c, was] of r.kids) c.visible = whole ? false : was; }
      for (const { im } of st.insts) im.visible = mode === 'inst'; };
    st.dispose = () => { st.set('parts'); st.dead = true; for (const { im } of st.insts) { sm.scene.remove(im); im.dispose(); } };
    return { creatures, partMeshes: st.meshes.length, materialObjects: mats.size, materialsByContent: st.canon.size, textures: texs.size, geometryObjects: geos.size, geometriesByContent: geoKeys.size, groups: st.groups.size, instancedMeshes: st.insts.length, partsInstanced: instanced, instancing: !!Inst,
      perClass: Object.fromEntries(Object.entries(perClass).map(([w, v]) => [w, { creatures: v.creatures, partMeshes: v.meshes, materialsByContent: v.keys.size, groups: v.groups.size }])) };
  })()`);
  console.log('SHARE built', JSON.stringify(built));
  await page.waitForTimeout(3000);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  const modes = ['parts', 'shared', 'inst'] as const; const res: Record<string, { frame: number[]; render: number[]; draws: number[] }> = {};
  for (let round = 0; round < 5; round++) for (const m of modes) {
    await page.evaluate(`window.__share.set('${m}')`); await page.waitForTimeout(round === 0 ? 4000 : 800);
    await page.evaluate('(() => { window.__crowd.dt = []; window.__crowd.on = true; window.__ptab.start(); })()'); await page.waitForTimeout(4000);
    const r = await page.evaluate('(() => { window.__crowd.on = false; const s = window.__ptab.stop(); return { render: s.renderMs, calls: s.calls, dt: window.__crowd.dt }; })()') as { render: number[]; calls: number[]; dt: number[] };
    const e = (res[m] ??= { frame: [], render: [], draws: [] }); e.frame.push(median(r.dt)); e.render.push(median(r.render)); e.draws.push(median(r.calls));
  }
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  for (const m of modes) { const e = res[m]; console.log(`SHARE x${throttle} ${m.padEnd(7)} frame ${median(e.frame).toFixed(1)} ms [${Math.min(...e.frame).toFixed(1)}, ${Math.max(...e.frame).toFixed(1)}]  (${(1000 / median(e.frame)).toFixed(1)} fps)  render ${median(e.render).toFixed(1)} ms  draws ${median(e.draws)}`); }
  await page.evaluate('window.__share.dispose()');
}

// Where the script time goes with the whole crowd up (1x).
await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 200 }); await cdp.send('Profiler.start');
await page.waitForTimeout(sampleMs);
const { profile } = await cdp.send('Profiler.stop') as { profile: { nodes: { id: number; callFrame: { functionName: string; url: string }; children?: number[] }[]; samples: number[]; timeDeltas: number[] } };
const byId = new Map(profile.nodes.map((n) => [n.id, n]));
const self = new Map<string, number>(); let total = 0;
profile.samples.forEach((id, i) => { const n = byId.get(id)!; const us = profile.timeDeltas[i] ?? 0; total += us;
  const key = `${n.callFrame.functionName || '(anonymous)'} ${n.callFrame.url.split('/').pop()?.split('?')[0] ?? ''}`.trim();
  self.set(key, (self.get(key) ?? 0) + us); });
console.log(`PROFILE ${(total / 1000).toFixed(0)} ms sampled; top self time (ms, % of sampled):`);
for (const [k, us] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 30)) console.log(`  ${(us / 1000).toFixed(0).padStart(6)}  ${(100 * us / total).toFixed(1).padStart(5)}%  ${k}`);

// Inclusive time of what frameStep calls (two levels), so the frame's cost outside renderer.render is named too.
const selfUs = new Map<number, number>(); profile.samples.forEach((id, i) => selfUs.set(id, (selfUs.get(id) ?? 0) + (profile.timeDeltas[i] ?? 0)));
const incl = (id: number): number => (selfUs.get(id) ?? 0) + (byId.get(id)!.children ?? []).reduce((t, c) => t + incl(c), 0);
const label = (id: number) => { const n = byId.get(id)!; return `${n.callFrame.functionName || '(anonymous)'} ${n.callFrame.url.split('/').pop()?.split('?')[0] ?? ''}`.trim(); };
const tree = new Map<string, number>();
for (const n of profile.nodes) if (n.callFrame.functionName === 'frameStep') for (const c of n.children ?? []) {
  tree.set(label(c), (tree.get(label(c)) ?? 0) + incl(c));
  for (const g of byId.get(c)!.children ?? []) { const k = `    ${label(c).split(' ')[0]} > ${label(g)}`; tree.set(k, (tree.get(k) ?? 0) + incl(g)); }
}
console.log('FRAMESTEP inclusive (ms, % of sampled):');
for (const [k, us] of [...tree].filter(([, us]) => us / total > 0.015).sort((x, y) => y[1] - x[1]).slice(0, 28)) console.log(`  ${(us / 1000).toFixed(0).padStart(6)}  ${(100 * us / total).toFixed(1).padStart(5)}%  ${k}`);

let removed = 0;
for (const at of [spot, ...spawnSpots]) { await adminCommand(page, at); await page.waitForTimeout(9000); for (let i = 0; i < 3; i++) { const n = await deleteSpawnsNear(page, wcids, 600); removed += n; if (!n) break; await page.waitForTimeout(4000); } }
await adminCommand(page, '@ungod');
await page.waitForTimeout(3000);
console.log(`[crowd-perf] DONE removed ${removed} of ${made} spawns; left in view: ${(await page.evaluate(counts) as { crowd: number }).crowd}`);
await browser.close();
