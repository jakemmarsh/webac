import { releaseCanvas } from './CanvasBacking.js';

/**
 * BUG.preworld-dom-survives-world — give back the backing store of every canvas under a subtree that is
 * leaving the document for good (a chat message trimmed off the log, the pre-world screens when the world
 * replaces them). A removed canvas keeps its pixels until the garbage collector reaches the element; sizing
 * it to 0×0 frees them at once (and any GPU-side surface the browser gave it).
 *
 * Only for nodes that are never shown again: a released canvas is blank.
 */
export function releaseCanvases(root: Element | null | undefined): number {
  if (!root) return 0;
  let n = 0;
  const release = (el: Element): void => {
    if (el.tagName === 'CANVAS') {
      const c = el as HTMLCanvasElement;
      // releaseCanvas: a registered canvas (CanvasBacking) is counted out too.
      if (c.width !== 0 || c.height !== 0) { releaseCanvas(c); n++; }
      return;
    }
    // A plain walk, not querySelectorAll (see chatLineGlyphs: a selector query per message is kept by some DOMs).
    for (const child of el.children) release(child);
  };
  release(root);
  return n;
}
