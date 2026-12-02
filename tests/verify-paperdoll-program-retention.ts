/**
 * PERF.paperdoll-equip-relink - with the inventory open, every equip / unequip redraws the paperdoll
 * (GameUI.renderPaperdollToElement) from fresh material copies that are disposed right after the draw. Their
 * programs have keys no world material shares (the doll's CreatureMode rig: one ambient, one distant light), so
 * disposing the copies destroyed the programs too, and the next redraw relinked them on the main thread (live,
 * RTX 4080, 2026-12-01: 3 links and 12-19 ms per draw, two draws per equip). The doll now hands its programs to the
 * session's ProgramRetention (UIHost.retainPrograms) between the draw and the dispose. The examine portrait
 * (GameUI.renderExaminePreview) draws the same rig from copies it disposes the same way, and does the same.
 *
 * The fake renderer below keeps three.js r186's program bookkeeping (WebGLPrograms.acquireProgram /
 * releaseProgram): one program per cache key, reference-counted per material, destroyed when its last material
 * is disposed.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as THREE from 'three';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { applyRetailLighting } from '../packages/renderer/src/models/RetailLighting.js';
import { ProgramRetention, type RetainableProgram } from '../packages/renderer/src/scene/ProgramRetention.js';

type FakeProgram = RetainableProgram & { key: string; destroyed: boolean };

/** three.js's program cache, reduced to its bookkeeping, driven by the materials a render draws. */
class FakeProgramCache {
  readonly programs: FakeProgram[] = [];
  links = 0;
  private readonly byMaterial = new WeakMap<THREE.Material, FakeProgram>();

  draw(material: THREE.Material, lightsKey: string): void {
    if (this.byMaterial.has(material)) return;
    const key = `${material.type}|${material.customProgramCacheKey()}|${lightsKey}`;
    let p = this.programs.find((x) => x.key === key);
    if (p) p.usedTimes++;
    else {
      p = { key, usedTimes: 1, destroyed: false };
      this.links++;
      this.programs.push(p);
    }
    this.byMaterial.set(material, p);
    const prog = p;
    material.addEventListener('dispose', () => this.release(prog));
  }

  private release(p: FakeProgram): void {
    if (--p.usedTimes !== 0) return;
    const i = this.programs.indexOf(p);
    this.programs[i] = this.programs[this.programs.length - 1];
    this.programs.pop();
    p.destroyed = true;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1568, innerHeight: 775 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'HTMLCanvasElement', 'Node', 'Event', 'MouseEvent'] as const;

/** A player figure with two retail-lit parts (body and boots), as MaterialFactory builds them. */
function playerFigure(): THREE.Group {
  const g = new THREE.Group();
  for (const y of [0.9, 0.1]) {
    const part = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), applyRetailLighting(new THREE.MeshLambertMaterial(), 'object'));
    part.position.set(0, y, 0);
    g.add(part);
  }
  return g;
}

describe('PERF.paperdoll-equip-relink - the paperdoll keeps its shader programs between redraws (happy-dom, fake renderer)', () => {
  const saved: Record<string, unknown> = {};
  let savedGetContext: unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let GameUI: any;

  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    const proto = domWindow.HTMLCanvasElement.prototype;
    savedGetContext = proto.getContext;
    proto.getContext = () => ({
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: () => {},
    });
    ({ GameUI } = await import('../packages/renderer/src/ui/GameUI.js'));
  });

  afterAll(() => {
    domWindow.HTMLCanvasElement.prototype.getContext = savedGetContext;
    restoreDomGlobals(DOM_GLOBALS, saved);
  });

  /** A GameUI whose paperdoll draws through `cache`; `retain` wires UIHost.retainPrograms to a ProgramRetention over it. */
  function setup(retain: boolean) {
    const cache = new FakeProgramCache();
    const renderer = {
      getRenderTarget: () => null, setRenderTarget: () => {}, getClearAlpha: () => 1, setClearAlpha: () => {},
      clear: () => {}, readRenderTargetPixels: () => {},
      info: { programs: cache.programs },
      render: (scene: THREE.Scene) => {
        // The light counts are part of three's program key: the doll's rig differs from the world's.
        let amb = 0, dir = 0;
        scene.traverse((o) => { if ((o as THREE.AmbientLight).isAmbientLight) amb++; if ((o as THREE.DirectionalLight).isDirectionalLight) dir++; });
        scene.traverse((o) => {
          const m = o as THREE.Mesh;
          if (!m.isMesh || !m.material) return;
          for (const mat of Array.isArray(m.material) ? m.material : [m.material]) cache.draw(mat, `amb${amb}dir${dir}`);
        });
      },
    };
    const retention = new ProgramRetention(() => cache.programs);
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const ui = new GameUI(container);
    ui.setUIHost({
      renderer: renderer as never,
      playerModel: playerFigure(),
      ...(retain ? { retainPrograms: () => { retention.retainNew(); } } : {}),
    } as never);
    return { ui, cache };
  }

  const redraw = (ui: { renderPaperdollToElement: (el: HTMLElement, w: number, h: number) => void }, n: number) => {
    for (let i = 0; i < n; i++) ui.renderPaperdollToElement(domWindow.document.createElement('div'), 224, 214);
  };

  it('control: without a retainPrograms host, every redraw relinks the doll\'s program (the hitch)', () => {
    const { ui, cache } = setup(false);
    redraw(ui, 5);
    expect(cache.links).toBe(5);
    expect(cache.programs.length).toBe(0); // destroyed with the copies each time
  });

  it('with retainPrograms wired, the doll links its program once and every later redraw reuses it', () => {
    const { ui, cache } = setup(true);
    redraw(ui, 1);
    expect(cache.links).toBe(1);
    expect(cache.programs.length).toBe(1);
    expect(cache.programs[0].destroyed).toBe(false);
    redraw(ui, 4);
    expect(cache.links).toBe(1);
    expect(cache.programs.length).toBe(1);
  });

  /** The examine portrait's redraws (renderExaminePreview), each from a fresh figure as an appraisal builds one. */
  const examine = (ui: { renderExaminePreview: (c: HTMLCanvasElement, m: THREE.Group) => void }, n: number) => {
    for (let i = 0; i < n; i++) {
      const canvas = domWindow.document.createElement('canvas');
      canvas.width = 120; canvas.height = 140;
      ui.renderExaminePreview(canvas, playerFigure());
    }
  };

  it('control: without a retainPrograms host, every examine portrait redraw relinks its program', () => {
    const { ui, cache } = setup(false);
    examine(ui, 5);
    expect(cache.links).toBe(5);
    expect(cache.programs.length).toBe(0);
  });

  it('with retainPrograms wired, the examine portrait links its program once and every later redraw reuses it', () => {
    const { ui, cache } = setup(true);
    examine(ui, 1);
    expect(cache.links).toBe(1);
    expect(cache.programs.length).toBe(1);
    expect(cache.programs[0].destroyed).toBe(false);
    examine(ui, 4);
    expect(cache.links).toBe(1);
    expect(cache.programs.length).toBe(1);
  });
});
