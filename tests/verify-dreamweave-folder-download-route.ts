/**
 * DreamWeave "save the download to a folder" (design step 4, Mode B, the page side): files/folderRoute.ts's download
 * route and its two screens (the front door's FilesFlow + filesPanel, and the first-run screen).
 *
 * - Chromium (showDirectoryPicker present): "Start download" opens the picker FIRST, synchronously inside the click
 *   (readwrite, starting in Documents), then checks folderDownloadInProgress, then starts the download with the folder
 *   target. "Download into this browser instead" is the browser download as before; no picker opens.
 * - No directory picker: unchanged (the browser download; no folder text, no second button).
 * - Every typed refusal maps to its copy; 'folder-has-game-files' offers "Use these files" (the install route: quickCheck,
 *   then an 'install' binding) and "Choose a different folder" (the picker again). The UI never passes `overwrite`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { syntheticDat } from './_harness/dreamweave-files-fixtures.js';
import {
  SIDECAR_FILE_NAME, serializeFolderSidecar, setFolderBindingBackend, setSessionFolderBinding, type FolderBindingV1,
} from '../packages/renderer/src/dreamweave/files/folderBinding.js';
import {
  FOLDER_COPY, folderDownloadNotice, folderProblemLine, pickDownloadFolder, startFolderDownload, useFolderFiles, type FolderRouteDeps,
} from '../packages/renderer/src/dreamweave/files/folderRoute.js';
import type { FolderTargetHandle } from '../packages/renderer/src/dreamweave/files/outputTarget.js';
import type { FolderTargetErrorCode } from '../packages/renderer/src/dreamweave/files/errors.js';
import type { AcquisitionResult } from '../packages/renderer/src/dreamweave/files/types.js';
import { FIRST_RUN_COPY, showFirstRunScreen } from '../packages/renderer/src/dreamweave/files/firstRun.js';
import type { GameFilesClient } from '../packages/renderer/src/dreamweave/files/GameFilesClient.js';
import { FilesFlow, type FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { createFilesPanel } from '../packages/renderer/src/dreamweave/frontdoor/filesPanel.js';
import { START_COPY, TODO_COPY, fill } from '../packages/renderer/src/dreamweave/frontdoor/copy.js';
import { createStore } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import { DAT_FILE_NAMES, REQUIRED_ROLES, type DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';

afterEach(() => { setFolderBindingBackend(null); setSessionFolderBinding(null); vi.restoreAllMocks(); });
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const ticks = async (n = 8) => { for (let i = 0; i < n; i++) await tick(); };
const domErr = (name: string, msg = name) => new DOMException(msg, name);

// -- a fake folder the picker returns (readable by the real quickCheck; a sidecar may be put in it) --
const SIZES: Record<DatRole, number> = { portal: 2 * 1024 * 1024 + 4096, cell: 1536 * 1024, local: 300_000, highres: 1024 * 1024 };
interface Entry { bytes: Uint8Array; lastModified: number }
const gameFiles = (): Record<string, Entry> =>
  Object.fromEntries(REQUIRED_ROLES.map((r) => [DAT_FILE_NAMES[r], { bytes: syntheticDat(r, SIZES[r], 7), lastModified: 1_700_000_000_000 }]));

function fakeFolder(entries: Record<string, Entry> = {}, name = 'DreamWeave Files'): FolderTargetHandle {
  const fileOf = (e: Entry) => ({
    size: e.bytes.length, lastModified: e.lastModified,
    slice: (s: number, end: number) => ({ arrayBuffer: async () => e.bytes.slice(s, end).buffer as ArrayBuffer }),
    arrayBuffer: async () => e.bytes.slice().buffer as ArrayBuffer,
  });
  return {
    kind: 'directory', name,
    queryPermission: async () => 'granted',
    async getFileHandle(n: string) {
      const e = entries[n];
      if (!e) throw domErr('NotFoundError');
      return {
        getFile: async () => fileOf(e) as never,
        createWritable: async () => { throw new Error('the page never writes into the folder'); },
      };
    },
  } as FolderTargetHandle;
}

/** A window whose showDirectoryPicker logs into `log` and answers with `answer` (a handle, or an error to throw). */
function pickerWin(log: string[], answers: Array<FolderTargetHandle | Error>) {
  const showDirectoryPicker = vi.fn(function (this: unknown, o: unknown) {
    log.push('picker');
    const a = answers.shift();
    return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
  });
  return { showDirectoryPicker };
}

