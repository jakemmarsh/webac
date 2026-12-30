/**
 * FloatyLayoutRefit: a window layout made on one screen, fitted to a smaller
 * one without windows covering each other
 * (BUG.desktop-layout-overlaps-in-small-window). Plain rectangles in and out;
 * which windows, their limits and when to refit are FloatyWindowPlacement's.
 *
 * Clamping each window on its own piles up everything that stood near the
 * right and bottom of the bigger screen. Here every pair of windows that
 * stood apart keeps its order on one axis (A left of B, or A above B), and
 * the layout shrinks under those rules:
 *  1. the empty space goes first;
 *  2. then the resizable windows of a row or column that is still too long
 *     shrink together, each by the same share of what it can give up. The
 *     ones that have room keep their size;
 *  3. each window goes to the same relative spot (flush stays flush, centred
 *     stays centred) unless a neighbour is in the way.
 * When even the smallest sizes are too long for the screen (radar + panels +
 * toolbar need 612 px of height), a pair is put side by side instead. Only if
 * that fails too do windows overlap, and never off the screen.
 *
 * One stretch function per axis was the other candidate. It orders ALL edges
 * on both axes, so a chat box shrinks because of a panel at the far side of
 * the screen, and fixed-size windows in the squeezed middle still collide.
 */

export interface RefitWindow {
  id: number;
  /** Where it stood, and its size there. */
  x: number; y: number; w: number; h: number;
  /** The size it wants here (its own size, unless its default follows the screen). */
  fullW: number; fullH: number;
  minW: number; minH: number;
  /** Its preferred spot for a given size. */
  want: (w: number, h: number) => { x: number; y: number };
}
export interface RefitRect { x: number; y: number; w: number; h: number }

/** Windows overlapping by no more than this (touching borders) still count as side by side, and keep that overlap. */
const TOUCH = 16;

type Axis = 0 | 1;
/** `a` ends before `b` starts on `axis`; `lap` px of overlap allowed. */
interface Rule {
  a: number; b: number; axis: Axis; lap: number;
  /** The pair stood apart on the other axis too: the rule that would serve as well. */
  or?: Rule;
}

interface Chains { order: number[]; before: number[]; after: number[] }

/** Longest chains of `size` before and after each window on one axis; null when the rules run in a circle. */
function chains(rules: readonly Rule[], axis: Axis, size: readonly number[]): Chains | null {
  const n = size.length;
  const mine = rules.filter((r) => r.axis === axis);
  const waiting = new Array<number>(n).fill(0);
  for (const r of mine) waiting[r.b]++;
  const order: number[] = [];
  for (let i = 0; i < n; i++) if (waiting[i] === 0) order.push(i);
  const before = new Array<number>(n).fill(0), after = new Array<number>(n).fill(0);
  for (let k = 0; k < order.length; k++) {
    for (const r of mine) {
      if (r.a !== order[k]) continue;
      before[r.b] = Math.max(before[r.b], before[r.a] + size[r.a] - r.lap);
      if (--waiting[r.b] === 0) order.push(r.b);
    }
  }
  if (order.length < n) return null;
  for (let k = n - 1; k >= 0; k--) {
    for (const r of mine) if (r.a === order[k]) after[r.a] = Math.max(after[r.a], after[r.b] + size[r.b] - r.lap);
  }
  return { order, before, after };
}

/** How far the chains through every window stick out of the screen, summed; 0 = it fits. */
function excess(rules: readonly Rule[], axis: Axis, size: readonly number[], screen: number): number {
  const c = chains(rules, axis, size);
  if (!c) return Number.POSITIVE_INFINITY;
  return size.reduce((sum, s, i) => sum + Math.max(0, c.before[i] + s + c.after[i] - screen), 0);
}

/** The order rules a layout stands by: one per pair of windows that did not cover each other. */
function rulesOf(ws: readonly RefitWindow[], screen: readonly [number, number]): Rule[] {
  const out: Rule[] = [];
  for (let i = 0; i < ws.length; i++) {
    for (let j = i + 1; j < ws.length; j++) {
      const p = ws[i], q = ws[j];
      const gap = [Math.max(p.x, q.x) - Math.min(p.x + p.w, q.x + q.w), Math.max(p.y, q.y) - Math.min(p.y + p.h, q.y + q.h)] as const;
      if (gap[0] < -TOUCH && gap[1] < -TOUCH) continue; // one covers the other: the player's own doing
      const rule = (axis: Axis): Rule => {
        const first = axis === 0 ? p.x <= q.x : p.y <= q.y;
        return { a: first ? i : j, b: first ? j : i, axis, lap: Math.max(0, -gap[axis]) };
      };
      const axis: Axis = gap[0] / screen[0] >= gap[1] / screen[1] ? 0 : 1;
      const other: Axis = axis === 0 ? 1 : 0;
      out.push(gap[other] >= 0 ? { ...rule(axis), or: rule(other) } : rule(axis));
    }
  }
  return out;
}

