/**
 * PERF.inventory-equip-rebuild - the open inventory panel's in-place update.
 *
 * Every inventory change (an equip, an unequip, a pickup, a stack size) used to tear the whole panel down and
 * build it again: the DAT chrome, both paperdoll views' slots, the pack column, all ~102 grid cells and a fresh
 * paperdoll render. The fresh build now records each cell it made under a key that names every input its builder
 * reads, and an inventory-data change rebuilds only the cells whose key changed, reusing the rest in place.
 * A change to anything the keys do not cover (the shown pack, the view, the cell count, the geometry, the era)
 * changes the panel's structure key instead, and the caller falls back to the full build.
 */

/** A DOM element built for `key`: equal keys mean the builder would make an identical element. */
export interface KeyedEl {
  key: string;
  el: HTMLElement;
}

/** What reconcileKeyedChildren did, for the caller's counters and the tests. */
export interface ReconcileResult {
  next: KeyedEl[];
  built: number;
  reused: number;
  removed: number;
}

/**
 * Make `parent`'s children the elements for `wanted` keys, in order, reusing the elements in `current` (which
 * must be exactly `parent`'s children, in order) whose key matches and building the rest with `build(index)`.
 * Equal keys are interchangeable (the empty grid cells), taken in their old order, so removing or inserting one
 * item moves no other element. `onReuse(el, index)` runs on each kept element (its position-derived data).
 */
export function reconcileKeyedChildren(
  parent: HTMLElement,
  current: readonly KeyedEl[],
  wanted: readonly string[],
  build: (index: number) => HTMLElement,
  onReuse?: (el: HTMLElement, index: number) => void,
): ReconcileResult {
  const pool = new Map<string, HTMLElement[]>();
  for (const c of current) {
    const list = pool.get(c.key);
    if (list) list.push(c.el);
    else pool.set(c.key, [c.el]);
  }
  const next: KeyedEl[] = [];
  let built = 0;
  let reused = 0;
  for (let i = 0; i < wanted.length; i++) {
    const key = wanted[i];
    const kept = pool.get(key)?.shift();
    if (kept) {
      reused++;
      onReuse?.(kept, i);
      next.push({ key, el: kept });
    } else {
      built++;
      next.push({ key, el: build(i) });
    }
  }
  let removed = 0;
  for (const list of pool.values()) {
    for (const el of list) { el.remove(); removed++; }
  }
  // The kept elements are already in their relative order: only new ones (and those after a gap) move.
  for (let i = 0; i < next.length; i++) {
    const el = next[i].el;
    const at = parent.children[i] ?? null;
    if (at !== el) parent.insertBefore(el, at);
  }
  return { next, built, reused, removed };
}

/**
 * Swap `slot.el` for a fresh build when its key changed. Returns the slot as it now stands; the new element takes
 * the old one's place in the DOM (the paperdoll and pack-column slots are absolutely positioned siblings).
 */
export function replaceIfChanged<T extends KeyedEl>(slot: T, key: string, build: () => HTMLElement): { slot: T; rebuilt: boolean } {
  if (slot.key === key) return { slot, rebuilt: false };
  const el = build();
  slot.el.replaceWith(el);
  return { slot: { ...slot, key, el }, rebuilt: true };
}