const okResult = (): AcquisitionResult => ({ ok: true, status: 'complete', perFile: [], state: null });
const refused = (errorCode: FolderTargetErrorCode, error = `engine says ${errorCode}`): AcquisitionResult => ({ ok: false, status: 'error', error, perFile: [], state: null, errorCode });

/** A client whose start() logs and answers from `results` in order. */
function fakeClient(log: string[], results: AcquisitionResult[]) {
  const start = vi.fn(async (req: unknown) => { log.push('start'); return results.shift() ?? okResult(); });
  const client = { start, cancel: vi.fn(async () => ({ ok: true })), pause: vi.fn(), resume: vi.fn(), readState: vi.fn(async () => null), onProgress: () => () => undefined };
  return { client: client as unknown as GameFilesClient, start };
}

const notBusy = (log: string[]): FolderRouteDeps['inProgress'] => async () => { log.push('busy-check'); return false; };

// -- the shared module --

describe('folderRoute: the download route', () => {
  it('pickDownloadFolder: null with no directory picker; else readwrite from Documents, called synchronously on the window', async () => {
    expect(pickDownloadFolder({})).toBeNull();
    const log: string[] = [];
    const h = fakeFolder();
    const win = pickerWin(log, [h]);
    const p = pickDownloadFolder(win);
    expect(win.showDirectoryPicker).toHaveBeenCalledTimes(1); // before anything was awaited
    expect(win.showDirectoryPicker).toHaveBeenCalledWith({ mode: 'readwrite', startIn: 'documents' });
    expect(win.showDirectoryPicker.mock.contexts[0]).toBe(win); // a detached call is "Illegal invocation" in Chromium
    expect(await p).toEqual({ kind: 'picked', handle: h });
  });

  it('pickDownloadFolder: the player cancelling is `cancelled`; a picker that cannot open is `failed` with words', async () => {
    expect(await pickDownloadFolder(pickerWin([], [domErr('AbortError')]))).toEqual({ kind: 'cancelled' });
    expect(await pickDownloadFolder(pickerWin([], [domErr('SecurityError')]))).toEqual({ kind: 'failed', text: FOLDER_COPY.downloadFolderFailed });
    const throwing = { showDirectoryPicker: () => { throw domErr('SecurityError'); } };
    expect(await pickDownloadFolder(throwing)).toEqual({ kind: 'failed', text: FOLDER_COPY.downloadFolderFailed });
    // The bind route's words point at Copy files; the download's must not.
    expect(FOLDER_COPY.downloadFolderFailed).toBe('Your browser could not open that folder. Choose another folder, or use Download into this browser instead.');
    expect(FOLDER_COPY.downloadFolderFailed).not.toBe(TODO_COPY.folderFailed);
  });

  it('the copy is verbatim', () => {
    expect(FOLDER_COPY.downloadFolderText).toBe('Choose a folder to save them in, so other browsers on this PC can use the same files.');
    expect(FOLDER_COPY.browserDownloadButton).toBe('Download into this browser instead');
    expect(FOLDER_COPY.folderHasGameFiles).toBe('"{name}" already has game files.');
    expect(FOLDER_COPY.useTheseFilesButton).toBe('Use these files');
    expect(FOLDER_COPY.otherFolderButton).toBe('Choose a different folder');
    expect(FOLDER_COPY.folderBusy).toBe('Another browser is already downloading into "{name}". Wait for it to finish, then try again.');
    expect(FOLDER_COPY.folderNoWrite).toBe('Your browser did not allow saving to "{name}".');
    expect(FOLDER_COPY.folderHasBrowserCopy).toBe('This browser already has the game files.');
    // Spread into both screens' copy.
    expect(START_COPY.browserDownloadButton).toBe(FOLDER_COPY.browserDownloadButton);
    expect(FIRST_RUN_COPY.downloadFolderText).toBe(FOLDER_COPY.downloadFolderText);
  });

  it('each typed refusal maps to its copy; only folder-has-game-files offers "Use these files"', () => {
    const n = (code: FolderTargetErrorCode) => folderDownloadNotice(refused(code), 'Games');
    expect(n('folder-permission')).toEqual({ folderName: 'Games', text: 'Your browser did not allow saving to "Games".', useFiles: false });
    expect(n('folder-has-game-files')).toEqual({ folderName: 'Games', text: '"Games" already has game files.', useFiles: true });
    expect(n('folder-busy')).toEqual({ folderName: 'Games', text: 'Another browser is already downloading into "Games". Wait for it to finish, then try again.', useFiles: false });
    expect(n('folder-has-browser-copy')).toEqual({ folderName: 'Games', text: 'This browser already has the game files.', useFiles: false });
    // folder-io and folder-binding: the engine's own message.
    expect(n('folder-io')?.text).toBe('engine says folder-io');
    expect(n('folder-binding')?.text).toBe('engine says folder-binding');
    expect(folderDownloadNotice({ ...refused('folder-io'), error: undefined }, 'Games')?.text).toBe(TODO_COPY.filesFailed);
    // Not a folder refusal: the screen shows it as a browser download's.
    expect(folderDownloadNotice(okResult(), 'Games')).toBeNull();
    expect(folderDownloadNotice({ ok: false, status: 'cancelled', perFile: [], state: null }, 'Games')).toBeNull();
  });

  it('startFolderDownload: the busy check runs before anything starts; a busy folder never starts', async () => {
    const log: string[] = [];
    const { client, start } = fakeClient(log, []);
    const onStarting = vi.fn();
    const out = await startFolderDownload(client, fakeFolder(), { onStarting, deps: { inProgress: async () => { log.push('busy-check'); return true; } } });
    expect(out).toEqual({ kind: 'notice', notice: { folderName: 'DreamWeave Files', text: fill(FOLDER_COPY.folderBusy, { name: 'DreamWeave Files' }), useFiles: false }, result: null });
    expect(start).not.toHaveBeenCalled();
    expect(onStarting).not.toHaveBeenCalled();
  });

  it('startFolderDownload: not busy -> onStarting, then start with the folder target and never `overwrite`', async () => {
    const log: string[] = [];
    const { client, start } = fakeClient(log, [okResult()]);
    const h = fakeFolder();
    const out = await startFolderDownload(client, h, { onStarting: () => log.push('starting'), deps: { inProgress: notBusy(log) } });
    expect(log).toEqual(['busy-check', 'starting', 'start']);
    expect(start).toHaveBeenCalledWith({ source: 'mega', consent: true, target: { kind: 'folder', handle: h } });
    expect(start.mock.calls[0][0]).not.toHaveProperty('overwrite');
    expect(out).toEqual({ kind: 'result', result: okResult() });
  });

  it('startFolderDownload: the default busy check reads the folder\'s sidecar (a fresh marker from another browser)', async () => {
    const now = Date.now();
    const sidecar = serializeFolderSidecar({ v: 1, updatedAt: new Date(now).toISOString(), files: {}, inProgress: { startedAt: now, heartbeatAt: now, owner: 'another-browser' } });
    const h = fakeFolder({ [SIDECAR_FILE_NAME]: { bytes: new TextEncoder().encode(sidecar), lastModified: now } });
    const { client, start } = fakeClient([], []);
    const out = await startFolderDownload(client, h);
    expect(out.kind).toBe('notice');
    expect(start).not.toHaveBeenCalled();
    // Control: the same folder without the marker starts.
    const out2 = await startFolderDownload(client, fakeFolder());
    expect(out2.kind).toBe('result');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('useFolderFiles binds the folder through the install route: the real quickCheck, then an install binding', async () => {
    const saved: FolderBindingV1[] = [];
    const h = fakeFolder(gameFiles(), 'AC');
    const out = await useFolderFiles(h, { save: async (b) => { saved.push(b); } });
    expect(out).toEqual({ kind: 'bound', remembered: true });
    expect(saved).toHaveLength(1);
    expect(saved[0].mode).toBe('install');
    expect(saved[0].handle).toBe(h);
    expect(Object.keys(saved[0].files).sort()).toEqual([...REQUIRED_ROLES].sort()); // quickCheck's records
    // A folder whose files do not pass is not bound, and says why.
    const e = gameFiles(); delete e[DAT_FILE_NAMES.portal];
    const saved2: FolderBindingV1[] = [];
    expect(await useFolderFiles(fakeFolder(e, 'AC'), { save: async (b) => { saved2.push(b); } }))
      .toEqual({ kind: 'problem', folderName: 'AC', text: folderProblemLine('AC', 'client_portal.dat is missing') });
    expect(saved2).toEqual([]);
  });
});

// -- the front door --

async function frontDoor(o: { win?: unknown; results?: AcquisitionResult[]; route?: FolderRouteDeps; log?: string[] } = {}) {
  const log: string[] = o.log ?? [];
  const { client, start } = fakeClient(log, o.results ?? []);
  const store = createStore();
  const flow = new FilesFlow(store, { client: () => client as unknown as FilesClientLike, pick: async () => [], route: { inProgress: notBusy(log), ...o.route }, win: o.win ?? {} });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 });
  const panel = createFilesPanel(win.document as Document, flow);
  store.subscribe((s) => panel.update(s.files));
  panel.update(store.get().files);
  flow.setConsent(true);
  const btn = (label: string) => [...panel.el.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement | undefined;
  return { log, start, store, flow, panel, btn };
}

describe('the front door: Start download saves into a folder', () => {
  it('the picker opens first, inside the click; then the busy check; then the download with the folder target', async () => {
    const log: string[] = [];
    const h = fakeFolder();
    const win = pickerWin(log, [h]);
    const fd = await frontDoor({ win, log }); // one ordered log for the picker, the busy check and the start
    expect(fd.panel.el.textContent).toContain(START_COPY.downloadFolderText);
    fd.btn(START_COPY.startDownload)!.click();
    expect(log).toEqual(['picker']); // synchronously, from the click: the user gesture is still live
    await ticks();
    expect(log).toEqual(['picker', 'busy-check', 'start']);
    expect(fd.start).toHaveBeenCalledWith({ source: 'mega', consent: true, target: { kind: 'folder', handle: h } });
    expect(fd.store.get().files.kind).toBe('ready');
  });

  it('"Download into this browser instead" is the browser download: no picker, no target', async () => {
    const log: string[] = [];
    const win = pickerWin(log, []);
    const fd = await frontDoor({ win });
    fd.btn(START_COPY.browserDownloadButton)!.click();
    await ticks();
    expect(win.showDirectoryPicker).not.toHaveBeenCalled();
    expect(fd.start).toHaveBeenCalledWith({ source: 'mega', consent: true });
    expect(fd.store.get().files.kind).toBe('ready');
  });

  it('without a directory picker nothing changes: no folder text, no second button, the browser download', async () => {
    const fd = await frontDoor({ win: {} });
    expect(fd.panel.el.textContent).not.toContain(START_COPY.downloadFolderText);
    expect(fd.btn(START_COPY.browserDownloadButton)).toBeUndefined();
    fd.btn(START_COPY.startDownload)!.click();
    await ticks();
    expect(fd.start).toHaveBeenCalledWith({ source: 'mega', consent: true });
  });

  it('a cancelled picker changes nothing and starts nothing', async () => {
    const fd = await frontDoor({ win: pickerWin([], [domErr('AbortError')]) });
    const before = fd.store.get().files;
    fd.btn(START_COPY.startDownload)!.click();
    await ticks();
    expect(fd.start).not.toHaveBeenCalled();
    expect(fd.store.get().files).toEqual(before);
  });

  it('a picker that cannot open says so in the download\'s words (never "Copy files"), and starts nothing', async () => {
    const fd = await frontDoor({ win: pickerWin([], [domErr('SecurityError')]) });
    fd.btn(START_COPY.startDownload)!.click();
    await ticks();
    expect(fd.start).not.toHaveBeenCalled();
    expect(fd.store.get().files).toMatchObject({ kind: 'choose', error: FOLDER_COPY.downloadFolderFailed });
    expect(fd.panel.el.textContent).toContain(FOLDER_COPY.downloadFolderFailed);
    expect(fd.panel.el.textContent).not.toContain('Copy files instead');
  });

  it('a busy folder shows the busy line and never starts', async () => {
    const fd = await frontDoor({ win: pickerWin([], [fakeFolder()]), route: { inProgress: async () => true } });
    fd.btn(START_COPY.startDownload)!.click();
    await ticks();
    expect(fd.start).not.toHaveBeenCalled();
    expect(fd.panel.el.textContent).toContain('Another browser is already downloading into "DreamWeave Files". Wait for it to finish, then try again.');
  });

  const cases: Array<[FolderTargetErrorCode, string, boolean]> = [
    ['folder-permission', 'Your browser did not allow saving to "DreamWeave Files".', false],
    ['folder-has-game-files', '"DreamWeave Files" already has game files.', true],
    ['folder-busy', 'Another browser is already downloading into "DreamWeave Files". Wait for it to finish, then try again.', false],
    ['folder-has-browser-copy', 'This browser already has the game files.', false],
    ['folder-io', 'engine says folder-io', false],
    ['folder-binding', 'engine says folder-binding', false],
  ];
  for (const [code, text, useFiles] of cases) {
    it(`${code} shows its line${useFiles ? ' with "Use these files" and "Choose a different folder"' : ''}; the consent stays ticked`, async () => {
      const fd = await frontDoor({ win: pickerWin([], [fakeFolder()]), results: [refused(code)] });
      fd.btn(START_COPY.startDownload)!.click();
      await ticks();
      const f = fd.store.get().files;
      expect(f).toMatchObject({ kind: 'choose', consent: true, error: text, download: { folderName: 'DreamWeave Files', useFiles } });
      expect(fd.panel.el.querySelector('.dwfd-download-notice')!.textContent).toContain(text);
      expect(fd.panel.el.textContent!.split(text).length - 1).toBe(1); // shown once, beside the download
      const notice = fd.panel.el.querySelector('.dwfd-download-notice')!;
      expect(!![...notice.querySelectorAll('button')].find((b) => b.textContent === START_COPY.useTheseFilesButton)).toBe(useFiles);
      expect(!![...notice.querySelectorAll('button')].find((b) => b.textContent === START_COPY.otherFolderButton)).toBe(useFiles);
    });
  }

  it('folder-permission: Start download again is the retry, from a click (the picker opens again in it)', async () => {
    const log: string[] = [];
    const win = pickerWin(log, [fakeFolder(), fakeFolder()]);
    const fd = await frontDoor({ win, results: [refused('folder-permission'), okResult()] });
    fd.btn(START_COPY.startDownload)!.click();
    await ticks();
    expect(fd.store.get().files.kind).toBe('choose');
    fd.btn(START_COPY.startDownload)!.click();
    expect(win.showDirectoryPicker).toHaveBeenCalledTimes(2); // in the second click itself
    await ticks();
    expect(fd.store.get().files.kind).toBe('ready');
    for (const c of fd.start.mock.calls) expect(c[0]).not.toHaveProperty('overwrite');
  });

  it('"Use these files" binds the folder through the install route; nothing is downloaded', async () => {
    const h = fakeFolder(gameFiles(), 'Asheron\'s Call');
    const saved: FolderBindingV1[] = [];
    const fd = await frontDoor({ win: pickerWin([], [h]), results: [refused('folder-has-game-files')], route: { save: async (b) => { saved.push(b); } } });
    fd.btn(START_COPY.startDownload)!.click();
    await ticks();
    ([...fd.panel.el.querySelectorAll('.dwfd-download-notice button')].find((b) => b.textContent === START_COPY.useTheseFilesButton) as HTMLButtonElement).click();
    await ticks(20);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ mode: 'install', handle: h });
    expect(fd.start).toHaveBeenCalledTimes(1);
    expect(fd.store.get().files.kind).toBe('ready');
  });

  it('"Use these files" on a folder that fails its check shows the reason and binds nothing', async () => {
    const e = gameFiles(); delete e[DAT_FILE_NAMES.cell];
    const saved: FolderBindingV1[] = [];
    const fd = await frontDoor({ win: pickerWin([], [fakeFolder(e, 'AC')]), results: [refused('folder-has-game-files')], route: { save: async (b) => { saved.push(b); } } });
    fd.btn(START_COPY.startDownload)!.click();
    await ticks();
    await fd.flow.useDownloadFolderFiles();
    expect(saved).toEqual([]);
    expect(fd.store.get().files).toMatchObject({ kind: 'choose', folder: { phase: 'problem', text: folderProblemLine('AC', 'client_cell_1.dat is missing') } });
  });

  it('"Choose a different folder" opens the picker again and downloads into the new folder', async () => {
    const first = fakeFolder({}, 'First');
    const second = fakeFolder({}, 'Second');
    const win = pickerWin([], [first, second]);
    const fd = await frontDoor({ win, results: [refused('folder-has-game-files'), okResult()] });
    fd.btn(START_COPY.startDownload)!.click();
    await ticks();
    const other = [...fd.panel.el.querySelectorAll('.dwfd-download-notice button')].find((b) => b.textContent === START_COPY.otherFolderButton) as HTMLButtonElement;
    other.click();
    expect(win.showDirectoryPicker).toHaveBeenCalledTimes(2);
    await ticks();
    expect(fd.start).toHaveBeenLastCalledWith({ source: 'mega', consent: true, target: { kind: 'folder', handle: second } });
    expect(fd.store.get().files.kind).toBe('ready');
  });
});

