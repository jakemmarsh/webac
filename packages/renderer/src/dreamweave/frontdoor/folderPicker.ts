/**
 * DreamWeave front door: pick the game folder instead of three files.
 *
 * The three file names come from files/pins.ts (REQUIRED_ROLES + DAT_FILE_NAMES), matched case-insensitively. Only
 * the three matches are ever opened (getFile on a handle, or handed on from the folder input's list): the folder's
 * other entries are listed by name and nothing else. highres is optional and is not looked for here.
 *
 * Chromium: `showDirectoryPicker`, searching the chosen folder and at most MAX_DEPTH levels below it, shallowest
 * match first, in name order. The scan is bounded (ENTRY_BUDGET entries, DEADLINE_MS) and stops listing a folder
 * once it has all three. A subfolder that cannot be read is skipped. A name found twice at its best depth is an
 * error naming the folders (the old picker refused a repeated file the same way: localImport.ts). Elsewhere: the
 * page's `<input type=file webkitdirectory>` list, with the same names, depth and duplicate rule.
 *
 * A match also reports the directory handle that DIRECTLY holds the files (Chromium; null from the folder list, which
 * has no handle), because binding a folder (files/folderRoute.ts) reads the files in place with exact-name lookups in
 * that directory. When the three were found in different folders it is the folder holding the most of them (ties:
 * the shallowest), so the bind check then names the files that are not there. `highres` is only filled from the folder
 * list (whose Files are all in memory anyway): with a directory handle, client_highres.dat is found in that same
 * folder by the handle, and the scan still opens only the three required files.
 */
import type { FolderDirHandle } from '../files/folderBinding.js';
import { DAT_FILE_NAMES, REQUIRED_ROLES } from '../files/pins.js';

/** Sub-folder levels searched below the chosen folder. */
export const MAX_DEPTH = 2;
/** Directory entries looked at in one scan, over all folders. */
export const ENTRY_BUDGET = 20_000;
/** Wall-clock limit of one scan. */
export const DEADLINE_MS = 5_000;
/** A listing that never answers (a stalled share, a removed drive) is given up this long after the deadline. */
export const SLACK_MS = 1_000;

export type FolderPick =
  /** All three found (the File objects are the matches, unread), in role order. */
  | { kind: 'files'; files: File[]; dir: FolderDirHandle | null; folderName: string; highres: File | null }
  /** Some of the three are not there: their canonical names. `truncated`: the scan hit its budget or deadline first. */
  | { kind: 'missing'; missing: string[]; truncated?: boolean }
  /** A name found more than once at its best depth: `folders` are the folders holding the copies. */
  | { kind: 'duplicate'; name: string; folders: string[] }
  /** The folder input reported a folder with no files in it. */
  | { kind: 'empty' }
  | { kind: 'cancelled' }
  /** The browser has no directory picker (the view then opens its folder input). */
  | { kind: 'unsupported' }
  | { kind: 'failed' };

interface FileHandleLike { kind: 'file'; name: string; getFile(): Promise<File> }
interface DirHandleLike { kind: 'directory'; name: string; values(): AsyncIterable<FileHandleLike | DirHandleLike> }

