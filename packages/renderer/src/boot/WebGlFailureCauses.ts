/**
 * The closed set of reasons the browser gave us no WebGL 2 (boot/WebGlDiagnosis.ts classifies into it).
 *
 * A leaf module, importing nothing (BUG.webgl-causes-init-cycle, 2026-12-20): WebGlDiagnosis imports
 * telemetry/WorldReporter (classifyGpu), and WorldReporter builds LOST_PROBES from this set at module top
 * level. With the set defined in WebGlDiagnosis that was a cycle, and a page that reached WebGlDiagnosis
 * first (the capability gate does) ran WorldReporter before the const existed: a blank page at boot,
 * "Cannot access 'WEBGL_FAILURE_CAUSES' before initialization". Keep it free of imports.
 */
export const WEBGL_FAILURE_CAUSES = [
  'blocklisted', 'acceleration_disabled', 'gpu_process_unavailable', 'context_lost_after_crash',
  'webgl1_only', 'no_webgl', 'unknown', 'disabled_by_policy', 'webgl2_blocked', 'webgl_turned_off',
  'blocked_in_page',
] as const;
export type WebGlFailureCause = typeof WEBGL_FAILURE_CAUSES[number];
