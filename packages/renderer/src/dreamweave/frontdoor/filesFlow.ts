/**
 * DreamWeave front door: the game-files controller behind the Start screen's second card.
 *
 * The logic is files/firstRun.ts's, without its UI: consent gate (no worker command, so no game-file or dat request,
 * until the box is ticked AND "Start download" is pressed), the mega download and the player's own files through
 * GameFilesClient, cancel, and the "another tab holds the files" poll. Own files need no consent (nothing is fetched).
 * Progress and results become `FilesState` in the store; the views only render it.
 */
import { DATS_LOCK_NAME } from '../files/pins.js';
import { bootReadiness } from '../files/state.js';
import { folderFilesReady } from '../files/datSource.js';
import type { GameFilesClient } from '../files/GameFilesClient.js';
import type { AcquisitionProgress, AcquisitionResult, FileProgress, LocalImportResult } from '../files/types.js';
import { TODO_COPY, fill } from './copy.js';
import { pickFromFolderList, pickGameFolder, type FolderPick } from './folderPicker.js';
import type { FileRole, FileRow, FileRowState, FilesState, Store } from './state.js';

/** What the controller needs from GameFilesClient (the real one satisfies it; tests pass a fake). */
export type FilesClientLike = Pick<GameFilesClient, 'start' | 'cancel' | 'readState' | 'onProgress'>;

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

  /** "Start download": needs the consent box. The ONLY place a mega start is sent. */
  async startDownload(): Promise<void> {
    const f = this.store.get().files;
    if (this.busy || f.kind !== 'choose' || !f.consent) return;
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

  /** "Choose files": the native picker, or `fallback` (open the page's file input) when the browser has none. */
  async chooseFiles(fallback: () => void): Promise<void> {
    if (this.busy) return;
    const files = await this.deps.pick().catch(() => null);
    if (files === null) fallback(); // no native picker
    else if (files.length) await this.startLocal(files); // [] = the player cancelled the picker
  }

  /** "Choose game folder": the native directory picker, or `fallback` (open the page's folder input) when there is none. */
  async chooseFolder(fallback: () => void): Promise<void> {
    if (this.busy) return;
    const onScan = (): void => { const f = this.store.get().files; if (f.kind === 'choose') this.set({ ...f, error: null, scanning: true }); };
    const r = await (this.deps.pickFolder ?? ((o) => pickGameFolder(globalThis, o)))({ onScan }).catch((): FolderPick => ({ kind: 'failed' }));
    if (r.kind === 'unsupported') fallback();
    else await this.folderPicked(r);
  }

  /** The folder input's file list (the fallback for browsers without a directory picker). */
  async folderListed(list: readonly File[]): Promise<void> {
    if (this.busy) return;
    await this.folderPicked(pickFromFolderList(list));
  }

  private async folderPicked(r: FolderPick): Promise<void> {
    if (r.kind === 'files') { await this.startLocal(r.files); return; }
    const f = this.store.get().files;
    if (f.kind !== 'choose') return;
    const error = r.kind === 'missing' ? (r.truncated ? TODO_COPY.folderTooBig : fill(TODO_COPY.folderMissing, { names: r.missing.join(', ') }))
      : r.kind === 'duplicate' ? fill(TODO_COPY.folderDuplicate, { name: r.name, folders: r.folders.join(', ') })
        : r.kind === 'empty' ? TODO_COPY.folderEmpty
          : r.kind === 'failed' ? TODO_COPY.folderFailed : f.error; // cancelled: nothing changes
    this.set({ kind: 'choose', consent: f.consent, error });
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
