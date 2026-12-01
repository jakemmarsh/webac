/**
 * DreamWeave "use my Asheron's Call folder" (design step 3, Mode A): files/folderRoute.ts and its two screens.
 *
 * - bind: a picked folder that passes datSource.quickCheck is saved as an 'install' binding, with no OPFS access and no
 *   copy; one that fails saves nothing and names the reason (missing / in use / not valid).
 * - a name that differs in case from the canonical one is still found (datSource, the single decider).
 * - the folder list (webkitdirectory) is a session-only binding: no IndexedDB record, gone on reload.
 * - reconnect: a stored folder whose permission is 'prompt' shows the reconnect screen; requestPermission runs inside
 *   the click (synchronously, before any await), then the folder is checked again; refused or failing = the problem
 *   screen with the right words. A usable OPFS copy shows no screen at all.
 * - the front door and the first-run screen each call the shared module (a thin test per screen).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { syntheticDat } from './_harness/dreamweave-files-fixtures.js';
import {
  getFolderBinding, memoryFolderBackend, setFolderBinding, setFolderBindingBackend, setSessionFolderBinding,
  type FolderBindingV1, type FolderDirHandle,
} from '../packages/renderer/src/dreamweave/files/folderBinding.js';
import { CASE_SCAN_MAX_ENTRIES, resolveActiveSource, type ActiveSource } from '../packages/renderer/src/dreamweave/files/datSource.js';
import {
  FOLDER_COPY, allowAccess, bindPickedFolder, canRememberFolder, detectFolderScreen, folderProblemLine, type FolderRouteDeps,
} from '../packages/renderer/src/dreamweave/files/folderRoute.js';
import { runBootGate } from '../packages/renderer/src/dreamweave/files/bootGate.js';
import { FIRST_RUN_COPY, showFirstRunScreen } from '../packages/renderer/src/dreamweave/files/firstRun.js';
import { GameFilesClient } from '../packages/renderer/src/dreamweave/files/GameFilesClient.js';
import { pickFromFolderList, type FolderPick } from '../packages/renderer/src/dreamweave/frontdoor/folderPicker.js';
import { createFrontDoor, instantClock } from '../packages/renderer/src/dreamweave/frontdoor/frontDoor.js';
import { FilesFlow, type FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { createFilesPanel } from '../packages/renderer/src/dreamweave/frontdoor/filesPanel.js';
import { START_COPY, TODO_COPY } from '../packages/renderer/src/dreamweave/frontdoor/copy.js';
import { createStore } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import { DAT_FILE_NAMES, DAT_PINS, REQUIRED_ROLES, type DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';
import { emptyState, type DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';

afterEach(() => { setFolderBindingBackend(null); setSessionFolderBinding(null); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const ticks = async (n = 8) => { for (let i = 0; i < n; i++) await tick(); };
const domErr = (name: string, msg = name) => new DOMException(msg, name);

// -- a fake folder (real quickCheck runs over it) --
const SIZES: Record<DatRole, number> = { portal: 2 * 1024 * 1024 + 4096, cell: 1536 * 1024, local: 300_000, highres: 1024 * 1024 };
interface Entry { bytes: Uint8Array; lastModified: number; readError?: Error }
const dat = (role: DatRole): Entry => ({ bytes: syntheticDat(role, SIZES[role], 11), lastModified: 1_700_000_000_000 });
const required = (): Record<string, Entry> => Object.fromEntries(REQUIRED_ROLES.map((r) => [DAT_FILE_NAMES[r], dat(r)]));

function fileOf(e: Entry) {
  return {
    size: e.bytes.length, lastModified: e.lastModified,
    slice: (s: number, end: number) => ({ arrayBuffer: async () => { if (e.readError) throw e.readError; return e.bytes.slice(s, end).buffer as ArrayBuffer; } }),
    arrayBuffer: async () => e.bytes.slice().buffer as ArrayBuffer,
  };
}

/** A directory handle with exact-name lookups (like a case-sensitive disk), a values() listing and a permission state. */
function fakeDir(entries: Record<string, Entry>, o: { name?: string; permission?: 'granted' | 'prompt' | 'denied'; grantOnRequest?: 'granted' | 'denied' } = {}) {
  const state = { permission: o.permission ?? 'granted' };
  const log = { requests: [] as string[], queries: 0 };
  const handle: FolderDirHandle = {
    kind: 'directory', name: o.name ?? 'Game',
    queryPermission: async () => { log.queries++; return state.permission; },
    requestPermission: async ({ mode }) => {
      log.requests.push(mode);
      state.permission = o.grantOnRequest ?? 'granted';
      return state.permission;
    },
    async getFileHandle(name: string) {
      const e = entries[name];
      if (!e) throw domErr('NotFoundError');
      return { getFile: async () => fileOf(e) as never };
    },
    async *values() {
      for (const [n, e] of Object.entries(entries)) yield { kind: 'file', name: n, getFile: async () => fileOf(e) as never };
    },
  };
  return { handle, state, log };
}

