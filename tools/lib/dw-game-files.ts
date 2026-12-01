/**
 * dw-game-files - pure helpers for the opt-in "import the operator's own local game files" step the perf tools run on the DreamWeave
 * edition (tools/lib/game-session.ts importDreamWeaveFilesIfRequested). No browser, no I/O: names in, decisions out, so they self-test.
 *
 * What it models (packages/renderer/src/dreamweave/files/):
 *  - pins.ts DAT_FILE_NAMES / REQUIRED_ROLES / ALL_ROLES: the exact file names the first-run screen maps by (localImport.ts mapFilesToRoles:
 *    exact base name, ignoring case). The names are IMPORTED from pins.ts, never restated here.
 *  - firstRun.ts: the hidden `input.first-run-file-input` (multiple, accept .dat) takes all files in one change event; completion is the
 *    screen closing (notice.close() removes its root), after a `.first-run-continue` button when the browser refuses persistent storage.
 */
import { ALL_ROLES, DAT_FILE_NAMES, REQUIRED_ROLES, type DatRole } from '../../packages/renderer/src/dreamweave/files/pins.ts';

export interface GameFilePlan {
  /** The files to hand to the input, one per role present, with the on-disk spelling of each name. */
  chosen: Array<{ role: DatRole; fileName: string }>;
  /** The game's names of required roles that the directory does not hold. */
  missingRequired: string[];
  /** Directory entries that are not game files (never sent). */
  ignored: string[];
  /** Roles present under two spellings (the first by sorted name is kept, like the page's own mapping keeps the first). */
  duplicates: DatRole[];
}

/** Match a directory listing to the game's file names exactly (case-insensitive), as the page does. Pure. */
export function planGameFileImport(entries: readonly string[]): GameFilePlan {
  const byName = new Map(ALL_ROLES.map((r) => [DAT_FILE_NAMES[r].toLowerCase(), r] as const));
  const chosenByRole = new Map<DatRole, string>();
  const ignored: string[] = [];
  const duplicates: DatRole[] = [];
  for (const name of [...entries].sort()) {
    const role = byName.get(name.toLowerCase());
    if (!role) { ignored.push(name); continue; }
    if (chosenByRole.has(role)) { if (!duplicates.includes(role)) duplicates.push(role); continue; }
    chosenByRole.set(role, name);
  }
  return {
    chosen: ALL_ROLES.filter((r) => chosenByRole.has(r)).map((role) => ({ role, fileName: chosenByRole.get(role)! })),
    missingRequired: REQUIRED_ROLES.filter((r) => !chosenByRole.has(r)).map((r) => DAT_FILE_NAMES[r]),
    ignored, duplicates,
  };
}

/** What the page shows while the import runs (read by FIRST_RUN_SNAPSHOT_JS). */
export interface FirstRunSnapshot {
  /** `.first-run-file-input` is still in the DOM (the screen has not closed). */
  inputPresent: boolean;
  /** window.__ac exists: the engine is up, so the gate has passed. */
  gameReady: boolean;
  /** `.first-run-continue` is showing (storage not persisted: the screen waits for a click). */
  continueVisible: boolean;
  /** Text of every `.first-run-error` (a failed import returns the screen to the choice view and lists why). */
  errors: string[];
  /** The progress view (`.first-run-progress`) is showing (the choice view is not). */
  progressVisible: boolean;
  /** `.first-run-done` ("Game files ready.") is showing: the screen is about to close. */
  doneVisible: boolean;
  /** `.first-run-progress-line`, e.g. "Copying game files: 41% (540 MB of 1.3 GB)." */
  progressLine: string;
}
export const FIRST_RUN_SNAPSHOT_JS = `(() => ({
  inputPresent: !!document.querySelector('.first-run-file-input'),
  gameReady: !!window.__ac,
  continueVisible: !!document.querySelector('.first-run-continue'),
  errors: [...document.querySelectorAll('.first-run-error')].map((e) => e.textContent || ''),
  progressVisible: (() => { const p = document.querySelector('.first-run-progress'); return !!p && p.style.display !== 'none'; })(),
  doneVisible: !!document.querySelector('.first-run-done'),
  progressLine: (document.querySelector('.first-run-progress-line') || {}).textContent || '',
}))()`;

export type FirstRunStep = { kind: 'done' } | { kind: 'continue' } | { kind: 'error'; errors: string[] } | { kind: 'wait' };

/**
 * The next move after the files were handed over. Done = the screen is gone (or the engine is up); an error list wins over a stale
 * Continue button; Continue is clicked once storage persistence was refused; otherwise keep waiting. Pure.
 */
