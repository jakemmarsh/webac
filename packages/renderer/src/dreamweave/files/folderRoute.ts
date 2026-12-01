/**
 * DreamWeave "use my Asheron's Call folder" route (design step 3, Mode A): the ONE module behind both the front door
 * and the first-run screen. The screens only render what this returns and call these functions from their clicks, so
 * the two cannot diverge.
 *
 * - bindPickedFolder: a picked folder (frontdoor/folderPicker.ts) is checked by datSource.quickCheck and, on a pass,
 *   saved as an 'install' binding. Nothing is copied into OPFS and nothing is written to the folder. On a fail
 *   nothing is saved and the reason is returned. A browser without a directory picker (the `<input webkitdirectory>`
 *   list) gets a session-only binding: in memory, no IndexedDB record, gone on reload.
 * - detectFolderScreen: at boot, when a binding exists but the folder is not the active source, say which screen
 *   shows: reconnect (the browser needs the player's permission again) or the problem screen (denied, or a file is
 *   missing, locked or changed).
 * - allowAccess: the reconnect click. requestPermission is the FIRST thing the click does (it needs the user gesture,
 *   so nothing is awaited before it), then the folder is re-checked.
 *
 * The download route (design step 4, Mode B) goes through here too:
 * - pickDownloadFolder: "Start download" in a browser with a directory picker opens it (readwrite) as the FIRST call of
 *   the click; without one it answers null and the download goes into the browser as before.
 * - startFolderDownload: refuses at once when another browser is downloading into the folder (folderDownloadInProgress),
 *   else starts the download with the folder target and maps the engine's typed refusals (AcquisitionResult.errorCode)
 *   to player text. It never passes `overwrite`: a folder with game files the download did not put there is offered
 *   to the install route instead (useFolderFiles: bind them in place, after the same quickCheck as a picked folder).
 *
 * Whether a folder's files are usable is decided only by datSource.ts; this module maps its verdicts to player text.
 */
import type { FolderPick } from '../frontdoor/folderPicker.js';
import { resolveActiveSource, quickCheck, type ActiveSource, type FolderProblem, type QuickCheckResult } from './datSource.js';
import {
  getFolderBinding, setFolderBinding, setSessionFolderBinding,
  type FolderBindingV1, type FolderDirHandle, type FolderFile,
} from './folderBinding.js';
import { FOLDER_COPY } from './folderCopy.js';
import { folderDownloadInProgress, type FolderTargetHandle } from './outputTarget.js';
import { DAT_FILE_NAMES, REQUIRED_ROLES } from './pins.js';
import type { GameFilesClient } from './GameFilesClient.js';
import type { AcquisitionResult } from './types.js';

export { FOLDER_COPY };

import { TODO_COPY, fill } from '../frontdoor/copy.js';

/** Whether this browser can remember a folder between visits (it has a directory picker, hence storable handles). */
export function canRememberFolder(win: unknown = globalThis): boolean {
  return typeof (win as { showDirectoryPicker?: unknown })?.showDirectoryPicker === 'function';
}

/** The "{name}" problem line for a folder, with the reason already worded. */
export function folderProblemLine(folderName: string, reason: string): string {
  return fill(FOLDER_COPY.folderProblemText, { name: folderName, reason });
}

/** The reason of the first required file that is not usable (the order is the role order, as the check reports it). */
function reasonFromCheck(check: QuickCheckResult): string {
  for (const role of REQUIRED_ROLES) {
    const c = check.roles[role];
    const file = DAT_FILE_NAMES[role];
    if (c.status === 'missing') return fill(FOLDER_COPY.reasonMissing, { file });
    if (c.status === 'unreadable') {
      if (c.errorName === 'NotReadableError') return fill(FOLDER_COPY.reasonLocked, { file });
      if (c.errorName === 'NotAllowedError' || c.errorName === 'SecurityError') return FOLDER_COPY.reasonAccess;
      return fill(FOLDER_COPY.reasonUnreadable, { file });
    }
    if (c.status === 'invalid') return fill(FOLDER_COPY.reasonInvalid, { file });
  }
  return FOLDER_COPY.reasonAccess;
}

const reasonFromProblem = (p: FolderProblem): string => (p.status === 'files' ? reasonFromCheck(p.check) : FOLDER_COPY.reasonAccess);

export interface FolderRouteDeps {
  /** Default datSource.resolveActiveSource. */
  resolve?: () => Promise<ActiveSource>;
  /** Default folderBinding.getFolderBinding. */
  getBinding?: () => Promise<FolderBindingV1 | null>;
  /** Default datSource.quickCheck. */
  check?: (b: Pick<FolderBindingV1, 'handle' | 'files'>) => Promise<QuickCheckResult>;
  /** Default folderBinding.setFolderBinding (IndexedDB). A throw keeps the binding for this session only. */
  save?: (b: FolderBindingV1) => Promise<void>;
  /** Default folderBinding.setSessionFolderBinding. */
  saveSession?: (b: FolderBindingV1) => void;
  now?: () => number;
  /** Default outputTarget.folderDownloadInProgress: whether another browser is downloading into the folder now. */
  inProgress?: (handle: FolderTargetHandle) => Promise<boolean>;
}

