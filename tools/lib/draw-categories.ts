/**
 * Draw categories for tools/probe-zero-pixel-draws.ts: which part of the scene
 * a mesh belongs to, read from the names on its ancestor chain (the names the
 * renderer gives its groups: terrainpool, envcell_<id>, server_<guid>_<name>,
 * sceneryinst_<gfx> …) and two marks on the mesh itself.
 *
 * The page-side half is a source string, so the page runs exactly the code
 * the tests run (as tools/lib/scene-census.ts does).
 */

export const DRAW_CATEGORIES = ['terrain pool', 'particles', 'env-cell meshes', 'server-object parts', 'statics/scenery', 'other'] as const;
export type DrawCategory = typeof DRAW_CATEGORIES[number];

/**
 * `function (names, marks)` → DrawCategory. `names` are the non-empty names of
 * the mesh and its ancestors, nearest first; `marks` = { cullSphere, envCell }
 * (a particle draw mesh; userData.envCellId somewhere on the chain). The most
 * specific family on the chain wins, in this order: particles, terrain,
 * server objects (and the player and what they hold), env cells, statics.
 */
export const DRAW_CATEGORY_SRC = `function drawCategory(names, marks) {
  const has = (re) => names.some((n) => re.test(n));
  if ((marks && marks.cullSphere) || has(/^particle(s)?_/)) return 'particles';
  if (has(/^(terrainpool|blendmerge|roadmerge)$/) || has(/^terrain/)) return 'terrain pool';
  if (has(/^(server_|player_|wielded_)/)) return 'server-object parts';
  if ((marks && marks.envCell) || has(/^(envcell_|envfurninst_|dungeon_|physcoll_|portal_punch$|indoor-view-pad$)/)) return 'env-cell meshes';
  if (has(/^(sceneryinst_|staticinst_|bldginst_|scenery_script_|static_script_|gfxobj_|setup_|part_|lod_)/)) return 'statics/scenery';
  return 'other';
}`;

/** `function (names)` → a short label, outermost name first, at most three names. */
export const DRAW_LABEL_SRC = `function drawLabel(names) {
  if (!names.length) return '(unnamed)';
  const picked = names.length <= 3 ? names.slice() : [names[0], names[1], names[names.length - 1]];
  return picked.reverse().join(' > ');
}`;

export const drawCategory = new Function(`return (${DRAW_CATEGORY_SRC})`)() as
  (names: readonly string[], marks?: { cullSphere?: boolean; envCell?: boolean }) => DrawCategory;
export const drawLabel = new Function(`return (${DRAW_LABEL_SRC})`)() as (names: readonly string[]) => string;

/** One issued draw: its category, its mesh's label, and whether any sample passed. */
export type DrawRow = readonly [category: string, label: string, passed: 0 | 1];

export interface DrawTally {
  issued: number;
  zero: number;
  byCategory: Record<string, { issued: number; zero: number }>;
  /** label → counts, for the "top zero-sample meshes" list. */
  byLabel: Record<string, { category: string; issued: number; zero: number }>;
}

export function emptyTally(): DrawTally {
  const byCategory: DrawTally['byCategory'] = {};
  for (const c of DRAW_CATEGORIES) byCategory[c] = { issued: 0, zero: 0 };
  return { issued: 0, zero: 0, byCategory, byLabel: {} };
}

/** Add `rows` to `into` (a new tally when omitted) and return it. */
export function tallyDraws(rows: readonly DrawRow[], into: DrawTally = emptyTally()): DrawTally {
  for (const [category, label, passed] of rows) {
    const cat = (into.byCategory[category] ??= { issued: 0, zero: 0 });
    const lab = (into.byLabel[label] ??= { category, issued: 0, zero: 0 });
    into.issued++; cat.issued++; lab.issued++;
    if (!passed) { into.zero++; cat.zero++; lab.zero++; }
  }
  return into;
}

/** The `n` labels with the most zero-sample draws (ties: more issued first, then by name). */
export function topZeroLabels(t: DrawTally, n = 15): Array<{ label: string; category: string; issued: number; zero: number }> {
  return Object.entries(t.byLabel)
    .filter(([, v]) => v.zero > 0)
    .map(([label, v]) => ({ label, ...v }))
    .sort((a, b) => b.zero - a.zero || b.issued - a.issued || (a.label < b.label ? -1 : 1))
    .slice(0, n);
}

/** What one zeroPixelFrameSrc evaluation returns. */
export interface ZeroPixelFrame {
  unavailable?: string; error?: string;
  /** The draws of the normal frame whose query resolved. */
  rows?: DrawRow[];
  unresolved?: number; noQuery?: number; hooked?: number;
  /** Cull check: meshes drawn only with the cull off, and the labels of those that passed samples. */
  culled?: number; culledVisible?: string[];
}