const picked = (dir: FolderDirHandle | null, files: File[] = [], folderName = 'Game'): Extract<FolderPick, { kind: 'files' }> =>
  ({ kind: 'files', files, dir, folderName, highres: null });

function stubNavigator() {
  const getDirectory = vi.fn(async () => { throw new Error('OPFS must not be touched'); });
  vi.stubGlobal('navigator', { storage: { getDirectory } });
  return getDirectory;
}

describe('bind: pick a folder, check it, remember it, copy nothing', () => {
  it('a passing folder is saved as an install binding and touches no OPFS; the saved records make the next check tier i', async () => {
    const opfs = stubNavigator();
    const backend = memoryFolderBackend();
    setFolderBindingBackend(backend);
    const { handle } = fakeDir(required());
    const r = await bindPickedFolder(picked(handle));
    expect(r).toEqual({ kind: 'bound', remembered: true });
    const b = await getFolderBinding();
    expect(b?.mode).toBe('install');
    expect(b?.handle).toBe(handle);
    expect(Object.keys(b!.files).sort()).toEqual([...REQUIRED_ROLES].sort());
    expect(opfs).not.toHaveBeenCalled();
    const active = await resolveActiveSource();
    expect(active.kind).toBe('folder');
  });

  it('a failing folder saves nothing and says why: missing, in use, not valid', async () => {
    const backend = memoryFolderBackend();
    setFolderBindingBackend(backend);
    const missing = required(); delete missing[DAT_FILE_NAMES.cell];
    expect(await bindPickedFolder(picked(fakeDir(missing).handle))).toEqual({ kind: 'problem', folderName: 'Game', text: folderProblemLine('Game', 'client_cell_1.dat is missing') });
    const locked = required(); locked[DAT_FILE_NAMES.portal] = { ...locked[DAT_FILE_NAMES.portal], readError: domErr('NotReadableError', 'locked') };
    const l = await bindPickedFolder(picked(fakeDir(locked).handle));
    expect(l).toMatchObject({ kind: 'problem' });
    expect((l as { text: string }).text).toBe('The game files in "Game" could not be used: client_portal.dat is in use by another program. Choose the folder again, or get the game files another way.');
    const bad = required(); bad[DAT_FILE_NAMES.local] = { bytes: new Uint8Array(SIZES.local), lastModified: 1 };
    const b = await bindPickedFolder(picked(fakeDir(bad).handle));
    expect((b as { text: string }).text).toContain('client_local_English.dat is not a valid game file');
    expect(backend.data.size).toBe(0);
    expect(await getFolderBinding()).toBeNull();
  });

  it('a file whose name differs in case is still found (datSource looks it up, one decider)', async () => {
    setFolderBindingBackend(memoryFolderBackend());
    const e = required();
    const shouty = Object.fromEntries(Object.entries(e).map(([n, v]) => [n.toUpperCase(), v]));
    const { handle } = fakeDir(shouty);
    expect(await bindPickedFolder(picked(handle))).toEqual({ kind: 'bound', remembered: true });
    const s = await resolveActiveSource();
    expect(s.kind).toBe('folder');
    if (s.kind === 'folder') expect((await s.fileFor('portal')).size).toBe(SIZES.portal);
  });

  it('a store that cannot save keeps the binding for this session only', async () => {
    const sessions: FolderBindingV1[] = [];
    const r = await bindPickedFolder(picked(fakeDir(required()).handle), { save: async () => { throw new Error('no IndexedDB'); }, saveSession: (b) => { sessions.push(b); } });
    expect(r).toEqual({ kind: 'bound', remembered: false });
    expect(sessions).toHaveLength(1);
  });
});

