/**
 * DreamWeave perf: the render state the tunnel worker mirrors
 * (dreamweave/perf/PortalTunnelState.ts), without DATs (so it runs in CI; the
 * DAT-gated parity test in verify-dreamweave-portal-tunnel-dats.ts skips there).
 *
 * Every context and sampler field is set to a non-default value on the "main"
 * module graph, captured, posted (structured clone) and applied to a FRESH
 * module graph (vi.resetModules: the worker's own RetailLighting /
 * TextureSamplerPrefs / RenderScale, at their defaults). Capturing there must
 * give back the same values, so an apply step that drops any one field fails.
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import { pointLightRule, lightColourRule } from '../packages/renderer/src/models/RetailLighting.js';
import { textureSamplerPrefs } from '../packages/renderer/src/models/TextureSamplerPrefs.js';
import { renderAdaptConfig, setRenderAdaptConfig } from '../packages/renderer/src/scene/RenderScale.js';
import { captureTunnelRenderState, type TunnelRenderState } from '../packages/renderer/src/dreamweave/perf/PortalTunnelState.js';

const before = { point: pointLightRule.value, colour: lightColourRule.value, adapt: renderAdaptConfig() };

afterAll(() => {
  pointLightRule.value = before.point;
  lightColourRule.value = before.colour;
  setRenderAdaptConfig(before.adapt);
});

describe('tunnel render state: capture on the page, apply in a fresh worker graph', () => {
  it('every field round-trips, and every one differs from the worker\'s default', async () => {
    pointLightRule.value = 'software1999';
    lightColourRule.value = 'intensityOnly';
    setRenderAdaptConfig({ dynamic: true, software: true });
    textureSamplerPrefs.setSamplingRule('bilinearNoMips');
    textureSamplerPrefs.setEnvironmentShifts({ values: [4, 3, 2, 1], shifts: [0, 1, 2, 4] });
    textureSamplerPrefs.set({ textureFiltering: 3, landscapeTextureDetail: 4, environmentTextureDetail: 0 });
    textureSamplerPrefs.setMaxAnisotropy(8);
    textureSamplerPrefs.setHighResMounted(true);
    const page: TunnelRenderState = structuredClone(captureTunnelRenderState());

    vi.resetModules();
    const W = await import('../packages/renderer/src/dreamweave/perf/PortalTunnelState.js');
    const fresh = W.captureTunnelRenderState();
    // Every leaf field differs from the fresh graph's default, so a dropped apply step shows.
    const leaves = (s: TunnelRenderState): Record<string, string> => ({
      'context.pointLight': JSON.stringify(s.context.pointLight),
      'context.lightColour': JSON.stringify(s.context.lightColour),
      'context.renderAdapt.dynamic': JSON.stringify(s.context.renderAdapt.dynamic),
      'context.renderAdapt.software': JSON.stringify(s.context.renderAdapt.software),
      ...Object.fromEntries(Object.entries(s.sampler).map(([k, v]) => [`sampler.${k}`, JSON.stringify(v)])),
    });
    const a = leaves(page);
    const d = leaves(fresh);
    expect(Object.keys(a)).toHaveLength(11);
    for (const k of Object.keys(a)) expect(a[k], k).not.toBe(d[k]);

    W.applyTunnelRenderState(page);
    expect(W.captureTunnelRenderState()).toEqual(page);
    expect(leaves(W.captureTunnelRenderState())).toEqual(a);
  });

  it('applySamplerState alone (the `prefs` message) round-trips the sampler half in place', async () => {
    const page = structuredClone(captureTunnelRenderState());
    vi.resetModules();
    const W = await import('../packages/renderer/src/dreamweave/perf/PortalTunnelState.js');
    W.applySamplerState(page.sampler);
    expect(W.captureTunnelRenderState().sampler).toEqual(page.sampler);
  });
});
