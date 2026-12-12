/**
 * probe-frustum-cull-ab — same-frame pixel A/B of the frustum culls
 * (PERF.terrain-frustum-cull, PERF.particle-frustum-cull). In one task the
 * view is rendered with the culls on, then with them off (terrain pool meshes
 * and particle draw meshes set frustumCulled = false), and the two frames are
 * compared pixel for pixel. The camera is swung through HEADINGS × PITCHES
 * around where it stands, inside the same task, so nothing else moves.
 * Any differing pixel is a wrongly culled draw: DIFF must be 0 on every row.
 * It also reports how many draws the culls save per view.
 *
 * Usage (env as tools/lib/game-session.ts: AC_URL / AC_BASE / AC_BRIDGE …):
 *   TELE='@telepoi Holtburg' npx tsx tools/probe-frustum-cull-ab.ts
 *   TELES='@telepoi Holtburg|@telepoi Arwic' for several places in one session.
 *   WALK_MS=4000 walks forward that long before each sample set (block crossing).
 */
import { adminCommand, enterWorld } from './lib/game-session.ts';

const teles = (process.env.TELES ?? process.env.TELE ?? '').split('|').map((s) => s.trim()).filter(Boolean);
const walkMs = Number(process.env.WALK_MS ?? 0);
const { browser, page } = await enterWorld({ gpu: true, createCharacter: process.env.CHAR, timeoutMs: 420000 });
console.log('CONFIG', JSON.stringify({ query: await page.evaluate('location.search'), teles, walkMs }));

const sample = `(() => {
  const ac = window.__ac, sm = ac.sceneManager, r = sm.renderer, gl = r.getContext(), cam = sm.camera, tr = ac.terrainRenderer;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const culled = [];
  for (const m of tr.baseTerrainPool.meshes) culled.push(m);
  for (const m of tr.overlayMergePool.meshes) culled.push(m);
  let particles = 0;
  sm.scene.traverse((o) => { if (o.isInstancedMesh && o.cullSphere) { culled.push(o); particles++; } });
  const was = culled.map((m) => m.frustumCulled);
  const grab = () => { sm.render(); const calls = r.info.render.calls; const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return { px, calls }; };
  const q0 = cam.quaternion.clone();
  const rows = []; let worst = 0, total = 0, saved = 0, views = 0;
  const up = cam.up.clone().normalize();
  for (let hd = 0; hd < 16; hd++) for (const pitch of [-55, -20, 0, 25, 60]) {
    cam.quaternion.copy(q0); cam.rotateOnWorldAxis(up, hd * Math.PI / 8); cam.rotateX(pitch * Math.PI / 180); cam.updateMatrixWorld(true);
    const a = grab();
    culled.forEach((m) => { m.frustumCulled = false; });
    const b = grab();
    culled.forEach((m, i) => { m.frustumCulled = was[i]; });
    let diff = 0, maxD = 0;
    for (let i = 0; i < a.px.length; i += 4) { let d = 0; for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(a.px[i + k] - b.px[i + k])); if (d) { diff++; maxD = Math.max(maxD, d); } }
    views++; total += diff; worst = Math.max(worst, diff); saved += b.calls - a.calls;
    if (diff) rows.push({ hd, pitch, diff, maxD });
  }
  cam.quaternion.copy(q0); cam.updateMatrixWorld(true);
  return { px: w * h, views, terrainMeshes: culled.length - particles, particles, totalDiff: total, worstDiff: worst, meanDrawsSaved: +(saved / views).toFixed(1), bad: rows.slice(0, 8) };
})()`;

const run = async (label: string) => {
  if (walkMs) { await page.mouse.click(780, 250); await page.keyboard.down('KeyW'); await page.waitForTimeout(walkMs); await page.keyboard.up('KeyW'); await page.waitForTimeout(1500); }
  const res = await page.evaluate(sample) as { totalDiff: number };
  console.log(res.totalDiff === 0 ? 'DIFF 0' : 'DIFF BAD', label, JSON.stringify(res));
  return res.totalDiff;
};

let bad = 0;
await page.waitForTimeout(20000);
bad += await run('start');
for (const t of teles) { await adminCommand(page, t); await page.waitForTimeout(25000); bad += await run(t); }
console.log(bad === 0 ? '[frustum-cull-ab] PASS' : `[frustum-cull-ab] FAIL ${bad} px differ`);
await browser.close();
process.exit(bad === 0 ? 0 : 1);