describe('the folder list (webkitdirectory): session only', () => {
  const listFile = (rel: string, role: DatRole | null): File => {
    const f = new File([role ? (syntheticDat(role, SIZES[role], 11) as BlobPart) : 'x'], rel.split('/').pop()!, { lastModified: 1_700_000_000_000 });
    Object.defineProperty(f, 'webkitRelativePath', { value: rel });
    return f;
  };
  const list = () => [
    listFile(`Game/${DAT_FILE_NAMES.portal}`, 'portal'), listFile(`Game/${DAT_FILE_NAMES.cell}`, 'cell'), listFile(`Game/${DAT_FILE_NAMES.local}`, 'local'),
    listFile(`Game/${DAT_FILE_NAMES.highres}`, 'highres'),
  ];

  it('is read in place, kept in memory, writes no IndexedDB record, and is gone after a reload', async () => {
    const opfs = stubNavigator();
    const backend = memoryFolderBackend();
    setFolderBindingBackend(backend);
    const pick = pickFromFolderList(list()) as Extract<FolderPick, { kind: 'files' }>;
    expect(pick.dir).toBeNull();
    expect(pick.folderName).toBe('Game');
    expect(pick.highres?.name).toBe(DAT_FILE_NAMES.highres);
    expect(await bindPickedFolder(pick)).toEqual({ kind: 'bound', remembered: false });
    expect(backend.data.size).toBe(0);
    expect(opfs).not.toHaveBeenCalled();
    const active = await resolveActiveSource();
    expect(active.kind).toBe('folder');
    if (active.kind === 'folder') { expect(active.has('portal')).toBe(true); expect(active.has('highres')).toBe(true); }
    // A reload forgets module state; the backend never held it.
    setSessionFolderBinding(null);
    expect(await getFolderBinding()).toBeNull();
    expect(await resolveActiveSource()).toEqual({ kind: 'opfs', folder: null });
  });

  it('a remembered folder replaces a session one', async () => {
    setFolderBindingBackend(memoryFolderBackend());
    await bindPickedFolder(pickFromFolderList(list()) as Extract<FolderPick, { kind: 'files' }>);
    const { handle } = fakeDir(required(), { name: 'Remembered' });
    await bindPickedFolder(picked(handle));
    expect((await getFolderBinding())?.handle).toBe(handle);
  });
});

// -- reconnect --
const bindingOf = (handle: FolderDirHandle): FolderBindingV1 => ({ v: 1, mode: 'install', handle, boundAt: 1, files: {} });

