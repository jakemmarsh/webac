/**
 * The Veil bake, worker entry: bakes the six RGBA8 cube faces off the main thread and, when asked, the star vertex
 * data too (catalog + prepareStars, about 130 ms), and transfers them back. The work itself is clouds.ts bakeFaces and
 * stars.ts prepareStars; veilBake.ts is the page side (with the main-thread fallback).
 */
import { buildCatalog } from './catalog.js';
import { bakeFaces } from './clouds.js';
import { prepareStars, type VeilStars } from './stars.js';

export interface VeilBakeRequest { size: number; stars?: boolean }
export interface VeilBakeReply { faces: Uint8Array[]; stars?: VeilStars }

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<VeilBakeRequest>) => void) | null;
  postMessage(msg: VeilBakeReply, transfer: Transferable[]): void;
};
scope.onmessage = (e) => {
  const faces = bakeFaces(e.data.size);
  const transfer: Transferable[] = faces.map((f) => f.buffer);
  const reply: VeilBakeReply = { faces };
  if (e.data.stars) {
    const s = prepareStars(buildCatalog());
    reply.stars = s;
    transfer.push(s.dir.buffer, s.color.buffer, s.sigma.buffer, s.halo.buffer);
  }
  scope.postMessage(reply, transfer);
};
