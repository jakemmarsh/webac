/**
 * Enhanced Graphics: dropping a patched material's compiled programs when its patch is restored (three.js program
 * cache trap).
 */
import type * as THREE from 'three';

/**
 * Drop the material's compiled programs (three's `dispose` event: the renderer releases its program references and
 * forgets the material's properties; the material, its map and its textures stay usable, and the next draw sets it up
 * again). Restoring a patched material must do this, not just set needsUpdate: three keeps a per-material program
 * map and installs a program's uniforms only on a cache MISS, so after patched (miss, our uniforms) -> retail (miss,
 * retail uniforms) -> patched again (a HIT) the patched program would run with the retail uniform set, and the patch's
 * uniforms would never be uploaded (GL default 0: silently retail). With the programs dropped, the next patch is a
 * miss again.
 * Used by the sky patches (clouds/index.ts, skydetail/index.ts), whose materials are SkyboxRenderer's own: no cache
 * listens to their dispose (MaterialFactory's evict listeners are on its own cached materials only).
 */
export function forgetPrograms(m: THREE.Material): void {
  m.dispose();
  m.needsUpdate = true;
}