describe('reconnect', () => {
  it('a stored folder whose permission needs asking shows the reconnect screen without asking', async () => {
    setFolderBindingBackend(memoryFolderBackend());
    const f = fakeDir(required(), { permission: 'prompt', name: 'Asheron\'s Call' });
    await setFolderBinding(bindingOf(f.handle));
    const s = await detectFolderScreen();
    expect(s).toMatchObject({ kind: 'reconnect', folderName: 'Asheron\'s Call' });
    expect(f.log.requests).toEqual([]);
  });

  it('"Allow access" asks for read permission synchronously inside the click, then re-checks the folder', async () => {
    setFolderBindingBackend(memoryFolderBackend());
    const f = fakeDir(required(), { permission: 'prompt' });
    await setFolderBinding(bindingOf(f.handle));
    const screen = await detectFolderScreen();
    if (screen?.kind !== 'reconnect') throw new Error('expected the reconnect screen');
    const queriesBefore = f.log.queries;
    const p = allowAccess(screen);
    expect(f.log.requests).toEqual(['read']); // already asked, before any await ran: still inside the gesture
    expect(await p).toEqual({ kind: 'ready' });
    expect(f.log.queries).toBeGreaterThan(queriesBefore); // the folder was checked again
  });

  it('refused permission becomes the problem screen with the access reason', async () => {
    setFolderBindingBackend(memoryFolderBackend());
    const f = fakeDir(required(), { permission: 'prompt', grantOnRequest: 'denied', name: 'Game' });
    await setFolderBinding(bindingOf(f.handle));
    const screen = await detectFolderScreen();
    if (screen?.kind !== 'reconnect') throw new Error('expected the reconnect screen');
    expect(await allowAccess(screen)).toEqual({ kind: 'problem', folderName: 'Game', text: 'The game files in "Game" could not be used: your browser did not allow access. Choose the folder again, or get the game files another way.' });
  });

  it('a folder the browser denied, and one whose file went missing, each show the problem screen with their reason', async () => {
    setFolderBindingBackend(memoryFolderBackend());
    const denied = fakeDir(required(), { permission: 'denied' });
    await setFolderBinding(bindingOf(denied.handle));
    expect(await detectFolderScreen()).toEqual({ kind: 'problem', folderName: 'Game', text: folderProblemLine('Game', FOLDER_COPY.reasonAccess) });
    const e = required(); delete e[DAT_FILE_NAMES.portal];
    await setFolderBinding(bindingOf(fakeDir(e).handle));
    expect(await detectFolderScreen()).toEqual({ kind: 'problem', folderName: 'Game', text: folderProblemLine('Game', 'client_portal.dat is missing') });
  });

  it('no folder bound: no screen', async () => {
    setFolderBindingBackend(memoryFolderBackend());
    expect(await detectFolderScreen()).toBeNull();
  });

  it('an OPFS copy that is ready boots silently: no first-run screen even with a folder waiting for permission', async () => {
    setFolderBindingBackend(memoryFolderBackend());
    const f = fakeDir(required(), { permission: 'prompt' });
    await setFolderBinding(bindingOf(f.handle));
    const file = (role: DatRole) => ({ name: DAT_FILE_NAMES[role], size: DAT_PINS[role]?.size ?? 1000, sha256: DAT_PINS[role]?.sha256 ?? 'a'.repeat(64), pinned: !!DAT_PINS[role], source: 'local' as const, complete: true, resume: null, error: null });
    const ready: DatStateV1 = { ...emptyState(), files: { portal: file('portal'), cell: file('cell'), local: file('local') } };
    const showFirstRun = vi.fn(async () => undefined);
    const r = await runBootGate({
      sweep: async () => ({ ok: true }) as never,
      readState: async () => ready,
      verifyFiles: async () => [],
      showFirstRun,
      folderReady: async () => (await resolveActiveSource()).kind === 'folder', // false: the folder still needs permission
    });
    expect(r).toEqual({ firstRun: false });
    expect(showFirstRun).not.toHaveBeenCalled();
    expect(f.log.requests).toEqual([]); // and nobody asked the player for anything
  });
});

describe('canRememberFolder', () => {
  it('is true only where there is a directory picker', () => {
    expect(canRememberFolder({ showDirectoryPicker: () => undefined })).toBe(true);
    expect(canRememberFolder({})).toBe(false);
  });
});

// -- the two screens: thin, both call the shared module --
const prompting = () => {
  const f = fakeDir(required(), { permission: 'prompt', name: 'Asheron\'s Call' });
  let granted = false;
  const route: FolderRouteDeps = {
    resolve: async (): Promise<ActiveSource> => granted ? ({ kind: 'folder' } as unknown as ActiveSource)
      : ({ kind: 'opfs', folder: { status: 'prompt', mode: 'install', folderName: 'Asheron\'s Call' } }),
    getBinding: async () => bindingOf(f.handle),
  };
  f.handle.requestPermission = vi.fn(async () => { granted = true; return 'granted' as const; });
  return { f, route };
};
const clientLike = (): FilesClientLike => ({ start: vi.fn(), cancel: vi.fn(), readState: vi.fn(async () => null), onProgress: () => () => undefined }) as unknown as FilesClientLike;

