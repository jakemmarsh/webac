/**
 * The live bindDatScrollbarWidget bindings of a GameUI, by scrollbar column
 * (REND.gameui-listener-observer-leaks; BUG.panel-toggle-listener-leak,
 * 2026-12-21).
 *
 * A binding is the column's and viewport's listeners plus a MutationObserver
 * and a ResizeObserver. It ends when its column is bound again, or when a
 * sweep finds the column out of the document after it had been in it.
 *
 * The columns are held WEAKLY. They used to be the keys of a Map, and a sweep
 * only ended a binding it had once seen connected, so a column that was bound
 * before its panel went into the document, and next looked at after the panel
 * closed, was never seen connected and stayed in the Map for the session,
 * with its buttons, its thumb, their ~14 listeners and both observers
 * (tools/perf-soak.ts: +14 listeners per panel open, 1849 → 2859 over 72
 * opens). Held weakly, a column nothing else refers to goes with its panel
 * whatever the sweeps saw.
 */
export interface DatScrollbarBinding {
  /** End the binding: listeners removed, observers disconnected. Set by the binder. */
  dispose: () => void;
  /** A sweep (or the bind itself) found the column in the document. */
  seenConnected: boolean;
}

export class DatScrollbarBindings<T extends { isConnected: boolean } & object = HTMLElement> {
  private readonly bindings = new WeakMap<T, DatScrollbarBinding>();
  private columns: Array<WeakRef<T>> = [];
  /** The columns the list has a ref for (a column bound again is listed once). */
  private readonly listed = new WeakSet<T>();

  /**
   * A new binding for `column`, its previous one ended first. The caller sets `dispose`; `release` (call it at
   * the end of that dispose) forgets the binding unless the column has been bound again since.
   */
  bind(column: T): { binding: DatScrollbarBinding; release: () => void } {
    this.bindings.get(column)?.dispose();
    const binding: DatScrollbarBinding = { dispose: () => {}, seenConnected: column.isConnected };
    if (!this.listed.has(column)) { this.listed.add(column); this.columns.push(new WeakRef(column)); }
    this.bindings.set(column, binding);
    return { binding, release: () => { if (this.bindings.get(column) === binding) this.bindings.delete(column); } };
  }

  /** End every binding whose column was in the document and no longer is; forget collected columns. */
  sweep(): void {
    const kept: Array<WeakRef<T>> = [];
    for (const ref of this.columns) {
      const col = ref.deref();
      const b = col && this.bindings.get(col);
      if (!col) continue;
      if (!b) { this.listed.delete(col); continue; }
      if (col.isConnected) b.seenConnected = true;
      else if (b.seenConnected) { b.dispose(); this.bindings.delete(col); this.listed.delete(col); continue; }
      kept.push(ref);
    }
    this.columns = kept;
  }

  /** The columns with a binding now (not yet collected). */
  keys(): T[] {
    const out: T[] = [];
    for (const ref of this.columns) {
      const col = ref.deref();
      if (col && this.bindings.has(col)) out.push(col);
    }
    return out;
  }

  get size(): number { return this.keys().length; }
}
