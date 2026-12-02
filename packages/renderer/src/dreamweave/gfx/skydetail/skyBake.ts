/**
 * What the sky-detail bake worker runs: a moon disc (moonBake.ts) or the sun (sunBake.ts). Shared by the worker
 * (moonBake.worker.ts) and the main-thread fallback (moonBakeRunner.ts), so both bake the same bytes.
 */
import { bakeMoon, type DiscFit, type MoonBakeParams } from './moonBake.js';
import { bakeSun, SUN_BAKE_SIZE } from './sunBake.js';

/** A moon disc with its reference parameters, or the sun. */
export type SkyBakeSpec = { kind: 'moon'; params: MoonBakeParams } | { kind: 'sun' };

export interface SkyBakeRequest { width: number; height: number; data: Uint8Array; spec: SkyBakeSpec }
export interface SkyBakeReply { width: number; height: number; data: Uint8Array; fit?: DiscFit }

/** The output size a request must come back with (a moon is baked at twice its size, the sun at SUN_BAKE_SIZE). */
export function bakedSize(req: { width: number; height: number; spec: SkyBakeSpec }): { width: number; height: number } {
  return req.spec.kind === 'sun' ? { width: SUN_BAKE_SIZE, height: SUN_BAKE_SIZE } : { width: req.width * 2, height: req.height * 2 };
}

export function bakeRequest(req: SkyBakeRequest): SkyBakeReply {
  if (req.spec.kind === 'sun') {
    const r = bakeSun(req);
    return { width: r.width, height: r.height, data: r.data };
  }
  const r = bakeMoon(req, req.spec.params);
  return { width: r.width, height: r.height, data: r.data, fit: r.fit };
}