describe('the front door', () => {
  it('needed() shows the reconnect notice; Allow access asks permission in the click and the files become ready', async () => {
    const { f, route } = prompting();
    const store = createStore();
    const flow = new FilesFlow(store, { client: clientLike, pick: async () => [], route });
    flow.needed();
    await ticks();
    expect(store.get().files).toMatchObject({ kind: 'choose', folder: { phase: 'reconnect', folderName: 'Asheron\'s Call' } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 });
    const panel = createFilesPanel(win.document as Document, flow);
    store.subscribe((s) => panel.update(s.files));
    panel.update(store.get().files);
    const text = panel.el.textContent!;
    expect(text).toContain(START_COPY.reconnectTitle);
    expect(text).toContain('DreamWeave reads the game files from "Asheron\'s Call". Your browser needs your permission to read that folder again.');
    const allow = [...panel.el.querySelectorAll('button')].find((b) => b.textContent === START_COPY.allowButton)!;
    expect([...panel.el.querySelectorAll('button')].some((b) => b.textContent === START_COPY.otherFolderButton)).toBe(true);
    allow.click();
    expect(f.handle.requestPermission).toHaveBeenCalledWith({ mode: 'read' }); // synchronously, from the click
    await ticks();
    expect(store.get().files.kind).toBe('ready');
  });

  it('a denied folder shows the problem line above the choices; nothing is requested', async () => {
    const store = createStore();
    const route: FolderRouteDeps = { resolve: async () => ({ kind: 'opfs', folder: { status: 'denied', mode: 'install', folderName: 'Game' } }) };
    const flow = new FilesFlow(store, { client: clientLike, pick: async () => [], route });
    flow.needed();
    await ticks();
    expect(store.get().files).toMatchObject({ kind: 'choose', folder: { phase: 'problem', text: folderProblemLine('Game', FOLDER_COPY.reasonAccess) } });
  });
});

describe('the first-run screen', () => {
  async function screen(o: { route?: FolderRouteDeps; pickFolder?: () => Promise<FolderPick>; picker?: boolean } = {}) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 720 });
    if (o.picker) win.showDirectoryPicker = () => undefined;
    const doc = win.document as Document;
    const start = vi.fn();
    const client = { start, cancel: vi.fn(), pause: vi.fn(), resume: vi.fn(), readState: vi.fn(async () => null), onProgress: () => () => undefined } as unknown as GameFilesClient;
    let finished = false;
    const done = showFirstRunScreen(client, { doc, doneDelayMs: 0, route: o.route, pickFolder: o.pickFolder as never });
    void done.then(() => { finished = true; });
    const q = <T extends HTMLElement>(sel: string) => doc.querySelector(sel) as T;
    return { win, doc, q, start, done, isFinished: () => finished };
  }

  it('shows the Chromium text where there is a directory picker, the no-memory text where there is not', async () => {
    expect((await screen({ picker: true })).q('.first-run-own-text').textContent).toBe(FIRST_RUN_COPY.ownText);
    expect((await screen()).q('.first-run-own-text').textContent).toBe(FIRST_RUN_COPY.ownTextNoMemory);
    expect(FIRST_RUN_COPY.chooseFolderButton).toBe('Choose folder');
    expect(FIRST_RUN_COPY.copyFilesButton).toBe('Copy files');
  });

  it('reconnect: Allow access asks permission in the click, then the screen finishes without any copy', async () => {
    const { f, route } = prompting();
    const s = await screen({ route });
    await ticks();
    expect(s.q('.first-run-folder-notice').textContent).toContain(FIRST_RUN_COPY.reconnectTitle);
    s.q<HTMLButtonElement>('.first-run-allow').click();
    expect(f.handle.requestPermission).toHaveBeenCalledWith({ mode: 'read' });
    await ticks();
    await s.done;
    expect(s.start).not.toHaveBeenCalled();
  });

  it('Choose folder binds the picked folder in place: nothing is copied, the screen finishes', async () => {
    const saved: FolderBindingV1[] = [];
    const route: FolderRouteDeps = { check: async () => ({ ok: true, roles: {}, refreshed: {} }) as never, save: async (b) => { saved.push(b); } };
    const s = await screen({ route, picker: true, pickFolder: async () => picked(fakeDir(required()).handle) });
    s.q<HTMLButtonElement>('.first-run-choose-folder').click();
    await ticks();
    await s.done;
    expect(saved).toHaveLength(1);
    expect(s.start).not.toHaveBeenCalled();
  });

  it('a folder that fails its check shows the reason and the screen stays up', async () => {
    const e = required(); delete e[DAT_FILE_NAMES.cell];
    const s = await screen({ picker: true, pickFolder: async () => picked(fakeDir(e).handle) });
    s.q<HTMLButtonElement>('.first-run-choose-folder').click();
    await ticks();
    expect(s.q('.first-run-folder-notice').textContent).toBe(folderProblemLine('Game', 'client_cell_1.dat is missing'));
    expect(s.isFinished()).toBe(false);
  });
});

