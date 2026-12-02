/**
 * Quest marker glyph meshes: the "?" and "!" as small 3D solids, and the matcap painters that shade them.
 * Geometry is pure three (no DOM); only the matcap painters need a canvas and they return null without one.
 *
 * Glyph space: the body's bottom sits at y = 0 (the outline shell reaches about 0.02 below), it is about
 * GLYPH_HEIGHT tall at scale 1 and lies in the local XY plane facing +Z. The "?" is asymmetric (its hook's free end is at x < 0), so the overlay mirrors it for the
 * mirrored world camera (see QuestMarkerOverlay).
 */
import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/** Glyph height in metres at scale 1. */
export const GLYPH_HEIGHT = 0.5;

/** 'gloss' is the shipped look (lit gem); 'toon' is the two-tone alternative. Change this one line to switch. */
export type QuestMarkerStyle = 'gloss' | 'toon';
export const QUEST_MARKER_STYLE: QuestMarkerStyle = 'gloss';

/** How far the outline shell grows every part of the glyph, per style (metres at scale 1). */
export const OUTLINE_PAD: Readonly<Record<QuestMarkerStyle, number>> = { gloss: 0.012, toon: 0.02 };

/**
 * Detail: the body gets a one-step chamfer on every edge (the cut facets catch the matcap like a cut gem); the
 * outline shell is a plain prism (it is only seen as a thin rim), so it costs fewer triangles.
 */
export interface GlyphDetail { chamfer: boolean }
export const FULL_DETAIL: GlyphDetail = { chamfer: true };
export const COARSE_DETAIL: GlyphDetail = { chamfer: false };

/** Front-to-back thickness of the flat slab, and the chamfer cut into each face edge. */
const SLAB = 0.05;
const CHAMFER_DEPTH = 0.018;
export const CHAMFER_WIDTH = 0.014;
/** Half the stroke width of the "?" before the chamfer adds its width. */
export const ASK_HALF = 0.034;

export type P = readonly [number, number];

// The "?" centreline: a squared-off hook, from its free end (upper left) over the top, down the right side, a
// diagonal back to the middle, then the short stem. Straight runs and hard corners, no curves. The right-side run
// must stay long enough that the outline shell's inner mitres do not cross over it (a test pins this).
export const ASK_PATH: readonly P[] = [
  [-0.105, 0.37], [-0.062, 0.445], [0.062, 0.445], [0.105, 0.395], [0.105, 0.33], [0, 0.265], [0, 0.19],
];

/** The free end of the "?" hook in glyph space (x < 0, upper left): the start of the path. */
export function askHookEnd(): THREE.Vector3 {
  return new THREE.Vector3(ASK_PATH[0][0], ASK_PATH[0][1], 0);
}

function sub(a: P, b: P): P { return [a[0] - b[0], a[1] - b[1]]; }
function unit(v: P): P { const l = Math.hypot(v[0], v[1]); return [v[0] / l, v[1] / l]; }
/** Left normal of a direction. */
function left(v: P): P { return [-v[1], v[0]]; }

/** A stroke of half-width `h` along `path`, as one closed outline (square ends, mitred corners). */
export function strokeOutline(path: readonly P[], h: number): P[] {
  const l: P[] = [], r: P[] = [];
  for (let i = 0; i < path.length; i++) {
    const dIn = i > 0 ? unit(sub(path[i], path[i - 1])) : null;
    const dOut = i < path.length - 1 ? unit(sub(path[i + 1], path[i])) : null;
    let n: P, k = h;
    if (dIn && dOut) {
      const a = left(dIn), b = left(dOut);
      n = unit([a[0] + b[0], a[1] + b[1]]);
      k = h / (n[0] * a[0] + n[1] * a[1]); // mitre length
    } else n = left((dIn ?? dOut)!);
    l.push([path[i][0] + n[0] * k, path[i][1] + n[1] * k]);
    r.push([path[i][0] - n[0] * k, path[i][1] - n[1] * k]);
  }
  return [...l, ...r.reverse()];
}

/** Grows a simple polygon outward by `d` (mitred), whichever way it winds. */
export function grow(poly: readonly P[], d: number): P[] {
  if (d === 0) return [...poly];
  let area = 0;
  for (let i = 0; i < poly.length; i++) { const a = poly[i], b = poly[(i + 1) % poly.length]; area += a[0] * b[1] - b[0] * a[1]; }
  const out = area > 0 ? -1 : 1; // CCW: outward is the right normal
  return poly.map((p, i) => {
    const prev = poly[(i + poly.length - 1) % poly.length], next = poly[(i + 1) % poly.length];
    const a = left(unit(sub(p, prev))), b = left(unit(sub(next, p)));
    const n = unit([a[0] + b[0], a[1] + b[1]]);
    const k = d / (n[0] * a[0] + n[1] * a[1]);
    return [p[0] + out * n[0] * k, p[1] + out * n[1] * k] as P;
  });
}