// -- the first-run screen (what prod and stage players see) --

async function firstRun(o: { picker?: Array<FolderTargetHandle | Error>; results?: AcquisitionResult[]; route?: FolderRouteDeps } = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 720 });
  const log: string[] = [];
  let picker: ReturnType<typeof pickerWin> | null = null;
  if (o.picker) { picker = pickerWin(log, o.picker); win.showDirectoryPicker = picker.showDirectoryPicker; }
  const doc = win.document as Document;
  const { client, start } = fakeClient(log, o.results ?? []);
  let finished = false;
  const done = showFirstRunScreen(client as unknown as GameFilesClient, { doc, doneDelayMs: 0, route: { inProgress: notBusy(log), ...o.route } });
  void done.then(() => { finished = true; });
  const q = <T extends HTMLElement>(sel: string) => doc.querySelector(sel) as T;
  const consent = () => { const c = q<HTMLInputElement>('.first-run-consent-box'); c.checked = true; c.dispatchEvent(new win.Event('change')); };
  return { win, doc, q, log, start, picker, done, consent, isFinished: () => finished };
}

describe('the first-run screen: Start download saves into a folder', () => {
  it('the picker opens first, inside the click; the busy check; the download with the folder target; the screen finishes', async () => {
    const h = fakeFolder();
    const s = await firstRun({ picker: [h] });
    expect(s.q('.first-run-download-folder-text').textContent).toBe(FIRST_RUN_COPY.downloadFolderText);
    s.consent();
    s.q<HTMLButtonElement>('.first-run-start').click();
    expect(s.log).toEqual(['picker']);
    await ticks();
    expect(s.log).toEqual(['picker', 'busy-check', 'start']);
    expect(s.start).toHaveBeenCalledWith({ source: 'mega', consent: true, target: { kind: 'folder', handle: h } });
    await s.done;
  });

  it('nothing happens before the consent box is ticked: no picker, no start', async () => {
    const s = await firstRun({ picker: [fakeFolder()] });
    s.q<HTMLButtonElement>('.first-run-start').click();
    s.q<HTMLButtonElement>('.first-run-browser-download').click();
    await ticks();
    expect(s.picker!.showDirectoryPicker).not.toHaveBeenCalled();
    expect(s.start).not.toHaveBeenCalled();
  });

  it('"Download into this browser instead" is the browser download: no picker, no target', async () => {
    const s = await firstRun({ picker: [] });
    expect(s.q('.first-run-browser-download').textContent).toBe(FIRST_RUN_COPY.browserDownloadButton);
    s.consent();
    s.q<HTMLButtonElement>('.first-run-browser-download').click();
    await ticks();
    expect(s.picker!.showDirectoryPicker).not.toHaveBeenCalled();
    expect(s.start).toHaveBeenCalledWith({ source: 'mega', consent: true });
    await s.done;
  });

  it('without a directory picker nothing changes: no folder text, no second button, the browser download', async () => {
    const s = await firstRun();
    expect(s.q('.first-run-download-folder-text')).toBeNull();
    expect(s.q('.first-run-browser-download')).toBeNull();
    s.consent();
    s.q<HTMLButtonElement>('.first-run-start').click();
    await ticks();
    expect(s.start).toHaveBeenCalledWith({ source: 'mega', consent: true });
  });

  it('a picker that cannot open says so in the download\'s words (never "Copy files"), and starts nothing', async () => {
    const s = await firstRun({ picker: [domErr('SecurityError')] });
    s.consent();
    s.q<HTMLButtonElement>('.first-run-start').click();
    await ticks();
    expect(s.start).not.toHaveBeenCalled();
    expect(s.q('.first-run-errors').textContent).toBe(FOLDER_COPY.downloadFolderFailed);
  });

  it('there is no "Move to a folder" on the first-run screen (front door only)', async () => {
    const s = await firstRun({ picker: [] });
    expect(s.doc.body.textContent).not.toContain(FOLDER_COPY.moveButton);
    expect(s.doc.body.textContent).not.toContain(FOLDER_COPY.moveHeading);
  });

  it('a busy folder shows the busy line and never starts; the screen stays up', async () => {
    const s = await firstRun({ picker: [fakeFolder()], route: { inProgress: async () => true } });
    s.consent();
    s.q<HTMLButtonElement>('.first-run-start').click();
    await ticks();
    expect(s.start).not.toHaveBeenCalled();
    expect(s.q('.first-run-download-notice').textContent).toBe(fill(FOLDER_COPY.folderBusy, { name: 'DreamWeave Files' }));
    expect(s.isFinished()).toBe(false);
  });

  it('folder-permission shows its line, back on the choice, and Start download is the retry', async () => {
    const s = await firstRun({ picker: [fakeFolder(), fakeFolder()], results: [refused('folder-permission'), okResult()] });
    s.consent();
    s.q<HTMLButtonElement>('.first-run-start').click();
    await ticks();
    expect(s.q('.first-run-download-notice').textContent).toBe('Your browser did not allow saving to "DreamWeave Files".');
    expect(s.q('.first-run-choice').style.display).toBe('');
    expect(s.q('.first-run-download-notice').querySelectorAll('button')).toHaveLength(0);
    s.q<HTMLButtonElement>('.first-run-start').click();
    expect(s.picker!.showDirectoryPicker).toHaveBeenCalledTimes(2);
    await ticks();
    await s.done;
  });

  it('folder-has-game-files offers "Use these files", which binds the folder through the install route; the screen finishes', async () => {
    const h = fakeFolder(gameFiles(), 'AC');
    const saved: FolderBindingV1[] = [];
    const s = await firstRun({ picker: [h], results: [refused('folder-has-game-files')], route: { save: async (b) => { saved.push(b); } } });
    s.consent();
    s.q<HTMLButtonElement>('.first-run-start').click();
    await ticks();
    const notice = s.q('.first-run-download-notice');
    expect(notice.querySelector('.first-run-download-problem')!.textContent).toBe('"AC" already has game files.');
    expect(notice.querySelector('.first-run-use-files')!.textContent).toBe(FIRST_RUN_COPY.useTheseFilesButton);
    expect(notice.querySelector('.first-run-other-download-folder')!.textContent).toBe(FIRST_RUN_COPY.otherFolderButton);
    s.q<HTMLButtonElement>('.first-run-use-files').click();
    await ticks(20);
    await s.done;
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ mode: 'install', handle: h });
    expect(s.start).toHaveBeenCalledTimes(1);
  });

  it('"Choose a different folder" opens the picker again in its click', async () => {
    const second = fakeFolder({}, 'Second');
    const s = await firstRun({ picker: [fakeFolder({}, 'First'), second], results: [refused('folder-has-game-files'), okResult()] });
    s.consent();
    s.q<HTMLButtonElement>('.first-run-start').click();
    await ticks();
    s.q<HTMLButtonElement>('.first-run-other-download-folder').click();
    expect(s.picker!.showDirectoryPicker).toHaveBeenCalledTimes(2);
    await ticks();
    expect(s.start).toHaveBeenLastCalledWith({ source: 'mega', consent: true, target: { kind: 'folder', handle: second } });
    await s.done;
  });

  it('folder-io and folder-binding show the engine\'s own message', async () => {
    for (const code of ['folder-io', 'folder-binding'] as const) {
      const s = await firstRun({ picker: [fakeFolder()], results: [refused(code, `the engine's ${code} words`)] });
      s.consent();
      s.q<HTMLButtonElement>('.first-run-start').click();
      await ticks();
      expect(s.q('.first-run-download-notice').textContent).toBe(`the engine's ${code} words`);
    }
  });
});
