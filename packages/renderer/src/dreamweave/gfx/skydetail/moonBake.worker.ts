/**
 * The moon disc bake, worker entry: runs moonBake.ts bakeMoon off the main thread (about 170-240 ms per disc in
 * Node on the dev machine, far over a frame) and transfers the RGBA8 result back. moonBakeRunner.ts is the page side
 * (with the main-thread fallback).
 */
import { bakeMoon, type DiscFit, type MoonBakeParams } from './moonBake.js';

export interface MoonBakeRequest { width: number; height: number; data: Uint8Array; params: MoonBakeParams }
export interface MoonBakeReply { width: number; height: number; data: Uint8Array; fit: DiscFit }

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<MoonBakeRequest>) => void) | null;
  postMessage(msg: MoonBakeReply, transfer: Transferable[]): void;
};
scope.onmessage = (e) => {
  const r = bakeMoon(e.data, e.data.params);
  scope.postMessage({ width: r.width, height: r.height, data: r.data, fit: r.fit }, [r.data.buffer]);
};
