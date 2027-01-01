/**
 * REND.scenery-collision-never-removed — a uniform XZ hash grid over the
 * collision sources DungeonCollision holds, so a movement / floor query only
 * visits the sources whose footprint can reach the query point instead of
 * every source ever registered.
 *
 * Behaviour-preserving by construction: an entry is filed under every grid
 * cell its (conservative) XZ bounding disc touches, a query collects every
 * entry filed under the cells its own disc/box touches, and the result comes
 * back in REGISTRATION order (`seq`), which is the order the old Map scans
 * visited them in — so the first hit a scan returns is the same hit.
 */
export interface GridEntry {
  /** Registration order (first insert of the key; re-registering a key keeps it, like Map.set). */
  seq: number;
  /** Grid cells this entry is filed under (null = unbounded, always returned). */
  gridCells: number[] | null;
}

/** Grid pitch: one outdoor land cell (LandDefs square_length 24 m). */
export const COLLISION_GRID_SIZE = 24;

/** Keeps grid coordinates non-negative for the packed key (world X/Z are 0..49152). */
const KEY_OFFSET = 32768;

/** Answers kept at most (a tile's worth each); past it they start over. */
const MAX_ANSWERS = 1024;

function cellKey(ix: number, iz: number): number {
  return (ix + KEY_OFFSET) * 65536 + (iz + KEY_OFFSET);
}

/**
 * Entries laid over a grid for a moment (CollisionGrid.lay), in the order they are to be met after the filed ones, with
 * the answers given while they lay there: laid again over the same filed entries, the same answers stand.
 */
export class GridLayer<T extends GridEntry> {
  private readonly answers = new Map<number, readonly T[]>();
  private version = -1;
  constructor(readonly entries: readonly T[]) {}

  /** The answers that stand for a grid whose filed entries are at `version`. */
  answersAt(version: number): Map<number, readonly T[]> {
    if (version !== this.version) { this.answers.clear(); this.version = version; }
    return this.answers;
  }
}

export class CollisionGrid<T extends GridEntry> {
  private readonly grid = new Map<number, Set<T>>();
  private readonly unbounded = new Set<T>();
  /**
   * PERF.cell-lookup-walks-dungeon — the answers given since the last insert / remove, by the tiles asked for (a query
   * of at most 2 × 2; the answer depends on nothing else). A path search asks for the same few tiles thousands of
   * times, and collecting and sorting them again each time was half of a walk's planning in a large dungeon.
   */
  private readonly answers = new Map<number, readonly T[]>();
  /** Counts the inserts and removes: what a GridLayer's answers were given over. */
  private version = 0;
  private layer: GridLayer<T> | null = null;

  constructor(private readonly size = COLLISION_GRID_SIZE) {}

  /** File `entry` under the cells its XZ disc (cx, cz, radius) touches; non-finite discs are unbounded. */
  insert(entry: T, cx: number, cz: number, radius: number): void {
    this.remove(entry);
    const keys = this.tilesOf(cx, cz, radius);
    entry.gridCells = keys;
    if (!keys) {
      this.unbounded.add(entry);
      return;
    }
    for (const k of keys) {
      let set = this.grid.get(k);
      if (!set) { set = new Set(); this.grid.set(k, set); }
      set.add(entry);
    }
  }

  /** The cells an XZ disc touches (GridEntry.gridCells); null for a non-finite one. */
  tilesOf(cx: number, cz: number, radius: number): number[] | null {
    if (!Number.isFinite(cx) || !Number.isFinite(cz) || !Number.isFinite(radius) || radius < 0) return null;
    const keys: number[] = [];
    const x0 = Math.floor((cx - radius) / this.size);
    const x1 = Math.floor((cx + radius) / this.size);
    const z0 = Math.floor((cz - radius) / this.size);
    const z1 = Math.floor((cz + radius) / this.size);
    for (let ix = x0; ix <= x1; ix++) for (let iz = z0; iz <= z1; iz++) keys.push(cellKey(ix, iz));
    return keys;
  }

  /**
   * Lay `layer`'s entries over the filed ones (null: lift them off). Queries answer as if each had been inserted last, in
   * its order, without the filed entries' answers being collected and sorted again each time.
   */
  lay(layer: GridLayer<T> | null): void {
    this.layer = layer && layer.entries.length ? layer : null;
  }

  remove(entry: T): void {
    this.answers.clear();
    this.version++;
    if (entry.gridCells === null) {
      this.unbounded.delete(entry);
      return;
    }
    for (const k of entry.gridCells) {
      const set = this.grid.get(k);
      if (!set) continue;
      set.delete(entry);
      if (set.size === 0) this.grid.delete(k);
    }
    entry.gridCells = [];
  }

  /** Entries whose cells touch the XZ box [xMin,xMax]×[zMin,zMax], in registration order (shared: not to be changed). */
  queryBox(xMin: number, xMax: number, zMin: number, zMax: number): readonly T[] {
    const x0 = Math.floor(xMin / this.size);
    const x1 = Math.floor(xMax / this.size);
    const z0 = Math.floor(zMin / this.size);
    const z1 = Math.floor(zMax / this.size);
    const w = x1 - x0, h = z1 - z0;
    const key = w >= 0 && w <= 1 && h >= 0 && h <= 1 ? cellKey(x0, z0) * 4 + w * 2 + h : -1;
    const layer = this.layer;
    if (!layer) return this.filed(x0, x1, z0, z1, key);
    const answers = layer.answersAt(this.version);
    const known = key >= 0 ? answers.get(key) : undefined;
    if (known) return known;
    const filed = this.filed(x0, x1, z0, z1, key);
    const over = layer.entries.filter((e) => {
      if (!e.gridCells) return true;
      for (let ix = x0; ix <= x1; ix++) for (let iz = z0; iz <= z1; iz++) if (e.gridCells.includes(cellKey(ix, iz))) return true;
      return false;
    });
    const list = over.length ? [...filed, ...over] : filed;
    if (key >= 0) answers.set(key, list);
    return list;
  }

  /** The filed entries under those tiles, in registration order (`key`: the query's own, -1 for one too big to keep). */
  private filed(x0: number, x1: number, z0: number, z1: number, key: number): readonly T[] {
    const known = key >= 0 ? this.answers.get(key) : undefined;
    if (known) return known;
    const out = new Set<T>(this.unbounded);
    for (let ix = x0; ix <= x1; ix++) {
      for (let iz = z0; iz <= z1; iz++) {
        const set = this.grid.get(cellKey(ix, iz));
        if (set) for (const e of set) out.add(e);
      }
    }
    const list = [...out].sort((a, b) => a.seq - b.seq);
    if (key >= 0) {
      if (this.answers.size >= MAX_ANSWERS) this.answers.clear();
      this.answers.set(key, list);
    }
    return list;
  }

  /** Entries whose cells touch the XZ disc (x, z, radius), in registration order. */
  queryDisc(x: number, z: number, radius: number): readonly T[] {
    return this.queryBox(x - radius, x + radius, z - radius, z + radius);
  }
}