/** Turn pairs from one above the other to side by side (or back) until the smallest sizes fit, or nothing helps. */
function makeFeasible(rules: Rule[], ws: readonly RefitWindow[], mins: readonly [number[], number[]], screen: readonly [number, number]): Rule[] {
  const total = (rs: readonly Rule[]): number => excess(rs, 0, mins[0], screen[0]) + excess(rs, 1, mins[1], screen[1]);
  const at = ws.map((w) => w.want(w.minW, w.minH));
  let cur = rules, left = total(cur);
  for (let step = 0; step < ws.length && left > 0; step++) {
    let best: { rules: Rule[]; left: number; move: number } | null = null;
    for (const axis of [0, 1] as const) {
      const c = chains(cur, axis, mins[axis]);
      if (!c) continue;
      const over = (i: number): boolean => c.before[i] + mins[axis][i] + c.after[i] > screen[axis];
      for (const [k, r] of cur.entries()) {
        if (r.axis !== axis || !over(r.a) || !over(r.b)) continue;
        const other: Axis = axis === 0 ? 1 : 0;
        for (const [a, b] of [[r.a, r.b], [r.b, r.a]]) {
          const next = cur.slice();
          next[k] = { a, b, axis: other, lap: 0 };
          const l = total(next);
          const pos = (i: number): number => (other === 0 ? at[i].x : at[i].y);
          const move = Math.max(0, pos(a) + mins[other][a] - pos(b));
          if (l < left && (!best || l < best.left || (l === best.left && move < best.move))) best = { rules: next, left: l, move };
        }
      }
    }
    if (!best) break;
    cur = best.rules; left = best.left;
  }
  return cur;
}

/** Sizes on one axis: full where there is room, else every window of an over-long chain gives up the same share. */
function sizesFor(rules: readonly Rule[], axis: Axis, full: readonly number[], min: readonly number[], screen: number): number[] {
  const share = new Array<number>(full.length).fill(-1); // -1 = not settled yet
  const at = (open: number): number[] => full.map((f, i) => min[i] + (f - min[i]) * (share[i] < 0 ? open : share[i]));
  // Not 0 when even the smallest sizes do not fit: that chain stays at them, the others are sized as usual.
  const limit = excess(rules, axis, min, screen) + 1e-6;
  for (let round = 0; round <= full.length; round++) {
    if (excess(rules, axis, at(1), screen) <= limit) return at(1).map((v) => Math.floor(v + 1e-6));
    let lo = 0, hi = 1;
    for (let k = 0; k < 24; k++) {
      const mid = (lo + hi) / 2;
      if (excess(rules, axis, at(mid), screen) <= limit) lo = mid; else hi = mid;
    }
    // The windows on a chain that is full at this share are settled; the rest may keep more.
    const size = at(hi);
    const c = chains(rules, axis, size)!;
    let settled = 0;
    for (let i = 0; i < size.length; i++) {
      if (share[i] < 0 && full[i] > min[i] && c.before[i] + size[i] + c.after[i] > screen) { share[i] = lo; settled++; }
    }
    if (settled === 0) break; // only fixed sizes left on the long chain
  }
  return at(0).map(Math.floor);
}

/** Starts on one axis: each window's preferred one, held between its neighbours. */
function startsFor(rules: readonly Rule[], axis: Axis, size: readonly number[], want: readonly number[], screen: number): number[] {
  const c = chains(rules, axis, size)!;
  const pos = new Array<number>(size.length).fill(0);
  for (const i of c.order) {
    let p = Math.round(want[i]);
    for (const r of rules) if (r.axis === axis && r.b === i) p = Math.max(p, pos[r.a] + size[r.a] - r.lap);
    pos[i] = Math.max(0, Math.min(p, screen - c.after[i] - size[i], screen - size[i]));
  }
  return pos;
}

/** Layouts tried for a better one; bounds the work of one window resize. */
const MAX_TRIES = 40;