describe('the folder picker reports the directory that directly holds the files', () => {
  const dirOf = (name: string, entries: Array<{ kind: 'file' | 'directory'; name: string; dir?: unknown }>): unknown => ({
    kind: 'directory', name,
    async *values() { for (const e of entries) yield e.kind === 'file' ? { kind: 'file', name: e.name, getFile: async () => new File(['x'], e.name) } : e.dir; },
  });
  it('a game folder one level down is the bound directory, not the folder the player chose', async () => {
    const game = dirOf('Game', REQUIRED_ROLES.map((r) => ({ kind: 'file' as const, name: DAT_FILE_NAMES[r].toUpperCase() })));
    const root = dirOf('Program Files', [{ kind: 'directory', name: 'Game', dir: game }]);
    const { pickGameFolder } = await import('../packages/renderer/src/dreamweave/frontdoor/folderPicker.js');
    const r = await pickGameFolder({ showDirectoryPicker: async () => root });
    expect(r).toMatchObject({ kind: 'files', folderName: 'Game', highres: null });
    expect((r as Extract<FolderPick, { kind: 'files' }>).dir).toBe(game);
  });
});

describe('review fixes', () => {
  it('the mounted front door wires needFiles to the folder route: reconnect notice with Allow access', async () => {
    const { route } = prompting();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 });
    const doc = win.document as Document;
    const door = createFrontDoor({
      doc, clock: instantClock(),
      account: { server: 'dreamweave', bridgeUrl: 'wss://relay.test/relay', welcomeDelayMs: 0, list: async () => ({ kind: 'listed', accountName: 'a', slotCount: 11, characters: [] }) as never, save: async () => undefined, getStored: async () => null },
      files: { client: clientLike, pick: async () => [], route },
      prefill: async () => null,
    });
    door.needFiles();
    await ticks();
    expect(door.state().files).toMatchObject({ kind: 'choose', folder: { phase: 'reconnect' } });
    expect([...doc.querySelectorAll('button')].some((b) => b.textContent === START_COPY.allowButton && !b.closest('[hidden]'))).toBe(true);
  });

  it('player-facing folder errors point at Copy files, never at a button that no longer exists', () => {
    for (const k of ['folderMissing', 'folderTooBig', 'folderDuplicate', 'folderFailed'] as const) {
      expect(TODO_COPY[k]).toContain('Copy files');
      expect(TODO_COPY[k]).not.toContain('Choose files');
    }
  });

  it('unreadable files map by error name: locked, permission, anything else', async () => {
    const reason = async (err: Error) => {
      const e = required(); e[DAT_FILE_NAMES.portal] = { ...e[DAT_FILE_NAMES.portal], readError: err };
      return ((await bindPickedFolder(picked(fakeDir(e).handle), { save: async () => undefined })) as { text: string }).text;
    };
    expect(await reason(domErr('NotReadableError'))).toBe(folderProblemLine('Game', 'client_portal.dat is in use by another program'));
    expect(await reason(domErr('NotAllowedError'))).toBe(folderProblemLine('Game', FOLDER_COPY.reasonAccess));
    expect(await reason(domErr('SecurityError'))).toBe(folderProblemLine('Game', FOLDER_COPY.reasonAccess));
    expect(await reason(new Error('disk on fire'))).toBe(folderProblemLine('Game', 'client_portal.dat could not be read'));
  });

  it('the case-insensitive scan stops at the entry cap and treats it as a miss', async () => {
    const { handle } = fakeDir({});
    const pulled = { n: 0 };
    handle.values = async function* () {
      for (let i = 0; i < CASE_SCAN_MAX_ENTRIES * 3; i++) {
        pulled.n++;
        yield { kind: 'file', name: i === CASE_SCAN_MAX_ENTRIES + 5 ? DAT_FILE_NAMES.portal.toUpperCase() : `x${i}`, getFile: async () => fileOf(dat('portal')) as never };
      }
    };
    const { quickCheck } = await import('../packages/renderer/src/dreamweave/files/datSource.js');
    const c = await quickCheck({ handle, files: {} });
    expect(c.roles.portal.status).toBe('missing');
    expect(pulled.n).toBeLessThanOrEqual(4 * (CASE_SCAN_MAX_ENTRIES + 1)); // one bounded scan per role (3 required + highres)
  });
});