/** What a screen shows for a bound folder that is not in use. `reconnect` carries the handle the click asks permission for. */
export type FolderScreen =
  | { kind: 'reconnect'; folderName: string; handle: FolderDirHandle }
  | { kind: 'problem'; folderName: string; text: string }
  /** The folder is usable after all (the boot's check ran before the permission came back, say): carry on to the game. */
  | { kind: 'ready' };

/** Which folder screen applies now, or null when no folder is bound (nothing to show). Never throws. */
export async function detectFolderScreen(deps: FolderRouteDeps = {}): Promise<FolderScreen | null> {
  let s: ActiveSource;
  try { s = await (deps.resolve ?? resolveActiveSource)(); } catch { return null; }
  if (s.kind === 'folder') return { kind: 'ready' };
  const p = s.folder;
  if (!p) return null;
  if (p.status === 'prompt') {
    let binding: FolderBindingV1 | null = null;
    try { binding = await (deps.getBinding ?? getFolderBinding)(); } catch { /* no binding: nothing to reconnect */ }
    if (!binding) return null;
    return { kind: 'reconnect', folderName: p.folderName, handle: binding.handle };
  }
  return { kind: 'problem', folderName: p.folderName, text: folderProblemLine(p.folderName, reasonFromProblem(p)) };
}

/**
 * The reconnect click ("Allow access"). Call it straight from the click handler: requestPermission is invoked
 * synchronously, before any await, so the user gesture is still live. A refusal, or a folder that still fails its
 * check, becomes the problem screen.
 */
export function allowAccess(screen: Extract<FolderScreen, { kind: 'reconnect' }>, deps: FolderRouteDeps = {}): Promise<FolderScreen> {
  const h = screen.handle;
  let asked: Promise<string>;
  try {
    asked = typeof h.requestPermission === 'function' ? Promise.resolve(h.requestPermission({ mode: 'read' })) : Promise.resolve('granted');
  } catch (e) { asked = Promise.reject(e); }
  const refused = (): FolderScreen => ({ kind: 'problem', folderName: screen.folderName, text: folderProblemLine(screen.folderName, FOLDER_COPY.reasonAccess) });
  return asked.then(async (answer): Promise<FolderScreen> => {
    if (answer !== 'granted') return refused();
    const next = await detectFolderScreen(deps);
    return next ?? refused();
  }, refused);
}

export type BindOutcome =
  | { kind: 'bound'; /** False when the binding lives for this page only. */ remembered: boolean }
  | { kind: 'problem'; folderName: string; text: string };

type PickedFiles = Extract<FolderPick, { kind: 'files' }>;

/** A folder handle over the `<input webkitdirectory>` Files: exact canonical names only, no permission model (always granted). */
function listHandle(pick: PickedFiles): FolderDirHandle {
  const byName = new Map<string, File>();
  REQUIRED_ROLES.forEach((role, i) => byName.set(DAT_FILE_NAMES[role], pick.files[i]));
  if (pick.highres) byName.set(DAT_FILE_NAMES.highres, pick.highres);
  return {
    kind: 'directory',
    name: pick.folderName,
    async getFileHandle(name: string) {
      const f = byName.get(name);
      if (!f) throw new DOMException(`${name} not found`, 'NotFoundError');
      return { getFile: async (): Promise<FolderFile> => f };
    },
  };
}

/**
 * Bind the folder the player picked. Chromium (`pick.dir`): the handle is saved as an 'install' binding, so the next
 * visit, and other browsers' own picks of the same folder, read the files where they are. The folder list (no
 * handle): a session-only binding. Returns the reason, with nothing saved, when a required file is not usable.
 */
export function bindPickedFolder(pick: PickedFiles, deps: FolderRouteDeps = {}): Promise<BindOutcome> {
  return bindInstall(pick.dir ?? listHandle(pick), pick.folderName, !!pick.dir, deps);
}

/**
 * "Use these files": the folder chosen for the download already holds game files the download did not put there, so
 * they are read in place instead, through the install route (the same quickCheck and 'install' binding as a picked
 * folder). Nothing is written to the folder.
 */
export function useFolderFiles(handle: FolderDirHandle, deps: FolderRouteDeps = {}): Promise<BindOutcome> {
  return bindInstall(handle, handle.name, true, deps);
}

/** The install route's bind: check, then save (a storable handle in IndexedDB, else for this session only). */
async function bindInstall(handle: FolderDirHandle, folderName: string, storable: boolean, deps: FolderRouteDeps): Promise<BindOutcome> {
  const binding: FolderBindingV1 = { v: 1, mode: 'install', handle, boundAt: (deps.now ?? Date.now)(), files: {} };
  let check: QuickCheckResult;
  try { check = await (deps.check ?? quickCheck)(binding); } catch {
    return { kind: 'problem', folderName, text: folderProblemLine(folderName, FOLDER_COPY.reasonAccess) };
  }
  if (!check.ok) return { kind: 'problem', folderName, text: folderProblemLine(folderName, reasonFromCheck(check)) };
  const bound: FolderBindingV1 = { ...binding, files: { ...check.refreshed } };
  if (storable) {
    try { await (deps.save ?? setFolderBinding)(bound); return { kind: 'bound', remembered: true }; } catch { /* no IndexedDB: this session only */ }
  }
  (deps.saveSession ?? setSessionFolderBinding)(bound);
  return { kind: 'bound', remembered: false };
}

