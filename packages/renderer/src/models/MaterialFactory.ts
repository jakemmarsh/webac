import * as THREE from 'three';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { Surface, SurfaceType } from '@ac/dat-parser/file-types/Surface.js';
import type { TextureManager } from './TextureManager.js';
import { applyRetailLighting, CLIP_LIST_KEY, SURFACE_LUMINOSITY_KEY } from './RetailLighting.js';
import { applySamplerBias } from './TextureSamplerPrefs.js';
import { markSharedMaterial } from './MaterialOwnership.js';
import { datMissEpoch, noDatMissSince } from '@ac/dat-parser/streaming/DatMiss.js';

/**
 * MaterialFactory — creates Three.js materials from AC Surface definitions.
 * Loads Surface data from portal.dat, resolves textures via TextureManager,
 * and applies transparency/luminosity/diffuse properties.
 */
/**
 * VISUAL.night-sky-clouds-vs-retail — whether retail blends a surface
 * additively (D3D SRCALPHA/ONE or ONE/ONE). `D3DPolyRender::SetSurface`
 * @ 0059c4d0 picks the Additive (0x10000) destination factor first, but a
 * Translucent (0x10) surface that is also alpha-tested (Base1ClipMap 0x4)
 * is then forced to SRCALPHA/INVSRCALPHA with the alpha test off. In the EoL
 * portal.dat that is exactly one surface: the Cloudy/Rainy cloud dome's
 * 0x08000023 (type 0x10114), which therefore composites like any alpha
 * cloud layer instead of glowing over the stars.
 */
export function surfaceBlendsAdditive(type: number): boolean {
  return surfaceDrawState(type).dst === D3DBlend.One;
}

/** The D3DBLEND factors D3DPolyRender::SetSurface @ 0059c4d0 chooses between. */
export const D3DBlend = { Zero: 1, One: 2, SrcAlpha: 5, InvSrcAlpha: 6 } as const;
export type D3DBlendFactor = (typeof D3DBlend)[keyof typeof D3DBlend];

/** D3DPolyRender::s_256AlphaTestRef (globals.tsv: 100) — palettized textures. */
export const ALPHA_TEST_REF_256 = 100;
/** D3DPolyRender::s_ddsAlphaTestRef (globals.tsv: 200) — every other texture. */
export const ALPHA_TEST_REF_DDS = 200;

/** The render state SetSurface leaves for one surface batch. */
export interface SurfaceDrawState {
  /** SetAlphaBlendEnable. */
  blend: boolean;
  src: D3DBlendFactor;
  dst: D3DBlendFactor;
  /** SetAlphaTestEnable (ALPHATESTFUNC_GREATEREQUAL against the test ref). */
  alphaTest: boolean;
  /** SetDepthBufferMode(zfunc, depthWrite) → D3DRS_ZWRITEENABLE. */
  depthWrite: boolean;
  /** SetFFFogAlphaDisabled(!fog) → D3DRS_FOGENABLE. */
  fog: boolean;
}

/**
 * RENDER.translucent-writes-depth — `D3DPolyRender::SetSurface` @ 0059c4d0's
 * blend / alpha-test / depth-write decision for a surface type, with the
 * per-draw inputs at their normal values (param_4 false: RenderPrefs
 * MultiPassAlpha is false; `skipChk` 0; no part material alpha — a faded
 * part is ObjectTranslucency's business):
 *
 *  - Alpha 0x100 → SRCALPHA / (Additive ? ONE : INVSRCALPHA), blended;
 *    else no InvAlpha 0x200 → ONE / (Additive ? ONE, blended : ZERO, opaque);
 *    else InvAlpha → INVSRCALPHA / (Additive ? ONE : SRCALPHA), blended.
 *  - Base1ClipMap 0x4 → alpha test on, blend on (ONE / INVSRCALPHA when
 *    nothing above blended).
 *  - Translucent 0x10 → when not blended yet or alpha-tested:
 *    SRCALPHA / INVSRCALPHA, blended, alpha test OFF (curr_alpha =
 *    1 − translucency, whatever its value — 0 included).
 *  - depth write = alpha-tested || not blended (`local_8`).
 *  - fog off for Additive (SetFFFogAlphaDisabled(true)).
 */