/** A diamond (the dot under both glyphs), centred at (x, y) with half-diagonal r. */
function diamond(x: number, y: number, r: number): P[] {
  return [[x, y + r], [x + r * 0.9, y], [x, y - r], [x - r * 0.9, y]];
}

/**
 * Extrudes outlines into slabs centred on z = 0. The body is chamfered; with `pad` (the outline shell) every face
 * is pushed out by pad beyond the chamfered body's extent, as an unchamfered prism.
 */
function slab(polys: readonly P[][], pad: number, d: GlyphDetail): THREE.BufferGeometry {
  const parts = polys.map((poly) => {
    const chamfer = d.chamfer && pad === 0;
    const grown = chamfer ? poly : grow(poly, CHAMFER_WIDTH + pad);
    const shape = new THREE.Shape(grown.map(([x, y]) => new THREE.Vector2(x, y)));
    const depth = chamfer ? SLAB : SLAB + 2 * (CHAMFER_DEPTH + pad);
    const g = new THREE.ExtrudeGeometry(shape, {
      depth, curveSegments: 1, steps: 1,
      bevelEnabled: chamfer, bevelThickness: CHAMFER_DEPTH, bevelSize: CHAMFER_WIDTH, bevelOffset: 0, bevelSegments: 1,
    });
    g.translate(0, 0, -depth / 2);
    return g;
  });
  const out = merged(parts);
  // ExtrudeGeometry is unindexed; weld shared corners (faces keep their own vertices, so the facets stay flat).
  const welded = mergeVertices(out);
  out.dispose();
  return welded;
}

function merged(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  for (const p of parts) p.deleteAttribute('uv'); // merge needs identical attribute sets
  const out = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  if (!out) throw new Error('quest glyph geometry merge failed');
  return out;
}

/** "!": a blade that narrows to a point, over a diamond dot. `pad` grows every face (the outline shell). */
export function bangGeometry(pad: number, d: GlyphDetail = FULL_DETAIL): THREE.BufferGeometry {
  const blade: P[] = [[-0.06, 0.455], [0.06, 0.455], [0.026, 0.2], [0, 0.17], [-0.026, 0.2]];
  return slab([blade, diamond(0, 0.07, 0.05)], pad, d);
}

/** "?": a squared-off hook with a short stem, over a diamond dot. */
export function askGeometry(pad: number, d: GlyphDetail = FULL_DETAIL): THREE.BufferGeometry {
  return slab([strokeOutline(ASK_PATH, ASK_HALF), diamond(0, 0.07, 0.05)], pad, d);
}

function shade(hex: string, f: number): string {
  const c = new THREE.Color(hex);
  if (f >= 1) c.lerp(new THREE.Color('#ffffff'), f - 1); else c.multiplyScalar(f);
  return '#' + c.getHexString();
}

/** Draws a matcap onto a 2D context of size x size. Exported so the painter can be exercised with a stub context. */
export function paintMatcap(g: CanvasRenderingContext2D, s: number, hex: string, style: QuestMarkerStyle): void {
  if (style === 'toon') {
    g.fillStyle = shade(hex, 0.62); g.beginPath(); g.arc(s / 2, s / 2, s / 2, 0, Math.PI * 2); g.fill();
    g.fillStyle = hex; g.beginPath(); g.arc(s * 0.43, s * 0.42, s * 0.42, 0, Math.PI * 2); g.fill();
    g.fillStyle = shade(hex, 1.55); g.beginPath(); g.ellipse(s * 0.34, s * 0.3, s * 0.09, s * 0.055, -0.6, 0, Math.PI * 2); g.fill();
    return;
  }
  const base = g.createRadialGradient(s * 0.4, s * 0.36, s * 0.02, s / 2, s / 2, s / 2);
  base.addColorStop(0, shade(hex, 1.35)); base.addColorStop(0.45, hex);
  base.addColorStop(0.85, shade(hex, 0.55)); base.addColorStop(1, shade(hex, 0.75));
  g.fillStyle = base; g.beginPath(); g.arc(s / 2, s / 2, s / 2, 0, Math.PI * 2); g.fill();
  const hi = g.createRadialGradient(s * 0.33, s * 0.28, 0, s * 0.33, s * 0.28, s * 0.16);
  hi.addColorStop(0, 'rgba(255,255,255,0.95)'); hi.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = hi; g.fillRect(0, 0, s, s);
}

/** A matcap texture in `hex`, or null when it cannot be drawn (no document, or no 2D context). */
export function matcap(hex: string, style: QuestMarkerStyle = QUEST_MARKER_STYLE): THREE.Texture | null {
  if (typeof document === 'undefined') return null;
  const size = 256;
  const cv = document.createElement('canvas');
  cv.width = cv.height = size;
  const g = cv.getContext('2d');
  if (!g) return null;
  // three's matcap shader samples by VIEW-space normal and the world mirror is projection-only (WorldMirror.ts),
  // so a highlight painted upper left would show upper right in game: paint the matcap flipped on X.
  g.translate(size, 0);
  g.scale(-1, 1);
  paintMatcap(g, size, hex, style);
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
