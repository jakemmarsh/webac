/**
 * "Move to a folder" on the front door (owner decision 2026-12-01: the front door's files panel only; not the first-run
 * screen, no in-game entry). The ONE module behind that UI: the panel (frontdoor/filesPanel.ts) only renders what this
 * returns, and the flow (frontdoor/filesFlow.ts) calls these from its clicks.
 *
 * - moveOffered: whether to offer the move at all. Only in a browser with a directory picker, only while this browser
 *   holds a complete copy of the game files (state.json), and only while no usable folder is bound (datSource decides).
 * - pickMoveFolder: the picker (readwrite, from Documents) as the FIRST call of the click.
 * - startMove: refuses at once when another browser is writing into the folder, else runs GameFilesClient.moveToFolder
 *   and maps its typed refusals to the same copy the download uses (folderRoute.folderDownloadNotice).
 * - removeCopy: "Remove browser copy" after a move (GameFilesClient.removeBrowserCopy, which deletes only when the
 *   folder vouches for every required file).
 */
import { resolveActiveSource, type ActiveSource } from './datSource.js';
import { FOLDER_COPY } from './folderCopy.js';
import { canRememberFolder, folderDownloadNotice, pickWritableFolder, type DownloadFolderPick, type FolderRouteDeps } from './folderRoute.js';
import { folderDownloadInProgress, type FolderTargetHandle } from './outputTarget.js';
import { bootReadiness, type DatStateV1 } from './state.js';
import type { GameFilesClient } from './GameFilesClient.js';
import type { AcquisitionProgress, AcquisitionResult, MoveResult } from './types.js';
import { TODO_COPY, fill } from '../frontdoor/copy.js';

export type MoveClient = Pick<GameFilesClient, 'readState' | 'moveToFolder' | 'removeBrowserCopy' | 'onProgress'>;

export interface MoveRouteDeps {
  /** Default datSource.resolveActiveSource. */
  resolve?: () => Promise<ActiveSource>;
  /** Default outputTarget.folderDownloadInProgress. */
  inProgress?: FolderRouteDeps['inProgress'];
}

/** Whether to offer "Move to a folder" now. Never throws (any doubt: no offer). */
export async function moveOffered(client: Pick<MoveClient, 'readState'>, win: unknown, deps: MoveRouteDeps = {}): Promise<boolean> {
  if (!canRememberFolder(win)) return false;
  try {
    const state: DatStateV1 | null = await client.readState();
    if (!bootReadiness(state).ready) return false;
    const s = await (deps.resolve ?? (() => resolveActiveSource()))();
    return s.kind !== 'folder';
  } catch { return false; }
}

/** The move's folder picker. Call it straight from the click; null where there is no directory picker. */
export function pickMoveFolder(win: unknown = globalThis): Promise<DownloadFolderPick> | null {
  return pickWritableFolder(win, FOLDER_COPY.moveFolderFailed);
}

/** "Moving game files: {percent}%." */
export function moveProgressLine(p: Pick<AcquisitionProgress, 'bytesDone' | 'bytesTotal'>): string {
  const pct = p.bytesTotal > 0 ? Math.min(100, Math.floor((p.bytesDone / p.bytesTotal) * 100)) : 0;
  return fill(FOLDER_COPY.moveProgress, { percent: pct });
}

const MB = 1024 * 1024;
/** "1.2 GB" / "300 MB": the size the browser copy frees. */
export const fmtSize = (n: number): string => (n >= 1000 * MB ? `${(n / (1024 * MB)).toFixed(1)} GB` : `${Math.round(n / MB)} MB`);

export type MoveOutcome =
  | { kind: 'moved'; /** moveDone, with the size the browser copy would free. */ text: string; folderName: string; result: MoveResult }
  /** The player's cancel: back to the offer, nothing to say. */
  | { kind: 'cancelled' }
  /** Not moved: the line to show (the download's copy for the folder codes; the engine's message otherwise). */
  | { kind: 'problem'; text: string; folderName: string; result: MoveResult | null };

/**
 * Move this browser's copy into the folder the player picked (pickMoveFolder). Another browser writing into it now is
 * refused before anything starts; otherwise `onStarting` runs and the move starts.
 */
export async function startMove(
  client: Pick<MoveClient, 'moveToFolder'>,
  handle: FolderTargetHandle,
  o: { onStarting?: () => void; deps?: MoveRouteDeps } = {},
): Promise<MoveOutcome> {
  let busy: boolean;
  try { busy = await (o.deps?.inProgress ?? ((h: FolderTargetHandle) => folderDownloadInProgress(h)))(handle); } catch { busy = false; }
  if (busy) return { kind: 'problem', text: fill(FOLDER_COPY.folderBusy, { name: handle.name }), folderName: handle.name, result: null };
  o.onStarting?.();
  const r = await client.moveToFolder({ handle });
  if (r.ok) return { kind: 'moved', text: fill(FOLDER_COPY.moveDone, { size: fmtSize(r.browserCopyBytes) }), folderName: handle.name, result: r };
  if (r.status === 'cancelled') return { kind: 'cancelled' };
  // The folder codes say what the download says; the move's own (no-browser-copy, browser-copy-mismatch) and any other
  // failure show the engine's message.
  const asDownload = r.errorCode && r.errorCode.startsWith('folder-')
    ? folderDownloadNotice({ ok: false, status: r.status, error: r.error, perFile: [], state: null, errorCode: r.errorCode } as AcquisitionResult, handle.name)
    : null;
  return { kind: 'problem', text: asDownload?.text ?? r.error ?? TODO_COPY.filesFailed, folderName: handle.name, result: r };
}

/** "Checking the folder before removing the browser copy: {percent}%." */
export function removeCheckingLine(p: Pick<AcquisitionProgress, 'bytesDone' | 'bytesTotal'>): string {
  const pct = p.bytesTotal > 0 ? Math.min(100, Math.floor((p.bytesDone / p.bytesTotal) * 100)) : 0;
  return fill(FOLDER_COPY.removeChecking, { percent: pct });
}

/**
 * "Remove browser copy" (the engine hashes the folder's files first): `removed` carries copyRemoved for the folder the
 * files now come from; `kept` carries the reason nothing was deleted; `cancelled`: the player stopped the check.
 */
export async function removeCopy(client: Pick<MoveClient, 'removeBrowserCopy'>, folderName: string): Promise<{ kind: 'removed' | 'kept' | 'cancelled'; text: string }> {
  const r = await client.removeBrowserCopy();
  if (r.ok) return { kind: 'removed', text: fill(FOLDER_COPY.copyRemoved, { name: folderName }) };
  if (r.cancelled) return { kind: 'cancelled', text: '' };
  return { kind: 'kept', text: r.error ?? TODO_COPY.filesFailed };
}

/** "Cancel move": stop the running move or removal check. Both stop between slices; nothing half done is left. */
export async function cancelMove(client: Pick<GameFilesClient, 'cancel'>): Promise<void> {
  await client.cancel();
}
