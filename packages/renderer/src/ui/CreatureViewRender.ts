/**
 * The offscreen draw behind the UI's CreatureMode viewports (the chargen
 * appearance / summary views, the barber's gmCG3DView, the examine
 * portrait): the scene CreatureMode lights — m_clrAmbientLight (0.3, 0.3,
 * 0.3) plus ONE DISTANT_LIGHT (UIElement_Viewport::SetLight) — rendered to
 * a target and copied, sRGB-encoded, into a 2D canvas.
 */
import * as THREE from 'three';
import { currentObjectAmbientScale } from '../models/RetailLighting.js';
import { CREATURE_MODE_AMBIENT } from './ChargenAppearanceView.js';
import { copyRenderTargetToImageData, distantLightPosition, type AcVec3 } from './CreatureViewCamera.js';

/**
 * A CreatureMode scene holding `model`: the viewport's ambient 0.3 (the
 * object materials scale the scene ambient by the world's
 * (amb + 0.2·dir) / amb factor, so it is divided back out) and the
 * DISTANT_LIGHT of `intensity` travelling along the AC `direction`.
 */
export function buildCreatureModeScene(model: THREE.Object3D, direction: AcVec3, intensity: number): THREE.Scene {
  const scene = new THREE.Scene();
  scene.background = null;
  const ambientScale = currentObjectAmbientScale();
  scene.add(new THREE.AmbientLight(0xffffff, CREATURE_MODE_AMBIENT / (ambientScale > 0 ? ambientScale : 1)));
  const dir = new THREE.DirectionalLight(0xffffff, intensity);
  const lp = distantLightPosition(direction);
  dir.position.set(lp[0], lp[1], lp[2]);
  dir.target.position.set(0, 0, 0);
  scene.add(dir);
  scene.add(dir.target);
  scene.add(model);
  return scene;
}

/**
 * PERF.prewarm-lightless-variants — what a program drawn in a CreatureMode
 * viewport is keyed on besides its material: this scene's lights (ambient +
 * one directional, no point lights), no fog, and a render target (linear
 * colour space, where the canvas is sRGB). The cover warm compiles the
 * viewport figures' programs against it (models/PlayWarmSet `viewport`,
 * RendererWarmup WARM_VIEW_KEY). The paperdoll's scene (GameUI
 * renderPaperdollToElement) has the same lights. Nothing is drawn into the target.
 */
export function creatureModeWarmView(): { scene: THREE.Scene; target: THREE.WebGLRenderTarget } {
  return {
    scene: buildCreatureModeScene(new THREE.Group(), [0, 1, 0], 1),
    target: new THREE.WebGLRenderTarget(1, 1, { format: THREE.RGBAFormat }),
  };
}

/**
 * The renderer's WebGL context is lost right now (a GPU reset, a driver
 * crash, the browser reclaiming the context). Its draws and reads are
 * no-ops then: a readback returns zeros.
 */
export function rendererContextLost(renderer: Pick<THREE.WebGLRenderer, 'getContext'>): boolean {
  try {
    return renderer.getContext()?.isContextLost?.() === true;
  } catch {
    return false;
  }
}

/** Offscreen view renders since the page loaded (each makes a render target and reads it back). */
let viewRenders = 0;

/**
 * TELEM.resource-beat — how many offscreen view renders (chargen views, the paperdoll, the barber) this page
 * has made. Each is a render target made, drawn, read back and disposed on the game's renderer, so a count
 * that climbs by thousands between beats in the world is a view redrawing every frame behind the game
 * (BUG.preworld-dom-survives-world).
 */
export function viewRenderCount(): number { return viewRenders; }

/**
 * Render `scene` from `camera` offscreen at the canvas size and copy it into
 * the canvas (transparent clear). False, and the canvas untouched, while the
 * renderer's context is lost: the readback would be all zeros and would wipe
 * the last good frame. The view redraws when the context comes back
 * (GameUI.redrawRendererViews).
 */
export function renderSceneToCanvas(
  renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, canvas: HTMLCanvasElement,
): boolean {
  if (rendererContextLost(renderer)) return false;
  const w = canvas.width, h = canvas.height;
  viewRenders++;
  const renderTarget = new THREE.WebGLRenderTarget(w, h, { format: THREE.RGBAFormat });
  const prevTarget = renderer.getRenderTarget();
  const prevAlpha = renderer.getClearAlpha();
  renderer.setClearAlpha(0);
  renderer.setRenderTarget(renderTarget);
  renderer.clear();
  renderer.render(scene, camera);
  renderer.setRenderTarget(prevTarget);
  renderer.setClearAlpha(prevAlpha);

  const pixels = new Uint8Array(w * h * 4);
  renderer.readRenderTargetPixels(renderTarget, 0, 0, w, h, pixels);
  renderTarget.dispose();
  // Lost during the draw: keep what the canvas showed.
  if (rendererContextLost(renderer)) return false;
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  const imageData = ctx.createImageData(w, h);
  // VISUAL.paperdoll-doll-dark — the target holds linear colour.
  copyRenderTargetToImageData(pixels, w, h, imageData.data);
  ctx.putImageData(imageData, 0, 0);
  return true;
}