/**
 * Page-side source (an async expression): renders one frame through
 * sceneManager.render() with every scene mesh's draw inside an occlusion
 * query, puts the meshes' render hooks back, then reads the results over the
 * next frames. With `cull`, a second frame is rendered in the same task with
 * that cull off, to find meshes the cull hides that would have drawn pixels.
 */
export function zeroPixelFrameSrc(opts: { exact?: boolean; cull?: { on: string; off: string } | null } = {}): string {
  const { exact, cull } = opts;
  return `(async () => {
  const ac = window.__ac, sm = ac && ac.sceneManager, r = sm && sm.renderer;
  if (!r) return { error: 'window.__ac.sceneManager.renderer is missing (not a dev/debug page?)' };
  const gl = r.getContext();
  const target = ${exact ? 'gl.ANY_SAMPLES_PASSED' : 'gl.ANY_SAMPLES_PASSED_CONSERVATIVE'};
  if (typeof gl.createQuery !== 'function' || target === undefined) return { unavailable: 'no WebGL2 occlusion queries on this context' };
  if (gl.isContextLost()) return { error: 'the WebGL context is lost' };
  const test = gl.createQuery();
  if (!test) return { unavailable: 'gl.createQuery() returned null' };
  gl.deleteQuery(test);
  const drawCategory = ${DRAW_CATEGORY_SRC};
  const drawLabel = ${DRAW_LABEL_SRC};
  const describe = (o) => {
    const names = []; let envCell = false;
    for (let n = o; n; n = n.parent) { if (n.name) names.push(n.name); if (n.userData && n.userData.envCellId !== undefined) envCell = true; }
    return [drawCategory(names, { cullSphere: !!o.cullSphere, envCell }), drawLabel(names)];
  };
  const recs = []; const hooked = []; let active = null, noQuery = 0, pass = 'on';
  const end = () => { if (active) { gl.endQuery(target); active = null; } };
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  sm.scene.traverse((o) => {
    if (!(o.isMesh || o.isLine || o.isPoints || o.isSprite)) return;
    const h = { o, hadB: own(o, 'onBeforeRender'), hadA: own(o, 'onAfterRender'), b: o.onBeforeRender, a: o.onAfterRender };
    hooked.push(h);
    o.onBeforeRender = function () {
      h.b.apply(this, arguments); end();
      const q = gl.createQuery(); if (!q) { noQuery++; return; }
      gl.beginQuery(target, q); active = q; recs.push({ o, q, pass, passed: -1 });
    };
    o.onAfterRender = function () { end(); h.a.apply(this, arguments); };
  });
  let renderError = null;
  try {
    sm.render();
    ${cull ? `end(); pass = 'off'; ${cull.off}; try { sm.render(); } finally { ${cull.on}; }` : ''}
  } catch (e) { renderError = String((e && e.message) || e); }
  finally {
    end();
    for (const h of hooked) {
      if (h.hadB) h.o.onBeforeRender = h.b; else delete h.o.onBeforeRender;
      if (h.hadA) h.o.onAfterRender = h.a; else delete h.o.onAfterRender;
    }
  }
  if (renderError) { for (const rec of recs) gl.deleteQuery(rec.q); return { error: 'render threw: ' + renderError }; }
  gl.flush();
  let pending = recs.slice();
  for (let tries = 0; pending.length && tries < 180; tries++) {
    await new Promise((res) => requestAnimationFrame(() => res()));
    if (gl.isContextLost()) return { error: 'the WebGL context was lost while reading query results' };
    pending = pending.filter((rec) => {
      if (!gl.getQueryParameter(rec.q, gl.QUERY_RESULT_AVAILABLE)) return true;
      rec.passed = gl.getQueryParameter(rec.q, gl.QUERY_RESULT) ? 1 : 0; gl.deleteQuery(rec.q); return false;
    });
  }
  for (const rec of pending) gl.deleteQuery(rec.q);
  const rows = []; const drawnOn = new Set(); const info = new Map();
  for (const rec of recs) {
    if (!info.has(rec.o)) info.set(rec.o, describe(rec.o));
    if (rec.pass !== 'on') continue;
    drawnOn.add(rec.o);
    if (rec.passed >= 0) rows.push([info.get(rec.o)[0], info.get(rec.o)[1], rec.passed]);
  }
  const culledSet = new Set(); const culledVisible = new Set();
  for (const rec of recs) {
    if (rec.pass !== 'off' || drawnOn.has(rec.o)) continue;
    culledSet.add(rec.o);
    if (rec.passed === 1) culledVisible.add(info.get(rec.o)[1]);
  }
  return { rows, unresolved: pending.length, noQuery, hooked: hooked.length, culled: culledSet.size, culledVisible: [...culledVisible] };
})()`;
}