export function surfaceDrawState(type: number): SurfaceDrawState {
  const additive = (type & SurfaceType.Additive) !== 0;
  let src: D3DBlendFactor;
  let dst: D3DBlendFactor;
  let blend: boolean;
  if ((type & SurfaceType.Alpha) !== 0) {
    src = D3DBlend.SrcAlpha; dst = additive ? D3DBlend.One : D3DBlend.InvSrcAlpha; blend = true;
  } else if ((type & SurfaceType.InvAlpha) === 0) {
    src = D3DBlend.One;
    if (additive) { dst = D3DBlend.One; blend = true; } else { dst = D3DBlend.Zero; blend = false; }
  } else {
    src = D3DBlend.InvSrcAlpha; dst = additive ? D3DBlend.One : D3DBlend.SrcAlpha; blend = true;
  }
  let alphaTest = false;
  if ((type & SurfaceType.Base1ClipMap) !== 0) {
    if (!blend) { src = D3DBlend.One; dst = D3DBlend.InvSrcAlpha; }
    blend = true;
    alphaTest = true;
  }
  if ((type & SurfaceType.Translucent) !== 0 && (!blend || alphaTest)) {
    src = D3DBlend.SrcAlpha; dst = D3DBlend.InvSrcAlpha; blend = true; alphaTest = false;
  }
  return { blend, src, dst, alphaTest, depthWrite: alphaTest || !blend, fog: !additive };
}

/**
 * SetSurface's alpha-test ref as a three.js `alphaTest` (both keep alpha >= ref):
 * s_256AlphaTestRef when the texture is palettized (ImgTex::m_pPalette set),
 * s_ddsAlphaTestRef otherwise (TextureManager tags `userData.acPaletted`).
 */
export function alphaTestRefFor(texture: THREE.Texture | null): number {
  const paletted = texture?.userData?.acPaletted === true;
  return (paletted ? ALPHA_TEST_REF_256 : ALPHA_TEST_REF_DDS) / 255;
}

const THREE_FACTOR: Record<D3DBlendFactor, THREE.BlendingDstFactor> = {
  [D3DBlend.Zero]: THREE.ZeroFactor,
  [D3DBlend.One]: THREE.OneFactor,
  [D3DBlend.SrcAlpha]: THREE.SrcAlphaFactor,
  [D3DBlend.InvSrcAlpha]: THREE.OneMinusSrcAlphaFactor,
};

/**
 * RENDER.clip-map-deferral — which of retail's delayed lists a surface's
 * batch goes to. D3DPolyRender::ConstructMesh @ 0059dfa0 tags each batch:
 * Alpha / InvAlpha / Additive (0x10300) → 2, else Base1ClipMap → 8, else
 * Translucent → 4, else 0; DrawMesh @ 0059d4a0 delays a batch whose tag is
 * in s_AlphaDelayMask (.data 0x820d88 = 14) — tag 8 to the CLIP list, 2 / 4
 * to the ALPHA list (AddMeshToAlphaList @ 0059c230) — and FlushAlphaList
 * @ 0059d2e0 draws the clip list, then the alpha list, after the scene.
 */
export function surfaceDelayList(type: number): 'none' | 'clip' | 'alpha' {
  if ((type & (SurfaceType.Alpha | SurfaceType.InvAlpha | SurfaceType.Additive)) !== 0) return 'alpha';
  if ((type & SurfaceType.Base1ClipMap) !== 0) return 'clip';
  if ((type & SurfaceType.Translucent) !== 0) return 'alpha';
  return 'none';
}

/**
 * The renderOrder band for the clip list: in three's transparent list (drawn
 * after every opaque draw) it comes before the alpha list's draws at
 * renderOrder 0, after the before-world sky objects (-50…) and the terrain
 * overlays (-1 + rank/1000), as FlushAlphaList draws clip before alpha.
 *
 * RENDER.alpha-list-order — within a list retail does NOT sort: AddMeshToAlphaList
 * @ 0059c230 appends and FlushAlphaList @ 0059d2e0 draws in insertion order.
 * The insertion order is the draw traversal, which is back to front: LScape::
 * draw @ 00506330 walks block_draw_list from its END (get_block_order puts the
 * viewer's block first), and CLandBlock::calc_draw_order @ 00530300 fills
 * draw_array from the end with the closest cell last, which DrawBlock walks
 * forward. So three's default transparent sort (renderOrder, then far-to-near
 * by object) is the closest match and is kept. What still differs: retail is
 * back-to-front per 24 m land cell with the cell's object-list order inside it
 * (we sort per object / per InstancedMesh pool, whose instances keep pool
 * order); and DrawBuilding @ 0059f2a0 / PView::DrawCells flush the lists
 * (FlushAlphaList(0)) mid-frame, and DrawBlock does whenever a list nears 2250
 * of its 3000 slots (`flush` .data 0x820ed0 = 0.75) — retail's clip-before-alpha
 * holds per flush segment, ours across the whole frame.
 */
export const CLIP_LIST_RENDER_ORDER = -0.5;