// -- the download route: save the download into a folder (Mode B) ----------

/** What the download's folder picker gave. `failed`: the picker itself could not open (not the player's cancel). */
export type DownloadFolderPick =
  | { kind: 'picked'; handle: FolderTargetHandle }
  | { kind: 'cancelled' }
  | { kind: 'failed'; text: string };

const errName = (e: unknown): string => (e as { name?: string })?.name ?? '';

/**
 * "Start download" in a browser with a directory picker: open it for the folder the download saves into. Call it
 * straight from the click: showDirectoryPicker is invoked synchronously, before anything is awaited, so the user
 * gesture is still live. Returns null (synchronously, nothing opened) where there is no directory picker: the download
 * then goes into the browser as before.
 */
export function pickDownloadFolder(win: unknown = globalThis): Promise<DownloadFolderPick> | null {
  return pickWritableFolder(win, FOLDER_COPY.downloadFolderFailed);
}

/**
 * The directory picker for a folder DreamWeave writes into (the download, and "Move to a folder"): readwrite, starting
 * in Documents, invoked synchronously (call it straight from the click). null when there is no directory picker.
 * `failedText`: what a picker that could not open says (each route words its own way out).
 */
export function pickWritableFolder(win: unknown, failedText: string): Promise<DownloadFolderPick> | null {
  const picker = (win as { showDirectoryPicker?: (o: unknown) => Promise<unknown> } | null)?.showDirectoryPicker;
  if (typeof picker !== 'function') return null;
  let opened: Promise<unknown>;
  try { opened = Promise.resolve(picker.call(win, { mode: 'readwrite', startIn: 'documents' })); } catch (e) { opened = Promise.reject(e); }
  return opened.then(
    (h): DownloadFolderPick => ({ kind: 'picked', handle: h as FolderTargetHandle }),
    (e): DownloadFolderPick => (errName(e) === 'AbortError' ? { kind: 'cancelled' } : { kind: 'failed', text: failedText }),
  );
}

/** A folder download that stopped for a folder reason: the line to show, and whether to offer "Use these files". */
export interface FolderDownloadNotice {
  folderName: string;
  text: string;
  /** The folder already has game files: offer "Use these files" (useFolderFiles) and "Choose a different folder". */
  useFiles: boolean;
}

export type FolderDownloadOutcome =
  /** Not a folder refusal (done, cancelled, another tab busy, any other error): the screen handles it as a browser download's. */
  | { kind: 'result'; result: AcquisitionResult }
  /** A folder refusal. `result` is null when the download was never started (another browser is downloading there). */
  | { kind: 'notice'; notice: FolderDownloadNotice; result: AcquisitionResult | null };

/** The player text for a folder download's typed refusal (AcquisitionResult.errorCode), or null when it has none. */
export function folderDownloadNotice(r: AcquisitionResult, folderName: string): FolderDownloadNotice | null {
  const notice = (text: string, useFiles = false): FolderDownloadNotice => ({ folderName, text, useFiles });
  switch (r.errorCode) {
    case 'folder-permission': return notice(fill(FOLDER_COPY.folderNoWrite, { name: folderName }));
    case 'folder-has-game-files': return notice(fill(FOLDER_COPY.folderHasGameFiles, { name: folderName }), true);
    case 'folder-busy': return notice(fill(FOLDER_COPY.folderBusy, { name: folderName }));
    case 'folder-has-browser-copy': return notice(FOLDER_COPY.folderHasBrowserCopy);
    // The engine's own message names the file and what to do.
    case 'folder-io': case 'folder-binding': return notice(r.error ?? TODO_COPY.filesFailed);
    default: return null;
  }
}

/**
 * Start the download into the folder the player picked (pickDownloadFolder). Another browser downloading into it now
 * is refused before anything starts; otherwise `onStarting` runs (the screen shows its progress view) and the download
 * starts with the folder target. Never passes `overwrite`.
 */
export async function startFolderDownload(
  client: Pick<GameFilesClient, 'start'>,
  handle: FolderTargetHandle,
  o: { onStarting?: () => void; deps?: FolderRouteDeps } = {},
): Promise<FolderDownloadOutcome> {
  let busy: boolean;
  try { busy = await (o.deps?.inProgress ?? ((h: FolderTargetHandle) => folderDownloadInProgress(h)))(handle); } catch { busy = false; }
  if (busy) return { kind: 'notice', notice: { folderName: handle.name, text: fill(FOLDER_COPY.folderBusy, { name: handle.name }), useFiles: false }, result: null };
  o.onStarting?.();
  const result = await client.start({ source: 'mega', consent: true, target: { kind: 'folder', handle } });
  const notice = folderDownloadNotice(result, handle.name);
  return notice ? { kind: 'notice', notice, result } : { kind: 'result', result };
}