export interface ScanOptions {
  /** Called once the player has chosen a folder and the scan starts (the view then shows "looking"). */
  onScan?: () => void;
  now?: () => number;
  entryBudget?: number;
  deadlineMs?: number;
  /** Extra time beyond the deadline before a listing that never answers is given up (default SLACK_MS). */
  slackMs?: number;
  /** Timer seam (default setTimeout / clearTimeout). */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

const REQUIRED_NAMES: readonly string[] = REQUIRED_ROLES.map((r) => DAT_FILE_NAMES[r]);
const HIGHRES_NAME = DAT_FILE_NAMES.highres;
const isHighres = (name: string): boolean => name.toLowerCase() === HIGHRES_NAME.toLowerCase();
const wanted = (name: string): string | null => REQUIRED_NAMES.find((n) => n.toLowerCase() === name.toLowerCase()) ?? null;
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface Candidate<T> { depth: number; folder: string; item: T }
interface Found { file: FileHandleLike; dir: DirHandleLike; folder: string }

/** The folder holding the most of the matches (ties: the shallowest, then by path). */
function chooseHome<T extends { folder: string }>(items: Iterable<T>): string {
  const count = new Map<string, number>();
  for (const i of items) count.set(i.folder, (count.get(i.folder) ?? 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].split('/').length - b[0].split('/').length || byText(a[0], b[0]))[0][0];
}

/** Shared verdict: the best depth per name, a duplicate there, or the three in role order. */
function decide<T>(cands: Map<string, Array<Candidate<T>>>, truncated: boolean): { kind: 'ok'; items: Map<string, T> } | Exclude<FolderPick, { kind: 'files' }> {
  const items = new Map<string, T>();
  for (const name of REQUIRED_NAMES) {
    const all = cands.get(name) ?? [];
    if (!all.length) continue;
    const best = Math.min(...all.map((c) => c.depth));
    const here = all.filter((c) => c.depth === best).sort((a, b) => byText(a.folder, b.folder));
    if (here.length > 1) return { kind: 'duplicate', name, folders: here.map((c) => c.folder) };
    items.set(name, here[0].item);
  }
  const missing = REQUIRED_NAMES.filter((n) => !items.has(n));
  if (missing.length) return truncated ? { kind: 'missing', missing, truncated: true } : { kind: 'missing', missing };
  return { kind: 'ok', items };
}

/** Chromium's directory picker; `unsupported` when the window has none. */
export async function pickGameFolder(win: unknown = globalThis, o: ScanOptions = {}): Promise<FolderPick> {
  const picker = (win as { showDirectoryPicker?: (o: unknown) => Promise<DirHandleLike> }).showDirectoryPicker;
  if (typeof picker !== 'function') return { kind: 'unsupported' };
  let root: DirHandleLike;
  try {
    root = await picker.call(win, { mode: 'read' });
  } catch (e) {
    return (e as { name?: string })?.name === 'AbortError' ? { kind: 'cancelled' } : { kind: 'failed' };
  }
  o.onScan?.();
  const now = o.now ?? ((): number => Date.now());
  const started = now();
  const budget = o.entryBudget ?? ENTRY_BUDGET;
  const deadline = o.deadlineMs ?? DEADLINE_MS;
  const setTimer = o.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));
  let abandoned = false;
  let timer: unknown = null;
  // The whole scan races a timer: a listing that never answers cannot leave the choose buttons disabled forever.
  const gaveUp = new Promise<FolderPick>((resolve) => {
    timer = setTimer(() => { abandoned = true; resolve({ kind: 'missing', missing: [...REQUIRED_NAMES], truncated: true }); }, deadline + (o.slackMs ?? SLACK_MS));
  });
  try {
    return await Promise.race([scan(root, now, started, budget, deadline, () => abandoned), gaveUp]);
  } finally { clearTimer(timer); }
}