/** userData key on a material: its batch is in retail's clip list (prepareSurfaceMesh; defined beside its RetailLighting reader). */
export { CLIP_LIST_KEY };
/** userData key on a material: its alpha-test ref follows the bound texture (prepareSurfaceMesh). */
export const AUTO_ALPHA_REF_KEY = 'acAutoAlphaRef';
/**
 * userData key on a material: its blend comes only from the surface's Translucent bit (no Alpha / InvAlpha /
 * Additive / Base1ClipMap, no particle fade) and its texture has no cut-out texels, so it draws a solid shape at
 * `opacity` = 1 - translucency. Enhanced shadows read it (shadows/casters.ts: such a surface casts at
 * SH_MIN_TRANSLUCENT_CASTER_OPACITY or more). A part fade (ObjectTranslucency) is checked there, not here.
 */
export const TRANSLUCENT_SURFACE_KEY = 'acTranslucentSurface';

/** texture.userData key: the RGBA image has a texel with alpha below 128 (cached by textureHasCutouts). */
const TEXTURE_CUTOUTS_KEY = 'acHasCutouts';

/**
 * Whether a texture draws see-through texels: any alpha below 128 in its RGBA image. A Translucent surface
 * blends with SRCALPHA, so those texels are holes in the colour pass, while three's shadow depth pass (no
 * alpha test) would draw them solid. An image that is not readable RGBA counts as having cut-outs. Scanned
 * once per texture, and only for Translucent-only surfaces. The result is cached on the image first scanned
 * (TextureSamplerPrefs may re-image the texture at another level later): on the EoR dats the portal, highres and
 * detail-shifted levels tag the same 218 of 229 Translucent-only surfaces (review probe, 2026-12-01).
 */
export function textureHasCutouts(texture: THREE.Texture): boolean {
  const cached = texture.userData?.[TEXTURE_CUTOUTS_KEY];
  if (typeof cached === 'boolean') return cached;
  const img = texture.image as { data?: unknown; width?: number; height?: number } | null;
  let cut = true;
  if (img && img.data instanceof Uint8Array && img.width && img.height && img.data.length >= img.width * img.height * 4) {
    cut = false;
    const d = img.data;
    for (let i = 3; i < d.length; i += 4) if (d[i] < 128) { cut = true; break; }
  }
  if (texture.userData) texture.userData[TEXTURE_CUTOUTS_KEY] = cut;
  return cut;
}

/** The three.js material state SetSurface leaves for a surface. */
export interface SurfaceMaterialState {
  transparent: boolean;
  depthWrite: boolean;
  depthFunc: THREE.DepthModes;
  alphaTest: number;
  blending: THREE.Blending;
  blendSrc?: THREE.BlendingSrcFactor;
  blendDst?: THREE.BlendingDstFactor;
  blendEquation?: THREE.BlendingEquation;
  opacity?: number;
  /** One draw for a double-sided material (retail's CULL_NONE copy is in the same batch). */
  forceSinglePass: boolean;
  /** The batch is in retail's clip list (CLIP_LIST_RENDER_ORDER). */
  clipList: boolean;
  /** The blend comes only from the Translucent bit (TRANSLUCENT_SURFACE_KEY). */
  translucentOnly: boolean;
}

/**
 * SetSurface @ 0059c4d0 as three.js material state.
 *  - `zfuncVal` (.data 0x820e1c = 2 = DEPTHTEST_LESS, never written) → LessDepth.
 *  - `materialHasAlpha`: the part's CMaterial has an alpha below 1
 *    (CMaterial::CheckAlphaValues @ 005396a0 — a fading part / particle).
 *    Unless the surface already blends without an alpha test, SetSurface
 *    then forces SRCALPHA/INVSRCALPHA with the alpha test off; either way
 *    depth writes are off (`local_8 = false`).
 *  - A delayed CLIP-list batch draws after the opaque pass: transparent
 *    (three's after-opaque list) at CLIP_LIST_RENDER_ORDER, with its own
 *    ONE/INVSRCALPHA blend, alpha test and depth write.
 */
