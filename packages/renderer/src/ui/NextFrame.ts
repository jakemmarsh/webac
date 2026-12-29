/**
 * One-shot layout work for the next drawn frame, owned by an element (BUG.hidden-tab-panel-leak).
 *
 * A hidden tab runs no requestAnimationFrame callback, and the browser keeps every queued one, with all it closes
 * over, until the tab is shown. Each panel rebuild queued one or two (its scrollbar's first sync, its clamp into the
 * window), so a tab played in the background kept every panel it had ever thrown away: 100 inventory rebuilds in a
 * hidden Chromium tab left 47,000 nodes and 125,000 listeners behind, all freed on being shown. A hosted agent's tab
 * reached 11 GB in about 7 hours, stalled for minutes in the browser's collector, and its character died (2026-12-29).
 *
 * Here a single callback is queued however many elements wait, and the work hangs off the element through a WeakMap:
 * a panel thrown away before a frame comes is collected with its work, and one still up when the tab is shown gets it.
 */
let work = new WeakMap<Element, Array<() => void>>();
let owners: Array<WeakRef<Element>> = [];
let compactAt = 64;
/** The requestAnimationFrame the pending flush was queued with (null = none pending). */
let queuedWith: typeof requestAnimationFrame | null = null;

function flush(): void {
  queuedWith = null;
  const due = owners;
  const jobs = work;
  owners = [];
  work = new WeakMap();
  compactAt = 64;
  for (const ref of due) {
    const el = ref.deref();
    for (const job of (el && jobs.get(el)) ?? []) {
      // One failing job must not take the others with it, as separate frame callbacks would not.
      try { job(); } catch (e) { setTimeout(() => { throw e; }, 0); }
    }
  }
}

/** Run `job` at the next drawn frame, unless `owner` has been thrown away by then. Jobs run in the order queued per owner. */
export function onNextFrame(owner: Element, job: () => void): void {
  if (typeof requestAnimationFrame !== 'function') return;
  const waiting = work.get(owner);
  if (waiting) waiting.push(job);
  else {
    work.set(owner, [job]);
    owners.push(new WeakRef(owner));
    if (owners.length >= compactAt) {
      owners = owners.filter((r) => r.deref() !== undefined);
      compactAt = Math.max(64, owners.length * 2);
    }
  }
  if (queuedWith === requestAnimationFrame) return;
  queuedWith = requestAnimationFrame;
  requestAnimationFrame(flush);
}

/** Owners still waiting for a frame (collected ones not yet swept count): for tests and probes. */
export function nextFrameOwners(): number { return owners.length; }