async function scan(root: DirHandleLike, now: () => number, started: number, budget: number, deadline: number, abandoned: () => boolean): Promise<FolderPick> {
  let seen = 0;
  let truncated = false;
  let cutDepth = -1;
  const cands = new Map<string, Array<Candidate<Found>>>();
  const have = (): boolean => REQUIRED_NAMES.every((n) => (cands.get(n)?.length ?? 0) > 0);
  const over = (depth: number): boolean => {
    if (abandoned() || seen >= budget || now() - started > deadline) { truncated = true; cutDepth = depth; return true; }
    return false;
  };
  try {
    // Breadth first, folders in name order. Once all three are found, deeper levels are not opened (the level that
    // found the last one is finished first, so a copy beside it is still seen). A folder is listed to its end (the
    // budget bounds the cost), so a case-variant copy in the same folder is seen too.
    let level: Array<{ dir: DirHandleLike; path: string }> = [{ dir: root, path: root.name }];
    for (let depth = 0; level.length && depth <= MAX_DEPTH && !have() && !truncated; depth++) {
      const next: Array<{ dir: DirHandleLike; path: string }> = [];
      for (const { dir, path } of level) {
        if (over(depth)) break;
        try {
          for await (const entry of dir.values()) {
            seen++;
            if (entry.kind === 'directory') { if (depth < MAX_DEPTH) next.push({ dir: entry, path: `${path}/${entry.name}` }); }
            else {
              const n = wanted(entry.name);
              if (n) (cands.get(n) ?? cands.set(n, []).get(n)!).push({ depth, folder: path, item: { file: entry, dir, folder: path } });
            }
            if (over(depth)) break;
          }
        } catch (e) {
          if (depth === 0) throw e; // the chosen folder itself cannot be read
          // An unreadable subfolder is skipped.
        }
      }
      next.sort((a, b) => byText(a.path, b.path));
      level = next;
    }
  } catch { return { kind: 'failed' }; }
  if (abandoned()) return { kind: 'failed' };
  try {
    const d = decide(cands, truncated);
    if (d.kind !== 'ok') return d;
    // The scan was cut while the level a name was found at was still being read: a copy beside it may be unseen,
    // so do not choose silently.
    if (truncated && REQUIRED_NAMES.some((n) => Math.min(...cands.get(n)!.map((c) => c.depth)) === cutDepth)) return { kind: 'missing', missing: [], truncated: true };
    const home = chooseHome(d.items.values());
    const homeDir = [...d.items.values()].find((i) => i.folder === home)!.dir;
    const files = await Promise.all(REQUIRED_NAMES.map((n) => d.items.get(n)!.file.getFile()));
    // highres: null here. The scan opens only the three required files; a client_highres.dat in the same folder is
    // found by the bound handle itself (datSource looks every role up in the directory this returns).
    return { kind: 'files', files, dir: homeDir as unknown as FolderDirHandle, folderName: homeDir.name, highres: null };
  } catch { return { kind: 'failed' }; }
}

/**
 * The `<input webkitdirectory>` list: File.webkitRelativePath is "Chosen/sub/file.dat". Names are matched
 * case-insensitively, at most MAX_DEPTH folders below the chosen one, the shallowest copy first. An empty list from
 * a change event is a folder with no files (a cancelled dialog fires no change event, so it never gets here).
 */
export function pickFromFolderList(list: readonly File[]): FolderPick {
  if (!list.length) return { kind: 'empty' };
  const cands = new Map<string, Array<Candidate<{ file: File; folder: string }>>>();
  for (const f of [...list].sort((a, b) => byText(relOf(a), relOf(b)))) {
    const n = wanted(f.name);
    if (!n) continue;
    const rel = relOf(f);
    const parts = rel.split('/');
    const depth = parts.length - 2; // "Chosen/file" is depth 0
    if (depth > MAX_DEPTH) continue;
    const folder = parts.slice(0, -1).join('/') || '.';
    (cands.get(n) ?? cands.set(n, []).get(n)!).push({ depth, folder, item: { file: f, folder } });
  }
  const d = decide(cands, false);
  if (d.kind !== 'ok') return d;
  const files = REQUIRED_NAMES.map((n) => d.items.get(n)!.file);
  const home = chooseHome(d.items.values());
  const homeParts = home.split('/');
  const hr = [...list].filter((f) => isHighres(f.name) && relOf(f).split('/').slice(0, -1).join('/') === home).sort((a, b) => byText(relOf(a), relOf(b)))[0] ?? null;
  return { kind: 'files', files, dir: null, folderName: homeParts[homeParts.length - 1] ?? home, highres: hr };
}
const relOf = (f: File): string => (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
