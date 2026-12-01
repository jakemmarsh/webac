/**
 * perf-material-census - meshes and distinct materials per visible server object
 * (Phase 0 item 6: the go/no-go input for merging creature parts into fewer draws).
 *
 * Parks the character at the Holtburg POI (@telepoi holtburg), waits for the scene to
 * settle, then for each top-level `server_*` scene child counts its visible meshes
 * (`isMesh`, instanced meshes count once) and its distinct material instances. Two
 * views are reported per heading: "loaded" (every server object whose own visible flag
 * and parent chain are visible) and "inFrustum" (the subset whose bounding sphere
 * intersects the camera frustum, i.e. what the player actually sees from that heading).
 * Headings: 0 (what measure-perf uses) and 210 (what perf-profile uses, the draw-heavy
 * view into town).
 *
 * Counting rules: Object3D.traverseVisible (hidden descendant groups are skipped), InstancedMesh with count 0 skipped,
 * materials with visible === false not counted. Refuses --attach (unmuted) and non-local targets (exit 2; AC_ALLOW_REMOTE=1 overrides).
 * Usage: npx tsx tools/perf-material-census.ts [--gpu] [--tag name]
 * Writes verification/perf/material-census-<utc>[-tag].json. Account: AC_ACCOUNT
 * (default PERF_ACCOUNT, tools/lib/account-lock.ts), needs admin for @telepoi. Local stack only.
 * Exits (tools/lib/game-session.ts header): 75 = the account is held by another tool, 78 = the account is not
 * Developer / Admin (the line names the console command), 73 = the lock directory cannot be created, 64 = bad AC_ACCOUNT_WAIT.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REPO, adminCommand, enterWorld, gameUrl, sessionArgs } from './lib/game-session.ts';
import { assertLocalTarget, refuseAttach } from './lib/perf-measure-lib.ts';

const args = process.argv.slice(2);
const tagI = args.indexOf('--tag');
const TAG = tagI > -1 ? args[tagI + 1] : undefined;
refuseAttach('perf-material-census', args);
const sess = sessionArgs(args);
const TARGET_URL = gameUrl({ role: 'perf' });
assertLocalTarget('perf-material-census', TARGET_URL);

const { browser, page } = await enterWorld({ gpu: sess.gpu, url: TARGET_URL, timeoutMs: 420000, role: 'perf', needsStaff: true });
let done = false;
page.on('console', (m) => { if (/Sent LoginComplete/.test(m.text())) done = true; });
await adminCommand(page, '@telepoi holtburg');
for (let i = 0; i < 120 && !done; i++) await page.waitForTimeout(500);
if (!done) console.warn('[perf-material-census] WARNING: LoginComplete was not seen within 60 s of @telepoi; the census may be of the wrong place (arrived=false in the JSON)');
await page.waitForTimeout(10000);
// Plateau: mesh count stable within 1% across 4 polls, 120 s cap.
let prev = -1; let stable = 0;
for (let i = 0; i < 40 && stable < 4; i++) {
  const n = await page.evaluate(`(() => { let n = 0; window.__ac.sceneManager.scene.traverse((o) => { if (o.isMesh) n++; }); return n; })()`) as number;
  stable = prev > 0 && Math.abs(n - prev) / prev <= 0.01 ? stable + 1 : 0; prev = n;
  await page.waitForTimeout(3000);
}
await page.mouse.click(780, 250);

const CENSUS = `(() => {
  const sm = window.__ac.sceneManager; const scene = sm.scene; const camera = sm.camera;
  camera.updateMatrixWorld(true);
  const rows = [];
  const m4 = camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse);
  const e = m4.elements;
  const planes = [[e[3]+e[0],e[7]+e[4],e[11]+e[8],e[15]+e[12]],[e[3]-e[0],e[7]-e[4],e[11]-e[8],e[15]-e[12]],[e[3]+e[1],e[7]+e[5],e[11]+e[9],e[15]+e[13]],[e[3]-e[1],e[7]-e[5],e[11]-e[9],e[15]-e[13]],[e[3]+e[2],e[7]+e[6],e[11]+e[10],e[15]+e[14]],[e[3]-e[2],e[7]-e[6],e[11]-e[10],e[15]-e[14]]];
  const visibleChain = (o) => { for (let p = o; p; p = p.parent) if (p.visible === false) return false; return true; };
  const centerOf = (meshes) => { // world-space AABB over mesh bounding spheres
    let minx=1e9,miny=1e9,minz=1e9,maxx=-1e9,maxy=-1e9,maxz=-1e9, any=false;
    for (const m of meshes) { const g = m.geometry; if (!g) continue; if (!g.boundingSphere) g.computeBoundingSphere(); const s = g.boundingSphere; if (!s) continue;
      m.updateWorldMatrix(true, false); const c = s.center.clone().applyMatrix4(m.matrixWorld);
      const sc = m.matrixWorld.getMaxScaleOnAxis() * s.radius; any = true;
      minx=Math.min(minx,c.x-sc);miny=Math.min(miny,c.y-sc);minz=Math.min(minz,c.z-sc);maxx=Math.max(maxx,c.x+sc);maxy=Math.max(maxy,c.y+sc);maxz=Math.max(maxz,c.z+sc); }
    if (!any) return null;
    return { cx:(minx+maxx)/2, cy:(miny+maxy)/2, cz:(minz+maxz)/2, r: Math.hypot(maxx-minx,maxy-miny,maxz-minz)/2 };
  };
  const inFrustum = (b) => { if (!b) return false; for (const p of planes) { if (p[0]*b.cx + p[1]*b.cy + p[2]*b.cz + p[3] < -b.r * Math.hypot(p[0],p[1],p[2])) return false; } return true; };
  for (const top of scene.children) {
    if (!top.name || !top.name.startsWith('server_')) continue;
    if (!visibleChain(top)) continue;
    const meshes = []; top.traverseVisible((o) => { if (o.isMesh && !(o.isInstancedMesh && o.count === 0)) meshes.push(o); });
    const mats = new Set();
    for (const m of meshes) for (const mat of (Array.isArray(m.material) ? m.material : [m.material])) if (mat && mat.visible !== false) mats.add(mat);
    rows.push({ name: top.name.replace(/^server_[0-9a-f]+_/, ''), meshes: meshes.length, materials: mats.size, inFrustum: inFrustum(centerOf(meshes)) });
  }
  return rows;
})()`;

interface Row { name: string; meshes: number; materials: number; inFrustum: boolean }
const median = (a: number[]) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
function summarize(rows: Row[]) {
  const withMesh = rows.filter((r) => r.meshes > 0);
  const m = withMesh.map((r) => r.meshes); const t = withMesh.map((r) => r.materials);
  const dist = (a: number[]) => { const d: Record<string, number> = {}; for (const v of a) { const k = v >= 20 ? '20+' : String(v); d[k] = (d[k] ?? 0) + 1; } return d; };
  return {
    objects: rows.length, objectsWithMeshes: withMesh.length,
    totalMeshes: m.reduce((a, b) => a + b, 0),
    totalDistinctMaterialsSummedPerObject: t.reduce((a, b) => a + b, 0),
    meshesPerObject: { median: median(m), max: Math.max(0, ...m), mean: +(m.reduce((a, b) => a + b, 0) / Math.max(1, m.length)).toFixed(2), histogram: dist(m) },
    materialsPerObject: { median: median(t), max: Math.max(0, ...t), mean: +(t.reduce((a, b) => a + b, 0) / Math.max(1, t.length)).toFixed(2), histogram: dist(t) },
    top10ByMaterials: [...withMesh].sort((a, b) => b.materials - a.materials).slice(0, 10).map((r) => `${r.name}: ${r.meshes} meshes, ${r.materials} materials`),
  };
}

const result: Record<string, unknown> = { tool: 'tools/perf-material-census.ts', at: new Date().toISOString(), arrived: done, gpu: sess.gpu, attach: sess.attach ?? null };
for (const yaw of [0, 210]) {
  await page.evaluate(`window.acDebug.setPlayerYaw(${(yaw * Math.PI) / 180})`);
  await page.waitForTimeout(3000);
  const rows = await page.evaluate(CENSUS) as Row[];
  result[`yaw${yaw}`] = { loaded: summarize(rows), inFrustum: summarize(rows.filter((r) => r.inFrustum)) };
}
result.location = await page.evaluate('window.acDebug.collisionState()');
console.log(JSON.stringify(result, null, 1));
mkdirSync(resolve(REPO, 'verification/perf'), { recursive: true });
const file = resolve(REPO, `verification/perf/material-census-${new Date().toISOString().replace(/[:.]/g, '-')}${TAG ? '-' + TAG : ''}.json`);
writeFileSync(file, JSON.stringify(result, null, 1) + '\n');
console.log('wrote', file);
await browser.close();
