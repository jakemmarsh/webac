/**
 * PERF.ui-view-program-relink — the paperdoll and the examine portrait draw
 * through per-draw material copies and dispose them after the draw. three.js
 * destroys a program with its last material, so every redraw (each equip
 * change, each blink frame) compiled and linked the figure's programs again.
 * The views now hold their programs through the host's ProgramRetention
 * (UIHost.retainPrograms) before the copies go.
 *
 * The renderer double keeps three.js r186's program bookkeeping
 * (WebGLPrograms.acquireProgram / releaseProgram): one program per key,
 * reference-counted by the materials using it, destroyed at zero.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as THREE from 'three';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager.js';
import type { RetainableProgram } from '../packages/renderer/src/scene/ProgramRetention.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';

type Program = RetainableProgram & { key: string };

/** A WebGLRenderer double with three's program cache. */
function programCountingRenderer() {
  const programs: Program[] = [];
  const bound = new WeakMap<THREE.Material, Program>();
  const stats = { compiles: 0, draws: 0 };
  const release = (p: Program) => {
    if (--p.usedTimes > 0) return;
    const i = programs.indexOf(p);
    programs[i] = programs[programs.length - 1];
    programs.pop();
  };
  const renderer = {
    info: { programs },
    getContext: () => ({ isContextLost: () => false }),
    getRenderTarget: () => null, getClearAlpha: () => 1, setClearAlpha() {}, setRenderTarget() {}, clear() {},
    readRenderTargetPixels() {},
    render(scene: THREE.Object3D) {
      stats.draws++;
      let lights = 0;
      scene.traverse((o) => { if ((o as THREE.Light).isLight) lights++; });
      scene.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
          if (bound.has(m)) continue;
          const key = `${m.type}|${lights}|${m.transparent}`;
          let p = programs.find((x) => x.key === key);
          if (p) p.usedTimes++;
          else { p = { key, usedTimes: 1 }; programs.push(p); stats.compiles++; }
          bound.set(m, p);
          const program = p;
          m.addEventListener('dispose', () => { bound.delete(m); release(program); });
        }
      });
    },
  };
  return { renderer, programs, stats };
}

function figure(): THREE.Group {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(new THREE.BoxGeometry(0.6, 1.8, 0.3), new THREE.MeshLambertMaterial()));
  g.add(new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshLambertMaterial({ transparent: true })));
  return g;
}

describe('PERF.ui-view-program-relink — the paperdoll and examine views keep their programs between redraws', () => {
  let H: GameUIFixture;
  let savedGetContext: unknown;
  beforeAll(async () => {
    H = await mountGameUI();
    const proto = H.win.HTMLCanvasElement.prototype;
    savedGetContext = proto.getContext;
    proto.getContext = () => ({
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: () => {},
    });
  });
  afterAll(() => {
    H.win.HTMLCanvasElement.prototype.getContext = savedGetContext;
    H?.teardown();
  });

  /** The UI on a fresh renderer; `retain` wires the host as main.ts does. */
  function host(retain: boolean) {
    const r = programCountingRenderer();
    const sm = new SceneManager();
    sm.renderer = r.renderer as unknown as THREE.WebGLRenderer;
    const player = figure();
    H.ui.setUIHost({
      renderer: r.renderer,
      playerModel: player,
      ...(retain ? { retainPrograms: () => { sm.programRetention.retainNew(); } } : {}),
    });
    return { ...r, sm, player };
  }
  const paperdoll = () => H.ui.renderPaperdollToElement(H.win.document.createElement('div'), 224, 214);
  const examine = (model: THREE.Group) => {
    const canvas = H.win.document.createElement('canvas');
    canvas.width = 120; canvas.height = 140;
    H.ui.renderExaminePreview(canvas, model);
  };

  it('the problem: without retention every paperdoll redraw compiles the doll\'s programs again', () => {
    const h = host(false);
    paperdoll();
    expect(h.stats.compiles).toBe(2);
    expect(h.programs).toHaveLength(0); // destroyed with the doll's copies
    paperdoll();
    expect(h.stats.draws).toBe(2);
    expect(h.stats.compiles).toBe(4);
  });

  it('the problem: without retention every examine redraw compiles the figure\'s programs again', () => {
    const h = host(false);
    const model = figure();
    examine(model);
    examine(model);
    expect(h.stats.draws).toBe(2);
    expect(h.stats.compiles).toBe(4);
  });

  it('paperdoll: two redraws compile each program once', () => {
    const h = host(true);
    paperdoll();
    paperdoll();
    expect(h.stats.draws).toBe(2);
    expect(h.stats.compiles).toBe(2);
    expect(h.sm.programRetention.size).toBe(2);
    // The copies are still disposed: only the retention's own reference is left.
    expect(h.programs.map((p) => p.usedTimes)).toEqual([1, 1]);
  });

  it('paperdoll: the part-blink redraw (per-part lighting) reuses them too', () => {
    const h = host(true);
    paperdoll();
    H.ui.renderPaperdollToElement(H.win.document.createElement('div'), 224, 214, { parts: null, levels: { ambient: 1, diffuse: 1 } });
    expect(h.stats.compiles).toBe(2);
  });

  it('examine: two redraws compile each program once, and the copies are disposed', () => {
    const h = host(true);
    const model = figure();
    examine(model);
    examine(model);
    expect(h.stats.compiles).toBe(2);
    expect(h.programs.map((p) => p.usedTimes)).toEqual([1, 1]);
  });

  it('a material whose program key changed gets its own program; nothing stale is handed back', () => {
    const h = host(true);
    paperdoll();
    // The player's second part stops being transparent: a different key.
    ((h.player.children[1] as THREE.Mesh).material as THREE.Material).transparent = false;
    paperdoll();
    // Both parts now share the opaque program; the transparent one stays linked, unused.
    expect(h.stats.compiles).toBe(2);
    expect(h.programs.find((p) => p.key.endsWith('true'))?.usedTimes).toBe(1);
    (h.player.children[0] as THREE.Mesh).material = new THREE.MeshBasicMaterial();
    paperdoll();
    expect(h.stats.compiles).toBe(3);
  });

  it('a host without the hook (DOM tests, pre-world) still draws', () => {
    const h = host(false);
    expect(() => paperdoll()).not.toThrow();
    expect(h.stats.draws).toBe(1);
  });
});