export function surfaceMaterialState(
  type: number,
  translucency: number,
  texture: THREE.Texture | null,
  materialHasAlpha = false,
): SurfaceMaterialState {
  let state = surfaceDrawState(type);
  if (materialHasAlpha) {
    state = state.blend && !state.alphaTest
      ? { ...state, depthWrite: false }
      : { ...state, blend: true, src: D3DBlend.SrcAlpha, dst: D3DBlend.InvSrcAlpha, alphaTest: false, depthWrite: false };
  }
  const out: SurfaceMaterialState = {
    transparent: state.blend,
    depthWrite: state.depthWrite,
    depthFunc: THREE.LessDepth,
    alphaTest: state.alphaTest && texture ? alphaTestRefFor(texture) : 0,
    blending: THREE.NormalBlending,
    forceSinglePass: true,
    clipList: !materialHasAlpha && surfaceDelayList(type) === 'clip',
    translucentOnly: !materialHasAlpha && (type & SurfaceType.Translucent) !== 0
      && (type & (SurfaceType.Alpha | SurfaceType.InvAlpha | SurfaceType.Additive | SurfaceType.Base1ClipMap)) === 0
      && (texture === null || !textureHasCutouts(texture)),
  };
  // curr_alpha: (1 − translucency) × 255 for a Translucent surface (SetSurface :399158).
  if ((type & SurfaceType.Translucent) !== 0) out.opacity = 1 - translucency;
  if (!state.blend) return out;
  if (state.src === D3DBlend.SrcAlpha && state.dst === D3DBlend.InvSrcAlpha) {
    out.blending = THREE.NormalBlending;
  } else if (state.src === D3DBlend.SrcAlpha && state.dst === D3DBlend.One) {
    out.blending = THREE.AdditiveBlending;
  } else {
    out.blending = THREE.CustomBlending;
    out.blendSrc = THREE_FACTOR[state.src] as THREE.BlendingSrcFactor;
    out.blendDst = THREE_FACTOR[state.dst];
    out.blendEquation = THREE.AddEquation;
  }
  return out;
}

/** Write a SurfaceMaterialState onto a material (and tag it for prepareSurfaceMesh). */
export function applySurfaceMaterialState(mat: THREE.Material, st: SurfaceMaterialState): void {
  mat.transparent = st.transparent;
  mat.depthWrite = st.depthWrite;
  mat.depthFunc = st.depthFunc;
  mat.alphaTest = st.alphaTest;
  mat.blending = st.blending;
  if (st.blendSrc !== undefined) mat.blendSrc = st.blendSrc;
  if (st.blendDst !== undefined) mat.blendDst = st.blendDst;
  if (st.blendEquation !== undefined) mat.blendEquation = st.blendEquation;
  if (st.opacity !== undefined) mat.opacity = st.opacity;
  mat.forceSinglePass = st.forceSinglePass;
  if (st.clipList) mat.userData[CLIP_LIST_KEY] = true;
  if (st.alphaTest > 0) mat.userData[AUTO_ALPHA_REF_KEY] = true;
  if (st.translucentOnly) mat.userData[TRANSLUCENT_SURFACE_KEY] = true;
  else delete mat.userData[TRANSLUCENT_SURFACE_KEY];
}

/**
 * RENDER.alpha-ref-follows-bound-texture — SetSurface reads the ref from the
 * texture BOUND for the draw (`curr_texture_is_set`, `m_pPalette`): when
 * Very High swaps a palettized portal texture for its DXT highres level
 * (TextureSamplerPrefs.applyTo re-tags `userData.acPaletted`), the ref moves
 * from 100 to 200. Runs per draw for the material actually used, leaving a
 * faded material's alpha test (0) alone.
 *
 * RENDER.alpha-ref-hook-on-clones — installed on Material.prototype, so
 * EVERY copy of a surface material syncs: cell / detail / owned / authored
 * copies, the examine and paperdoll figures, held-item copies, instancer
 * clones — Material.clone() keeps userData (the AUTO_ALPHA_REF_KEY tag)
 * but not an instance's own hooks, and a mesh-level hook is lost by any
 * mesh built outside the mesh factories.
 */
export function syncSurfaceAlphaRef(material: THREE.Material): void {
  if (material.alphaTest <= 0 || !material.userData?.[AUTO_ALPHA_REF_KEY]) return;
  const ref = alphaTestRefFor((material as THREE.MeshBasicMaterial).map ?? null);
  if (material.alphaTest !== ref) material.alphaTest = ref;
}

const ALPHA_REF_HOOK = Symbol.for('acjs.surfaceAlphaRefHook');
{
  const proto = THREE.Material.prototype as THREE.Material & { [ALPHA_REF_HOOK]?: true };
  if (!proto[ALPHA_REF_HOOK]) {
    const base = proto.onBeforeRender;
    proto.onBeforeRender = function (this: THREE.Material, ...args: Parameters<THREE.Material['onBeforeRender']>): void {
      syncSurfaceAlphaRef(this);
      surfaceMaterialHooks.sync?.(this, args[0]);
      base.apply(this, args);
    };
    proto[ALPHA_REF_HOOK] = true;
  }
}

/**
 * Per-mesh half of SetSurface's state: a clip-list material's mesh draws in
 * the clip band (CLIP_LIST_RENDER_ORDER), a batch-ordered GfxObj's sub-mesh
 * at its batch's order. Object3D.clone() copies renderOrder, so mesh clones
 * keep it. Call where a mesh is made from MaterialFactory materials
 * (ModelRenderer, EnvCellRenderer, the instancers).
 */
