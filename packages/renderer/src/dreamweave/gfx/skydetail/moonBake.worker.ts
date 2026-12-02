/**
 * The sky-detail bake, worker entry: runs skyBake.ts bakeRequest (a moon disc, about 170-240 ms, or the sun, about
 * 600 ms, in Node on the dev machine; far over a frame) off the main thread and transfers the RGBA8 result back.
 * moonBakeRunner.ts is the page side (with the main-thread fallback).
 */
import { bakeRequest, type SkyBakeReply, type SkyBakeRequest } from './skyBake.js';

export type MoonBakeRequest = SkyBakeRequest;
export type MoonBakeReply = SkyBakeReply;

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<SkyBakeRequest>) => void) | null;
  postMessage(msg: SkyBakeReply, transfer: Transferable[]): void;
};
scope.onmessage = (e) => {
  const r = bakeRequest(e.data);
  scope.postMessage(r, [r.data.buffer]);
};
