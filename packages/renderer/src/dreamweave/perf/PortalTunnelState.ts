/**
 * DreamWeave perf (worker-drawn portal tunnel): the module-level render state
 * the tunnel's materials and context read, captured on the main thread and
 * applied to the worker's own copies of those modules.
 *
 * A worker imports its own instance of every module, so each module-level
 * value starts at its default there. A value the tunnel reads but the worker
 * never receives does not fail: it draws different pixels. Every value below
 * is read where the tunnel is built or drawn:
 *
 * - RetailLighting.pointLightRule: applyRetailLighting bakes it into each
 *   material's vertex patch and program cache key (boot-only, set from the era).
 * - RetailLighting.lightColourRule: eraLightColor (boot-only, set from the era).
 *   The tunnel's lights are white, so it is mirrored for completeness only.
 * - RenderScale.renderAdaptConfig: contextAntialias (the context's MSAA) and
 *   renderPixelRatio's software cap in PortalSpaceRenderer (boot-only).
 * - TextureSamplerPrefs (textureSamplerPrefs): the sampling rule, the era's
 *   environment shifts, Texture Filtering, both detail levels, the device's
 *   max anisotropy and whether client_highres.dat is mounted. These decide
 *   each texture's image, filters and anisotropy, and mipBiasUniform (the
 *   acMipBias uniform every retail-lit material samples with) follows from them.
 * - RetailLighting's object ambient scale is per frame, not here: it rides on
 *   every `view` message (setObjectAmbientScale in the worker).
 * - RetailFog's shader-chunk patch is global to three.js; the worker installs
 *   it itself (installRetailFog is idempotent and takes no input).
 *
 * The worker takes every value from these snapshots and never derives one from
 * navigator or window itself.
 */
import { lightColourRule, pointLightRule, type LightColourRule, type PointLightRule } from '../../models/RetailLighting.js';
import { textureSamplerPrefs, type TextureFilteringMode, type TextureSamplingRule } from '../../models/TextureSamplerPrefs.js';
import { renderAdaptConfig, setRenderAdaptConfig, type RenderAdaptConfig } from '../../scene/RenderScale.js';

/** State fixed for a context's lifetime: a change needs a new worker (materials and the context bake it in). */
export interface TunnelContextState {
  pointLight: PointLightRule;
  lightColour: LightColourRule;
  renderAdapt: RenderAdaptConfig;
}

/** Texture sampler preferences: a change is applied in place (textureSamplerPrefs re-applies its textures). */
export interface TunnelSamplerState {
  samplingRule: TextureSamplingRule;
  /** [detail value, shift] pairs, or null for end of retail's. */
  environmentShifts: Array<[number, number]> | null;
  textureFiltering: TextureFilteringMode;
  landscapeTextureDetail: number;
  environmentTextureDetail: number;
  maxAnisotropy: number;
  highResMounted: boolean;
}

export interface TunnelRenderState {
  context: TunnelContextState;
  sampler: TunnelSamplerState;
}

/** The current module state (main thread). Plain data, safe to post. */
export function captureTunnelRenderState(): TunnelRenderState {
  return { context: captureContextState(), sampler: captureSamplerState() };
}

export function captureContextState(): TunnelContextState {
  const adapt = renderAdaptConfig();
  return { pointLight: pointLightRule.value, lightColour: lightColourRule.value, renderAdapt: { dynamic: adapt.dynamic, software: adapt.software } };
}

export function captureSamplerState(): TunnelSamplerState {
  const v = textureSamplerPrefs.values;
  const shifts = textureSamplerPrefs.environmentShifts;
  return {
    samplingRule: textureSamplerPrefs.samplingRule,
    environmentShifts: shifts ? [...shifts.entries()] : null,
    textureFiltering: v.textureFiltering,
    landscapeTextureDetail: v.landscapeTextureDetail,
    environmentTextureDetail: v.environmentTextureDetail,
    maxAnisotropy: textureSamplerPrefs.getMaxAnisotropy(),
    highResMounted: textureSamplerPrefs.highResMounted,
  };
}

/** Apply a captured state to this realm's modules (the worker, before it builds anything). */
export function applyTunnelRenderState(s: TunnelRenderState): void {
  pointLightRule.value = s.context.pointLight;
  lightColourRule.value = s.context.lightColour;
  setRenderAdaptConfig(s.context.renderAdapt);
  applySamplerState(s.sampler);
}

/** Apply sampler preferences in place; textures already registered are re-applied by textureSamplerPrefs. */
export function applySamplerState(s: TunnelSamplerState): void {
  textureSamplerPrefs.setSamplingRule(s.samplingRule);
  textureSamplerPrefs.setEnvironmentShifts(s.environmentShifts
    ? { values: s.environmentShifts.map((p) => p[0]), shifts: s.environmentShifts.map((p) => p[1]) }
    : null);
  textureSamplerPrefs.set({
    textureFiltering: s.textureFiltering,
    landscapeTextureDetail: s.landscapeTextureDetail,
    environmentTextureDetail: s.environmentTextureDetail,
  });
  textureSamplerPrefs.setMaxAnisotropy(s.maxAnisotropy);
  textureSamplerPrefs.setHighResMounted(s.highResMounted);
}

/** Whether two plain-data states are the same (field by field, order-stable JSON). */
export function sameState<T>(a: T, b: T): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