export function prepareSurfaceMesh(mesh: THREE.Mesh, renderOrderBase = 0): void {
  const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  if (list.some(m => m?.userData?.[CLIP_LIST_KEY])) mesh.renderOrder = CLIP_LIST_RENDER_ORDER + renderOrderBase;
  else if (renderOrderBase !== 0) mesh.renderOrder = renderOrderBase;
  if (surfaceMaterialHooks.sync) for (const m of list) if (m) surfaceMaterialHooks.sync(m, null);
  if (surfaceMeshHooks.prepared) {
    try { surfaceMeshHooks.prepared(mesh); } catch (err) {
      if (!surfaceMeshHookLogged) { surfaceMeshHookLogged = true; console.error('[gfx] surface mesh hook failed (further failures not logged)', err); }
    }
  }
}

/**
 * DreamWeave hook point (Enhanced Graphics Phase 4): called at the end of every prepareSurfaceMesh (all
 * four mesh factories), once per mesh. Null upstream and in Classic. It runs once per mesh at creation, never
 * per frame: O(1), plus at most one O(V) bounding sphere per geometry (three caches it on the geometry, and
 * frustum culling would compute it anyway). A throw is logged once and swallowed.
 */
export const surfaceMeshHooks: { prepared: ((mesh: THREE.Mesh) => void) | null } = { prepared: null };

/**
 * DreamWeave hook point (Enhanced Graphics, antialiased cut-out edges): called for every material draw from the
 * Material.prototype onBeforeRender above (with the renderer), and for each material of a mesh at
 * prepareSurfaceMesh (renderer null). Null upstream. It must stay a single test for a material it never touched.
 */
export const surfaceMaterialHooks: { sync: ((material: THREE.Material, renderer: THREE.WebGLRenderer | null) => void) | null } = { sync: null };
let surfaceMeshHookLogged = false;

/**
 * The renderOrder prepareSurfaceMesh gives a mesh drawing only `material`
 * (base 0): the clip band for a clip-list batch, else 0. A builder merging
 * batches into one mesh keeps the batches of one band together
 * (EnvCellRenderer, PERF.cell-surface-merge).
 */
export function surfaceRenderOrder(material: THREE.Material): number {
  return material.userData?.[CLIP_LIST_KEY] ? CLIP_LIST_RENDER_ORDER : 0;
}

/** userData tag: the magenta stand-in for a surface that is not in the DAT (never cached by content). */
const MISSING_SURFACE_KEY = 'acMissingSurface';
/** Probe-only (__acUniqueOverrideMaterials): an object's own material → the shared one it would draw now. */
const uniqueToShared = new WeakMap<THREE.Material, THREE.Material>();
/** A composite palette's hash, per array (one array serves every part of an object). */
const paletteHashes = new WeakMap<number[], string>();

function paletteHash(colors: number[]): string {
  let h = paletteHashes.get(colors);
  if (h === undefined) {
    // Two independent 32-bit FNV-1a style mixes + the length; samePalette confirms a hit.
    let a = 0x811c9dc5, b = 0x01000193 ^ colors.length;
    for (let i = 0; i < colors.length; i++) {
      const c = colors[i] >>> 0;
      a = Math.imul(a ^ c, 0x01000193);
      b = Math.imul(b ^ (c + i), 0x5bd1e995);
      b ^= b >>> 13;
    }
    h = `${colors.length}:${(a >>> 0).toString(36)}:${(b >>> 0).toString(36)}`;
    paletteHashes.set(colors, h);
  }
  return h;
}