export function firstRunStep(s: FirstRunSnapshot): FirstRunStep {
  if (!s.inputPresent || s.gameReady) return { kind: 'done' };
  if (s.errors.length) return { kind: 'error', errors: s.errors };
  if (s.continueVisible) return { kind: 'continue' };
  return { kind: 'wait' };
}

/** State carried between polls of the stall guard. */
export interface StallState { line: string; lineSince: number; hiddenSince: number | null; lastLine: string }
export const newStallState = (now: number): StallState => ({ line: '', lineSince: now, hiddenSince: null, lastLine: '' });
/**
 * The page's import can throw inside a detached promise and leave the progress view up (or drop back to the choice view) with no error element,
 * so "wait for done or error" would run to the full timeout. Stalled = the progress line unchanged for `unchangedMs` (default 180 s; the line
 * moves every 8 MB chunk, so a live copy never sits that long), or the progress view hidden with no error, no Continue button and no
 * "Game files ready." for more than `hiddenMs` (default 5 s). Pure: returns the next state and a reason string (with the last progress line) or null.
 */
export function stallCheck(prev: StallState, s: FirstRunSnapshot, now: number, opts: { unchangedMs?: number; hiddenMs?: number } = {}): { state: StallState; reason: string | null } {
  const unchangedMs = opts.unchangedMs ?? 180_000, hiddenMs = opts.hiddenMs ?? 5_000;
  const state: StallState = { ...prev, lastLine: s.progressLine || prev.lastLine };
  const last = state.lastLine ? `last progress line: "${state.lastLine}"` : 'no progress line was ever shown';
  if (s.progressVisible) {
    state.hiddenSince = null;
    if (s.progressLine !== prev.line) { state.line = s.progressLine; state.lineSince = now; }
    else if (now - prev.lineSince >= unchangedMs) return { state, reason: `the progress line has not changed for ${Math.round((now - prev.lineSince) / 1000)} s (${last})` };
    return { state, reason: null };
  }
  if (s.doneVisible || s.continueVisible || s.errors.length) { state.hiddenSince = null; return { state, reason: null }; }
  state.hiddenSince = prev.hiddenSince ?? now;
  if (now - state.hiddenSince > hiddenMs) return { state, reason: `the progress view is hidden with no error for ${Math.round((now - state.hiddenSince) / 1000)} s (the import probably threw inside the page; ${last})` };
  return { state, reason: null };
}

// -- Attached browser: paths the BROWSER can open --------------------------------------------------------------------------------------
// A connectOverCDP browser counts as "not co-located" for Playwright (it refuses a file set over 50 MB, and insists on POSIX-absolute paths),
// so an attached run feeds the first-run input with raw CDP DOM.setFileInputFiles and paths in the BROWSER's own spelling (a Windows Edge
// started from WSL reads C:\... or \\wsl.localhost\...). The browser reads its own disk; nothing crosses the CDP pipe.

/** True for a Windows-style absolute path: `C:\x`, `C:/x` or a UNC `\\host\share`. */
export function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\]/.test(p);
}

/** `dir` + `name` in the spelling of `dir` (backslashes for a Windows path, slashes otherwise), with no doubled or missing separator. Pure. */
export function joinBrowserPath(dir: string, name: string): string {
  if (isWindowsPath(dir)) return `${dir.replace(/[\\/]+$/, '')}\\${name}`;
  return `${dir.replace(/\/+$/, '')}/${name}`;
}

/** The planned files as the browser must name them. Pure. */
export function browserFilePaths(chosen: ReadonlyArray<{ fileName: string }>, browserDir: string): string[] {
  return chosen.map((c) => joinBrowserPath(browserDir, c.fileName));
}

/**
 * The directory in the browser's spelling. `AC_DW_FILES_DIR_BROWSER` wins; otherwise under WSL (platform linux and `WSL_DISTRO_NAME` set) `toWindows`
 * (wslpath -w) maps the host directory; elsewhere (Windows, macOS, native Linux) the host directory is already what the browser sees. `toWindows` returning null is an error naming the override. Pure.
 */
export function browserDirFor(hostDir: string, env: Readonly<Record<string, string | undefined>>, platform: string, toWindows: (p: string) => string | null): string {
  const explicit = env.AC_DW_FILES_DIR_BROWSER;
  if (explicit) return explicit;
  if (platform !== 'linux') return hostDir;
  // Native Linux (no WSL): the browser runs on the same filesystem, so the host path is what it opens.
  if (!env.WSL_DISTRO_NAME) return hostDir;
  const mapped = toWindows(hostDir);
  if (!mapped) throw new Error(`cannot map ${hostDir} to a path the attached browser can open (wslpath -w failed). Set AC_DW_FILES_DIR_BROWSER to the directory as the browser sees it (a /mnt/c copy is the safe choice: C:\\...).`);
  return mapped;
}
