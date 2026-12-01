/**
 * DreamWeave front door: the game-files controller behind the Start screen's second card.
 *
 * The logic is files/firstRun.ts's, without its UI: consent gate (no worker command, so no game-file or dat request,
 * until the box is ticked AND "Start download" is pressed), the mega download and the player's own files through
 * GameFilesClient, cancel, and the "another tab holds the files" poll. Own files need no consent (nothing is fetched).
 * Where the browser has a directory picker, "Start download" first asks for the folder to save the files in
 * (files/folderRoute.ts, the same module the first-run screen uses); "Download into this browser instead" is the
 * browser download as before.
 * Progress and results become `FilesState` in the store; the views only render it.
 */
import { DATS_LOCK_NAME } from '../files/pins.js';
import { bootReadiness } from '../files/state.js';
import { folderFilesReady } from '../files/datSource.js';
import {
  allowAccess as requestFolderAccess, bindPickedFolder, canRememberFolder, detectFolderScreen, pickDownloadFolder, startFolderDownload, useFolderFiles,
  type FolderRouteDeps, type FolderScreen,
} from '../files/folderRoute.js';
import type { FolderTargetHandle } from '../files/outputTarget.js';
import { cancelMove, moveOffered, moveProgressLine, pickMoveFolder, removeCheckingLine, removeCopy, startMove, type MoveRouteDeps } from '../files/moveRoute.js';
import type { GameFilesClient } from '../files/GameFilesClient.js';
import type { AcquisitionProgress, AcquisitionResult, FileProgress, LocalImportResult } from '../files/types.js';
import { TODO_COPY, fill } from './copy.js';
import { pickFromFolderList, pickGameFolder, type FolderPick } from './folderPicker.js';
import type { FileRole, FileRow, FileRowState, FilesState, MoveView, Store } from './state.js';

/** What the controller needs from GameFilesClient (the real one satisfies it; tests pass a fake). */
export type FilesClientLike = Pick<GameFilesClient, 'start' | 'cancel' | 'readState' | 'onProgress' | 'moveToFolder' | 'removeBrowserCopy'>;

export interface FilesFlowDeps {
  client: () => FilesClientLike;
  /** The browser's native picker; null = it has none (the view then opens its <input type=file>). */
  pick: () => Promise<File[] | null>;
  /** The folder picker (folderPicker.ts); default = the browser's showDirectoryPicker. Test seam. */
  pickFolder?: (o: { onScan(): void }) => Promise<FolderPick>;
  /** How often to re-read state.json while a 'busy' refusal shows (another tab holds the files). */
  busyPollMs?: number;
  /** Whether another tab still holds the files' lock: true/false, or null when the browser cannot say. */
  lockHeld?: () => Promise<boolean | null>;
  /** Whether a bound game folder is usable (default datSource.folderFilesReady); the poll then needs no OPFS files. */
  folderReady?: () => Promise<boolean>;
  /** Test seams of the folder route (files/folderRoute.ts): resolve, check and save a bound folder. */
  route?: FolderRouteDeps;
  /** The window whose showDirectoryPicker "Start download" and "Move to a folder" open (default globalThis). Test seam. */
  win?: unknown;
  /** Test seams of "Move to a folder" (files/moveRoute.ts). */
  move?: MoveRouteDeps;
}

const ROLE_ORDER: readonly FileRole[] = ['local', 'cell', 'portal'];

function rowState(f: FileProgress | undefined): FileRowState {
  switch (f?.phase) {
    case 'done': case 'skipped': return 'done';
    case 'downloading': case 'inflating': case 'copying': return 'downloading';
    case 'error': return 'problem';
    default: return 'waiting';
  }
}

/** The design's three rows (Language file, World map, Art and models) from the worker's per-file progress. */
export function rowsFrom(perFile: readonly FileProgress[]): FileRow[] {
  return ROLE_ORDER.map((role) => ({ role, state: rowState(perFile.find((f) => f.role === role)) }));
}

export function downloadingFrom(p: AcquisitionProgress): FilesState {
  const pct = p.bytesTotal > 0 ? Math.min(100, Math.floor((p.bytesDone / p.bytesTotal) * 100)) : 0;
  return { kind: 'downloading', source: p.source, pct, bytesDone: p.bytesDone, bytesTotal: p.bytesTotal, etaSeconds: p.etaSeconds, rows: rowsFrom(p.perFile) };
}