function samePalette(a: number[] | undefined, b: number[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** PERF.override-material-share — the content key of an override material (MaterialFactory.getMaterial). */
export function overrideCacheKey(
  surfaceId: number, paletteOverride: number | undefined, textureOverrides: Map<number, number> | undefined,
  paletteColors: number[] | undefined, frontSide: boolean, clampUV: boolean,
): string {
  let tex = '';
  if (textureOverrides && textureOverrides.size > 0) {
    tex = [...textureOverrides].sort((x, y) => x[0] - y[0]).map(([k, v]) => `${k.toString(36)}>${v.toString(36)}`).join(',');
  }
  return `o:${surfaceId}:${paletteOverride ?? 0}${frontSide ? ':f' : ''}${clampUV ? ':c' : ''}|t:${tex}|p:${paletteColors ? paletteHash(paletteColors) : '-'}`;
}

export class MaterialFactory {
  private portalDb: DatDatabase;
  private textureManager: TextureManager;
  private materialCache = new Map<string, THREE.Material>();
  /** PERF.override-material-share — open object builds (innermost last). */
  private readonly buildScopes: Array<{ calls: Array<{ key: string; palette: number[] | undefined; mat: THREE.Material }>; epoch: number }> = [];
  /** PERF.override-material-share — each build sequence's materials, shared by the objects that repeat it. */
  private readonly objectSets = new Map<string, { mats: THREE.Material[]; palettes: Array<number[] | undefined> }>();

  constructor(portalDb: DatDatabase, textureManager: TextureManager) {
    this.portalDb = portalDb;
    this.textureManager = textureManager;
  }

  /**
   * Get or create a Three.js Material from a Surface ID (0x08xxxxxx).
   * Optional textureOverrides maps old SurfaceTexture IDs to new ones.
   * Optional paletteColors provides a composite palette for indexed textures.
   */
  getMaterial(
    surfaceId: number,
    paletteOverride?: number,
    textureOverrides?: Map<number, number>,
    paletteColors?: number[],
    /** Back-face culled (THREE.FrontSide) — a single-sided polygon's material (GfxObjGeometry.doubleSided). */
    frontSide = false,
    /** TEXADDRESS_CLAMP sampling — a batch with no stippled polygon (GfxObjGeometry.clampUV). */
    clampUV = false,
  ): THREE.Material {
    // When overrides are present the Material INSTANCE must stay unique:
    // applyTranslucency (ServerObjectManager.ts) mutates materials in place
    // per object, so sharing instances across characters would bleed ghost
    // translucency between them. ASSESS: the expensive part — the composite
    // palette texture decode + GPU upload — is now content-hash cached in
    // TextureManager.getTextureWithPalette, so this fresh Material object is
    // just a cheap JS wrapper around a cached texture.
    //
    // PERF.override-material-share (2026-11-16) — every per-object write
    // now copies a shared material first (MaterialOwnership.ownMeshMaterials:
    // translucency, script luminous / diffuse, texture scroll; SelectionLighting
    // and ViewerFade clone), so identical OBJECTS may share: inside a
    // ServerObjectManager build (beginObjectBuild / endObjectBuild) each call
    // is recorded, and an object whose whole sequence of calls matches an
    // earlier one's draws that object's materials, part for part. One
    // object's parts never share a material with each other (one per call,
    // as before), so three.js still draws an object's parts in their build
    // order (its opaque sort is material.id first): sharing a material
    // between two parts of one body reordered coplanar layers (5-9 px in a
    // same-frame A/B on the player's own model). Outside a build scope
    // (degrade levels built later, previews) it is one fresh material per
    // call, the old behaviour.
    if (textureOverrides || paletteColors) {
      const mat = this.buildOverrideMaterial(surfaceId, paletteOverride, textureOverrides, paletteColors, frontSide, clampUV);
      const scope = this.buildScopes[this.buildScopes.length - 1];
      if (scope) scope.calls.push({ key: overrideCacheKey(surfaceId, paletteOverride, textureOverrides, paletteColors, frontSide, clampUV), palette: paletteColors, mat });
      return mat;
    }

    const cacheKey = `${surfaceId}:${paletteOverride ?? 0}${frontSide ? ':f' : ''}${clampUV ? ':c' : ''}`;
    const cached = this.materialCache.get(cacheKey);
    if (cached) return cached;

    const epoch = datMissEpoch();
    const surface = this.loadSurface(surfaceId);
    const mat = surface
      ? this.createMaterialFromSurface(surface, paletteOverride, undefined, undefined, frontSide, clampUV)
      : applyRetailLighting(new THREE.MeshLambertMaterial({ color: 0xff00ff }), 'object');
    // RELEASE.dat-streaming — a material built while a streamed DAT file
    // (surface / texture / palette) was not resident yet stays uncached, so
    // the rebuild after it arrives makes the real one (DatMiss.ts).
    if (noDatMissSince(epoch)) this.cacheShared(cacheKey, mat);
    return mat;
  }

  private buildOverrideMaterial(
    surfaceId: number, paletteOverride: number | undefined, textureOverrides: Map<number, number> | undefined,
    paletteColors: number[] | undefined, frontSide: boolean, clampUV: boolean,
  ): THREE.Material {
    const surface = this.loadSurface(surfaceId);
    if (!surface) {
      const m = applyRetailLighting(new THREE.MeshLambertMaterial({ color: 0xff00ff }), 'object');
      m.userData[MISSING_SURFACE_KEY] = true;
      return m;
    }
    return this.createMaterialFromSurface(surface, paletteOverride, textureOverrides, paletteColors, frontSide, clampUV);
  }

  /**
   * PERF.override-material-share — open an object build: the override
   * materials made until the matching endObjectBuild are recorded. Builds
   * nest (a held item built inside its holder's build records into its own).
   */
  beginObjectBuild(): void {
    this.buildScopes.push({ calls: [], epoch: datMissEpoch() });
  }

  /**
   * Close the build opened last. When an earlier object made exactly the
   * same sequence of override materials (same content keys in the same
   * order, the palettes compared colour by colour), `root`'s meshes switch
   * to that object's materials, index for index, and the fresh ones are
   * disposed; otherwise this object's materials become the set later
   * identical objects share (marked shared: per-object writes copy them).
   * A build that met a DAT miss is left alone (its rebuild comes later).
   */
  endObjectBuild(root: THREE.Object3D | null): void {
    const scope = this.buildScopes.pop();
    if (!scope || scope.calls.length === 0 || !root) return;
    if (!noDatMissSince(scope.epoch) || scope.calls.some(c => c.mat.userData[MISSING_SURFACE_KEY] === true)) return;
    const signature = scope.calls.map(c => c.key).join('\n');
    const set = this.objectSets.get(signature);
    const probe = (globalThis as { __acUniqueOverrideMaterials?: boolean }).__acUniqueOverrideMaterials === true;
    if (set && set.mats.length === scope.calls.length && scope.calls.every((c, i) => samePalette(set.palettes[i], c.palette))) {
      const swap = new Map<THREE.Material, THREE.Material>();
      scope.calls.forEach((c, i) => swap.set(c.mat, set.mats[i]));
      if (probe) { for (const [own, shared] of swap) uniqueToShared.set(own, shared); return; }
      const replaced = new Set<THREE.Material>();
      root.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh || !mesh.material) return;
        if (Array.isArray(mesh.material)) {
          if (mesh.material.some(m => swap.has(m))) mesh.material = mesh.material.map(m => { const t = swap.get(m); if (t) replaced.add(m); return t ?? m; });
        } else {
          const t = swap.get(mesh.material);
          if (t) { replaced.add(mesh.material); mesh.material = t; }
        }
      });
      for (const m of replaced) m.dispose();
      return;
    }
    if (set) return; // a palette-hash collision: this object keeps its own (the old behaviour)
    const entry = { mats: scope.calls.map(c => c.mat), palettes: scope.calls.map(c => c.palette) };
    this.objectSets.set(signature, entry);
    for (const m of entry.mats) {
      markSharedMaterial(m);
      const evict = (): void => {
        m.removeEventListener('dispose', evict);
        if (this.objectSets.get(signature) === entry) this.objectSets.delete(signature);
      };
      m.addEventListener('dispose', evict);
    }
  }

  /**
   * tools/probe-override-share-ab.ts — with `__acUniqueOverrideMaterials` set,
   * endObjectBuild leaves every object on its own materials (the old
   * behaviour) and remembers here the shared one each would draw now.
   */
  sharedOverrideFor(unique: THREE.Material): THREE.Material | null {
    return uniqueToShared.get(unique) ?? null;
  }

  /** The object material sets held (tests / probes). */
  get objectSetCount(): number {
    return this.objectSets.size;
  }

  /**
   * PERF.browser-memory-crash — drop and dispose cached materials no live
   * mesh uses (models/ResourceSweep.ts); their textures then become
   * releasable by TextureManager.sweep. Returns how many were released.
   */
  sweep(live: ReadonlySet<THREE.Material>): number {
    let released = 0;
    // PERF.override-material-share — an object set goes once none of its materials is drawn.
    for (const [signature, set] of [...this.objectSets]) {
      if (set.mats.some(m => live.has(m))) continue;
      this.objectSets.delete(signature);
      for (const m of set.mats) { m.dispose(); released++; }
    }
    for (const [key, mat] of [...this.materialCache]) {
      if (live.has(mat)) continue;
      this.materialCache.delete(key);
      mat.dispose();
      released++;
    }
    return released;
  }

  /**
   * REND.shared-cached-material-disposed-faded — a cached material is shared
   * by every mesh drawing the surface: register it (MaterialOwnership) so the
   * dispose paths skip it and per-object writes copy it first, and evict it
   * if anything disposes it anyway so the cache never hands out a disposed
   * material (the next request rebuilds it).
   */
  private cacheShared(cacheKey: string, mat: THREE.Material): void {
    markSharedMaterial(mat);
    this.materialCache.set(cacheKey, mat);
    const evict = (): void => {
      mat.removeEventListener('dispose', evict);
      if (this.materialCache.get(cacheKey) === mat) this.materialCache.delete(cacheKey);
    };
    mat.addEventListener('dispose', evict);
  }

  /** The parsed DAT Surface for an id, or null (VISUAL.night-sky-vs-retail). */
  getSurface(surfaceId: number): Surface | null {
    try { return this.loadSurface(surfaceId); } catch { return null; }
  }

  /**
   * Load and parse a Surface from portal.dat.
   */
  private loadSurface(surfaceId: number): Surface | null {
    const data = this.portalDb.getFileData(surfaceId);
    if (!data) return null;
    return Surface.read(new DatReader(data));
  }

  /**
   * Convert a Surface into a Three.js Material.
   * Supports texture substitution via textureOverrides and composite palette via paletteColors.
   */
  private createMaterialFromSurface(
    surface: Surface,
    paletteOverride?: number,
    textureOverrides?: Map<number, number>,
    paletteColors?: number[],
    frontSide = false,
    clampUV = false,
  ): THREE.Material {
    const isClipMap = (surface.type & SurfaceType.Base1ClipMap) !== 0;
    const hasTexture = (surface.type & SurfaceType.Base1Image) !== 0 || isClipMap;
    const isAdditive = (surface.type & SurfaceType.Additive) !== 0;
    const isLuminous = (surface.type & SurfaceType.Luminous) !== 0;

    let texture: THREE.DataTexture | null = null;
    if (hasTexture && surface.origTextureId) {
      // Apply texture substitution if available
      let textureId = surface.origTextureId;
      if (textureOverrides?.has(textureId)) {
        textureId = textureOverrides.get(textureId)!;
      }

      if (paletteColors) {
        // Use composite palette colors directly for palette-indexed textures
        texture = this.textureManager.getTextureWithPalette(textureId, paletteColors, isClipMap, clampUV);
      } else {
        const paletteId = paletteOverride ?? surface.origPaletteId;
        texture = this.textureManager.getTexture(textureId, paletteId || undefined, isClipMap, 'environment', clampUV);
      }
    }

    // RENDER.translucent-writes-depth — blend, alpha test, depth write, fog
    // and opacity all follow D3DPolyRender::SetSurface @ 0059c4d0
    // (surfaceDrawState / surfaceMaterialState), for the unlit and lit paths alike.
    if (isLuminous || isAdditive) {
      const params: THREE.MeshBasicMaterialParameters = {};
      if (texture) {
        params.map = texture;
      } else {
        params.color = surface.colorValue || 0xffffff;
      }
      // D3DPolyRender::SetSurface @ 0059c4d0: SetFFFogAlphaDisabled(true)
      // for an Additive surface — never fogged (VISUAL.particle-surfaces-unlit).
      if (isAdditive) params.fog = false;
      params.side = frontSide ? THREE.FrontSide : THREE.DoubleSide;
      const basic = new THREE.MeshBasicMaterial(params);
      applySurfaceMaterialState(basic, surfaceMaterialState(surface.type, surface.translucency, texture));
      // CORE.17.h.g.c — unlit surfaces still sample through the world's
      // sampler prefs (the Sharp-mode mip bias is device-wide in retail).
      return applySamplerBias(basic);
    }

    const params: THREE.MeshLambertMaterialParameters = {};
    if (texture) {
      params.map = texture;
    } else {
      params.color = surface.colorValue || 0xcccccc;
    }

    // VISUAL.lifestone-crystal-glow — `D3DPolyRender::RenderMeshSubset` @
    // 0059ca10 (decomp :399334) draws any surface with `luminosity > 0` with
    // D3D Emissive = grey(luminosity), whatever its type flags: the emissive
    // joins the clamped vertex colour that modulates the texel (RetailLighting).
    // 570 lit surfaces carry one, e.g. the lifestone crystal 0x080011DE (0.75).
    // Env-cell geometry ignores it (EnvCellRenderer: burned-in static lights).
    const luminosity = surface.luminosity > 0 ? surface.luminosity : 0;
    if (luminosity > 0) params.emissive = new THREE.Color(luminosity, luminosity, luminosity);

    params.side = frontSide ? THREE.FrontSide : THREE.DoubleSide;
    // CORE.17.e — every lit world object shades with the retail equation
    // (clamp01 Σ light, gamma-space modulate, SetWorldAmbientLight's
    // ambient boost). Luminous/Additive surfaces above are unlit (Basic).
    const material = new THREE.MeshLambertMaterial(params);
    applySurfaceMaterialState(material, surfaceMaterialState(surface.type, surface.translucency, texture));
    if (luminosity > 0) material.userData[SURFACE_LUMINOSITY_KEY] = luminosity;
    return applyRetailLighting(material, 'object');
  }

  /**
   * Get the number of cached materials.
   */
  get cacheSize(): number {
    return this.materialCache.size;
  }

  /**
   * Clear all cached materials and dispose GPU resources.
   */
  clear(): void {
    for (const mat of [...this.materialCache.values()]) {
      mat.dispose();
    }
    this.materialCache.clear();
  }
}
