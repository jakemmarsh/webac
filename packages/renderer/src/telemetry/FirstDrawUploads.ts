/**
 * PERF.p1-warm-timeline - debug pages only: the textures and geometries the
 * WORLD's own draw uploaded for the first time, per frame, read from
 * three.js's existing renderer.info.memory counters around the scene render.
 * The counters rise when three.js creates a GL texture / geometry (a first
 * upload, never a re-upload) and fall when one is disposed. No three.js
 * patching and no per-draw work: two counter reads per frame, and nothing at
 * all when debug globals are off (main.ts holds no recorder then).
 *
 * What the counters can and cannot say: `net` is the signed change over the
 * render (created minus disposed). `created` is max(0, net), a LOWER BOUND on
 * the creations: a frame that created 3 and disposed 3 shows created 0, net 0
 * (telling those apart needs a hook inside three.js, which this avoids).
 * renderMs is the whole render call, not the uploads' own time.
 */
export interface FirstDrawUploadFrame {
  t: number; tunnelState: number | null; covered: boolean;
  textures: number; geometries: number; netTextures: number; netGeometries: number; renderMs: number;
}

export class FirstDrawUploads {
  readonly frames: FirstDrawUploadFrame[] = [];
  /** Totals over every frame whose counters moved (the ring keeps the last `keep`); `frames` = how many, to normalise renderMs. */
  totals = { frames: 0, textures: 0, geometries: 0, netTextures: 0, netGeometries: 0, renderMs: 0 };
  constructor(private readonly keep = 256) {}

  /** One frame's render phase: counters before and after it. */
  frame(t: number, tunnelState: number | null, covered: boolean,
    before: { textures: number; geometries: number }, after: { textures: number; geometries: number }, renderMs: number): void {
    const netTextures = after.textures - before.textures;
    const netGeometries = after.geometries - before.geometries;
    if (netTextures === 0 && netGeometries === 0) return;
    const textures = Math.max(0, netTextures);
    const geometries = Math.max(0, netGeometries);
    this.totals.frames++;
    this.totals.textures += textures;
    this.totals.geometries += geometries;
    this.totals.netTextures += netTextures;
    this.totals.netGeometries += netGeometries;
    this.totals.renderMs += renderMs;
    this.frames.push({ t, tunnelState, covered, textures, geometries, netTextures, netGeometries, renderMs });
    if (this.frames.length > this.keep) this.frames.splice(0, this.frames.length - this.keep);
  }
}