const startingDownload = (source: 'mega' | 'local'): FilesState =>
  ({ kind: 'downloading', source, pct: 0, bytesDone: 0, bytesTotal: 0, etaSeconds: null, rows: rowsFrom([]) });

export class FilesFlow {
  private busy = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private waiters: Array<() => void> = [];
  private unsub: (() => void) | null = null;
  /** The reconnect screen's folder: what "Allow access" asks permission for. */
  private reconnect: Extract<FolderScreen, { kind: 'reconnect' }> | null = null;
  /** The folder the last download into a folder stopped on: what "Use these files" binds. */
  private downloadFolder: FolderTargetHandle | null = null;

  constructor(private readonly store: Store, private readonly deps: FilesFlowDeps) {}

  private set(files: FilesState): void { this.store.update((s) => ({ ...s, files })); }

  /** Resolves when the files are ready (now, when they already are). */
  whenReady(): Promise<void> {
    if (this.store.get().files.kind === 'ready') return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private becomeReady(persistWarning: boolean): void {
    this.stopPoll();
    this.set({ kind: 'ready', persistWarning });
    for (const w of this.waiters.splice(0)) w();
    void this.checkMoveOffer();
  }

  // -- "Move to a folder" (front door only; files/moveRoute.ts) ----------------

  private setMove(move: MoveView | undefined): void {
    const f = this.store.get().files;
    if (f.kind !== 'ready') return;
    const { move: _old, ...rest } = f;
    this.set(move ? { ...rest, move } : rest);
  }

  /** On the ready card: offer the move when this browser holds the files and no usable folder is bound. */
  private async checkMoveOffer(): Promise<void> {
    const offered = await moveOffered(this.deps.client(), this.deps.win ?? globalThis, this.deps.move);
    const f = this.store.get().files;
    if (offered && f.kind === 'ready' && !f.move) this.setMove({ phase: 'offer' });
  }

  /**
   * "Move to a folder": the directory picker opens FIRST, inside the click (nothing is awaited before it); a cancelled
   * picker changes nothing. Then the move (moveRoute.startMove), its progress, and its outcome.
   */
  async moveToFolder(): Promise<void> {
    const f = this.store.get().files;
    if (this.busy || f.kind !== 'ready' || f.move?.phase !== 'offer') return;
    const picking = pickMoveFolder(this.deps.win ?? globalThis);
    if (!picking) return;
    this.busy = true;
    let p;
    try { p = await picking; } finally { this.busy = false; }
    if (p.kind === 'cancelled') return;
    if (p.kind === 'failed') { this.setMove({ phase: 'offer', error: p.text }); return; }
    await this.runMove(p.handle);
  }

  private async runMove(handle: FolderTargetHandle): Promise<void> {
    this.busy = true;
    const client = this.deps.client();
    try {
      const out = await startMove(client, handle, {
        deps: this.deps.move,
        onStarting: () => {
          this.setMove({ phase: 'moving', line: moveProgressLine({ bytesDone: 0, bytesTotal: 0 }) });
          this.unsub = client.onProgress((pr) => {
            const f = this.store.get().files;
            if (pr.source === 'move' && f.kind === 'ready' && f.move?.phase === 'moving') this.setMove({ ...f.move, line: moveProgressLine(pr) });
          });
        },
      });
      if (out.kind === 'moved') this.setMove({ phase: 'moved', text: out.text, folderName: out.folderName });
      else if (out.kind === 'cancelled') this.setMove({ phase: 'offer' });
      else this.setMove({ phase: 'offer', error: out.text });
    } finally { this.unsub?.(); this.unsub = null; this.busy = false; }
  }

  /**
   * "Cancel move": the running move, or the check before a removal, stops (moveRoute.cancelMove); its result then
   * brings back the Move button (a move) or Remove browser copy (a check).
   */
  async cancelMove(): Promise<void> {
    const f = this.store.get().files;
    if (f.kind !== 'ready' || (f.move?.phase !== 'moving' && f.move?.phase !== 'verifying') || f.move.cancelling) return;
    this.setMove({ ...f.move, cancelling: true });
    await cancelMove(this.deps.client());
  }

  /** "Remove browser copy", after a move: deletes the browser's own copy only when the folder vouches for it. */
  async removeBrowserCopy(): Promise<void> {
    const f = this.store.get().files;
    if (this.busy || f.kind !== 'ready' || f.move?.phase !== 'moved') return;
    const moved = f.move;
    this.busy = true;
    const client = this.deps.client();
    this.setMove({ phase: 'verifying', line: removeCheckingLine({ bytesDone: 0, bytesTotal: 0 }), text: moved.text, folderName: moved.folderName });
    this.unsub = client.onProgress((pr) => {
      const now = this.store.get().files;
      if (pr.status === 'verifying' && now.kind === 'ready' && now.move?.phase === 'verifying') this.setMove({ ...now.move, line: removeCheckingLine(pr) });
    });
    try {
      const out = await removeCopy(client, moved.folderName)
        .catch((e: unknown) => ({ kind: 'kept' as const, text: (e as Error)?.message ?? String(e) }));
      const back = { phase: 'moved' as const, text: moved.text, folderName: moved.folderName };
      this.setMove(out.kind === 'removed' ? { phase: 'removed', text: out.text } : out.kind === 'cancelled' ? back : { ...back, error: out.text });
    } finally { this.unsub?.(); this.unsub = null; this.busy = false; }
  }

  /**
   * The boot gate found the files not ready: show the choices, and when a game folder is bound but not in use,
   * the reconnect or problem notice above them (folderRoute.detectFolderScreen).
   */
  needed(): void {
    if (this.store.get().files.kind === 'ready') this.reset();
    void this.checkBoundFolder();
  }

  private async checkBoundFolder(): Promise<void> {
    const screen = await detectFolderScreen(this.deps.route).catch(() => null);
    if (!screen || this.busy) return;
    this.applyScreen(screen);
  }

  private applyScreen(screen: FolderScreen): void {
    if (screen.kind === 'ready') { this.reconnect = null; this.becomeReady(false); return; }
    const f = this.store.get().files;
    if (f.kind !== 'choose') return;
    this.reconnect = screen.kind === 'reconnect' ? screen : null;
    this.set({ ...f, scanning: false, folder: screen.kind === 'reconnect' ? { phase: 'reconnect', folderName: screen.folderName } : { phase: 'problem', folderName: screen.folderName, text: screen.text } });
  }

  /**
   * "Allow access" on the reconnect notice. Called straight from the click: the permission request is the first
   * thing it does (a user gesture is needed), then the folder is checked again.
   */
  allowAccess(): void {
    const screen = this.reconnect;
    if (!screen || this.busy) return;
    const asked = requestFolderAccess(screen, this.deps.route);
    const f = this.store.get().files;
    if (f.kind === 'choose') this.set({ ...f, folder: { phase: 'reconnect', folderName: screen.folderName, busy: true } });
    void asked.then((next) => this.applyScreen(next), () => undefined);
  }

  /** The boot gate found the files ready before any screen: show the ready card. */
  markReady(): void { this.becomeReady(false); }

  setConsent(consent: boolean): void {
    const f = this.store.get().files;
    if (f.kind === 'choose') this.set({ ...f, consent });
  }

  /** Back to the choice (design: "Use different files"; consent is cleared). */
  reset(): void {
    if (this.busy) return;
    this.stopPoll();
    this.set({ kind: 'choose', consent: false, error: null });
  }

  /** Whether "Start download" saves into a folder the player picks (the browser has a directory picker). */
  savesToFolder(): boolean { return canRememberFolder(this.deps.win ?? globalThis); }

  private canDownload(): boolean {
    const f = this.store.get().files;
    return !this.busy && f.kind === 'choose' && f.consent;
  }

  /**
   * "Start download" (also "Choose a different folder" after a folder refusal): needs the consent box. Where the browser
   * has a directory picker it opens FIRST, inside the click (nothing is awaited before it), and the download goes into
   * the chosen folder; elsewhere this is the browser download. The picker being cancelled changes nothing.
   */
  async startDownload(): Promise<void> {
    if (!this.canDownload()) return;
    const picking = pickDownloadFolder(this.deps.win ?? globalThis);
    if (!picking) { await this.runDownload(); return; }
    this.busy = true;
    const p = await picking;
    this.busy = false;
    if (p.kind === 'cancelled') return;
    const f = this.store.get().files;
    if (p.kind === 'failed') { if (f.kind === 'choose') this.set({ kind: 'choose', consent: f.consent, error: p.text, ...(f.folder ? { folder: f.folder } : {}) }); return; }
    await this.runFolderDownload(p.handle);
  }

  /** "Download into this browser instead": the browser download, as before folders. Needs the consent box. */
  async startBrowserDownload(): Promise<void> {
    if (this.canDownload()) await this.runDownload();
  }

  /** The ONLY place a mega start into the browser is sent. */
  private async runDownload(): Promise<void> {
    this.busy = true;
    this.stopPoll();
    this.set(startingDownload('mega'));
    const client = this.deps.client();
    this.unsub = client.onProgress((p) => { if (this.store.get().files.kind === 'downloading') this.set(downloadingFrom(p)); });
    try {
      const r = await client.start({ source: 'mega', consent: true });
      this.finish(r, r.status === 'cancelled' ? null : r.error ?? null);
    } finally { this.unsub?.(); this.unsub = null; this.busy = false; }
  }

  /** The download into the folder the player picked (folderRoute.startFolderDownload). A folder refusal keeps the consent. */
  private async runFolderDownload(handle: FolderTargetHandle): Promise<void> {
    this.busy = true;
    this.stopPoll();
    const client = this.deps.client();
    try {
      const out = await startFolderDownload(client, handle, {
        deps: this.deps.route,
        onStarting: () => {
          this.set(startingDownload('mega'));
          this.unsub = client.onProgress((p) => { if (this.store.get().files.kind === 'downloading') this.set(downloadingFrom(p)); });
        },
      });
      if (out.kind === 'result') { this.finish(out.result, out.result.status === 'cancelled' ? null : out.result.error ?? null); return; }
      this.downloadFolder = handle;
      const f = this.store.get().files;
      this.set({
        kind: 'choose', consent: true, error: out.notice.text, download: { folderName: out.notice.folderName, useFiles: out.notice.useFiles },
        ...(f.kind === 'choose' && f.folder ? { folder: f.folder } : {}),
      });
    } finally { this.unsub?.(); this.unsub = null; this.busy = false; }
  }

  /**
   * "Use these files": the folder chosen for the download already has game files, so read them in place through the
   * install route (folderRoute.useFolderFiles: quickCheck, then an 'install' binding). Nothing is downloaded.
   */
  async useDownloadFolderFiles(): Promise<void> {
    const handle = this.downloadFolder;
    const f = this.store.get().files;
    if (!handle || this.busy || f.kind !== 'choose' || !f.download?.useFiles) return;
    this.busy = true;
    try {
      const outcome = await useFolderFiles(handle, this.deps.route);
      if (outcome.kind === 'bound') { this.downloadFolder = null; this.reconnect = null; this.becomeReady(false); return; }
      const now = this.store.get().files;
      this.set({ kind: 'choose', consent: now.kind === 'choose' ? now.consent : false, error: null, folder: { phase: 'problem', folderName: outcome.folderName, text: outcome.text } });
    } finally { this.busy = false; }
  }

  /** "Choose files": the native picker, or `fallback` (open the page's file input) when the browser has none. */
  async chooseFiles(fallback: () => void): Promise<void> {
    if (this.busy) return;
    const files = await this.deps.pick().catch(() => null);
    if (files === null) fallback(); // no native picker
    else if (files.length) await this.startLocal(files); // [] = the player cancelled the picker
  }

  /**
   * "Choose folder": the native directory picker, or `fallback` (open the page's folder input) when there is none.
   * The folder is read where it is (folderRoute.bindPickedFolder), not copied; "Copy files" is the copy route.
   */
  async chooseFolder(fallback: () => void): Promise<void> {
    if (this.busy) return;
    const onScan = (): void => { const f = this.store.get().files; if (f.kind === 'choose') this.set({ ...f, error: null, scanning: true }); };
    const r = await (this.deps.pickFolder ?? ((o) => pickGameFolder(globalThis, o)))({ onScan }).catch((): FolderPick => ({ kind: 'failed' }));
    if (r.kind === 'unsupported') fallback();
    else await this.folderPicked(r);
  }

  /** The folder input's file list (the fallback for browsers without a directory picker): read for this session only. */
  async folderListed(list: readonly File[]): Promise<void> {
    if (this.busy) return;
    await this.folderPicked(pickFromFolderList(list));
  }

  private async folderPicked(r: FolderPick): Promise<void> {
    if (r.kind === 'files') { await this.bind(r); return; }
    const f = this.store.get().files;
    if (f.kind !== 'choose') return;
    const error = r.kind === 'missing' ? (r.truncated ? TODO_COPY.folderTooBig : fill(TODO_COPY.folderMissing, { names: r.missing.join(', ') }))
      : r.kind === 'duplicate' ? fill(TODO_COPY.folderDuplicate, { name: r.name, folders: r.folders.join(', ') })
        : r.kind === 'empty' ? TODO_COPY.folderEmpty
          : r.kind === 'failed' ? TODO_COPY.folderFailed : f.error; // cancelled: nothing changes
    this.set({ kind: 'choose', consent: f.consent, error, ...(f.folder ? { folder: f.folder } : {}) });
  }

  private async bind(r: Extract<FolderPick, { kind: 'files' }>): Promise<void> {
    this.busy = true;
    try {
      const outcome = await bindPickedFolder(r, this.deps.route);
      if (outcome.kind === 'bound') { this.reconnect = null; this.becomeReady(false); return; }
      const f = this.store.get().files;
      this.reconnect = null;
      this.set({ kind: 'choose', consent: f.kind === 'choose' ? f.consent : false, error: null, folder: { phase: 'problem', folderName: outcome.folderName, text: outcome.text } });
    } finally { this.busy = false; }
  }

  async startLocal(files: File[]): Promise<void> {
    if (this.busy || this.store.get().files.kind === 'downloading') return;
    this.busy = true;
    this.stopPoll();
    this.set(startingDownload('local'));
    const client = this.deps.client();
    this.unsub = client.onProgress((p) => { if (this.store.get().files.kind === 'downloading') this.set(downloadingFrom(p)); });
    try {
      const r: LocalImportResult = await client.start({ source: 'local', files });
      const perFile = r.files.filter((x) => x.error).map((x) => x.error as string);
      this.finish(r, r.ok ? null : perFile.join(' ') || r.error || null);
    } finally { this.unsub?.(); this.unsub = null; this.busy = false; }
  }

  /** "Cancel download": stops the job; the pending start() then resolves as cancelled and the choice returns. */
  async cancel(): Promise<void> {
    if (this.store.get().files.kind !== 'downloading') return;
    await this.deps.client().cancel();
  }

  private finish(r: AcquisitionResult, error: string | null): void {
    if (r.ok) { this.becomeReady(r.state?.storagePersisted === false); return; }
    this.set({ kind: 'choose', consent: false, error: r.status === 'cancelled' ? null : error ?? TODO_COPY.filesFailed });
    if (r.busy) this.startPoll();
  }

  private stopPoll(): void { if (this.pollTimer !== null) { clearInterval(this.pollTimer); this.pollTimer = null; } }

  /** Another tab holds the files: keep re-reading state.json (and the bound folder, if any) and carry on when it turns ready. */
  private startPoll(): void {
    if (this.pollTimer !== null) return;
    const lockHeld = this.deps.lockHeld ?? defaultLockHeld;
    const folderReady = this.deps.folderReady ?? (() => folderFilesReady());
    this.pollTimer = setInterval(() => {
      void Promise.all([this.deps.client().readState(), folderReady().catch(() => false)]).then(([state, folder]) => {
        if (this.busy || this.pollTimer === null) return;
        if (folder) { this.becomeReady(false); return; }
        if (bootReadiness(state).ready) { this.becomeReady(state?.storagePersisted === false); return; }
        // Not ready and nothing holds the files any more: the other job ended. Stop waiting and drop the message.
        void lockHeld().then((held) => {
          if (held === false && !this.busy && this.pollTimer !== null) {
            this.stopPoll();
            const f = this.store.get().files;
            if (f.kind === 'choose') this.set({ ...f, error: null });
          }
        });
      }, () => { /* try again next tick */ });
    }, this.deps.busyPollMs ?? 3000);
  }

  dispose(): void { this.stopPoll(); this.unsub?.(); this.unsub = null; }
}

async function defaultLockHeld(): Promise<boolean | null> {
  try {
    const q = await (navigator as { locks?: { query(): Promise<{ held?: Array<{ name?: string }> }> } }).locks?.query();
    return q ? !!q.held?.some((l) => l.name === DATS_LOCK_NAME) : null;
  } catch { return null; }
}