/** `ws`, laid out on a `sourceW` x `sourceH` screen, drawn on `sw` x `sh`. */
export function refitLayout(
  ws: readonly RefitWindow[], sourceW: number, sourceH: number, sw: number, sh: number,
): Map<number, RefitRect> {
  sw = Math.floor(sw); sh = Math.floor(sh);
  const mins: [number[], number[]] = [ws.map((w) => Math.min(w.minW, w.fullW)), ws.map((w) => Math.min(w.minH, w.fullH))];
  const solve = (rules: Rule[]): { rules: Rule[]; rects: RefitRect[]; cost: number } => {
    const w = sizesFor(rules, 0, ws.map((v) => v.fullW), mins[0], sw);
    const h = sizesFor(rules, 1, ws.map((v) => v.fullH), mins[1], sh);
    const want = ws.map((v, i) => v.want(w[i], h[i]));
    const x = startsFor(rules, 0, w, want.map((p) => p.x), sw);
    const y = startsFor(rules, 1, h, want.map((p) => p.y), sh);
    return {
      rules, rects: ws.map((_, i) => ({ x: x[i], y: y[i], w: w[i], h: h[i] })),
      // How far the windows are from their spots, and how much of their size they lost.
      cost: ws.reduce((sum, v, i) => sum + Math.abs(x[i] - want[i].x) / sw + Math.abs(y[i] - want[i].y) / sh
        + (v.fullW - w[i]) / v.fullW + (v.fullH - h[i]) / v.fullH, 0),
    };
  };
  const over = (rules: readonly Rule[]): number => excess(rules, 0, mins[0], sw) + excess(rules, 1, mins[1], sh);
  let best = solve(makeFeasible(rulesOf(ws, [sourceW, sourceH]), ws, mins, [sw, sh]));
  // A pair that stood apart both ways may be held apart by the axis that
  // costs more here (the vitals pushed aside by a window that has room to
  // stand under them): take the other one where that is better.
  const limit = over(best.rules);
  let tries = 0;
  for (let better = true; better && tries < MAX_TRIES;) {
    better = false;
    for (let k = 0; k < best.rules.length && tries < MAX_TRIES; k++) {
      const r = best.rules[k];
      if (!r.or) continue;
      const [p, s] = r.axis === 0 ? (['x', 'w'] as const) : (['y', 'h'] as const);
      const a = best.rects[r.a], b = best.rects[r.b];
      if (a[p] + a[s] - r.lap < b[p]) continue; // not touching: this rule costs nothing
      const next = best.rules.slice();
      next[k] = { ...r.or, or: r };
      if (over(next) > limit) continue;
      tries++;
      const t = solve(next);
      if (t.cost < best.cost - 0.01) { best = t; better = true; }
    }
  }
  return new Map(ws.map((v, i) => [v.id, best.rects[i]]));
}

const apart = (p: RefitRect, q: RefitRect, axis: Axis): boolean => (axis === 0
  ? p.x + p.w <= q.x || q.x + q.w <= p.x : p.y + p.h <= q.y || q.y + q.h <= p.y);

/**
 * `guess` (where a window the player moved or sized would stand on the
 * layout's own screen), nudged so it covers no window there that it does not
 * cover as drawn. Only along an axis the player changed; a size the player
 * changed is cut, a position is shifted. No room: the guess stands.
 */
export function clearOfNeighbours(
  guess: RefitRect, drawn: RefitRect,
  others: ReadonlyArray<{ source: RefitRect; drawn: RefitRect }>,
  changed: { x: boolean; y: boolean; w: boolean; h: boolean }, min: { w: number; h: number },
  sourceW: number, sourceH: number,
): RefitRect {
  const out = { ...guess };
  for (const axis of [0, 1] as const) {
    const [p, s] = axis === 0 ? (['x', 'w'] as const) : (['y', 'h'] as const);
    if (!changed[p] && !changed[s]) continue;
    let lo = 0, hi = axis === 0 ? sourceW : sourceH;
    for (const o of others) {
      if (!apart(drawn, o.drawn, axis) || apart(out, o.source, 0) || apart(out, o.source, 1)) continue;
      if (drawn[p] < o.drawn[p]) hi = Math.min(hi, o.source[p]); else lo = Math.max(lo, o.source[p] + o.source[s]);
    }
    if (hi - lo < (changed[s] ? min[s] : out[s])) continue;
    if (changed[s]) out[s] = Math.min(out[s], hi - Math.max(lo, changed[p] ? lo : out[p]));
    if (out[s] < min[s]) { out[s] = guess[s]; continue; }
    if (changed[p]) out[p] = Math.max(lo, Math.min(out[p], hi - out[s]));
  }
  return out;
}
