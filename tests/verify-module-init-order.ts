/**
 * BUG.webgl-causes-init-cycle (2026-12-20): the page was blank at boot with "Cannot access
 * 'WEBGL_FAILURE_CAUSES' before initialization". telemetry/WorldReporter.ts had begun to read that const at
 * module top level from boot/WebGlDiagnosis.ts, which itself imports WorldReporter (classifyGpu): a cycle.
 * The page reaches WebGlDiagnosis first (the capability gate), so WorldReporter ran in the middle of
 * WebGlDiagnosis's own evaluation, before the const existed. tsc sees nothing, and every test imported
 * WorldReporter first, the one order that works.
 *
 * So: each module below is imported FIRST into a cold module cache, the way some importer on the page may
 * reach it first. A module that reads, at top level, a binding from a module still being evaluated throws
 * here (a TDZ error natively; "undefined is not iterable" and the like under the test transform).
 * Add a module here when it gains a top-level value built from another module's export.
 */
import { describe, it, expect, vi } from 'vitest';

const MODULES = [
  // The order the page meets them: main.ts's capability gate, then the reporters.
  '../packages/renderer/src/boot/WebGlDiagnosis.js',
  '../packages/renderer/src/boot/Capability.js',
  '../packages/renderer/src/boot/WebGlFailureCauses.js',
  '../packages/renderer/src/telemetry/WorldReporter.js',
  '../packages/renderer/src/telemetry/PreworldReporter.js',
  '../packages/renderer/src/telemetry/ErrorReporter.js',
  '../packages/renderer/src/ui/ContextHealth.js',
  '../packages/renderer/src/ui/ContextLostNotice.js',
  '../packages/renderer/src/ui/CanvasRelease.js',
  '../packages/renderer/src/ui/CreatureViewRender.js',
  '../packages/renderer/src/scene/RendererWarmup.js',
  '../packages/renderer/src/era/EraWorldRules.js',
  '../packages/renderer/src/session/RetryPolicy.js',
  '../packages/renderer/src/agent/RoutineSync.js',
  '../services/ws-tcp-bridge/src/clientWorld.js',
  '../services/ws-tcp-bridge/src/clientErrors.js',
  '../services/ws-tcp-bridge/src/routines.js',
];

describe('module init order: each module evaluates when it is the first one imported', () => {
  for (const path of MODULES) {
    it(path.replace('../', ''), async () => {
      vi.resetModules();
      const mod = await import(path) as Record<string, unknown>;
      // Every exported array / set built at top level is complete (a cycle under the transform leaves holes or throws).
      for (const [name, value] of Object.entries(mod)) {
        if (Array.isArray(value)) expect(value.every((v) => v !== undefined), name).toBe(true);
      }
    });
  }

  it('the lost-graphics probe set is the boot diagnosis\'s causes plus ok, whichever side is imported first', async () => {
    for (const first of ['../packages/renderer/src/boot/WebGlDiagnosis.js', '../packages/renderer/src/telemetry/WorldReporter.js']) {
      vi.resetModules();
      await import(first);
      const diag = await import('../packages/renderer/src/boot/WebGlDiagnosis.js');
      const world = await import('../packages/renderer/src/telemetry/WorldReporter.js');
      const bridge = await import('../services/ws-tcp-bridge/src/clientWorld.js');
      expect([...world.LOST_PROBES]).toEqual(['ok', ...diag.WEBGL_FAILURE_CAUSES]);
      expect([...bridge.LOST_PROBES]).toEqual([...world.LOST_PROBES]);
    }
  });
});
